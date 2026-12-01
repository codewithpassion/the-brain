// Plan 6.2: turns the exported D1 snapshot into SQL files for `run.ts d1-load-manifest`.
// Local only; nothing here talks to Cloudflare.
//
//   bun run scripts/v2/d1-gen.ts <d1.sqlite> <outDir> [--undo]
//
// - Opens the snapshot with immutable=1 and refuses a non-empty -wal file.
// - One file per copied table, split at 20 MB, each starting with PRAGMA defer_foreign_keys = on;
//   tables ordered parents first. <outDir>/manifest.txt lists the files in load order.
// - One plain INSERT per row with an explicit column list, plus `rowid` for rowid tables whose
//   rowid has no INTEGER PRIMARY KEY alias.
// - A statement over 90,000 UTF-8 bytes gets its largest TEXT values replaced by '' and refilled
//   with `UPDATE t SET c = c || '<piece>' WHERE rowid = N`, each piece at most 80,000 bytes and cut
//   on code point boundaries. An oversized row that is still too long without its TEXT stops.
// - <outDir>/../recovery/reset-copied.sql deletes every copied table. With --undo (S6a showed partial
//   application) each forward file also gets recovery/<file>.undo.sql deleting its rowid range.
//   Neither ever goes into the manifest (ruling 39).

import { constants, Database } from "bun:sqlite"
import { existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import type { D1GenRun, Log, OpOutcome } from "./types"

export const MAX_STATEMENT_BYTES = 90_000
export const MAX_PIECE_BYTES = 80_000
export const MAX_FILE_BYTES = 20_000_000
export const HEADER = "PRAGMA defer_foreign_keys = on;\n"

/** Columns migration 0015 adds to `documents`. Never exported; postload-d1 checks their defaults. */
export const INGEST_0015_COLUMNS: Readonly<Record<string, null | number>> = {
  ingest_workflow_id: null,
  ingest_payload: null,
  ingest_attempts: 0,
  ingest_error: null,
}

const SKIPPED = new Set(["d1_migrations", "sqlite_sequence"])
const FTS_SHADOW = ["data", "idx", "docsize", "config", "content"]

export class GenError extends Error {}

/** Opens a SQLite file read-only with immutable=1, so no -wal or -shm is read or written. */
export const openImmutable = (path: string): Database => {
  const uri = resolve(path).split("/").map(encodeURIComponent).join("/")
  return new Database(
    `file:${uri}?immutable=1`,
    constants.SQLITE_OPEN_READONLY | constants.SQLITE_OPEN_URI,
  )
}

/** True if `<path>-wal` is absent or empty. */
export const walEmpty = (path: string): boolean =>
  !existsSync(`${path}-wal`) || statSync(`${path}-wal`).size === 0

/** Identifier quoted with backticks (an unknown backticked name is an error, never a string). */
export const qid = (name: string): string => `\`${name.replaceAll("`", "``")}\``

export interface CopiedTable {
  readonly name: string
  readonly withoutRowid: boolean
  /** Exported columns in table order, excluding generated columns and the 0015 columns. */
  readonly columns: readonly string[]
  /** Primary-key columns in key order. */
  readonly pk: readonly string[]
  /** True when the rowid must be written explicitly (rowid table without an INTEGER PK alias). */
  readonly explicitRowid: boolean
  /** ORDER BY expression: rowid, or the primary key for WITHOUT ROWID tables. */
  readonly orderBy: string
}

interface MasterRow {
  readonly name: string
  readonly sql: string | null
}

interface ColumnInfo {
  readonly name: string
  readonly type: string
  readonly pk: number
  readonly hidden: number
}

const isVirtual = (sql: string | null): boolean => /^\s*CREATE\s+VIRTUAL\s+TABLE/i.test(sql ?? "")

/**
 * Names of the base tables plan 6.2 copies, given every table name and its CREATE sql: all
 * except d1_migrations, sqlite_*, _cf_*, virtual tables and FTS shadow tables.
 */
export const copiedTableNames = (master: readonly MasterRow[]): string[] => {
  const virtual = master.filter((m) => isVirtual(m.sql)).map((m) => m.name)
  const shadow = new Set(virtual.flatMap((v) => FTS_SHADOW.map((s) => `${v}_${s}`)))
  return master
    .filter(
      (m) =>
        !(
          SKIPPED.has(m.name) ||
          m.name.startsWith("sqlite_") ||
          m.name.startsWith("_cf_") ||
          isVirtual(m.sql) ||
          shadow.has(m.name)
        ),
    )
    .map((m) => m.name)
}

const masterTables = (db: Database): MasterRow[] =>
  db
    .query("SELECT name, sql FROM sqlite_master WHERE type = 'table' ORDER BY rowid")
    .all() as MasterRow[]

/** FTS5 tables in `db`, with the table named by their content= option (if any). */
export const ftsTables = (
  db: Database,
): { readonly name: string; readonly content: string | null }[] =>
  masterTables(db)
    .filter((m) => /USING\s+fts5/i.test(m.sql ?? ""))
    .map((m) => ({
      name: m.name,
      content: /content\s*=\s*'([^']+)'/i.exec(m.sql ?? "")?.[1] ?? null,
    }))

