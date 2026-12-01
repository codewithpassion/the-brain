// d1-gen.ts, check-d1.ts and check.ts against small SQLite fixtures built from the real
// packages/db migrations. Generated SQL is executed into a fresh migrated database to prove the
// round trip, FTS triggers included. Nothing here touches Cloudflare.

import { Database } from "bun:sqlite"
import { describe, expect, test } from "bun:test"
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { backupD1 } from "../backup/d1-backup"
import { run as checkRun } from "./check"
import {
  pickReadback,
  postloadD1,
  precopyAssert,
  SOURCE_FILE,
  STUCK_FILE,
  tableDigest,
} from "./check-d1"
import {
  copiedTables,
  GenError,
  generate,
  run as genRun,
  HEADER,
  MAX_PIECE_BYTES,
  MAX_STATEMENT_BYTES,
  openImmutable,
  splitLiterals,
  utf8Bytes,
} from "./d1-gen"
import { type Call, fakeRest, type Reply } from "./fake-rest"
import { ACCOUNT_ID, type EnvName } from "./resources"
import { policiesFor } from "./run"
import { IDS, SETS } from "./test-fixtures"
import type { CheckName } from "./types"

const MIGRATIONS = join(import.meta.dir, "..", "..", "packages", "db", "drizzle")
const quiet = (): void => {}
const tmp = (): string => mkdtempSync(join(tmpdir(), "d1-gen-"))

const templates = new Map<number, string>()

/**
 * A database built from packages/db migrations; `upTo` keeps only migrations below that number.
 * Each variant is built once per run and copied, because applying the migrations takes seconds.
 */
const migrated = (path: string, upTo = Number.POSITIVE_INFINITY): Database => {
  let template = templates.get(upTo)
  if (template === undefined) {
    template = join(tmp(), "template.sqlite")
    const db = new Database(template, { create: true })
    db.run("PRAGMA synchronous = OFF")
    const files = readdirSync(MIGRATIONS)
      .filter((f) => f.endsWith(".sql") && Number.parseInt(f, 10) < upTo)
      .sort()
    db.transaction(() => {
      for (const f of files)
        for (const stmt of readFileSync(join(MIGRATIONS, f), "utf8").split(
          "--> statement-breakpoint",
        ))
          if (stmt.trim()) db.run(stmt)
    })()
    db.close()
    templates.set(upTo, template)
  }
  copyFileSync(template, path)
  const db = new Database(path)
  db.run("PRAGMA synchronous = OFF")
  return db
}

/** Adds the four 0015 columns to `documents` unless the migrations already did. */
const add0015 = (db: Database): void => {
  const have = new Set(
    (db.query("SELECT name FROM pragma_table_info('documents')").all() as { name: string }[]).map(
      (c) => c.name,
    ),
  )
  const cols: Record<string, string> = {
    ingest_workflow_id: "text",
    ingest_payload: "text",
    ingest_attempts: "integer NOT NULL DEFAULT 0",
    ingest_error: "text",
  }
  for (const [c, def] of Object.entries(cols))
    if (!have.has(c)) db.run(`ALTER TABLE documents ADD COLUMN ${c} ${def}`)
}

// A 4-byte emoji lands on the 80,000-byte piece boundary; quotes and 2- and 3-byte characters
// are spread through the rest.
const BIG_DESCRIPTION = `${"a".repeat(MAX_PIECE_BYTES - 3)}😀 it's ${"héllo wörld 日本語 'quoted' 😀 ".repeat(6000)}storage end`
const BIG_ALIASES = JSON.stringify(Array.from({ length: 4000 }, (_, i) => `alias ${i} — ‘x’ 🙂`))
const BIG_CHUNK = `session ${"Zürich 東京 can't stop 🚀 ".repeat(5000)}`

