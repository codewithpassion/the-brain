import { describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { type Call, fakeRest, ok, type Reply, writeExportDb } from "./fake-rest"
import { policiesFor } from "./run"
import { SETS } from "./test-fixtures"
import {
  type CopyOptions,
  copyVectors,
  GAPS_FILE,
  PROGRESS_FILE,
  REPORT_FILE,
  SHORT_READ_RETRIES,
  type VectorsReport,
} from "./vectors-copy"

interface Stored {
  readonly values: number[]
  readonly metadata?: Record<string, unknown> | undefined
  readonly namespace?: string | undefined
}

/** A fake Vectorize: indexes by name, get_by_ids, NDJSON upsert, info with the last mutation. */
const vectorize = (legacy: Record<string, Map<string, Stored>>) => {
  const own: Record<string, Map<string, Stored>> = {}
  const mutations: Record<string, string> = {}
  let n = 0
  const handle = (c: Call): Reply => {
    const m = /\/vectorize\/v2\/indexes\/([^/]+)\/(\w+)$/.exec(c.path)
    const [, index = "", op = ""] = m ?? []
    if (!(legacy[index] || own[index])) own[index] = new Map()
    const store = legacy[index] ?? own[index] ?? new Map<string, Stored>()
    if (op === "get_by_ids") {
      const { ids } = JSON.parse(String(c.body)) as { ids: string[] }
      return ok(ids.flatMap((id) => (store.has(id) ? [{ id, ...store.get(id) }] : [])))
    }
    if (op === "upsert") {
      for (const line of String(c.body).split("\n").filter(Boolean)) {
        const v = JSON.parse(line) as Stored & { id: string }
        store.set(v.id, { values: v.values, metadata: v.metadata, namespace: v.namespace })
      }
      mutations[index] = `mut-${++n}`
      return ok({ mutationId: mutations[index] })
    }
    if (op === "info") return ok({ processedUpToMutation: mutations[index] ?? null })
    return { status: 404, body: {} }
  }
  return { own, handle }
}

const tmp = (): string => mkdtempSync(join(tmpdir(), "vectors-copy-"))

const fakeClock = () => {
  let t = 0
  const sleeps: number[] = []
  return {
    now: () => t,
    sleep: async (ms: number) => {
      sleeps.push(ms)
      t += ms
    },
    sleeps,
  }
}

const options = (clock: ReturnType<typeof fakeClock>, batchSize = 20): CopyOptions => ({
  batchSize,
  sleep: clock.sleep,
  now: clock.now,
  pollIntervalMs: 1000,
  pollTimeoutMs: 60_000,
  readBackPasses: 2,
})

/** Export with live/dead chunks and entities; legacy vectors for most of them. */
const setup = (chunkCount = 5) => {
  const dir = tmp()
  const chunkIds = Array.from({ length: chunkCount }, (_, i) => `c${String(i).padStart(4, "0")}`)
  writeExportDb(dir, (db) => {
    for (const id of chunkIds)
      db.run("INSERT INTO chunks VALUES (?, 't1', '2026-01-01', NULL)", [id])
    db.run("INSERT INTO chunks VALUES ('c-deleted', 't1', '2026-01-01', '2026-02-01')")
    db.run("INSERT INTO chunks VALUES ('c-unembedded', 't1', NULL, NULL)")
    db.run("INSERT INTO entities VALUES ('e1', 't2', '2026-01-01', NULL, NULL)")
    db.run("INSERT INTO entities VALUES ('e-merged', 't2', '2026-01-01', 'e1', NULL)")
  })
  const chunks = new Map<string, Stored>()
  for (const id of chunkIds.slice(1))
    chunks.set(id, { values: [0.1, 0.2], metadata: { tenant_id: "t1" } })
  chunks.set("c-deleted", { values: [1], namespace: "t1" })
  const entities = new Map<string, Stored>([
    ["e1", { values: [0.3], namespace: "t2", metadata: { tenant_id: "t2" } }],
    ["e-merged", { values: [0.4], namespace: "t2" }],
  ])
  return { dir, chunkIds, legacy: { "brain-chunks": chunks, "brain-entities": entities } }
}

const clients = (handle: (c: Call) => Reply) => {
  const P = policiesFor(SETS.prod)
  return {
    legacy: fakeRest(P.vectorsRead, "prod", handle),
    rest: fakeRest(P.vectorsWrite, "prod", handle),
  }
}

describe("vectors-copy", () => {
  test("copies live ids with their namespace, reads them back, and writes the gap sql", async () => {
    const { dir, chunkIds, legacy } = setup()
    const vz = vectorize(legacy)
    const c = clients(vz.handle)
    const clock = fakeClock()
    const out = await copyVectors(
      { set: SETS.prod, legacyRead: c.legacy.rest, rest: c.rest.rest, dir, log: () => {} },
      options(clock, 2),
    )
    expect(out.ok).toBe(true)
    const copied = vz.own["brain-v2-chunks"]
    expect([...(copied?.keys() ?? [])].sort()).toEqual(chunkIds.slice(1))
    expect(copied?.get("c0001")?.namespace).toBe("t1")
    expect([...(vz.own["brain-v2-entities"]?.keys() ?? [])]).toEqual(["e1"])

    const upsert = c.rest.calls.find((x) => x.path.endsWith("/upsert"))
    expect(upsert?.contentType).toBe("application/x-ndjson")
    const reads = c.legacy.calls.filter((x) => x.path.endsWith("brain-chunks/get_by_ids"))
    // The batch holding the missing id is asked SHORT_READ_RETRIES more times before it counts.
    expect(reads.map((x) => (JSON.parse(String(x.body)) as { ids: string[] }).ids.length)).toEqual([
      2, ...Array(SHORT_READ_RETRIES).fill(2), 2, 1,
    ])
    // At most 3 requests a second: every request after the first waits for the pacer.
    const total = c.legacy.calls.length + c.rest.calls.length
    expect(clock.now()).toBeGreaterThanOrEqual(((total - 1) * 1000) / 3 - 1)

    const report = JSON.parse(readFileSync(join(dir, REPORT_FILE), "utf8")) as VectorsReport
    expect(report.kinds.chunks).toMatchObject({
      requested: 5,
      upserted: 4,
      readBack: 4,
      notReturned: ["c0000"],
    })
    expect(report.kinds.entities).toMatchObject({
      requested: 1,
      upserted: 1,
      readBack: 1,
      mutationReached: true,
    })
    expect(readFileSync(join(dir, GAPS_FILE), "utf8")).toBe(
      "UPDATE chunks SET embedded_at = NULL WHERE id IN ('c0000');\n",
    )
    expect(c.legacy.calls.every((x) => !x.path.includes("brain-v2"))).toBe(true)
  })

  test("stops on a namespace mismatch before upserting that unit", async () => {
    const { dir, legacy } = setup()
    legacy["brain-chunks"].set("c0002", { values: [1], namespace: "t-other" })
    const vz = vectorize(legacy)
    const c = clients(vz.handle)
    const out = await copyVectors(
      { set: SETS.prod, legacyRead: c.legacy.rest, rest: c.rest.rest, dir, log: () => {} },
      options(fakeClock()),
    )
    expect(out.ok).toBe(false)
    expect(out.summary).toContain("namespace mismatch")
    expect(c.rest.calls.filter((x) => x.path.endsWith("/upsert"))).toHaveLength(0)
    expect(existsSync(join(dir, REPORT_FILE))).toBe(false)
  })

  test("stops when a vector has neither namespace nor metadata.tenant_id", async () => {
    const { dir, legacy } = setup()
    legacy["brain-chunks"].set("c0002", { values: [1] })
    const c = clients(vectorize(legacy).handle)
    const out = await copyVectors(
      { set: SETS.prod, legacyRead: c.legacy.rest, rest: c.rest.rest, dir, log: () => {} },
      options(fakeClock()),
    )
    expect(out.ok).toBe(false)
    expect(out.summary).toContain("neither namespace nor metadata.tenant_id")
  })

  test("resumes from the checkpoint without re-reading settled units", async () => {
    const { dir, chunkIds, legacy } = setup(700)
    const vz = vectorize(legacy)
    let upserts = 0
    const failSecond = (c: Call): Reply =>
      c.path.endsWith("/upsert") && ++upserts === 2 ? { status: 400, body: {} } : vz.handle(c)
    const first = clients(failSecond)
    const a = await copyVectors(
      { set: SETS.prod, legacyRead: first.legacy.rest, rest: first.rest.rest, dir, log: () => {} },
      options(fakeClock(), 100),
    )
    expect(a.ok).toBe(false)
    const progress = JSON.parse(readFileSync(join(dir, PROGRESS_FILE), "utf8")) as {
      kinds: { chunks: { upserted: string[]; notReturned: string[] } }
    }
    expect(progress.kinds.chunks.upserted.length + progress.kinds.chunks.notReturned.length).toBe(
      500,
    )

    const second = clients(vz.handle)
    const b = await copyVectors(
      {
        set: SETS.prod,
        legacyRead: second.legacy.rest,
        rest: second.rest.rest,
        dir,
        log: () => {},
      },
      options(fakeClock(), 100),
    )
    expect(b.ok).toBe(true)
    const asked = second.legacy.calls
      .filter((x) => x.path.endsWith("brain-chunks/get_by_ids"))
      .flatMap((x) => (JSON.parse(String(x.body)) as { ids: string[] }).ids)
    // c0000 was not returned on the first run, so the resume asks for it again (its short batch
    // is retried); no id upserted by the first run is read again.
    expect([...new Set(asked)].sort()).toEqual([...chunkIds.slice(0, 1), ...chunkIds.slice(500)])
    expect(vz.own["brain-v2-chunks"]?.size).toBe(699)
  })

  test("refuses a checkpoint written for the other environment's indexes", async () => {
    const { dir, legacy } = setup()
    const spike = fakeRest(policiesFor(SETS.spike).vectorsWrite, "spike", vectorize(legacy).handle)
    const spikeRead = fakeRest(
      policiesFor(SETS.spike).vectorsRead,
      "spike",
      vectorize(legacy).handle,
    )
    const s = await copyVectors(
      { set: SETS.spike, legacyRead: spikeRead.rest, rest: spike.rest, dir, log: () => {} },
      options(fakeClock()),
    )
    expect(s.ok).toBe(true)
    const c = clients(vectorize(legacy).handle)
    const out = await copyVectors(
      { set: SETS.prod, legacyRead: c.legacy.rest, rest: c.rest.rest, dir, log: () => {} },
      options(fakeClock()),
    )
    expect(out.ok).toBe(false)
    expect(out.summary).toContain("brain-v2-spike-chunks")
    expect(c.legacy.calls).toHaveLength(0)
  })

  test("fails when an upserted id is not read back, and removes a stale gap file", async () => {
    const { dir, legacy } = setup()
    legacy["brain-chunks"].set("c0000", { values: [1], namespace: "t1" })
    mkdirSync(join(dir, "recovery"))
    writeFileSync(join(dir, GAPS_FILE), "stale")
    const vz = vectorize(legacy)
    const dropRead = (c: Call): Reply => {
      const r = vz.handle(c)
      if (!c.path.includes("brain-v2-chunks/get_by_ids")) return r
      const body = r.body as { result: { id: string }[] }
      return ok(body.result.filter((v) => v.id !== "c0003"))
    }
    const c = clients(dropRead)
    const out = await copyVectors(
      { set: SETS.prod, legacyRead: c.legacy.rest, rest: c.rest.rest, dir, log: () => {} },
      options(fakeClock()),
    )
    expect(out.ok).toBe(false)
    expect(out.summary).toContain("1 upserted id(s) not read back")
    expect(existsSync(join(dir, GAPS_FILE))).toBe(false)
  })

  test("refuses a batch size outside 1..100", async () => {
    const { dir, legacy } = setup()
    const c = clients(vectorize(legacy).handle)
    const out = await copyVectors(
      { set: SETS.prod, legacyRead: c.legacy.rest, rest: c.rest.rest, dir, log: () => {} },
      options(fakeClock(), 0),
    )
    expect(out.ok).toBe(false)
  })
})