const describe = (db: Database, name: string, sql: string): CopiedTable => {
  if (!/^[A-Za-z0-9_]+$/.test(name))
    throw new GenError(`table name ${name} is not a plain identifier`)
  const info = db
    .query(`SELECT name, type, pk, hidden FROM pragma_table_xinfo(?)`)
    .all(name) as ColumnInfo[]
  const withoutRowid = /WITHOUT\s+ROWID\s*$/i.test(sql.trim())
  const skip0015 = name === "documents" ? INGEST_0015_COLUMNS : {}
  const columns = info.filter((c) => c.hidden === 0 && !(c.name in skip0015)).map((c) => c.name)
  const pk = info.filter((c) => c.pk > 0).sort((a, b) => a.pk - b.pk)
  const rowidAlias = !withoutRowid && pk.length === 1 && pk[0]?.type.toUpperCase() === "INTEGER"
  return {
    name,
    withoutRowid,
    columns,
    pk: pk.map((c) => c.name),
    explicitRowid: !(withoutRowid || rowidAlias),
    orderBy: withoutRowid ? pk.map((c) => qid(c.name)).join(", ") : "rowid",
  }
}

/** Copied tables, parents before children (FK order); ties and cycles keep sqlite_master order. */
export const copiedTables = (db: Database): CopiedTable[] => {
  const master = masterTables(db)
  const names = copiedTableNames(master)
  const sqlOf = new Map(master.map((m) => [m.name, m.sql ?? ""]))
  const parents = new Map(
    names.map((n) => {
      const fks = db.query('SELECT "table" AS t FROM pragma_foreign_key_list(?)').all(n) as {
        t: string
      }[]
      return [n, new Set(fks.map((f) => f.t).filter((t) => t !== n && names.includes(t)))]
    }),
  )
  const ordered: string[] = []
  const placed = new Set<string>()
  while (ordered.length < names.length) {
    const next =
      names.find(
        (n) => !placed.has(n) && [...(parents.get(n) ?? [])].every((p) => placed.has(p)),
      ) ?? names.find((n) => !placed.has(n))
    if (next === undefined) break
    ordered.push(next)
    placed.add(next)
  }
  return ordered.map((n) => describe(db, n, sqlOf.get(n) ?? ""))
}

/**
 * Per row, `quote()` of every exported column (and the rowid), which SQLite renders as an exact
 * literal: integers in full, reals round-trip, TEXT with quotes doubled. Column i is `q<i>`.
 */
export const quotedSelect = (t: CopiedTable): string => {
  const cols = t.withoutRowid ? t.columns : ["rowid", ...t.columns]
  const parts = cols.map((c, i) => `quote(${c === "rowid" ? "rowid" : qid(c)}) AS q${i}`)
  return `SELECT ${parts.join(", ")} FROM ${qid(t.name)} ORDER BY ${t.orderBy}`
}

/** Stops on a BLOB value or a TEXT value with a NUL character; neither survives a SQL file. */
export const assertLiteralSafe = (db: Database, t: CopiedTable): void => {
  if (t.columns.length === 0) return
  const bad = t.columns
    .map((c) => `typeof(${qid(c)}) = 'blob' OR instr(${qid(c)}, char(0)) > 0`)
    .join(" OR ")
  const row = db.query(`SELECT count(*) AS n FROM ${qid(t.name)} WHERE ${bad}`).get() as {
    n: number
  }
  if (row.n > 0) throw new GenError(`${t.name}: ${row.n} row(s) hold a BLOB or a NUL character`)
}

/** The raw TEXT behind a quoted literal, or null if the literal is not TEXT. */
const unquote = (lit: string): string | null =>
  lit.length >= 2 && lit.startsWith("'") && lit.endsWith("'")
    ? lit.slice(1, -1).replaceAll("''", "'")
    : null

