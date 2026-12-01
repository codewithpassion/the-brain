// The D1 checks behind `run.ts check precopy-assert` (plan 6.1) and `check postload-d1` (6.4).
//
// Layout of <dir> (what run.ts export-legacy and readback write):
//   d1-the-brain.sqlite            the export (the plan's "$D/d1.sqlite")
//   r2/manifest.json               the R2 export manifest
//   <name>.sqlite + .counts.json   read-backs; postload-d1 takes the newest whose counts file
//                                  names the env's D1 id
//   recovery/reset.sql             written by precopy-assert when the target has rows
//   precopy-stuck.json             stuck-work candidates printed by precopy-assert
//
// Target D1 reads go through the policed REST client as single SELECTs; local files are opened
// with immutable=1.

import type { Database } from "bun:sqlite"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import {
  type CopiedTable,
  copiedTableNames,
  copiedTables,
  ftsTables,
  INGEST_0015_COLUMNS,
  openImmutable,
  qid,
  quotedSelect,
  resetSql,
  walEmpty,
} from "./d1-gen"
import { ACCOUNT_ID, type ResourceSet } from "./resources"
import type { CfRest, CheckRun, Log, OpOutcome } from "./types"

export type CheckArgs = Parameters<CheckRun>[0]

export const SOURCE_FILE = "d1-the-brain.sqlite"
export const STUCK_FILE = "precopy-stuck.json"

/** Tables plan 6.1 requires to be empty in the export (ruling 18 and Notion off). */
export const MUST_BE_EMPTY = ["notion_connections", "facts", "sessions", "session_turns"] as const

/**
 * Ten MATCH terms per FTS table, chosen from the 2026-12-01 backup so each has between 20 and
 * 1,500 hits there. A table not listed uses the chunks terms.
 */
export const FTS_TERMS: Readonly<Record<string, readonly string[]>> = {
  chunks_fts: [
    "session",
    "models",
    "content",
    "product",
    "platform",
    "request",
    "message",
    "feature",
    "language",
    "strategy",
  ],
  entity_fts: [
    "service",
    "example",
    "feature",
    "tasks",
    "events",
    "environment",
    "users",
    "structure",
    "storage",
    "customers",
  ],
}

/** Orphan definitions (plan 6.4): rows whose parent is missing, by table. */
export const ORPHANS: readonly {
  readonly table: string
  readonly needs: readonly string[]
  readonly sql: string
}[] = [
  {
    table: "chunks",
    needs: ["chunks", "documents"],
    sql: "SELECT id FROM chunks WHERE document_id NOT IN (SELECT id FROM documents) ORDER BY id",
  },
  {
    table: "entity_mentions",
    needs: ["entity_mentions", "entities", "chunks"],
    sql:
      "SELECT id FROM entity_mentions WHERE entity_id NOT IN (SELECT id FROM entities)" +
      " OR (source_kind = 'chunk' AND source_id NOT IN (SELECT id FROM chunks)) ORDER BY id",
  },
  {
    table: "page_revisions",
    needs: ["page_revisions", "pages"],
    sql: "SELECT id FROM page_revisions WHERE page_id NOT IN (SELECT id FROM pages) ORDER BY id",
  },
]

class D1QueryError extends Error {}

const isRec = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v)

const get = (v: unknown, k: string): unknown => (isRec(v) ? v[k] : undefined)

/** One SELECT on the env's own D1 through REST; throws D1QueryError on any failure. */
export const d1Query = async (
  rest: CfRest,
  d1Id: string,
  sql: string,
  params?: readonly (string | number)[],
): Promise<Record<string, unknown>[]> => {
  const body = JSON.stringify(params ? { sql, params } : { sql })
  const r = await rest.post(`/accounts/${ACCOUNT_ID}/d1/database/${d1Id}/query`, body)
  const result = get(r.body, "result")
  if (!(r.ok && get(r.body, "success") === true && Array.isArray(result))) {
    const why = JSON.stringify(get(r.body, "errors") ?? r.body).slice(0, 300)
    throw new D1QueryError(`D1 ${r.status} for ${sql.slice(0, 120)}: ${why}`)
  }
  const rows = get(result[0], "results")
  return Array.isArray(rows) ? rows.filter(isRec) : []
}

const count = (db: Database, table: string): number =>
  (db.query(`SELECT count(*) AS n FROM ${qid(table)}`).get() as { n: number }).n

const hasTable = (db: Database, table: string): boolean =>
  db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) !== null

const columnsOf = (db: Database, table: string): string[] =>
  (db.query("SELECT name FROM pragma_table_info(?)").all(table) as { name: string }[]).map(
    (c) => c.name,
  )

