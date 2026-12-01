// Read-only D1 backup for databases `wrangler d1 export` refuses (FTS5 virtual tables).
// Copies every base table row-for-row (rowids preserved) into a local SQLite file through the
// D1 REST query API, then recreates indexes, rebuilds the external-content FTS5 indexes and adds
// triggers. Only SELECTs are sent to the remote database.
// Usage: CF_TOKEN=… bun d1-backup.ts <accountId> <databaseId> <out.sqlite>
// scripts/v2/run.ts imports backupD1 and hands it a policed REST client instead of the token.
import { Database } from "bun:sqlite"

/** The one REST call this backup makes: POST <path> with a JSON body. */
export interface D1QueryClient {
  post(path: string, body: string): Promise<{ readonly ok: boolean; readonly status: number; readonly body: unknown }>
}

/** Plain fetch client with a bearer token (the CLI's original behaviour). */
export const fetchClient = (token: string): D1QueryClient => ({
  async post(path, body) {
    const res = await fetch(`https://api.cloudflare.com/client/v4${path}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body,
    })
    const text = await res.text()
    let parsed: unknown = text
    try {
      parsed = JSON.parse(text)
    } catch {}
    return { ok: res.ok, status: res.status, body: parsed }
  },
})

type Row = Record<string, unknown>

/** Copies the database into `outFile` (resuming a partial copy). Returns false on a row-count mismatch. */
export const backupD1 = async (
  client: D1QueryClient,
  accountId: string,
  databaseId: string,
  outFile: string,
  log: (line: string) => void = console.log,
): Promise<boolean> => {
  const resume = await Bun.file(outFile).exists()
  const path = `/accounts/${accountId}/d1/database/${databaseId}/query`
  const query = async (sql: string, params: unknown[] = []): Promise<Row[]> => {
    if (!/^\s*select/i.test(sql)) throw new Error(`refusing non-SELECT: ${sql}`)
    for (let attempt = 0; ; attempt++) {
      const res = await client.post(path, JSON.stringify({ sql, params }))
      if (res.ok) {
        const body = res.body as { result: { results: Row[] }[] }
        return body.result[0]?.results ?? []
      }
      if (attempt >= 6) throw new Error(`D1 ${res.status}: ${JSON.stringify(res.body).slice(0, 500)}`)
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

  let db = new Database(outFile, { create: true })
  db.run("PRAGMA journal_mode = WAL")
  if (!resume) for (const t of tables) db.run(t.sql)
  log(`tables: ${baseTables.map((t) => t.name).join(", ")}`)

  // Plain loop instead of String.replaceAll: on 2026-12-01 a long export got "entity_relations"
  // back from this helper while quoting "backfill_runs" (Bun/JSC), which built an INSERT for the
  // wrong table. Each table's quoted name is now computed once and every statement is checked.
  const q = (n: string) => {
    let out = '"'
    for (const ch of n) out += ch === '"' ? '""' : ch
    return `${out}"`
  }
  const toSqlValue = (v: unknown) => (Array.isArray(v) ? new Uint8Array(v as number[]) : v)
  const counts: Record<string, { remote: number; local: number }> = {}

  for (const t of baseTables) {
    // A fresh connection per table. Twice on 2026-12-01 a prepare right after a large table
    // (entity_mentions, 178k rows) failed with an error naming the previous table, although the
    // same statement prepares fine on a new connection.
    db.close()
    db = new Database(outFile)
    const qt = q(t.name)
    if (qt !== `"${t.name}"`) throw new Error(`quoting ${t.name} gave ${qt}`)
    const [{ n: remote }] = (await query(`SELECT COUNT(*) AS n FROM ${q(t.name)}`)) as [{ n: number }]
    const withoutRowid = /WITHOUT\s+ROWID/i.test(t.sql)
    const already = (db.query(`SELECT COUNT(*) AS n FROM ${q(t.name)}`).get() as { n: number }).n
    if (resume && already === remote) {
      counts[t.name] = { remote, local: already }
      log(`${t.name}: ${already}/${remote} (already copied)`)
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
      // One prepared statement per column list, finalized after the batch. Preparing a fresh
      // statement per row and never finalizing it made Bun run a later table's insert against an
      // earlier table (seen on the 2026-12-01 spike read-back after 178k entity_mentions rows).
      // Plain BEGIN/COMMIT, no db.transaction(callback): on 2026-12-01 the callback ran with a
      // previous table's values (an INSERT for "chunks" built while copying "documents").
      const stmts = new Map<string, ReturnType<typeof db.prepare>>()
      db.run("BEGIN")
      try {
        for (const r of rows) {
          const { __rid, ...cols } = r
          const names = Object.keys(cols)
          const colList = withoutRowid ? names : ["rowid", ...names]
          const values = (withoutRowid ? [] : [__rid]).concat(names.map((n) => cols[n])).map(toSqlValue)
          const sql = `INSERT INTO ${qt} (${colList.map(q).join(",")}) VALUES (${colList.map(() => "?").join(",")})`
          if (!sql.startsWith(`INSERT INTO "${t.name}" (`))
            throw new Error(`built SQL for ${t.name} names another table: ${sql.slice(0, 80)}`)
          let stmt = stmts.get(sql)
          if (!stmt) {
            try {
              stmt = db.prepare(sql)
            } catch (e) {
              throw new Error(`prepare for ${t.name} failed (${String(e)}); sql: ${sql.slice(0, 200)}`)
            }
            stmts.set(sql, stmt)
          }
          try {
            stmt.run(...(values as never[]))
          } catch (e) {
            throw new Error(`insert into ${t.name} failed (${String(e)}); columns: ${colList.join(",")}`)
          }
        }
        db.run("COMMIT")
      } catch (e) {
        db.run("ROLLBACK")
        throw e
      } finally {
        for (const st of stmts.values()) st.finalize()
      }
      copied += rows.length
      lastRid = Number(rows.at(-1)?.__rid ?? lastRid)
    }
    const local = (db.query(`SELECT COUNT(*) AS n FROM ${q(t.name)}`).get() as { n: number }).n
    counts[t.name] = { remote, local }
    log(`${t.name}: ${local}/${remote}${local === remote ? "" : "  MISMATCH"}`)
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
  log(`integrity: ${JSON.stringify(integrity)}; mismatched tables: ${bad.length}`)
  return bad.length === 0
}

if (import.meta.main) {
  const [accountId, databaseId, outFile] = Bun.argv.slice(2)
  const token = process.env.CF_TOKEN
  if (!(accountId && databaseId && outFile && token)) throw new Error("usage: CF_TOKEN=… bun d1-backup.ts <account> <db> <out>")
  if (!(await backupD1(fetchClient(token), accountId, databaseId, outFile))) process.exit(1)
}