/** The legacy export: migrations before 0015, a few rows in every interesting table. */
const writeSource = (path: string, extra?: (db: Database) => void): void => {
  const db = migrated(path, 15)
  db.run("CREATE TABLE d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT)")
  db.run("INSERT INTO d1_migrations (name) VALUES ('0000_init.sql')")
  db.run("CREATE TABLE _cf_KV (key TEXT PRIMARY KEY, value BLOB) WITHOUT ROWID")
  db.run("INSERT INTO orgs (id, name, slug) VALUES ('o1', 'Org', 'org')")
  const doc = db.prepare(
    "INSERT INTO documents (id, tenant_id, user_id, slug, fingerprint, title, status, deleted_at, updated_at) VALUES (?, 't1', 'u1', ?, 'f', ?, ?, ?, ?)",
  )
  doc.run("d1", "s1", "pending live", "pending", null, "2026-11-01T00:00:00Z")
  doc.run(
    "d2",
    "s2",
    "processing deleted",
    "processing",
    "2026-11-02T00:00:00Z",
    "2026-11-02T00:00:00Z",
  )
  doc.run("d3", "s3", "O'Brien's notes", "indexed", null, "2026-11-03T00:00:00Z")
  doc.run("d4", "s4", "no timestamp", "pending", null, null)
  const chunk = db.prepare(
    "INSERT INTO chunks (id, tenant_id, document_id, chunk_index, content, embedding_model, embedding_dims, updated_at) VALUES (?, 't1', 'd3', ?, ?, 'm', 1024, 'now')",
  )
  chunk.run("c1", 0, "a session about the product platform")
  chunk.run("c2", 1, "feature request: a message about strategy and language")
  chunk.run("c3", 2, BIG_CHUNK)
  for (let i = 0; i < 40; i++) chunk.run(`cx${i}`, 10 + i, `filler chunk ${i} content models`)
  db.run("DELETE FROM chunks WHERE id = 'cx5'") // a rowid gap
  db.prepare(
    "INSERT INTO entities (id, tenant_id, kind, canonical_name, aliases, description, created_at, updated_at) VALUES (?, 't1', 'person', ?, ?, ?, 'now', 'now')",
  ).run("e1", "Big Entity", BIG_ALIASES, BIG_DESCRIPTION)
  db.prepare(
    "INSERT INTO entities (id, tenant_id, kind, canonical_name, description, created_at, updated_at) VALUES ('e2', 't1', 'service', 'Small', 'an example service for users', 'now', 'now')",
  ).run()
  const mention = db.prepare(
    "INSERT INTO entity_mentions (id, tenant_id, entity_id, source_kind, source_id, created_at) VALUES (?, 't1', ?, ?, ?, 'now')",
  )
  mention.run("m1", "e1", "chunk", "c1")
  mention.run("m2", "e2", "chunk", "gone") // an orphan the export already has
  db.run("INSERT INTO pages (id, tenant_id, slug) VALUES ('p1', 't1', 'p')")
  const rev = db.prepare(
    "INSERT INTO page_revisions (id, tenant_id, page_id, version, slug, type, compiled_truth, visibility) VALUES (?, 't1', 'p1', ?, 'p', 'note', 'x', 'world')",
  )
  rev.run(5, 1)
  rev.run(7, 2)
  db.run(
    "INSERT INTO token_spend (id, tenant_id, window, model, neurons, budget_neurons, input_tokens) VALUES ('ts1', 't1', '2026-11', 'm', 0.1 + 0.2, 1.0, 9007199254740993)",
  )
  db.run(
    "INSERT INTO dream_runs (id, tenant_id, kind, status) VALUES ('dr1', 't1', 'digest', 'queued')",
  )
  db.run(
    "INSERT INTO dream_runs (id, tenant_id, kind, status) VALUES ('dr2', 't1', 'digest', 'success')",
  )
  extra?.(db)
  db.close()
}

/** Executes the manifest's files, in order, one file per transaction (as d1 execute would). */
const load = (db: Database, sqlDir: string): void => {
  for (const f of readFileSync(join(sqlDir, "manifest.txt"), "utf8").split("\n").filter(Boolean))
    db.transaction(() => db.run(readFileSync(join(sqlDir, f), "utf8")))()
}

const ftsIntegrity = (db: Database): void => {
  for (const f of ["chunks_fts", "entity_fts", "facts_fts"])
    db.run(`INSERT INTO ${f}(${f}) VALUES ('integrity-check')`)
}

interface Fixture {
  readonly dir: string
  readonly source: string
  readonly sqlDir: string
  readonly target: string
}

