import { describe, expect, test } from "bun:test"
import { mkdtempSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { auditCursors } from "./audit-cursors"
import {
  type Call,
  fakeRest,
  ok,
  type Reply,
  text,
  writeExportDb,
  writeExportR2,
} from "./fake-rest"
import { ACCOUNT_ID } from "./resources"
import { policiesFor } from "./run"
import { IDS, SETS } from "./test-fixtures"

const NOW = "2026-12-02T03:04:05.678Z"
const line = (id: string, tenant: string, at: number): string =>
  JSON.stringify({ id, tenantId: tenant, userId: "u", action: "a", targetId: null, at, diff: null })

/** t1: four D1 rows, two archived (ties on at=200); t2: archive only; t3: one D1 row, none archived. */
const setup = () => {
  const dir = mkdtempSync(join(tmpdir(), "audit-cursors-"))
  writeExportDb(dir, (db) => {
    const ins = "INSERT INTO memory_audit VALUES (?, ?, 'u', 'a', NULL, ?, NULL)"
    db.run(ins, ["b", "t1", 200])
    db.run(ins, ["a", "t1", 200])
    db.run(ins, ["z", "t1", 100])
    db.run(ins, ["y", "t1", 300])
    db.run(ins, ["q", "t3", 50])
  })
  writeExportR2(join(dir, "r2"), [
    {
      key: "t1/audit/2026-07/2026-07-01T00:00:00.000Z.ndjson",
      bytes: text(`${line("z", "t1", 100)}\n${line("a", "t1", 200)}\n`),
    },
    {
      key: "t2/audit/2026-08/2026-08-01T00:00:00.000Z.ndjson",
      bytes: text(`${line("late", "t2", 900)}\n`),
    },
    { key: "t1/documents/d", bytes: text("body") },
  ])
  return dir
}

/** A fake env bucket and KV that records writes and serves the listing and GETs. */
const env = (existing: Record<string, Uint8Array> = {}) => {
  const bucket = new Map<string, Uint8Array>(Object.entries(existing))
  const kv = new Map<string, string>()
  const handle = (c: Call): Reply => {
    const path = c.path.split("?")[0] ?? ""
    const obj = /\/r2\/buckets\/[^/]+\/objects\/(.+)$/.exec(path)
    const kvKey = /\/values\/([^/]+)$/.exec(path)
    if (c.method === "GET" && path.endsWith("/objects")) {
      const prefix = new URL(`https://x${c.path}`).searchParams.get("prefix") ?? ""
      return ok([...bucket.keys()].filter((k) => k.startsWith(prefix)).map((key) => ({ key })))
    }
    if (obj && c.method === "PUT") {
      bucket.set(decodeURIComponent(obj[1] ?? ""), c.body as Uint8Array)
      return ok({})
    }
    if (obj && c.method === "GET") {
      const b = bucket.get(decodeURIComponent(obj[1] ?? ""))
      return b ? { status: 200, bytes: b } : { status: 404 }
    }
    if (kvKey && c.method === "PUT") {
      kv.set(decodeURIComponent(kvKey[1] ?? ""), String(c.body))
      return ok({})
    }
    return { status: 404, body: {} }
  }
  return { bucket, kv, handle }
}

const runIt = (dir: string, handle: (c: Call) => Reply) => {
  const f = fakeRest(policiesFor(SETS.prod).auditCursors, "prod", handle)
  return {
    f,
    out: auditCursors(
      { set: SETS.prod, rest: f.rest, dir, log: () => {} },
      { now: () => NOW, sleep: async () => {} },
    ),
  }
}

describe("audit-cursors", () => {
  test("backfills uncovered rows once, ordered by (at, id), and writes the cursors", async () => {
    const dir = setup()
    const e = env()
    const { f, out } = runIt(dir, e.handle)
    expect((await out).ok).toBe(true)

    const key1 = `t1/audit/2026-12/${NOW}-migration-backfill.ndjson`
    expect(new TextDecoder().decode(e.bucket.get(key1))).toBe(
      `${line("b", "t1", 200)}\n${line("y", "t1", 300)}\n`,
    )
    expect(
      new TextDecoder().decode(e.bucket.get(`t3/audit/2026-12/${NOW}-migration-backfill.ndjson`)),
    ).toBe(`${line("q", "t3", 50)}\n`)
    const put = f.calls.find((c) => c.method === "PUT" && c.path.includes("/r2/"))
    expect(put?.contentType).toBeUndefined()
    expect(put?.body).toBeInstanceOf(Uint8Array)

    expect(Object.fromEntries(e.kv)).toEqual({
      "audit-export-cursor:t1": "300:y",
      "audit-export-cursor:t3": "50:q",
    })
    const kvPut = f.calls.find((c) => c.path.includes("/storage/kv/"))
    expect(kvPut?.path).toBe(
      `/accounts/${ACCOUNT_ID}/storage/kv/namespaces/${IDS.prod.kv}/values/audit-export-cursor%3At1`,
    )

    const report = JSON.parse(readFileSync(join(dir, "audit-report.json"), "utf8")) as {
      tenants: Record<string, { archiveOnly: string[]; cursor: string | null; backfill: unknown }>
    }
    expect(report.tenants.t2).toMatchObject({ archiveOnly: ["late"], cursor: null, backfill: null })
    expect(report.tenants.t1?.cursor).toBe("300:y")
  })

  test("the cursor breaks an at tie by id", async () => {
    const dir2 = mkdtempSync(join(tmpdir(), "audit-cursors-"))
    writeExportDb(dir2, (db) => {
      db.run("INSERT INTO memory_audit VALUES ('m', 't9', 'u', 'a', NULL, 7, NULL)")
      db.run("INSERT INTO memory_audit VALUES ('k', 't9', 'u', 'a', NULL, 7, NULL)")
    })
    writeExportR2(join(dir2, "r2"), [])
    const e2 = env()
    expect((await runIt(dir2, e2.handle).out).ok).toBe(true)
    expect(e2.kv.get("audit-export-cursor:t9")).toBe("7:m")
  })

  test("a rerun counts the earlier backfill in the bucket and writes no second one", async () => {
    const dir = setup()
    const e = env()
    await runIt(dir, e.handle).out
    const before = e.bucket.size
    const again = runIt(dir, e.handle)
    expect((await again.out).ok).toBe(true)
    expect(e.bucket.size).toBe(before)
    expect(again.f.calls.filter((c) => c.method === "PUT" && c.path.includes("/r2/"))).toHaveLength(
      0,
    )
  })

  test("fails, and writes no cursor, when the backfill does not read back", async () => {
    const dir = setup()
    const e = env()
    const lossy = (c: Call): Reply =>
      c.method === "GET" && c.path.endsWith("-migration-backfill.ndjson")
        ? { status: 200, bytes: text("") }
        : e.handle(c)
    const { out } = runIt(dir, lossy)
    const r = await out
    expect(r.ok).toBe(false)
    expect(r.summary).toContain("still not covered")
    expect(e.kv.size).toBe(0)
  })
})
