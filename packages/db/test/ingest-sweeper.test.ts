import type { Database } from "bun:sqlite"
import { describe, expect, test } from "bun:test"
import { workflowInstanceId } from "@brain/ingest"
import type { Principal } from "@brain/shared"
import { EMBEDDING_DIMS } from "@brain/shared"
import { ReembedStore } from "../src/backfill/reembed"
import { ScopedGraph } from "../src/graph/scoped-graph"
import {
  type BatchIngestParams,
  embedBatch,
  type IngestStep,
  planAndInsertChunks,
  runSteppedIngest,
} from "../src/ingest"
import {
  type BatchIngestHandle,
  type IngestSweepDeps,
  sweepIngest,
  type WorkflowStatusHandle,
} from "../src/ingest-sweeper"
import { syncBackingDoc } from "../src/pages/backing-doc"
import { ScopedDB } from "../src/scoped/db"
import { ScopedR2 } from "../src/scoped/r2"
import { ScopedVectorize } from "../src/scoped/vectorize"
import type { ScopedServices } from "../src/services"
import { WikiStore } from "../src/wiki/store"
import { makeDb, principal, withBatch } from "./helpers"

/**
 * Plan 4.3 "Sweeper" tests (ruling 40, 44) over a real bun:sqlite database, the real ScopedDB /
 * ScopedGraph / WikiStore / syncBackingDoc, and fake Workflow handles.
 */

type Db = ReturnType<typeof makeDb>["db"]

const MIN = 60 * 1000
const ago = (ms: number): string => new Date(Date.now() - ms).toISOString()
const vec = (): number[] => Array.from({ length: EMBEDDING_DIMS }, () => 0.01)
const BODY = `alpha ${"lorem ipsum ".repeat(40)}`

const author = principal({ tenantId: "t1", userId: "userA" })
const system = principal({ tenantId: "t1", userId: "system" })

/** An in-memory R2 bucket (ScopedR2 prefixes keys with the tenant). */
const fakeBucket = () => {
  const store = new Map<string, string>()
  const bucket = {
    put: async (key: string, value: string) => {
      store.set(key, value)
      return { key }
    },
    get: async (key: string) => {
      const value = store.get(key)
      return value === undefined ? null : { text: async () => value }
    },
    head: async (key: string) => (store.has(key) ? { key } : null),
  }
  return { bucket: bucket as unknown as R2Bucket, store }
}

const fakeIndex = () =>
  ({
    upsert: async () => ({ mutationId: "m" }),
    deleteByIds: async () => ({ mutationId: "d" }),
  }) as unknown as Vectorize

const makeServices = (db: Db, p: Principal, bucket: R2Bucket): ScopedServices =>
  ({
    db: new ScopedDB(db, p),
    vectors: new ScopedVectorize(fakeIndex(), p),
    entityVectors: new ScopedVectorize(fakeIndex(), p),
    graph: new ScopedGraph(db, p),
    wiki: new WikiStore(db, p),
    blobs: new ScopedR2(bucket, p),
    ai: { embedForIndex: async (texts: string[]) => texts.map(() => vec()) },
  }) as unknown as ScopedServices

/** A step that runs each callback once (the sweeper tests do not exercise retries). */
const onceStep: IngestStep = { do: (_name, _config, callback) => callback() }

/**
 * A fake `BATCH_INGEST`: `statuses` answers `get(id).status()` (missing id → throws), and
 * `create` records the dispatch, marks it `queued`, and optionally runs the stepped ingest.
 */
const fakeBatchIngest = (opts: {
  statuses?: Record<string, string>
  run?: (id: string, ingest: BatchIngestParams) => Promise<void>
  createThrows?: string
}) => {
  const statuses = new Map(Object.entries(opts.statuses ?? {}))
  const created: { id: string; ingest: BatchIngestParams; principal: Principal }[] = []
  const handle: BatchIngestHandle = {
    get: async (id) => {
      const status = statuses.get(id)
      if (status === undefined) throw new Error(`instance ${id} not found`)
      return { status: async () => ({ status }) }
    },
    create: async ({ id, params }) => {
      if (opts.createThrows !== undefined) throw new Error(opts.createThrows)
      created.push({ id, ingest: params.ingest, principal: params.principal })
      statuses.set(id, "queued")
      await opts.run?.(id, params.ingest)
    },
  }
  return { handle, created, statuses }
}