/** Export dir with the source, generated SQL, and a migrated (0015) target loaded from it. */
const fixture = (
  opts: { undo?: boolean; maxFileBytes?: number; extra?: (db: Database) => void } = {},
): Fixture => {
  const dir = tmp()
  const source = join(dir, SOURCE_FILE)
  writeSource(source, opts.extra)
  const sqlDir = join(dir, "sql")
  const db = openImmutable(source)
  generate(
    db,
    sqlDir,
    { undo: opts.undo ?? false, ...(opts.maxFileBytes ? { maxFileBytes: opts.maxFileBytes } : {}) },
    quiet,
  )
  db.close()
  const target = join(dir, "target.sqlite")
  const t = migrated(target)
  add0015(t)
  t.run("CREATE TABLE d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT)")
  t.run("INSERT INTO d1_migrations (name) VALUES ('0000_init.sql'), ('0015_ingest_recovery.sql')")
  load(t, sqlDir)
  t.close()
  return { dir, source, sqlDir, target }
}

const digests = (path: string, tablesFrom: string): Record<string, string> => {
  const src = openImmutable(tablesFrom)
  const db = openImmutable(path)
  const out = Object.fromEntries(
    copiedTables(src).map((t) => [
      t.name,
      `${tableDigest(db, t).count}:${tableDigest(db, t).sha256}`,
    ]),
  )
  src.close()
  db.close()
  return out
}

