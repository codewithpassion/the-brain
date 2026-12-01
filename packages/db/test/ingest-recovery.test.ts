import type { Database } from "bun:sqlite"
import { describe, expect, test } from "bun:test"
import { EMBEDDING_DIMS } from "@brain/shared"
import {
  embedBatch,
  finalizeParts,
  type IngestStep,
  markFailed,
  planAndInsertChunks,
  runBatchIngestCore,
  runSteppedIngest,
} from "../src/ingest"
import { ScopedDB } from "../src/scoped/db"
import { ScopedVectorize } from "../src/scoped/vectorize"
import type { ScopedServices } from "../src/services"
import { insertDoc, makeDb, principal, withBatch } from "./helpers"

/**
 * Ruling 40 / plan 4.3 "Ingest" tests: the stepped ingest over the real ScopedDB (bun:sqlite) and
 * the real ScopedVectorize over a fake index, driven through a fake `step` that retries like the
 * Workflow runtime (limit 5, no delay).
 */

// Each paragraph is longer than CHUNK_TARGET (1200), so every paragraph is its own chunk.
const para = (needle: string): string => `${needle} ${"lorem ipsum dolor ".repeat(80)}`
const markdownOf = (n: number): string =>
  Array.from({ length: n }, (_, i) => para(`needle${i}`)).join("\n\n")

const vec = (): number[] => Array.from({ length: EMBEDDING_DIMS }, () => 0.01)

/** A fake Vectorize index whose `upsert` throws 40041 for the first `failFirst` calls. */
const fakeIndex = (failFirst: number) => {
  const calls: number[] = []
  const index = {
    upsert: async (vectors: { id: string }[]) => {
      calls.push(vectors.length)
      if (calls.length <= failFirst) throw new Error("VECTOR_UPSERT_ERROR (code = 40041)")
      return { mutationId: "m" }
    },
    deleteByIds: async () => ({ mutationId: "d" }),
  }
  return { index: index as unknown as Vectorize, calls }
}

const p = principal({ tenantId: "t1", userId: "userA" })

const setup = (opts: { markdown: string; failFirst?: number }) => {
  const { sqlite, db } = makeDb()
  insertDoc(sqlite, { id: "doc-1", tenantId: "t1", slug: "root-slug" })
  const { index, calls: upserts } = fakeIndex(opts.failFirst ?? 0)
  const embeds: number[] = []
  const services = {
    db: new ScopedDB(withBatch(db), p),
    blobs: { get: async () => ({ text: async () => opts.markdown }) },
    vectors: new ScopedVectorize(index, p),
    graph: { clearExtractionForFamily: async () => {} },
    ai: {
      embedForIndex: async (texts: string[]) => {
        embeds.push(texts.length)
        return texts.map(() => vec())
      },
    },
  } as unknown as ScopedServices
  return { sqlite, services, upserts, embeds }
}

/** A fake `step` that retries each callback up to `retries.limit` times, like the runtime. */
const fakeStep = () => {
  const names: string[] = []
  const step: IngestStep = {
    do: async (name, config, callback) => {
      names.push(name)
      let lastError: unknown
      for (let attempt = 0; attempt <= config.retries.limit; attempt++) {
        try {
          return await callback()
        } catch (err) {
          lastError = err
        }
      }
      throw lastError
    },
  }
  return { step, names }
}

const docRows = (sqlite: Database) =>
  sqlite
    .query(
      `SELECT id, status, ingest_error AS error, ingest_workflow_id AS owner, chunk_count AS cc
       FROM documents ORDER BY COALESCE(part_index, 0)`,
    )
    .all() as {
    id: string
    status: string
    error: string | null
    owner: string | null
    cc: number | null
  }[]

const auditCount = (sqlite: Database): number =>
  (sqlite.query("SELECT COUNT(*) AS n FROM memory_audit").get() as { n: number }).n

const params = (extra: Record<string, unknown> = {}) => ({
  documentId: "doc-1",
  r2Key: "documents/doc-1",
  contentType: "text/markdown",
  ...extra,
})