interface DocSeed {
  id: string
  status?: string
  owner?: string | null
  payload?: string | null
  attempts?: number
  updatedAt?: string | null
  createdAt?: string | null
  parent?: string | null
  deletedAt?: string | null
  bodyR2Key?: string | null
  sourceKind?: string | null
  sourceId?: string | null
}

const seedDoc = (sqlite: Database, d: DocSeed): void => {
  sqlite.run(
    `INSERT INTO documents (id, tenant_id, user_id, slug, status, fingerprint, ingest_workflow_id,
       ingest_payload, ingest_attempts, updated_at, created_at, parent_document_id, deleted_at,
       body_r2_key, content_type, source_kind, source_id)
     VALUES (?, 't1', 'userA', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'text/markdown', ?, ?)`,
    [
      d.id,
      `slug-${d.id}`,
      d.status ?? "processing",
      `fp-${d.id}`,
      d.owner ?? null,
      d.payload ?? null,
      d.attempts ?? 0,
      d.updatedAt === undefined ? ago(2 * 60 * MIN) : d.updatedAt,
      d.createdAt === undefined ? ago(3 * 60 * MIN) : d.createdAt,
      d.parent ?? null,
      d.deletedAt ?? null,
      d.bodyR2Key ?? `documents/${d.id}`,
      d.sourceKind ?? null,
      d.sourceId ?? null,
    ],
  )
}

const seedChunk = (
  sqlite: Database,
  c: { id: string; documentId: string; visibility?: string; userId?: string | null },
): void => {
  sqlite.run(
    `INSERT INTO chunks (id, tenant_id, document_id, user_id, visibility, chunk_index, content,
       embedding_model, embedding_dims, updated_at, embedded_at)
     VALUES (?, 't1', ?, ?, ?, 0, 'copied content', '@cf/baai/bge-m3', 1024, ?, ?)`,
    [c.id, c.documentId, c.userId ?? null, c.visibility ?? "world", ago(MIN), ago(MIN)],
  )
}

const doc = (sqlite: Database, id: string) =>
  sqlite
    .query(
      `SELECT status, ingest_workflow_id AS owner, ingest_attempts AS attempts,
              ingest_error AS error, deleted_at AS deletedAt
       FROM documents WHERE id = ?`,
    )
    .get(id) as {
    status: string
    owner: string | null
    attempts: number
    error: string | null
    deletedAt: string | null
  }

const setup = () => {
  const { sqlite, db: raw } = makeDb()
  const db = withBatch(raw)
  const { bucket, store } = fakeBucket()
  const systemServices = makeServices(db, system, bucket)
  const deps = (batchIngest: BatchIngestHandle, dream?: WorkflowStatusHandle): IngestSweepDeps => ({
    db,
    tenantIds: ["t1"],
    servicesFor: async () => ({ principal: system, services: systemServices }),
    batchIngest,
    ...(dream !== undefined ? { dream } : {}),
  })
  /** Put a body where the copied-document path looks for it. */
  const putBody = (docId: string): void => {
    store.set(`t1/documents/${docId}`, BODY)
  }
  return { sqlite, db, bucket, systemServices, deps, putBody }
}

/** A stuck "copied" document: no owner, no payload, consistent world chunks, body in R2. */
const seedCopied = (s: ReturnType<typeof setup>, id: string): void => {
  seedDoc(s.sqlite, { id })
  seedChunk(s.sqlite, { id: `${id}:0`, documentId: id })
  s.putBody(id)
}