describe("d1-gen", () => {
  test("splitLiterals cuts on code points, keeps every piece within the limit and reassembles", () => {
    const s = `${"a".repeat(MAX_PIECE_BYTES - 3)}😀b'c${"é日😀".repeat(30000)}`
    const pieces = splitLiterals(s)
    expect(pieces.length).toBeGreaterThan(2)
    // The emoji would straddle the first boundary, so the first piece ends right before it.
    expect(pieces[0]).toBe(`'${"a".repeat(MAX_PIECE_BYTES - 3)}'`)
    for (const p of pieces) {
      expect(utf8Bytes(p)).toBeLessThanOrEqual(MAX_PIECE_BYTES)
      expect(new TextDecoder().decode(new TextEncoder().encode(p))).toBe(p) // no lone surrogate
    }
    expect(pieces.map((p) => p.slice(1, -1).replaceAll("''", "'")).join("")).toBe(s)
  })

  test("round trip: executing the generated SQL into a migrated D1 reproduces every table", () => {
    const f = fixture()
    expect(digests(f.target, f.source)).toEqual(digests(f.source, f.source))
    const db = new Database(f.target)
    const e1 = db.query("SELECT description, aliases FROM entities WHERE id = 'e1'").get() as {
      description: string
      aliases: string
    }
    expect(Buffer.from(e1.description, "utf8").equals(Buffer.from(BIG_DESCRIPTION, "utf8"))).toBe(
      true,
    )
    expect(e1.aliases).toBe(BIG_ALIASES)
    const spend = db
      .query(
        "SELECT typeof(neurons) t, neurons n, quote(input_tokens) i, typeof(budget_neurons) b FROM token_spend",
      )
      .get()
    expect(spend).toEqual({ t: "real", n: 0.1 + 0.2, i: "9007199254740993", b: "real" })
    // FTS triggers fired for inserts and every UPDATE piece; the index matches the content.
    ftsIntegrity(db)
    expect(
      db.query("SELECT rowid FROM entity_fts WHERE entity_fts MATCH '\"storage\"'").all(),
    ).toHaveLength(1)
    expect((db.query("SELECT count(*) n FROM chunks_fts_docsize").get() as { n: number }).n).toBe(
      42,
    )
    expect(
      db.query("SELECT max(seq) s FROM sqlite_sequence WHERE name = 'page_revisions'").get(),
    ).toEqual({ s: 7 })
    db.close()
  })

  test("oversized rows become an INSERT with '' plus UPDATE pieces, every statement within limits", () => {
    const f = fixture()
    const files = readFileSync(join(f.sqlDir, "manifest.txt"), "utf8").split("\n").filter(Boolean)
    const all = files.flatMap((file) =>
      readFileSync(join(f.sqlDir, file), "utf8").split("\n").filter(Boolean),
    )
    for (const s of all) expect(utf8Bytes(s)).toBeLessThanOrEqual(MAX_STATEMENT_BYTES)
    const updates = all.filter((s) => s.startsWith("UPDATE"))
    expect(
      updates.filter((s) => s.startsWith("UPDATE `entities` SET `description`")).length,
    ).toBeGreaterThan(2)
    expect(updates.some((s) => s.startsWith("UPDATE `entities` SET `aliases`"))).toBe(true)
    expect(updates.some((s) => s.startsWith("UPDATE `chunks` SET `content`"))).toBe(true)
    for (const u of updates) expect(u).toMatch(/ WHERE rowid = \d+;$/)
    const insertE1 = all.find(
      (s) => s.startsWith("INSERT INTO `entities`") && s.includes("'Big Entity'"),
    )
    expect(insertE1).toContain("'', ''")
  })

  test("manifest lists files in load order, parents first; skipped tables never appear", () => {
    const f = fixture()
    const manifest = readFileSync(join(f.sqlDir, "manifest.txt"), "utf8")
      .split("\n")
      .filter(Boolean)
    expect(manifest).toEqual(
      readdirSync(f.sqlDir)
        .filter((x) => x.endsWith(".sql"))
        .sort(),
    )
    for (const file of manifest) {
      expect(readFileSync(join(f.sqlDir, file), "utf8").startsWith(HEADER)).toBe(true)
      expect(file).not.toMatch(/d1_migrations|sqlite_sequence|_cf_|_fts|reset|undo/)
    }
    const db = openImmutable(f.source)
    const order = copiedTables(db).map((t) => t.name)
    expect(order).not.toContain("d1_migrations")
    expect(order).not.toContain("_cf_KV")
    expect(order.filter((n) => n.includes("_fts"))).toEqual([])
    // Every FK parent comes before its child (sessions before session_turns, ruling 18).
    for (const child of order) {
      const fks = db.query('SELECT "table" AS t FROM pragma_foreign_key_list(?)').all(child) as {
        t: string
      }[]
      for (const { t } of fks)
        if (t !== child) expect(order.indexOf(t)).toBeLessThan(order.indexOf(child))
    }
    db.close()

    const dir = tmp()
    const p = join(dir, "x.sqlite")
    const x = new Database(p, { create: true })
    x.run("CREATE TABLE child (id INTEGER PRIMARY KEY, parent_id TEXT REFERENCES parent(id))")
    x.run("CREATE TABLE parent (id TEXT PRIMARY KEY)")
    x.close()
    const y = openImmutable(p)
    expect(copiedTables(y).map((t) => t.name)).toEqual(["parent", "child"])
    y.close()
  })

  test("files split at the size limit; --undo writes recovery/<file>.undo.sql deleting each range", () => {
    const f = fixture({ undo: true, maxFileBytes: 100_000 })
    const manifest = readFileSync(join(f.sqlDir, "manifest.txt"), "utf8")
      .split("\n")
      .filter(Boolean)
    const chunkFiles = manifest.filter((m) => m.includes("-chunks-"))
    expect(chunkFiles.length).toBeGreaterThan(1)
    const recovery = join(f.dir, "recovery")
    expect(readdirSync(recovery).sort()).toEqual(
      [...manifest.map((m) => m.replace(/\.sql$/, ".undo.sql")), "reset-copied.sql"].sort(),
    )
    const second = chunkFiles[1] ?? ""
    const undo = readFileSync(join(recovery, second.replace(/\.sql$/, ".undo.sql")), "utf8")
    expect(undo).toMatch(
      /^PRAGMA defer_foreign_keys = on;\nDELETE FROM `chunks` WHERE rowid BETWEEN \d+ AND \d+;\n$/,
    )

    // Undo removes exactly the rows that file inserted, and the FTS index follows.
    const inserted =
      readFileSync(join(f.sqlDir, second), "utf8").match(/^INSERT INTO `chunks`/gm)?.length ?? 0
    const db = new Database(f.target)
    const before = (db.query("SELECT count(*) n FROM chunks").get() as { n: number }).n
    db.run(undo)
    expect((db.query("SELECT count(*) n FROM chunks").get() as { n: number }).n).toBe(
      before - inserted,
    )
    ftsIntegrity(db)
    // reset-copied.sql empties every copied table and leaves d1_migrations alone.
    db.run(readFileSync(join(recovery, "reset-copied.sql"), "utf8"))
    expect((db.query("SELECT count(*) n FROM entities").get() as { n: number }).n).toBe(0)
    expect((db.query("SELECT count(*) n FROM d1_migrations").get() as { n: number }).n).toBe(2)
    ftsIntegrity(db)
    db.close()
  })

  test("without --undo no undo files are written", () => {
    const f = fixture()
    expect(readdirSync(join(f.dir, "recovery"))).toEqual(["reset-copied.sql"])
  })

  test("stops on a BLOB, on an oversized non-TEXT row, on a non-empty WAL and on a non-empty outDir", async () => {
    const dir = tmp()
    const blob = join(dir, "blob.sqlite")
    const b = new Database(blob, { create: true })
    b.run("CREATE TABLE t (id TEXT PRIMARY KEY, v BLOB)")
    b.prepare("INSERT INTO t VALUES ('a', ?)").run(new Uint8Array([1, 2]))
    b.close()
    expect(await genRun({ sqlite: blob, outDir: join(dir, "o1"), log: quiet })).toEqual({
      ok: false,
      summary: "t: 1 row(s) hold a BLOB or a NUL character",
    })

    const key = join(dir, "key.sqlite")
    const k = new Database(key, { create: true })
    k.run("CREATE TABLE t (id TEXT PRIMARY KEY, v TEXT)")
    k.prepare("INSERT INTO t VALUES (?, 'x')").run("k".repeat(100_000))
    k.close()
    const out = await genRun({ sqlite: key, outDir: join(dir, "o2"), log: quiet })
    expect(out.ok).toBe(false)
    expect(out.summary).toContain("without its TEXT values")

    writeFileSync(`${key}-wal`, "junk")
    expect((await genRun({ sqlite: key, outDir: join(dir, "o3"), log: quiet })).summary).toContain(
      "-wal is not empty",
    )

    const f = fixture()
    const again = openImmutable(f.source)
    expect(() => generate(again, f.sqlDir, { undo: false }, quiet)).toThrow(GenError)
    again.close()
  })
})