describe("stepped ingest (ruling 40)", () => {
  test("a 40041 on the first upsert retries only that batch: one upsertBatch call per attempt, ends indexed", async () => {
    const { sqlite, services, upserts, embeds } = setup({ markdown: markdownOf(60), failFirst: 1 })
    const { step, names } = fakeStep()

    const result = await runSteppedIngest(services, params(), "wf-1", step)

    expect(result.status).toBe("indexed")
    expect(result.chunkCount).toBe(60)
    expect(names).toEqual(["claim", "chunk", "embed-0", "embed-1", "finalize"])
    // Batch 0 upserted twice (fail, then pass), batch 1 once; each call carries the whole batch.
    expect(upserts).toEqual([50, 50, 10])
    // Inference ran again only for the failed batch.
    expect(embeds).toEqual([50, 50, 10])
    expect(docRows(sqlite)[0]).toMatchObject({ status: "indexed", error: null, cc: 60 })
    const unembedded = sqlite
      .query("SELECT COUNT(*) AS n FROM chunks WHERE embedded_at IS NULL")
      .get() as { n: number }
    expect(unembedded.n).toBe(0)
  })

  test("an always-failing index ends failed with ingest_error, on the root and every part", async () => {
    const { sqlite, services, upserts } = setup({ markdown: markdownOf(3), failFirst: 1000 })
    const { step, names } = fakeStep()

    const result = await runSteppedIngest(
      services,
      params({ partLimits: { maxChunks: 1 } }),
      "wf-1",
      step,
    )

    expect(result.status).toBe("failed")
    expect(upserts).toHaveLength(6) // 1 try + 5 retries
    expect(names).toEqual(["claim", "chunk", "embed-0", "mark-failed"])
    const rows = docRows(sqlite)
    expect(rows).toHaveLength(3)
    for (const row of rows) {
      expect(row.status).toBe("failed")
      expect(row.error).toContain("40041")
    }
  })

  test("empty input goes straight to mark-failed without retries", async () => {
    const { sqlite, services } = setup({ markdown: "   " })
    const { step, names } = fakeStep()
    const result = await runSteppedIngest(services, params(), "wf-1", step)
    expect(result.status).toBe("failed")
    expect(names).toEqual(["claim", "chunk", "mark-failed"])
    expect(docRows(sqlite)[0]).toMatchObject({
      status: "failed",
      error: "ingest: document body is empty",
    })
  })

  test("a retried chunk step after a split reuses the child parts", async () => {
    const { sqlite, services } = setup({ markdown: markdownOf(3) })
    const split = params({ partLimits: { maxChunks: 1 } })
    await services.db.claimIngest("doc-1", "wf-1", split)

    const first = await planAndInsertChunks(services, split, "wf-1")
    const second = await planAndInsertChunks(services, split, "wf-1")

    if (first.kind !== "planned" || second.kind !== "planned") throw new Error("expected a plan")
    expect(second.parts.map((part) => part.documentId)).toEqual(
      first.parts.map((part) => part.documentId),
    )
    expect(docRows(sqlite)).toHaveLength(3)
    const chunkCount = sqlite.query("SELECT COUNT(*) AS n FROM chunks").get() as { n: number }
    expect(chunkCount.n).toBe(3)
    // Nothing was embedded yet, so the retry still embeds every chunk.
    expect(second.embedChunkIds).toHaveLength(3)
  })

  test("a family that no longer matches the plan is rebuilt (fresh children, old chunks gone)", async () => {
    const { sqlite, services } = setup({ markdown: markdownOf(3) })
    const split = params({ partLimits: { maxChunks: 1 } })
    await services.db.claimIngest("doc-1", "wf-1", split)
    const first = await planAndInsertChunks(services, split, "wf-1")
    // Same body, wider tier: every existing row now differs from the plan.
    const widened = params({ partLimits: { maxChunks: 1 }, visibility: "private", userId: "userA" })
    const second = await planAndInsertChunks(services, widened, "wf-1")

    if (first.kind !== "planned" || second.kind !== "planned") throw new Error("expected a plan")
    const firstChildren = first.parts.map((part) => part.documentId).filter((id) => id !== "doc-1")
    const secondChildren = second.parts
      .map((part) => part.documentId)
      .filter((id) => id !== "doc-1")
    expect(secondChildren.some((id) => firstChildren.includes(id))).toBe(false)
    const tiers = sqlite.query("SELECT DISTINCT visibility FROM chunks").all() as {
      visibility: string
    }[]
    expect(tiers).toEqual([{ visibility: "private" }])
  })

  test("a reused copied document makes no inference call", async () => {
    const { sqlite, services, upserts, embeds } = setup({ markdown: markdownOf(4) })
    // First ingest leaves embedded chunks behind, as a copied document has.
    await runBatchIngestCore(services, params())
    embeds.length = 0
    upserts.length = 0
    sqlite.run(
      "UPDATE documents SET status = 'processing', ingest_workflow_id = NULL WHERE id = 'doc-1'",
    )

    const { step, names } = fakeStep()
    const result = await runSteppedIngest(services, params(), "sweep-doc-1-1", step)

    expect(result.status).toBe("indexed")
    expect(embeds).toEqual([])
    expect(upserts).toEqual([])
    expect(names).toEqual(["claim", "chunk", "finalize"])
    expect(docRows(sqlite)[0]).toMatchObject({ status: "indexed", owner: "sweep-doc-1-1" })
  })

  test("a step after a newer claim writes nothing", async () => {
    const { sqlite, services, upserts, embeds } = setup({ markdown: markdownOf(3) })
    await services.db.claimIngest("doc-1", "old-run", params())
    const plan = await planAndInsertChunks(services, params(), "old-run")
    if (plan.kind !== "planned") throw new Error("expected a plan")

    await services.db.claimIngest("doc-1", "new-run", params())
    const audits = auditCount(sqlite)

    expect(await embedBatch(services, "doc-1", "old-run", plan.embedChunkIds)).toBe(false)
    expect(await finalizeParts(services, "doc-1", "old-run", plan.parts)).toBe(false)
    expect(await markFailed(services, "doc-1", "old-run", "boom")).toBe(false)
    expect(await planAndInsertChunks(services, params(), "old-run")).toEqual({ kind: "not-owner" })

    expect(embeds).toEqual([])
    expect(upserts).toEqual([])
    expect(auditCount(sqlite)).toBe(audits)
    expect(docRows(sqlite)[0]).toMatchObject({
      status: "processing",
      owner: "new-run",
      error: null,
    })
    const embedded = sqlite
      .query("SELECT COUNT(*) AS n FROM chunks WHERE embedded_at IS NOT NULL")
      .get() as { n: number }
    expect(embedded.n).toBe(0)
  })

  test("entity extraction runs for the root and every part, and is skipped for skipEntityExtraction", async () => {
    const split = params({ partLimits: { maxChunks: 1 } })

    const a = setup({ markdown: markdownOf(3) })
    const extracted: string[] = []
    const run = fakeStep()
    const result = await runSteppedIngest(a.services, split, "wf-1", run.step, async (docId) => {
      extracted.push(docId)
    })
    expect(result.partDocumentIds).toHaveLength(2)
    expect(extracted).toEqual(["doc-1", ...result.partDocumentIds])
    expect(run.names.filter((n) => n.startsWith("extract-"))).toEqual(
      extracted.map((id) => `extract-${id}`),
    )

    const b = setup({ markdown: markdownOf(3) })
    const skipped: string[] = []
    const runB = fakeStep()
    await runSteppedIngest(
      b.services,
      { ...split, skipEntityExtraction: true },
      "wf-1",
      runB.step,
      async (docId) => {
        skipped.push(docId)
      },
    )
    expect(skipped).toEqual([])
    expect(runB.names.some((n) => n.startsWith("extract-"))).toBe(false)
  })

  test("the inline path claims under inline-<uuid> and records the payload", async () => {
    const { sqlite, services } = setup({ markdown: markdownOf(2) })
    await runBatchIngestCore(services, params())
    const row = sqlite
      .query("SELECT status, ingest_workflow_id AS owner, ingest_payload AS payload FROM documents")
      .get() as { status: string; owner: string; payload: string }
    expect(row.status).toBe("indexed")
    expect(row.owner).toMatch(/^inline-/)
    expect(JSON.parse(row.payload)).toMatchObject({ documentId: "doc-1", r2Key: "documents/doc-1" })
  })
})
