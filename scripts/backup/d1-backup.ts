// Read-only D1 backup for databases `wrangler d1 export` refuses (FTS5 virtual tables).
// Copies every base table row-for-row (rowids preserved) into a local SQLite file through the
// D1 REST query API, then recreates indexes, rebuilds the external-content FTS5 indexes and adds
// triggers. Only SELECTs are sent to the remote database.
// Usage: CF_TOKEN=… bun d1-backup.ts <accountId> <databaseId> <out.sqlite>
import { Database } from "bun:sqlite"

const [accountId, databaseId, outFile] = Bun.argv.slice(2)
const token = process.env.CF_TOKEN
if (!(accountId && databaseId && outFile && token)) throw new Error("usage: CF_TOKEN=… bun d1-backup.ts <account> <db> <out>")
const resume = await Bun.file(outFile).exists()

type Row = Record<string, unknown>
const url = `https://api.cloudflare.com/client/v4/accounts/${accountId}/d1/database/${databaseId}/query`
const query = async (sql: string, params: unknown[] = []): Promise<Row[]> => {
  if (!/^\s*select/i.test(sql)) throw new Error(`refusing non-SELECT: ${sql}`)
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(url, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ sql, params }),
    })
    if (res.ok) {
      const body = (await res.json()) as { result: { results: Row[] }[] }
      return body.result[0]?.results ?? []
    }
    const text = await res.text()
    if (attempt >= 6) throw new Error(`D1 ${res.status}: ${text.slice(0, 500)}`)
    await Bun.sleep(1000 * 2 ** attempt)
  }
}

const master = (await query(
  "SELECT type, name, tbl_name, sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY rowid",
)) as { type: string; name: string; tbl_name: string; sql: string }[]

const isShadow = (n: string) => /_fts_(config|data|docsize|idx|content)$/.test(n)
const tables = master.filter((m) => m.type === "table" && !isShadow(m.name) && !m.name.startsWith("_cf_") && m.name !== "sqlite_sequence")
const baseTables = tables.filter((t) => !/CREATE\s+VIRTUAL/i.test(t.sql))
const ftsTables = tables.filter((t) => /CREATE\s+VIRTUAL/i.test(t.sql))

const db = new Database(outFile, { create: true })
db.run("PRAGMA journal_mode = WAL")
if (!resume) for (const t of tables) db.run(t.sql)
console.log("tables:", baseTables.map((t) => t.name).join(", "))

const q = (n: string) => `"${n.replaceAll('"', '""')}"`
const toSqlValue = (v: unknown) => (Array.isArray(v) ? new Uint8Array(v as number[]) : v)
const counts: Record<string, { remote: number; local: number }> = {}

for (const t of baseTables) {
  const [{ n: remote }] = (await query(`SELECT COUNT(*) AS n FROM ${q(t.name)}`)) as { n: number }[]
  const withoutRowid = /WITHOUT\s+ROWID/i.test(t.sql)
  const already = (db.query(`SELECT COUNT(*) AS n FROM ${q(t.name)}`).get() as { n: number }).n
  if (resume && already === remote) {
    counts[t.name] = { remote, local: already }
    console.log(`${t.name}: ${already}/${remote} (already copied)`)
    continue
  }
  if (already > 0) db.run(`DELETE FROM ${q(t.name)}`)
  let copied = 0
  let lastRid = Number.MIN_SAFE_INTEGER
  let limit = 500
  for (;;) {
    let rows: Row[]
    try {
      rows = withoutRowid
        ? await query(`SELECT * FROM ${q(t.name)} ORDER BY 1 LIMIT ? OFFSET ?`, [limit, copied])
        : await query(`SELECT rowid AS __rid, * FROM ${q(t.name)} WHERE rowid > ? ORDER BY rowid LIMIT ?`, [lastRid, limit])
    } catch (e) {
      if (limit <= 5) throw e
      limit = Math.floor(limit / 4)
      continue
    }
    if (rows.length === 0) break
    db.transaction(() => {
      for (const r of rows) {
        const { __rid, ...cols } = r
        const names = Object.keys(cols)
        const colList = withoutRowid ? names : ["rowid", ...names]
        const values = (withoutRowid ? [] : [__rid]).concat(names.map((n) => cols[n])).map(toSqlValue)
        const sql = `INSERT INTO ${q(t.name)} (${colList.map(q).join(",")}) VALUES (${colList.map(() => "?").join(",")})`
        try {
          db.prepare(sql).run(...(values as never[]))
        } catch (e) {
          throw new Error(`insert into ${t.name} failed (${String(e)}); columns: ${colList.join(",")}`)
        }
      }
    })()
    copied += rows.length
    lastRid = Number(rows.at(-1)?.__rid ?? lastRid)
  }
  const local = (db.query(`SELECT COUNT(*) AS n FROM ${q(t.name)}`).get() as { n: number }).n
  counts[t.name] = { remote, local }
  console.log(`${t.name}: ${local}/${remote}${local === remote ? "" : "  MISMATCH"}`)
}

for (const m of master.filter((x) => x.type === "index")) db.run(m.sql)
for (const f of ftsTables) db.run(`INSERT INTO ${q(f.name)}(${q(f.name)}) VALUES('rebuild')`)
for (const m of master.filter((x) => x.type === "trigger")) db.run(m.sql)
const seq = await query("SELECT name, seq FROM sqlite_sequence")
for (const s of seq) db.prepare("INSERT INTO sqlite_sequence (name, seq) VALUES (?, ?)").run(s.name as string, s.seq as number)

db.run("PRAGMA wal_checkpoint(TRUNCATE)")
const integrity = db.query("PRAGMA integrity_check").get()
db.close()
await Bun.write(`${outFile}.counts.json`, JSON.stringify({ databaseId, takenAt: new Date().toISOString(), integrity, counts }, null, 2))
const bad = Object.entries(counts).filter(([, c]) => c.local !== c.remote)
console.log(`integrity: ${JSON.stringify(integrity)}; mismatched tables: ${bad.length}`)
if (bad.length) process.exit(1)