/** A CfRest whose D1 /query runs on `d1Path` after the real policy check for `name`. */
const restFor = (name: CheckName, d1Path: string, env: EnvName = "spike") => {
  const d1 = new Database(d1Path, { readonly: true })
  return fakeRest(policiesFor(SETS[env]).check(name), env, (c: Call): Reply => {
    expect(c.path).toBe(
      `/accounts/a12823016aa16d0a8dd2678b258bd751/d1/database/${IDS[env].d1}/query`,
    )
    const parsed = JSON.parse(String(c.body)) as { sql: string; params?: (string | number)[] }
    try {
      const results = d1.query(parsed.sql).all(...(parsed.params ?? []))
      return { status: 200, body: { success: true, result: [{ results, success: true }] } }
    } catch (e) {
      return { status: 400, body: { success: false, errors: [{ message: String(e) }] } }
    }
  })
}

/** An empty migrated target (with 0015) the way D1 brain-v2 looks before the load. */
const emptyTarget = (path: string): void => {
  const t = migrated(path)
  add0015(t)
  t.run("CREATE TABLE d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT)")
  t.run("INSERT INTO d1_migrations (name) VALUES ('0000_init.sql')")
  t.close()
}

const writeManifest = (dir: string, objects: readonly Record<string, unknown>[]): void => {
  mkdirSync(join(dir, "r2"), { recursive: true })
  writeFileSync(
    join(dir, "r2", "manifest.json"),
    JSON.stringify({ bucket: "x", count: objects.length, failures: [], objects }),
  )
}

const precopyDir = (extra?: (db: Database) => void): { dir: string; target: string } => {
  const dir = tmp()
  writeSource(join(dir, SOURCE_FILE), extra)
  writeManifest(dir, [
    { key: "t1/a", etag: "abc", size: 1, http_metadata: {}, custom_metadata: {} },
  ])
  const target = join(dir, "target.sqlite")
  emptyTarget(target)
  return { dir, target }
}