describe("ingest sweeper — owner checks", () => {
  test("a live owner is skipped", async () => {
    const s = setup()
    seedDoc(s.sqlite, { id: "d1", owner: "wf-live" })
    const wf = fakeBatchIngest({ statuses: { "wf-live": "running" } })
    const result = await sweepIngest(s.deps(wf.handle))
    expect(result.dispatched).toEqual([])
    expect(wf.created).toEqual([])
    expect(doc(s.sqlite, "d1")).toMatchObject({ owner: "wf-live", attempts: 0 })
  })

  test("an unknown status is skipped until 6 hours", async () => {
    const s = setup()
    const payload = (id: string) =>
      JSON.stringify({ documentId: id, r2Key: `documents/${id}`, contentType: "text/markdown" })
    seedDoc(s.sqlite, { id: "young", owner: "wf-a", payload: payload("young") })
    seedDoc(s.sqlite, {
      id: "old",
      owner: "wf-b",
      payload: payload("old"),
      updatedAt: ago(7 * 60 * MIN),
    })
    const wf = fakeBatchIngest({ statuses: { "wf-a": "unknown", "wf-b": "unknown" } })
    const result = await sweepIngest(s.deps(wf.handle))
    expect(result.dispatched).toEqual(["old"])
    expect(doc(s.sqlite, "young").owner).toBe("wf-a")
    expect(doc(s.sqlite, "old")).toMatchObject({ owner: "sweep-old-1", attempts: 1 })
  })

  test("a throwing get makes the doc eligible, and the old run is then fenced out", async () => {
    const s = setup()
    const ingest: BatchIngestParams = {
      documentId: "d1",
      r2Key: "documents/d1",
      contentType: "text/markdown",
    }
    seedDoc(s.sqlite, { id: "d1", status: "pending" })
    s.putBody("d1")
    // The old run claimed and chunked, then went quiet.
    await s.systemServices.db.claimIngest("d1", "wf-old", ingest)
    const plan = await planAndInsertChunks(s.systemServices, ingest, "wf-old")
    if (plan.kind !== "planned") throw new Error("expected a plan")
    s.sqlite.run("UPDATE documents SET updated_at = ? WHERE id = 'd1'", [ago(2 * 60 * MIN)])

    const wf = fakeBatchIngest({}) // get('wf-old') throws: the instance is unknown to Workflows
    const result = await sweepIngest(s.deps(wf.handle))

    expect(result.dispatched).toEqual(["d1"])
    expect(wf.created).toEqual([{ id: "sweep-d1-1", ingest, principal: system }])
    expect(doc(s.sqlite, "d1").owner).toBe("sweep-d1-1")
    // The old run wakes up: its embed step is fenced out and writes nothing.
    expect(await embedBatch(s.systemServices, "d1", "wf-old", plan.embedChunkIds)).toBe(false)
    const embedded = s.sqlite
      .query("SELECT COUNT(*) AS n FROM chunks WHERE embedded_at IS NOT NULL")
      .get() as { n: number }
    expect(embedded.n).toBe(0)
  })

  test("two overlapping ticks dispatch once", async () => {
    const s = setup()
    seedCopied(s, "d1")
    const wf = fakeBatchIngest({})
    const [a, b] = await Promise.all([
      sweepIngest(s.deps(wf.handle)),
      sweepIngest(s.deps(wf.handle)),
    ])
    expect([...a.dispatched, ...b.dispatched]).toEqual(["d1"])
    expect(wf.created.map((c) => c.id)).toEqual(["sweep-d1-1"])
  })

  test("a duplicate-id create is treated as dispatched", async () => {
    const s = setup()
    seedCopied(s, "d1")
    const wf = fakeBatchIngest({ createThrows: "instance.already_exists: Instance already exists" })
    const result = await sweepIngest(s.deps(wf.handle))
    expect(result.dispatched).toEqual(["d1"])
    expect(doc(s.sqlite, "d1")).toMatchObject({ owner: "sweep-d1-1", status: "processing" })
  })

  test("soft-deleted documents and split children are never selected", async () => {
    const s = setup()
    seedDoc(s.sqlite, { id: "root", status: "indexed" })
    seedDoc(s.sqlite, { id: "gone", deletedAt: ago(MIN) })
    seedDoc(s.sqlite, { id: "child", parent: "root" })
    s.putBody("gone")
    s.putBody("child")
    const wf = fakeBatchIngest({})
    const result = await sweepIngest(s.deps(wf.handle))
    expect(result.dispatched).toEqual([])
    expect(result.failed).toEqual([])
    expect(doc(s.sqlite, "gone").owner).toBeNull()
    expect(doc(s.sqlite, "child").owner).toBeNull()
  })

  test("a row with no timestamp is reported, not touched", async () => {
    const s = setup()
    seedDoc(s.sqlite, { id: "d1", updatedAt: null, createdAt: null })
    const result = await sweepIngest(s.deps(fakeBatchIngest({}).handle))
    expect(result.noTimestamp).toEqual(["d1"])
    expect(doc(s.sqlite, "d1").owner).toBeNull()
  })
})