/** Row count and SHA-256 over quote() of the exported columns (rowid first), one JSON line per row. */
export const tableDigest = (db: Database, t: CopiedTable): { count: number; sha256: string } => {
  const h = createHash("sha256")
  let n = 0
  for (const rec of db.query(quotedSelect(t)).iterate() as IterableIterator<
    Record<string, string>
  >) {
    h.update(`${JSON.stringify(Object.values(rec))}\n`)
    n++
  }
  return { count: n, sha256: h.digest("hex") }
}

/** The newest read-back in `dir` whose counts file names `d1Id`, or null. */
export const pickReadback = (dir: string, d1Id: string): string | null => {
  let best: { file: string; takenAt: string } | null = null
  for (const f of readdirSync(dir).filter((x) => x.endsWith(".sqlite.counts.json"))) {
    let parsed: unknown
    try {
      parsed = JSON.parse(readFileSync(join(dir, f), "utf8"))
    } catch {
      continue
    }
    const takenAt = get(parsed, "takenAt")
    if (get(parsed, "databaseId") !== d1Id || typeof takenAt !== "string") continue
    const file = join(dir, f.slice(0, -".counts.json".length))
    if (existsSync(file) && (best === null || takenAt > best.takenAt)) best = { file, takenAt }
  }
  return best?.file ?? null
}

const plainName = (n: string): boolean => /^[A-Za-z0-9_]+$/.test(n)

/** Base tables of the target D1, by the same rule d1-gen uses for the export. */
const targetTables = async (rest: CfRest, set: ResourceSet): Promise<string[]> => {
  const master = await d1Query(
    rest,
    set.ids.d1,
    "SELECT name, sql FROM sqlite_master WHERE type = 'table' ORDER BY rowid",
  )
  return copiedTableNames(
    master.map((m) => ({ name: String(m.name), sql: typeof m.sql === "string" ? m.sql : null })),
  )
}

/** Stuck-work candidates printed before the copy (plan 6.1, ruling 27, ruling 44). */
const stuckReport = (db: Database, dir: string, log: Log): void => {
  const q = (sql: string): Record<string, unknown>[] =>
    db.query(sql).all() as Record<string, unknown>[]
  const stuck = "status IN ('pending', 'processing') AND parent_document_id IS NULL"
  const report = {
    liveRoots: q(
      `SELECT id, tenant_id, status, source_kind, updated_at FROM documents WHERE ${stuck} AND deleted_at IS NULL ORDER BY id`,
    ),
    softDeleted: q(
      `SELECT id, tenant_id, status, deleted_at FROM documents WHERE ${stuck} AND deleted_at IS NOT NULL ORDER BY id`,
    ),
    noTimestamp: q(
      "SELECT id, tenant_id, status FROM documents WHERE status IN ('pending', 'processing')" +
        " AND (updated_at IS NULL OR updated_at = '') ORDER BY id",
    ),
    dreamQueuedOrRunning: q(
      "SELECT id, tenant_id, kind, status, updated_at FROM dream_runs WHERE status IN ('queued', 'running') ORDER BY id",
    ),
  }
  for (const [k, rows] of Object.entries(report)) {
    log(`precopy-assert: ${k}: ${rows.length}`)
    for (const r of rows) log(`  ${JSON.stringify(r)}`)
  }
  writeFileSync(join(dir, STUCK_FILE), `${JSON.stringify(report, null, 2)}\n`)
}

interface R2ManifestObject {
  readonly key?: unknown
  readonly etag?: unknown
  readonly custom_metadata?: unknown
}

const manifestProblems = (dir: string): string[] => {
  const path = join(dir, "r2", "manifest.json")
  if (!existsSync(path)) return [`${path} is missing`]
  const m: unknown = JSON.parse(readFileSync(path, "utf8"))
  const objects = get(m, "objects")
  const failures = get(m, "failures")
  if (!Array.isArray(objects)) return [`${path} has no objects list`]
  const out: string[] = []
  if (Array.isArray(failures) && failures.length > 0)
    out.push(`r2 export lists ${failures.length} failure(s)`)
  for (const o of objects as R2ManifestObject[]) {
    const meta = o.custom_metadata
    if (meta !== undefined && !(isRec(meta) && Object.keys(meta).length === 0))
      out.push(`r2 object ${String(o.key)} has custom metadata`)
    if (typeof o.etag !== "string" || o.etag.includes("-"))
      out.push(`r2 object ${String(o.key)} has a multipart or missing etag`)
  }
  return out
}