describe("check precopy-assert", () => {
  test("passes on an empty target and reports the stuck-work candidates", async () => {
    const { dir, target } = precopyDir()
    const lines: string[] = []
    const out = await precopyAssert({
      name: "precopy-assert",
      set: SETS.spike,
      rest: restFor("precopy-assert", target).rest,
      dir,
      log: (l) => lines.push(l),
    })
    expect(out).toEqual({
      ok: true,
      summary: `export in ${dir} is ready to copy into brain-v2-spike`,
    })
    const stuck = JSON.parse(readFileSync(join(dir, STUCK_FILE), "utf8")) as Record<
      string,
      { id: string }[]
    >
    expect(stuck.liveRoots?.map((r) => r.id)).toEqual(["d1", "d4"])
    expect(stuck.softDeleted?.map((r) => r.id)).toEqual(["d2"])
    expect(stuck.noTimestamp?.map((r) => r.id)).toEqual(["d4"])
    expect(stuck.dreamQueuedOrRunning?.map((r) => r.id)).toEqual(["dr1"])
    expect(lines).toContain("precopy-assert: liveRoots: 2")
  })

  test("a target with rows fails and gets recovery/reset.sql, which empties it without touching d1_migrations", async () => {
    const { dir, target } = precopyDir()
    const t = new Database(target)
    t.run("INSERT INTO orgs (id, name, slug) VALUES ('auto', 'Auto', 'auto')")
    t.run("INSERT INTO pages (id, tenant_id, slug) VALUES ('auto', 't', 'auto')")
    t.close()
    const args = { name: "precopy-assert" as const, set: SETS.spike, dir, log: quiet }
    const out = await precopyAssert({ ...args, rest: restFor("precopy-assert", target).rest })
    expect(out.ok).toBe(false)
    expect(out.summary).toContain("has rows in")
    const reset = readFileSync(join(dir, "recovery", "reset.sql"), "utf8")
    expect(reset.startsWith(HEADER)).toBe(true)
    expect(reset).toContain("DELETE FROM `orgs`;")
    expect(reset).not.toMatch(/d1_migrations|sqlite_sequence|_fts/)
    const t2 = new Database(target)
    t2.run(reset)
    expect((t2.query("SELECT count(*) n FROM d1_migrations").get() as { n: number }).n).toBe(1)
    t2.close()
    expect(
      (await precopyAssert({ ...args, rest: restFor("precopy-assert", target).rest })).ok,
    ).toBe(true)
  })

  test("fails on a column the target lacks, a BLOB, a non-empty must-be-empty table and a busy WAL", async () => {
    const { dir, target } = precopyDir((db) => {
      db.run("ALTER TABLE documents ADD COLUMN extra_col text")
      db.prepare("UPDATE documents SET metadata = ? WHERE id = 'd3'").run(new Uint8Array([0]))
      db.run("INSERT INTO facts (tenant_id, fact, source) VALUES ('t1', 'a fact', 's')")
    })
    writeFileSync(join(dir, `${SOURCE_FILE}-wal`), "junk")
    const lines: string[] = []
    const out = await precopyAssert({
      name: "precopy-assert",
      set: SETS.spike,
      rest: restFor("precopy-assert", target).rest,
      dir,
      log: (l) => lines.push(l),
    })
    expect(out.ok).toBe(false)
    const fails = lines.filter((l) => l.startsWith("precopy-assert: FAIL"))
    expect(fails.some((l) => l.includes("-wal is not empty"))).toBe(true)
    expect(fails.some((l) => l.includes("facts is not empty"))).toBe(true)
    expect(fails.some((l) => l.includes("documents: 1 row(s) hold a BLOB"))).toBe(true)
    expect(
      fails.some(
        (l) => l.includes("lacks documents or one of its columns") && l.includes("extra_col"),
      ),
    ).toBe(true)
  })

  test("fails on R2 objects with custom metadata or a multipart etag", async () => {
    const { dir, target } = precopyDir()
    writeManifest(dir, [
      { key: "a", etag: "abc", custom_metadata: { x: "1" } },
      { key: "b", etag: "abc-2", custom_metadata: {} },
    ])
    const lines: string[] = []
    const out = await precopyAssert({
      name: "precopy-assert",
      set: SETS.spike,
      rest: restFor("precopy-assert", target).rest,
      dir,
      log: (l) => lines.push(l),
    })
    expect(out.ok).toBe(false)
    expect(lines).toContain("precopy-assert: FAIL r2 object a has custom metadata")
    expect(lines).toContain("precopy-assert: FAIL r2 object b has a multipart or missing etag")
  })
})