describe("ingest sweeper — inputs", () => {
  test("a stuck private wiki page's backing doc is dispatched and re-ingested private with its author", async () => {
    const s = setup()
    const authorServices = makeServices(s.db, author, s.bucket)
    const saved = await authorServices.wiki.savePage({
      slug: "secret-plan",
      type: "note",
      body: BODY,
      visibility: "private",
    })
    // The first dispatch was lost: the backing doc exists, linked, and never ingested.
    const first = await syncBackingDoc(authorServices, saved.pageId, async () => {})
    const docId = first?.documentId ?? ""
    s.sqlite.run("UPDATE documents SET updated_at = ?, created_at = ? WHERE id = ?", [
      ago(2 * 60 * MIN),
      ago(2 * 60 * MIN),
      docId,
    ])

    const wf = fakeBatchIngest({
      run: async (id, ingest) => {
        await runSteppedIngest(s.systemServices, ingest, id, onceStep)
      },
    })
    const result = await sweepIngest(s.deps(wf.handle))

    expect(result.dispatched).toEqual([docId])
    expect(wf.created[0]?.ingest).toMatchObject({
      documentId: docId,
      visibility: "private",
      userId: "userA",
      skipEntityExtraction: false,
    })
    expect(doc(s.sqlite, docId)).toMatchObject({ status: "indexed", owner: `sweep-${docId}-1` })
    const chunks = s.sqlite
      .query("SELECT visibility, user_id AS userId FROM chunks WHERE document_id = ?")
      .all(docId) as { visibility: string; userId: string | null }[]
    expect(chunks.length).toBeGreaterThan(0)
    for (const chunk of chunks) expect(chunk).toEqual({ visibility: "private", userId: "userA" })
  })

  test("an agent page keeps skipEntityExtraction", async () => {
    const s = setup()
    const authorServices = makeServices(s.db, author, s.bucket)
    const saved = await authorServices.wiki.savePage({ slug: "acme", type: "note", body: BODY })
    s.sqlite.run("UPDATE pages SET ingested_via = 'entity' WHERE id = ?", [saved.pageId])
    const first = await syncBackingDoc(authorServices, saved.pageId, async () => {})
    const docId = first?.documentId ?? ""
    s.sqlite.run("UPDATE documents SET updated_at = ? WHERE id = ?", [ago(2 * 60 * MIN), docId])

    const wf = fakeBatchIngest({})
    const result = await sweepIngest(s.deps(wf.handle))
    expect(result.dispatched).toEqual([docId])
    expect(wf.created[0]?.ingest.skipEntityExtraction).toBe(true)
  })

  test("a copied document with mixed-tier chunks fails closed", async () => {
    const s = setup()
    seedDoc(s.sqlite, { id: "d1" })
    seedChunk(s.sqlite, { id: "d1:0", documentId: "d1", visibility: "world" })
    seedChunk(s.sqlite, { id: "d1:1", documentId: "d1", visibility: "private", userId: "userA" })
    s.putBody("d1")
    const wf = fakeBatchIngest({})
    const result = await sweepIngest(s.deps(wf.handle))
    expect(result.failed).toEqual(["d1"])
    expect(wf.created).toEqual([])
    expect(doc(s.sqlite, "d1")).toMatchObject({ status: "failed", owner: "sweep-d1-1" })
    expect(doc(s.sqlite, "d1").error).toContain("disagree")
  })

  test("a copied document with consistent chunks is dispatched with the derived tier", async () => {
    const s = setup()
    seedDoc(s.sqlite, { id: "d1" })
    seedChunk(s.sqlite, { id: "d1:0", documentId: "d1", visibility: "private", userId: "userA" })
    s.putBody("d1")
    const wf = fakeBatchIngest({})
    await sweepIngest(s.deps(wf.handle))
    expect(wf.created[0]?.ingest).toMatchObject({
      documentId: "d1",
      r2Key: "documents/d1",
      contentType: "text/markdown",
      visibility: "private",
      userId: "userA",
      teamId: null,
    })
  })
})