/** Plan 6.1. Fails on any problem; writes recovery/reset.sql when the target holds rows. */
export const precopyAssert = async ({ set, rest, dir, log }: CheckArgs): Promise<OpOutcome> => {
  const source = join(dir, SOURCE_FILE)
  if (!existsSync(source)) return { ok: false, summary: `${source} does not exist` }
  const problems: string[] = []
  if (!walEmpty(source)) problems.push(`${source}-wal is not empty`)

  const db = openImmutable(source)
  try {
    const integrity = db.query("PRAGMA integrity_check").all() as { integrity_check: string }[]
    if (integrity.map((r) => r.integrity_check).join(",") !== "ok")
      problems.push(`integrity_check: ${JSON.stringify(integrity).slice(0, 300)}`)
    for (const t of MUST_BE_EMPTY)
      if (hasTable(db, t) && count(db, t) > 0) problems.push(`${t} is not empty`)

    const tables = copiedTables(db)
    for (const t of tables) {
      if (t.columns.length === 0) continue
      const blob = t.columns.map((c) => `typeof(${qid(c)}) = 'blob'`).join(" OR ")
      const n = (
        db.query(`SELECT count(*) AS n FROM ${qid(t.name)} WHERE ${blob}`).get() as { n: number }
      ).n
      if (n > 0) problems.push(`${t.name}: ${n} row(s) hold a BLOB`)
    }
    problems.push(...manifestProblems(dir))

    for (const t of tables) {
      try {
        await d1Query(
          rest,
          set.ids.d1,
          `SELECT ${t.columns.map(qid).join(", ")} FROM ${qid(t.name)} LIMIT 0`,
        )
      } catch (e) {
        if (!(e instanceof D1QueryError)) throw e
        problems.push(`target ${set.d1} lacks ${t.name} or one of its columns: ${e.message}`)
      }
    }

    const target = await targetTables(rest, set)
    const odd = target.filter((n) => !plainName(n))
    if (odd.length > 0) problems.push(`target has oddly named tables: ${odd.join(", ")}`)
    const plain = target.filter(plainName)
    const nonEmpty: string[] = []
    for (const n of plain) {
      const [row] = await d1Query(rest, set.ids.d1, `SELECT count(*) AS n FROM ${qid(n)}`)
      if (Number(row?.n) !== 0) nonEmpty.push(`${n} (${String(row?.n)})`)
    }
    if (nonEmpty.length > 0) {
      mkdirSync(join(dir, "recovery"), { recursive: true })
      const reset = join(dir, "recovery", "reset.sql")
      writeFileSync(reset, resetSql([...plain].reverse()))
      problems.push(
        `target ${set.d1} has rows in ${nonEmpty.join(", ")}; wrote ${reset}, run it with d1-run and rerun`,
      )
    }

    stuckReport(db, dir, log)
  } finally {
    db.close()
  }
  for (const p of problems) log(`precopy-assert: FAIL ${p}`)
  return problems.length === 0
    ? { ok: true, summary: `export in ${dir} is ready to copy into ${set.d1}` }
    : { ok: false, summary: `${problems.length} problem(s): ${problems[0]}` }
}

/** The 0015 columns present in `db`'s documents table that hold a non-default value. */
const ingestDefaults = (db: Database, log: Log): string[] => {
  const present = columnsOf(db, "documents").filter((c) => c in INGEST_0015_COLUMNS)
  if (present.length === 0) {
    log("postload-d1: 0015 columns absent (migration not applied)")
    return []
  }
  return present.flatMap((c) => {
    const def = INGEST_0015_COLUMNS[c]
    const cond = def === null ? `${qid(c)} IS NOT NULL` : `${qid(c)} IS NOT ${def}`
    const n = (db.query(`SELECT count(*) AS n FROM documents WHERE ${cond}`).get() as { n: number })
      .n
    return n > 0 ? [`documents.${c}: ${n} row(s) differ from the default ${String(def)}`] : []
  })
}

/** Every sqlite_sequence row for a name must equal that table's max(rowid). */
const sequenceProblems = (db: Database): string[] => {
  const rows = db.query("SELECT name, seq FROM sqlite_sequence ORDER BY name").all() as {
    name: string
    seq: number
  }[]
  return rows.flatMap(({ name, seq }) => {
    if (!hasTable(db, name)) return [`sqlite_sequence names missing table ${name}`]
    const max =
      (db.query(`SELECT max(rowid) AS m FROM ${qid(name)}`).get() as { m: number | null }).m ?? 0
    return seq === max ? [] : [`sqlite_sequence ${name} = ${seq}, max(id) = ${max}`]
  })
}

/**
 * The copy does not carry sqlite_sequence, so the target's seq is max(id) of the copied rows. If
 * the export's seq was higher (its newest rows were deleted), AUTOINCREMENT would reuse ids.
 */
const sequenceBehindExport = (src: Database, back: Database): string[] => {
  if (!hasTable(src, "sqlite_sequence")) return []
  const srcRows = src.query("SELECT name, max(seq) AS seq FROM sqlite_sequence GROUP BY name").all() as {
    name: string
    seq: number
  }[]
  return srcRows.flatMap(({ name, seq }) => {
    const row = back.query("SELECT max(seq) AS seq FROM sqlite_sequence WHERE name = ?").get(name) as {
      seq: number | null
    } | null
    const now = row?.seq ?? 0
    return now >= seq
      ? []
      : [`sqlite_sequence ${name} = ${now} on the target, export has ${seq}; ids would be reused`]
  })
}