/** A postload dir: the fixture's target doubles as D1 and as the read-back named for `env`. */
const postloadDir = (mutate?: (db: Database) => void, env: EnvName = "spike") => {
  const f = fixture()
  if (mutate) {
    const db = new Database(f.target)
    mutate(db)
    db.close()
  }
  const readback = join(f.dir, "brain-v2-readback-2.sqlite")
  copyFileSync(f.target, readback)
  writeFileSync(
    `${readback}.counts.json`,
    JSON.stringify({ databaseId: IDS[env].d1, takenAt: "2026-12-01T02:00:00.000Z" }),
  )
  // An older read-back and one of another database are ignored.
  writeFileSync(join(f.dir, "old.sqlite"), "")
  writeFileSync(
    join(f.dir, "old.sqlite.counts.json"),
    JSON.stringify({ databaseId: IDS[env].d1, takenAt: "2026-12-01T01:00:00.000Z" }),
  )
  writeFileSync(join(f.dir, "other.sqlite"), "")
  writeFileSync(
    join(f.dir, "other.sqlite.counts.json"),
    JSON.stringify({ databaseId: "x", takenAt: "2027-01-01T00:00:00.000Z" }),
  )
  return { ...f, readback }
}

const postload = async (dir: string, d1: string, env: EnvName = "spike") => {
  const lines: string[] = []
  const r = restFor("postload-d1", d1, env)
  const out = await postloadD1({
    name: "postload-d1",
    set: SETS[env],
    rest: r.rest,
    dir,
    log: (l) => lines.push(l),
  })
  return {
    out,
    lines,
    fails: lines.filter((l) => l.startsWith("postload-d1: FAIL")),
    calls: r.calls,
  }
}

