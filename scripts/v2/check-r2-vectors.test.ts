import { Database } from "bun:sqlite"
import { describe, expect, test } from "bun:test"
import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { runPostloadR2, runPostloadVectors } from "./check-r2-vectors"
import {
  type Call,
  d1Reply,
  fakeRest,
  md5,
  ok,
  type Reply,
  SCHEMA,
  text,
  writeExportDb,
  writeExportR2,
} from "./fake-rest"
import { policiesFor } from "./run"
import { SETS } from "./test-fixtures"
import type { CheckName } from "./types"
import { REPORT_FILE } from "./vectors-copy"

const OBJECTS = [
  { key: "t1/documents/d1", bytes: text("one") },
  { key: "t1/documents/d2", bytes: text("two") },
  { key: "t1/audit/2026-07/x.ndjson", bytes: text("{}\n") },
]

/** Export: three objects; documents d1, d2 resolve, d-old was already an orphan. */
const setup = () => {
  const dir = mkdtempSync(join(tmpdir(), "check-r2-vectors-"))
  const docs = (db: Database) => {
    db.run("INSERT INTO documents VALUES ('d1', 't1', 'documents/d1', NULL)")
    db.run("INSERT INTO documents VALUES ('d2', 't1', 'documents/d2', NULL)")
    db.run("INSERT INTO documents VALUES ('d-old', 't1', 'documents/gone', '2026-01-01')")
    db.run("INSERT INTO chunks VALUES ('c1', 't1', '2026-01-01', NULL)")
    db.run("INSERT INTO chunks VALUES ('c2', 't1', '2026-01-02', NULL)")
    db.run("INSERT INTO chunks VALUES ('c3', 't1', NULL, NULL)")
  }
  writeExportDb(dir, docs)
  writeExportR2(join(dir, "r2"), OBJECTS)
  const d1 = new Database(":memory:")
  d1.exec(SCHEMA)
  docs(d1)
  const bucket = new Map(OBJECTS.map((o) => [o.key, { bytes: o.bytes, etag: md5(o.bytes) }]))
  return { dir, d1, bucket }
}

const handler =
  (d1: Database, bucket: Map<string, { bytes: Uint8Array; etag: string }>) =>
  (c: Call): Reply => {
    if (c.path.endsWith("/query")) return d1Reply(d1, c.body)
    if (c.method === "GET" && c.path.includes("/objects?"))
      return ok([...bucket].map(([key, o]) => ({ key, size: o.bytes.length, etag: o.etag })))
    const obj = /\/objects\/(.+)$/.exec(c.path)
    const o = obj ? bucket.get(decodeURIComponent(obj[1] ?? "")) : undefined
    return o ? { status: 200, bytes: o.bytes } : { status: 404, body: {} }
  }

const check = (name: CheckName, dir: string, handle: (c: Call) => Reply) =>
  (name === "postload-r2" ? runPostloadR2 : runPostloadVectors)({
    name,
    set: SETS.prod,
    rest: fakeRest(policiesFor(SETS.prod).check(name), "prod", handle).rest,
    dir,
    log: () => {},
  })

describe("postload-r2", () => {
  test("passes when keys, sizes and etags match and only old orphans remain", async () => {
    const { dir, d1, bucket } = setup()
    bucket.set(`t1/audit/2026-12/2026-12-02T00:00:00.000Z-migration-backfill.ndjson`, {
      bytes: text("{}"),
      etag: "e",
    })
    const out = await check("postload-r2", dir, handler(d1, bucket))
    expect(out).toMatchObject({ ok: true })
    expect(out.summary).toContain("1 orphan(s)")
  })

  test("fails on a missing key, a size or etag mismatch, an extra key and a new orphan", async () => {
    const { dir, d1, bucket } = setup()
    bucket.delete("t1/documents/d2")
    bucket.set("t1/documents/d1", { bytes: text("one!"), etag: "deadbeef" })
    bucket.set("t1/stray", { bytes: text("s"), etag: md5(text("s")) })
    const out = await check("postload-r2", dir, handler(d1, bucket))
    expect(out.ok).toBe(false)
    for (const s of [
      "missing t1/documents/d2",
      "t1/documents/d1: size",
      "etag deadbeef",
      "extra key t1/stray",
      "new orphan: documents.body_r2_key t1/documents/d2",
    ])
      expect(out.summary).toContain(s)
  })

  test("downloads and hashes an object whose new etag is multipart", async () => {
    const { dir, d1, bucket } = setup()
    bucket.set("t1/documents/d1", { bytes: text("one"), etag: "abc-2" })
    expect((await check("postload-r2", dir, handler(d1, bucket))).ok).toBe(true)
    bucket.set("t1/documents/d1", { bytes: text("uno"), etag: "abc-2" })
    const out = await check("postload-r2", dir, handler(d1, bucket))
    expect(out.summary).toContain("t1/documents/d1: content differs")
  })
})

const writeReport = (dir: string, gaps: string[], over: Record<string, unknown> = {}) => {
  const kind = (index: string, requested: number, notReturned: string[]) => ({
    index,
    requested,
    returned: requested - notReturned.length,
    upserted: requested - notReturned.length,
    readBack: requested - notReturned.length,
    notReturned,
    notReadBack: [],
    mutationReached: true,
  })
  const report = {
    target: { chunks: "brain-v2-chunks", entities: "brain-v2-entities" },
    batchSize: 20,
    kinds: {
      chunks: { ...kind("brain-v2-chunks", 2, gaps), ...over },
      entities: kind("brain-v2-entities", 0, []),
    },
    chunkGaps: { file: null, count: gaps.length },
  }
  writeFileSync(join(dir, REPORT_FILE), JSON.stringify(report))
}

describe("postload-vectors", () => {
  test("passes when exactly the gap chunks lost embedded_at", async () => {
    const { dir, d1, bucket } = setup()
    writeReport(dir, ["c2"])
    d1.run("UPDATE chunks SET embedded_at = NULL WHERE id = 'c2'")
    expect(await check("postload-vectors", dir, handler(d1, bucket))).toMatchObject({ ok: true })
  })

  test("fails when a gap chunk kept embedded_at or another chunk changed", async () => {
    const { dir, d1, bucket } = setup()
    writeReport(dir, ["c2"])
    d1.run("UPDATE chunks SET embedded_at = NULL WHERE id = 'c1'")
    const out = await check("postload-vectors", dir, handler(d1, bucket))
    expect(out.ok).toBe(false)
    expect(out.summary).toContain("gap chunk c2 still has embedded_at")
    expect(out.summary).toContain("chunk c1 embedded_at changed")
  })

  test("fails when the report's counts disagree", async () => {
    const { dir, d1, bucket } = setup()
    writeReport(dir, [], { readBack: 1 })
    const out = await check("postload-vectors", dir, handler(d1, bucket))
    expect(out.ok).toBe(false)
    expect(out.summary).toContain("read back 1")
  })
})