describe("ingest sweeper — limits", () => {
  test("the third failed attempt ends failed", async () => {
    const s = setup()
    seedDoc(s.sqlite, {
      id: "d1",
      owner: "sweep-d1-3",
      attempts: 3,
      updatedAt: ago(5 * 60 * MIN), // past the 30 min * 2^3 backoff
    })
    const wf = fakeBatchIngest({ statuses: { "sweep-d1-3": "errored" } })
    const result = await sweepIngest(s.deps(wf.handle))
    expect(result.failed).toEqual(["d1"])
    expect(wf.created).toEqual([])
    expect(doc(s.sqlite, "d1")).toMatchObject({
      status: "failed",
      error: "sweeper: gave up after 3 attempts",
    })
  })

  test("backoff: an errored second attempt waits 30 min * 2^attempts", async () => {
    const s = setup()
    seedDoc(s.sqlite, { id: "d1", owner: "sweep-d1-2", attempts: 2, updatedAt: ago(90 * MIN) })
    const wf = fakeBatchIngest({ statuses: { "sweep-d1-2": "errored" } })
    const result = await sweepIngest(s.deps(wf.handle))
    expect(result.dispatched).toEqual([])
    expect(result.statusChecks).toBe(0)
  })

  test("the in-flight cap holds", async () => {
    const s = setup()
    for (const id of ["d1", "d2", "d3", "d4", "d5"]) seedCopied(s, id)
    const wf = fakeBatchIngest({})
    const first = await sweepIngest(s.deps(wf.handle))
    expect(first.dispatched).toHaveLength(3)
    // The three dispatched runs are queued (live): the next tick adds nothing.
    const second = await sweepIngest(s.deps(wf.handle))
    expect(second.dispatched).toEqual([])
    expect(wf.created).toHaveLength(3)
  })

  test("a document that fails closed does not use an in-flight slot", async () => {
    const s = setup()
    for (const id of ["a1", "a2", "a3"]) {
      seedDoc(s.sqlite, { id }) // no chunks: fails closed
      s.putBody(id)
    }
    for (const id of ["b1", "b2"]) seedCopied(s, id)
    const wf = fakeBatchIngest({})
    const result = await sweepIngest(s.deps(wf.handle))
    expect(result.failed.sort()).toEqual(["a1", "a2", "a3"])
    expect(result.dispatched.sort()).toEqual(["b1", "b2"])
  })

  test("at most 20 status checks per tick", async () => {
    const s = setup()
    const statuses: Record<string, string> = {}
    for (let i = 0; i < 25; i++) {
      seedDoc(s.sqlite, { id: `d${i}`, owner: `wf-${i}` })
      statuses[`wf-${i}`] = "running"
    }
    const result = await sweepIngest(s.deps(fakeBatchIngest({ statuses }).handle))
    expect(result.statusChecks).toBe(20)
  })
})

