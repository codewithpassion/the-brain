import { describe, expect, test } from "bun:test"
import { existsSync, mkdtempSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { type Call, fakeRest, ok, text, writeExportR2 } from "./fake-rest"
import { uploadR2 } from "./r2-upload"
import { ACCOUNT_ID } from "./resources"
import { policiesFor, RefusedError } from "./run"
import { SETS } from "./test-fixtures"

const OBJECTS = [
  { key: "t1/documents/a", bytes: text("alpha") },
  {
    key: "t1/wiki/media/x.png",
    bytes: new Uint8Array([137, 80, 78, 71]),
    contentType: "image/png",
  },
  { key: "t2/audit/2026-07/2026-07-12T15:40:51.681Z.ndjson", bytes: text('{"id":"1"}\n') },
]

const opts = { concurrency: 2, sleep: async () => {}, now: () => 0, perSecond: 1000 }
const tmp = (): string => mkdtempSync(join(tmpdir(), "r2-upload-"))
const putFor = (calls: Call[], key: string): Call | undefined =>
  calls.find((c) => c.method === "PUT" && decodeURIComponent(c.path).endsWith(`/objects/${key}`))

describe("r2-upload", () => {
  test("PUTs every object to the env bucket with its bytes and manifest content type", async () => {
    const dir = tmp()
    writeExportR2(join(dir, "r2"), OBJECTS)
    const f = fakeRest(policiesFor(SETS.prod).r2Upload, "prod", () => ok({}))
    const out = await uploadR2({ set: SETS.prod, rest: f.rest, dir, log: () => {} }, opts)
    expect(out.ok).toBe(true)
    expect(f.calls).toHaveLength(3)
    const png = putFor(f.calls, "t1/wiki/media/x.png")
    expect(png?.contentType).toBe("image/png")
    expect(png?.path).toBe(
      `/accounts/${ACCOUNT_ID}/r2/buckets/brain-v2-bodies/objects/t1/wiki/media/x.png`,
    )
    expect(putFor(f.calls, "t1/documents/a")?.contentType).toBeUndefined()
    expect(putFor(f.calls, "t1/documents/a")?.body).toEqual(text("alpha"))
    const audit = putFor(f.calls, OBJECTS[2]?.key ?? "")
    expect(audit?.path).toContain("2026-07-12T15%3A40%3A51.681Z.ndjson")
  })

  test("resumes from the progress log and retries 429/5xx", async () => {
    const dir = tmp()
    writeExportR2(join(dir, "r2"), OBJECTS)
    const first = fakeRest(policiesFor(SETS.prod).r2Upload, "prod", (c) =>
      c.path.endsWith("/a") ? { status: 403, body: {} } : ok({}),
    )
    const a = await uploadR2(
      { set: SETS.prod, rest: first.rest, dir: join(dir, "r2"), log: () => {} },
      opts,
    )
    expect(a.ok).toBe(false)
    expect(
      readFileSync(join(dir, "r2", "uploaded.brain-v2-bodies.log"), "utf8")
        .split("\n")
        .filter(Boolean),
    ).toHaveLength(2)

    let attempts = 0
    const second = fakeRest(policiesFor(SETS.prod).r2Upload, "prod", () =>
      ++attempts < 3 ? { status: 503, body: {} } : ok({}),
    )
    const b = await uploadR2({ set: SETS.prod, rest: second.rest, dir, log: () => {} }, opts)
    expect(b.ok).toBe(true)
    expect(second.calls.map((c) => c.path.split("/").at(-1))).toEqual(["a", "a", "a"])
  })

  test("paces PUTs to at most perSecond across workers", async () => {
    const dir = tmp()
    writeExportR2(join(dir, "r2"), OBJECTS)
    const starts: number[] = []
    const f = fakeRest(policiesFor(SETS.prod).r2Upload, "prod", () => {
      starts.push(performance.now())
      return ok({})
    })
    const real = { concurrency: 3, now: () => performance.now(), sleep: Bun.sleep, perSecond: 25 }
    expect((await uploadR2({ set: SETS.prod, rest: f.rest, dir, log: () => {} }, real)).ok).toBe(
      true,
    )
    expect(starts).toHaveLength(3)
    const sorted = [...starts].sort((a, b) => a - b)
    for (const [i, s] of sorted.entries())
      if (i > 0) expect(s - (sorted[i - 1] ?? 0)).toBeGreaterThanOrEqual(35)
  })

  test("a spike progress log does not count for prod", async () => {
    const dir = tmp()
    writeExportR2(join(dir, "r2"), OBJECTS)
    const spike = fakeRest(policiesFor(SETS.spike).r2Upload, "spike", () => ok({}))
    expect(
      (await uploadR2({ set: SETS.spike, rest: spike.rest, dir, log: () => {} }, opts)).ok,
    ).toBe(true)
    const prod = fakeRest(policiesFor(SETS.prod).r2Upload, "prod", () => ok({}))
    expect((await uploadR2({ set: SETS.prod, rest: prod.rest, dir, log: () => {} }, opts)).ok).toBe(
      true,
    )
    expect(prod.calls).toHaveLength(3)
    expect(prod.calls.every((c) => c.path.includes("/buckets/brain-v2-bodies/"))).toBe(true)
  })

  test("refuses a manifest with export failures and a local size mismatch", async () => {
    const dir = tmp()
    writeExportR2(join(dir, "r2"), OBJECTS, ["t1/x (500)"])
    const f = fakeRest(policiesFor(SETS.prod).r2Upload, "prod", () => ok({}))
    const out = await uploadR2({ set: SETS.prod, rest: f.rest, dir, log: () => {} }, opts)
    expect(out.ok).toBe(false)
    expect(f.calls).toHaveLength(0)

    const dir2 = tmp()
    writeExportR2(join(dir2, "r2"), OBJECTS)
    await Bun.write(join(dir2, "r2", "objects", "t1/documents/a"), "changed!")
    const g = fakeRest(policiesFor(SETS.prod).r2Upload, "prod", () => ok({}))
    const out2 = await uploadR2({ set: SETS.prod, rest: g.rest, dir: dir2, log: () => {} }, opts)
    expect(out2.ok).toBe(false)
    expect(out2.summary).toContain("t1/documents/a")
    expect(g.calls).toHaveLength(2)
    expect(existsSync(join(dir2, "r2", "uploaded.brain-v2-bodies.log"))).toBe(true)
  })

  test("the policy refuses a PUT to any bucket but the env's", async () => {
    const f = fakeRest(policiesFor(SETS.prod).r2Upload, "prod", () => ok({}))
    const legacy = `/accounts/${ACCOUNT_ID}/r2/buckets/the-brain-bodies/objects/k`
    const spike = `/accounts/${ACCOUNT_ID}/r2/buckets/brain-v2-spike-bodies/objects/k`
    await expect(f.rest.put(legacy, "x")).rejects.toThrow(RefusedError)
    await expect(f.rest.put(spike, "x")).rejects.toThrow(RefusedError)
  })
})