export const utf8Bytes = (s: string): number => Buffer.byteLength(s, "utf8")

/**
 * Splits `s` into quoted SQL literals of at most `maxBytes` UTF-8 bytes each (quotes and doubled
 * quotes included), cutting only between code points, so no piece ends inside a surrogate pair
 * or a multi-byte character.
 */
export const splitLiterals = (s: string, maxBytes = MAX_PIECE_BYTES): string[] => {
  const pieces: string[] = []
  let cur: string[] = []
  let bytes = 2
  for (const ch of s) {
    const lit = ch === "'" ? "''" : ch
    const n = utf8Bytes(lit)
    if (bytes + n > maxBytes && cur.length > 0) {
      pieces.push(`'${cur.join("")}'`)
      cur = []
      bytes = 2
    }
    cur.push(lit)
    bytes += n
  }
  if (cur.length > 0) pieces.push(`'${cur.join("")}'`)
  return pieces
}

/** One row as quoted literals: rowid first for rowid tables, then the exported columns. */
type Row = readonly string[]

/** The INSERT for one row, plus UPDATE pieces when it would pass MAX_STATEMENT_BYTES. */
export const rowStatements = (t: CopiedTable, row: Row): string[] => {
  const all = t.withoutRowid ? [...t.columns] : ["rowid", ...t.columns]
  const skip = t.explicitRowid ? 0 : t.withoutRowid ? 0 : 1
  const cols = all.slice(skip)
  const lits = row.slice(skip)
  const insert = (): string =>
    `INSERT INTO ${qid(t.name)} (${cols.map((c) => (c === "rowid" ? c : qid(c))).join(", ")}) VALUES (${lits.join(", ")});`
  let stmt = insert()
  if (utf8Bytes(stmt) <= MAX_STATEMENT_BYTES) return [stmt]

  const where = whereKey(t, row)
  const textIdx = lits
    .map((lit, i) => ({ i, n: unquote(lit) ? utf8Bytes(lit) : 0 }))
    .filter((x) => x.n > 0 && !t.pk.includes(cols[x.i] ?? ""))
    .sort((a, b) => b.n - a.n)
  const blanked: { readonly i: number; readonly raw: string }[] = []
  for (const { i } of textIdx) {
    if (utf8Bytes(stmt) <= MAX_STATEMENT_BYTES) break
    blanked.push({ i, raw: unquote(lits[i] ?? "") ?? "" })
    lits[i] = "''"
    stmt = insert()
  }
  const id = `${t.name} ${where}`
  if (utf8Bytes(stmt) > MAX_STATEMENT_BYTES)
    throw new GenError(`${id}: row is over ${MAX_STATEMENT_BYTES} bytes without its TEXT values`)
  const out = [stmt]
  for (const { i, raw } of blanked) {
    const c = qid(cols[i] ?? "")
    for (const piece of splitLiterals(raw)) {
      const upd = `UPDATE ${qid(t.name)} SET ${c} = ${c} || ${piece} WHERE ${where};`
      if (utf8Bytes(upd) > MAX_STATEMENT_BYTES) throw new GenError(`${id}: UPDATE piece too long`)
      out.push(upd)
    }
  }
  return out
}

/** `rowid = N`, or the primary-key equality for WITHOUT ROWID tables. */
const whereKey = (t: CopiedTable, row: Row): string =>
  t.withoutRowid
    ? t.pk.map((c) => `${qid(c)} = ${row[t.columns.indexOf(c)]}`).join(" AND ")
    : `rowid = ${row[0]}`

/** `PRAGMA defer_foreign_keys = on;` then DELETE FROM each table (children first). */
export const resetSql = (tables: readonly string[]): string =>
  HEADER + tables.map((t) => `DELETE FROM ${qid(t)};\n`).join("")

/** DELETE covering the key range one forward file inserted (fires the FTS delete triggers). */
const undoSql = (t: CopiedTable, first: Row, last: Row): string => {
  if (!t.withoutRowid)
    return `${HEADER}DELETE FROM ${qid(t.name)} WHERE rowid BETWEEN ${first[0]} AND ${last[0]};\n`
  const key = (r: Row): string => t.pk.map((c) => r[t.columns.indexOf(c)]).join(", ")
  const cols = t.pk.map(qid).join(", ")
  return `${HEADER}DELETE FROM ${qid(t.name)} WHERE (${cols}) BETWEEN (${key(first)}) AND (${key(last)});\n`
}