const ftsProblems = async (
  src: Database,
  rest: CfRest,
  set: ResourceSet,
  log: Log,
): Promise<string[]> => {
  const out: string[] = []
  for (const f of ftsTables(src)) {
    const base =
      f.content !== null && hasTable(src, f.content)
        ? count(src, f.content)
        : count(src, `${f.name}_docsize`)
    const [row] = await d1Query(
      rest,
      set.ids.d1,
      `SELECT count(*) AS n FROM ${qid(`${f.name}_docsize`)}`,
    )
    if (Number(row?.n) !== base)
      out.push(`${f.name}_docsize on ${set.d1}: ${String(row?.n)}, base ${base}`)
    const terms = FTS_TERMS[f.name] ?? FTS_TERMS.chunks_fts ?? []
    let hits = 0
    for (const term of terms) {
      const sql = `SELECT rowid AS r FROM ${qid(f.name)} WHERE ${qid(f.name)} MATCH ? ORDER BY rowid`
      const phrase = `"${term}"`
      const local = (src.query(sql).all(phrase) as { r: number }[]).map((x) => x.r)
      const remote = (await d1Query(rest, set.ids.d1, sql, [phrase])).map((x) => Number(x.r))
      hits += local.length
      if (JSON.stringify(local) !== JSON.stringify(remote))
        out.push(
          `${f.name} MATCH ${phrase}: ${remote.length} rowid(s) on ${set.d1}, ${local.length} in the export`,
        )
    }
    log(
      `postload-d1: ${f.name}: docsize ${base}, ${terms.length} MATCH queries, ${hits} hit(s) in the export`,
    )
  }
  return out
}

const orphanIds = (db: Database, o: (typeof ORPHANS)[number]): Set<string> =>
  o.needs.every((t) => hasTable(db, t))
    ? new Set((db.query(o.sql).all() as { id: unknown }[]).map((r) => String(r.id)))
    : new Set()

/** Plan 6.4, the D1 part: rows and hashes, 0015 defaults, sequences, FTS on D1, new orphans. */
export const postloadD1 = async ({ set, rest, dir, log }: CheckArgs): Promise<OpOutcome> => {
  const source = join(dir, SOURCE_FILE)
  if (!existsSync(source)) return { ok: false, summary: `${source} does not exist` }
  const readback = pickReadback(dir, set.ids.d1)
  if (readback === null)
    return { ok: false, summary: `no read-back of ${set.d1} (${set.ids.d1}) in ${dir}` }
  log(`postload-d1: comparing ${source} with ${readback}`)
  const problems: string[] = []
  for (const f of [source, readback]) if (!walEmpty(f)) problems.push(`${f}-wal is not empty`)

  const src = openImmutable(source)
  const back = openImmutable(readback)
  try {
    const tables = copiedTables(src)
    for (const t of tables) {
      if (!hasTable(back, t.name)) {
        problems.push(`read-back lacks table ${t.name}`)
        continue
      }
      const missing = t.columns.filter((c) => !columnsOf(back, t.name).includes(c))
      if (missing.length > 0) {
        problems.push(`read-back ${t.name} lacks ${missing.join(", ")}`)
        continue
      }
      const a = tableDigest(src, t)
      const b = tableDigest(back, t)
      if (a.count !== b.count) problems.push(`${t.name}: ${b.count} row(s), export has ${a.count}`)
      else if (a.sha256 !== b.sha256) problems.push(`${t.name}: SHA-256 differs`)
      else log(`postload-d1: ${t.name}: ${a.count} row(s) ${a.sha256.slice(0, 12)}`)
    }
    problems.push(...ingestDefaults(back, log))
    problems.push(...sequenceProblems(back))
    problems.push(...sequenceBehindExport(src, back))
    problems.push(...(await ftsProblems(src, rest, set, log)))
    for (const o of ORPHANS) {
      const before = orphanIds(src, o)
      const added = [...orphanIds(back, o)].filter((id) => !before.has(id))
      if (added.length > 0)
        problems.push(
          `${o.table}: ${added.length} new orphan(s), e.g. ${added.slice(0, 5).join(", ")}`,
        )
    }
  } finally {
    src.close()
    back.close()
  }
  for (const p of problems) log(`postload-d1: FAIL ${p}`)
  return problems.length === 0
    ? { ok: true, summary: `${set.d1} matches the export` }
    : { ok: false, summary: `${problems.length} problem(s): ${problems[0]}` }
}