describe("re-embed while recovery runs", () => {
  test("chunks of pending, processing or failed documents are not re-embed candidates", async () => {
    const s = setup()
    for (const status of ["pending", "processing", "failed", "indexed"]) {
      seedDoc(s.sqlite, { id: status, status })
      s.sqlite.run(
        `INSERT INTO chunks (id, tenant_id, document_id, chunk_index, content, embedding_model,
           embedding_dims, updated_at)
         VALUES (?, 't1', ?, 0, 'x', '@cf/baai/bge-m3', 1024, ?)`,
        [`${status}:0`, status, ago(MIN)],
      )
    }
    const store = new ReembedStore(s.db, system)
    expect((await store.findCandidates()).map((c) => c.id)).toEqual(["indexed:0"])
    expect(await store.getCandidate("processing:0")).toBeNull()
    expect((await store.getCandidate("indexed:0"))?.id).toBe("indexed:0")
  })
})

describe("Dream rows (ruling 44)", () => {
  const seedRun = (
    sqlite: Database,
    r: { id: string; kind: string; status: string; updatedAt: string },
  ): void => {
    sqlite.run(
      `INSERT INTO dream_runs (id, tenant_id, kind, status, created_at, updated_at)
       VALUES (?, 't1', ?, ?, ?, ?)`,
      [r.id, r.kind, r.status, r.updatedAt, r.updatedAt],
    )
  }
  const dreamRow = (sqlite: Database, id: string) =>
    sqlite.query("SELECT status, error FROM dream_runs WHERE id = ?").get(id) as {
      status: string
      error: string | null
    }

  test("stale queued/running rows fail with 'lost dispatch' only when every instance is missing or terminal", async () => {
    const s = setup()
    const base = "dream-t1-20261130"
    const old = ago(7 * 60 * MIN)
    seedRun(s.sqlite, { id: base, kind: "consolidation", status: "queued", updatedAt: old })
    seedRun(s.sqlite, {
      id: `${base}-reflection`,
      kind: "reflection",
      status: "running",
      updatedAt: old,
    })
    seedRun(s.sqlite, { id: `${base}-dedup`, kind: "dedup", status: "running", updatedAt: old })
    seedRun(s.sqlite, {
      id: "dream-t1-20261201-hygiene",
      kind: "hygiene",
      status: "queued",
      updatedAt: ago(MIN),
    })

    const statuses = new Map<string, string>([
      // The nightly `all` instance errored; the standalone `reflection` instance is still running.
      [await workflowInstanceId(`${base}-all`), "errored"],
      [await workflowInstanceId(`${base}-reflection`), "running"],
    ])
    const dream: WorkflowStatusHandle = {
      get: async (id) => {
        const status = statuses.get(id)
        if (status === undefined) throw new Error("not found")
        return { status: async () => ({ status }) }
      },
    }
    const result = await sweepIngest(s.deps(fakeBatchIngest({}).handle, dream))

    // consolidation: `all` errored, `consolidation` missing → lost. dedup: missing → lost.
    expect(result.dreamFailed.sort()).toEqual([base, `${base}-dedup`].sort())
    expect(dreamRow(s.sqlite, base)).toEqual({ status: "failure", error: "lost dispatch" })
    // reflection: the `reflection` instance is live → untouched.
    expect(dreamRow(s.sqlite, `${base}-reflection`).status).toBe("running")
    // fresh row → untouched.
    expect(dreamRow(s.sqlite, "dream-t1-20261201-hygiene").status).toBe("queued")
  })

  test("a row that changed after it was read is left alone", async () => {
    const s = setup()
    const old = ago(7 * 60 * MIN)
    seedRun(s.sqlite, { id: "dream-t1-x", kind: "consolidation", status: "queued", updatedAt: old })
    const dream: WorkflowStatusHandle = {
      get: async () => {
        // The run wakes up while the sweeper checks its instances.
        s.sqlite.run("UPDATE dream_runs SET status = 'running', updated_at = ? WHERE id = ?", [
          new Date().toISOString(),
          "dream-t1-x",
        ])
        throw new Error("not found")
      },
    }
    const result = await sweepIngest(s.deps(fakeBatchIngest({}).handle, dream))
    expect(result.dreamFailed).toEqual([])
    expect(dreamRow(s.sqlite, "dream-t1-x").status).toBe("running")
  })
})