describe("check postload-d1", () => {
  test("passes when the read-back matches: hashes, 0015 defaults, sequences, FTS on D1, orphans", async () => {
    const p = postloadDir()
    expect(pickReadback(p.dir, IDS.spike.d1)).toBe(p.readback)
    const r = await postload(p.dir, p.target)
    expect(r.fails).toEqual([])
    expect(r.out).toEqual({ ok: true, summary: "brain-v2-spike matches the export" })
    // 3 docsize counts plus ten MATCH queries per FTS table, all on the env's own D1.
    expect(r.calls).toHaveLength(33)
    expect(
      r.lines.some((l) => /entity_fts: docsize 2, 10 MATCH queries, [1-9]\d* hit/.test(l)),
    ).toBe(true)
    expect(
      r.lines.some((l) => /chunks_fts: docsize 42, 10 MATCH queries, [1-9]\d* hit/.test(l)),
    ).toBe(true)
  })

  test("the same through check.ts on prod", async () => {
    const p = postloadDir(undefined, "prod")
    const r = restFor("postload-d1", p.target, "prod")
    const out = await checkRun({
      name: "postload-d1",
      set: SETS.prod,
      rest: r.rest,
      dir: p.dir,
      log: quiet,
    })
    expect(out).toEqual({ ok: true, summary: "brain-v2 matches the export" })
  })

  test("detects a changed value", async () => {
    const p = postloadDir((db) =>
      db.run("UPDATE chunks SET content = content || '!' WHERE id = 'c3'"),
    )
    const r = await postload(p.dir, p.target)
    expect(r.out.ok).toBe(false)
    expect(r.fails).toContain("postload-d1: FAIL chunks: SHA-256 differs")
  })

  test("an integer written into a REAL column reads back as REAL: no false alarm", async () => {
    const p = postloadDir((db) =>
      db.run("UPDATE token_spend SET budget_neurons = CAST(1 AS INTEGER)"),
    )
    // budget_neurons has REAL affinity, so SQLite stores 1.0 again: no false alarm.
    expect((await postload(p.dir, p.target)).out.ok).toBe(true)
  })

  test("detects non-default 0015 values, a bad sequence, FTS drift and new orphans", async () => {
    const p = postloadDir((db) => {
      db.run("UPDATE documents SET ingest_attempts = 2 WHERE id = 'd1'")
      db.run("UPDATE sqlite_sequence SET seq = 99 WHERE name = 'page_revisions'")
      db.run(
        "INSERT INTO chunks_fts(chunks_fts, rowid, heading_path, content) SELECT 'delete', rowid, heading_path, content FROM chunks WHERE id = 'c1'",
      )
      db.run("DELETE FROM pages WHERE id = 'p1'")
    })
    const r = await postload(p.dir, p.target)
    expect(r.out.ok).toBe(false)
    expect(r.fails).toContain(
      "postload-d1: FAIL documents.ingest_attempts: 1 row(s) differ from the default 0",
    )
    expect(r.fails).toContain("postload-d1: FAIL sqlite_sequence page_revisions = 99, max(id) = 7")
    expect(r.fails).toContain("postload-d1: FAIL chunks_fts_docsize on brain-v2-spike: 41, base 42")
    expect(r.fails).toContain(
      'postload-d1: FAIL chunks_fts MATCH "product": 0 rowid(s) on brain-v2-spike, 1 in the export',
    )
    expect(r.fails).toContain("postload-d1: FAIL page_revisions: 2 new orphan(s), e.g. 5, 7")
    // The export's own orphan (m2) is not reported.
    expect(r.fails.some((l) => l.includes("entity_mentions"))).toBe(false)
  })

  test("passes on a read-back taken by backupD1 through the readback policy (JSON round trip)", async () => {
    // JSON cannot carry 9007199254740993, so this export keeps to safe integers.
    const f = fixture({ extra: (db) => db.run("UPDATE token_spend SET input_tokens = 5") })
    const d1 = new Database(f.target, { readonly: true })
    const r = fakeRest(policiesFor(SETS.spike).readback, "spike", (c: Call): Reply => {
      const parsed = JSON.parse(String(c.body)) as { sql: string; params?: (string | number)[] }
      const results = d1.query(parsed.sql).all(...(parsed.params ?? []))
      return { status: 200, body: { success: true, result: [{ results, success: true }] } }
    })
    const out = join(f.dir, "brain-v2-spike-readback-1.sqlite")
    expect(await backupD1(r.rest, ACCOUNT_ID, IDS.spike.d1, out, quiet)).toBe(true)
    expect(pickReadback(f.dir, IDS.spike.d1)).toBe(out)
    const p = await postload(f.dir, f.target)
    expect(p.fails).toEqual([])
    expect(p.out.ok).toBe(true)
  })

  test("fails without a read-back of the env's D1", async () => {
    const f = fixture()
    const r = await postload(f.dir, f.target)
    expect(r.out).toEqual({
      ok: false,
      summary: `no read-back of brain-v2-spike (${IDS.spike.d1}) in ${f.dir}`,
    })
  })

  test("a read-back before 0015 is accepted and logged", async () => {
    const p = postloadDir((db) => {
      for (const c of ["ingest_workflow_id", "ingest_payload", "ingest_attempts", "ingest_error"])
        db.run(`ALTER TABLE documents DROP COLUMN ${c}`)
    })
    const r = await postload(p.dir, p.target)
    expect(r.out.ok).toBe(true)
    expect(r.lines).toContain("postload-d1: 0015 columns absent (migration not applied)")
  })
})

describe("check.ts", () => {
  test("dispatches precopy-assert with the precopy policy", async () => {
    const { dir, target } = precopyDir()
    const r = restFor("precopy-assert", target)
    const out = await checkRun({
      name: "precopy-assert",
      set: SETS.spike,
      rest: r.rest,
      dir,
      log: quiet,
    })
    expect(out.ok).toBe(true)
    expect(r.calls.every((c) => c.method === "POST")).toBe(true)
  })
})