export interface GenResult {
  readonly files: readonly string[]
  readonly rows: number
  /** Rows that needed UPDATE pieces. */
  readonly splitRows: number
  readonly maxStatementBytes: number
  readonly undoFiles: readonly string[]
}

/** Writes the forward files, manifest.txt and recovery files. `outDir` must be empty or new. */
export const generate = (
  db: Database,
  outDir: string,
  opts: { readonly undo: boolean; readonly maxFileBytes?: number },
  log: Log,
): GenResult => {
  const maxFileBytes = opts.maxFileBytes ?? MAX_FILE_BYTES
  const out = resolve(outDir)
  if (existsSync(out) && readdirSync(out).length > 0) throw new GenError(`${out} is not empty`)
  const recovery = join(dirname(out), "recovery")
  mkdirSync(out, { recursive: true })
  mkdirSync(recovery, { recursive: true })

  const tables = copiedTables(db)
  const files: string[] = []
  const undoFiles: string[] = []
  let rows = 0
  let splitRows = 0
  let maxStatementBytes = 0

  for (const [ti, t] of tables.entries()) {
    assertLiteralSafe(db, t)
    let part = 0
    let buf: string[] = []
    let bytes = 0
    let first: Row | null = null
    let last: Row | null = null
    let tableRows = 0
    const flush = (): void => {
      if (first === null || last === null) return
      part++
      const file = `${String(ti + 1).padStart(3, "0")}-${t.name}-${String(part).padStart(3, "0")}.sql`
      writeFileSync(join(out, file), HEADER + buf.join(""))
      files.push(file)
      if (opts.undo) {
        const undo = file.replace(/\.sql$/, ".undo.sql")
        writeFileSync(join(recovery, undo), undoSql(t, first, last))
        undoFiles.push(undo)
      }
      buf = []
      bytes = 0
      first = null
    }
    for (const rec of db.query(quotedSelect(t)).iterate() as IterableIterator<
      Record<string, string>
    >) {
      const row: Row = Object.values(rec)
      const stmts = rowStatements(t, row)
      if (stmts.length > 1) splitRows++
      for (const s of stmts) maxStatementBytes = Math.max(maxStatementBytes, utf8Bytes(s))
      const group = `${stmts.join("\n")}\n`
      const n = utf8Bytes(group)
      if (first !== null && utf8Bytes(HEADER) + bytes + n > maxFileBytes) flush()
      buf.push(group)
      bytes += n
      first ??= row
      last = row
      tableRows++
    }
    flush()
    rows += tableRows
    log(`d1-gen: ${t.name}: ${tableRows} row(s), ${part} file(s)`)
  }

  writeFileSync(join(out, "manifest.txt"), files.map((f) => `${f}\n`).join(""))
  writeFileSync(join(recovery, "reset-copied.sql"), resetSql(tables.map((t) => t.name).reverse()))
  return { files, rows, splitRows, maxStatementBytes, undoFiles }
}

/** The D1GenRun entry; `undo` is the --undo flag. */
export const run = (async ({
  sqlite,
  outDir,
  log,
  undo = false,
}: Parameters<D1GenRun>[0] & { readonly undo?: boolean }): Promise<OpOutcome> => {
  try {
    if (!existsSync(sqlite)) return { ok: false, summary: `${sqlite} does not exist` }
    if (!walEmpty(sqlite)) return { ok: false, summary: `${sqlite}-wal is not empty` }
    const db = openImmutable(sqlite)
    try {
      const r = generate(db, outDir, { undo }, log)
      return {
        ok: true,
        summary: `${r.files.length} file(s), ${r.rows} row(s), ${r.splitRows} split row(s), largest statement ${r.maxStatementBytes} bytes${undo ? `, ${r.undoFiles.length} undo file(s)` : ""}`,
      }
    } finally {
      db.close()
    }
  } catch (e) {
    if (e instanceof GenError) return { ok: false, summary: e.message }
    throw e
  }
}) satisfies D1GenRun

if (import.meta.main) {
  const argv = process.argv.slice(2)
  const undo = argv.includes("--undo")
  const [sqlite, outDir, ...extra] = argv.filter((a) => a !== "--undo")
  if (!(sqlite && outDir) || extra.length > 0) {
    console.log("usage: bun run scripts/v2/d1-gen.ts <d1.sqlite> <outDir> [--undo]")
    process.exit(2)
  }
  const r = await run({ sqlite, outDir, log: (l) => console.log(l), undo })
  console.log(`d1-gen: ${r.ok ? "ok" : "FAILED"}: ${r.summary}`)
  process.exit(r.ok ? 0 : 1)
}
