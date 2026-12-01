import { env } from "cloudflare:test"
import { type BrainBindings, createScopedServices, runBatchIngestCore } from "@brain/db"
import type { Principal } from "@brain/shared"
import { buildCatalog, type SurfaceContext } from "@brain/surface"
import { beforeAll, describe, expect, test } from "vitest"
import { seedChunk, seedMembership, seedOrg } from "./seed"

/**
 * Re-ingest keeps the access tier (real local D1 in workerd). Ingest defaults a tier-less document
 * to `world`, so `reprocess_document` and `update_document` must carry the existing chunks' tier
 * (visibility, team, author) into the new ingest. Otherwise a private document becomes visible to
 * the whole tenant. A document whose chunks disagree on the tier is refused, and for an update the
 * stored body is left unchanged.
 */

const env_ = env as unknown as BrainBindings
const TENANT = "tierT"
const AUTHOR = "tierAuthor"
const MEMBER = "tierMember"

const vec1024 = (): number[] => Array.from({ length: 1024 }, () => 0)

/** Fake Workers AI: one 1024-dim row per input text (embedding needs this shape). */
const fakeAi = {
  run: async (_model: string, inputs: Record<string, unknown>) => ({
    data: ((inputs.text as string[] | undefined) ?? [""]).map(() => vec1024()),
  }),
} as unknown as BrainBindings["AI"]

/** Fake Vectorize: accepts upserts and deletes, matches nothing (the FTS arm carries search). */
const fakeVectorize = {
  upsert: async (vectors: { id: string }[]) => ({
    mutationId: "fake",
    count: vectors.length,
    ids: vectors.map((v) => v.id),
  }),
  deleteByIds: async (ids: string[]) => ({ mutationId: "fake", count: ids.length }),
  query: async () => ({ count: 0, matches: [] }),
} as unknown as Vectorize

/** ctx.env WITHOUT BATCH_INGEST so the ops run the ingest pipeline inline. */
const ctxEnv = {
  ...env_,
  CHUNK_INDEX: fakeVectorize,
  ENTITY_INDEX: fakeVectorize,
  AI: fakeAi,
  AI_GATEWAY_ID: "test-gateway",
  BATCH_INGEST: undefined,
} as unknown as SurfaceContext["env"]

const principalFor = (userId: string, role: Principal["role"]): Principal => ({
  tenantId: TENANT,
  userId,
  teamIds: [],
  role,
  allowedScopes: "*",
  capabilities: role === "owner" ? ["read", "write", "admin"] : ["read", "write"],
  readOnly: false,
})

const author = principalFor(AUTHOR, "owner")
const member = principalFor(MEMBER, "member")

const ctxFor = (principal: Principal): SurfaceContext => ({
  principal,
  env: ctxEnv,
  waitUntil: () => {},
  surface: "mcp",
})

const catalog = buildCatalog()
const opNamed = (name: string) => {
  const op = catalog.find((o) => o.def.name === name)
  if (op === undefined) throw new Error(`no surface op ${name}`)
  return op
}
const reprocessOp = opNamed("reprocess_document")
const updateOp = opNamed("update_document")
const searchOp = opNamed("search")

/** Ingest a document with an explicit tier, the way a private (wiki/backing) document is created. */
const ingestWithTier = async (
  body: string,
  tier: { visibility: string; userId?: string | null },
): Promise<string> => {
  const services = createScopedServices(ctxEnv, author)
  const documentId = crypto.randomUUID()
  const r2Key = `documents/${documentId}`
  await services.db.insertDocument({
    id: documentId,
    slug: `tier-${documentId.slice(0, 8)}`,
    fingerprint: `fp-tier-${documentId}`,
    contentType: "text/markdown",
    bodyR2Key: r2Key,
    status: "pending",
  })
  await services.blobs.put(r2Key, body)
  const result = await runBatchIngestCore(services, {
    documentId,
    r2Key,
    contentType: "text/markdown",
    ...tier,
  })
  expect(result.status).toBe("indexed")
  return documentId
}

/** The (visibility, user_id) of every live chunk of a document. */
const liveTiers = async (documentId: string) =>
  (
    await env.DB.prepare(
      "SELECT visibility, user_id FROM chunks WHERE document_id = ? AND deleted_at IS NULL",
    )
      .bind(documentId)
      .all<{ visibility: string; user_id: string | null }>()
  ).results

const searchHits = async (principal: Principal, query: string): Promise<string[]> => {
  const out = (await searchOp.invoke(ctxFor(principal), { query, topK: 10 })) as {
    hits: { documentId: string }[]
  }
  return out.hits.map((h) => h.documentId)
}

const storedBody = async (documentId: string): Promise<string | null> => {
  const obj = await createScopedServices(ctxEnv, author).blobs.get(`documents/${documentId}`)
  return obj === null ? null : obj.text()
}

beforeAll(async () => {
  await seedOrg(TENANT, "tier-t")
  await seedMembership({ tenantId: TENANT, userId: AUTHOR })
  await seedMembership({ tenantId: TENANT, userId: MEMBER, role: "member" })
})

describe("re-ingest keeps the document's access tier", () => {
  test("reprocess_document keeps a private document private to its author", async () => {
    const docId = await ingestWithTier("the private reprocesstierneedle body", {
      visibility: "private",
      userId: AUTHOR,
    })
    // Non-vacuous: the author finds it and the other member does not, before the reprocess.
    expect(await searchHits(author, "reprocesstierneedle")).toContain(docId)
    expect(await searchHits(member, "reprocesstierneedle")).not.toContain(docId)

    const out = (await reprocessOp.invoke(ctxFor(author), { documentId: docId })) as {
      status: string
    }
    expect(out.status).toBe("indexed")

    const tiers = await liveTiers(docId)
    expect(tiers.length).toBeGreaterThan(0)
    for (const t of tiers) expect(t).toEqual({ visibility: "private", user_id: AUTHOR })
    expect(await searchHits(author, "reprocesstierneedle")).toContain(docId)
    expect(await searchHits(member, "reprocesstierneedle")).not.toContain(docId)
  })

  test("update_document keeps a private document private to its author", async () => {
    const docId = await ingestWithTier("the original updatetierneedle body", {
      visibility: "private",
      userId: AUTHOR,
    })

    const out = (await updateOp.invoke(ctxFor(author), {
      documentId: docId,
      content: "the rewritten updatetierneedle body with more words",
      contentType: "text/markdown",
    })) as { status: string }
    expect(out.status).toBe("indexed")

    const tiers = await liveTiers(docId)
    expect(tiers.length).toBeGreaterThan(0)
    for (const t of tiers) expect(t).toEqual({ visibility: "private", user_id: AUTHOR })
    expect(await searchHits(author, "rewritten updatetierneedle")).toContain(docId)
    expect(await searchHits(member, "rewritten updatetierneedle")).not.toContain(docId)
  })

  test("a document whose chunks disagree on the tier is refused by reprocess and update", async () => {
    const docId = await ingestWithTier("the mixed mixedtierneedle body", {
      visibility: "private",
      userId: AUTHOR,
    })
    // A second live chunk on a wider tier: the document no longer has one tier to keep.
    await seedChunk({
      id: `${docId}:mixed`,
      tenantId: TENANT,
      documentId: docId,
      visibility: "world",
      content: "a stray world chunk",
    })
    const before = await liveTiers(docId)

    await expect(reprocessOp.invoke(ctxFor(author), { documentId: docId })).rejects.toThrow(
      /disagree on the access tier/,
    )
    await expect(
      updateOp.invoke(ctxFor(author), {
        documentId: docId,
        content: "a replacement body that must not be stored",
        contentType: "text/markdown",
      }),
    ).rejects.toThrow(/disagree on the access tier/)

    // Nothing changed: the stored body and both chunks are as they were.
    expect(await storedBody(docId)).toBe("the mixed mixedtierneedle body")
    expect(await liveTiers(docId)).toEqual(before)
  })

  test("reprocess_document still re-ingests a world document as world", async () => {
    const docId = await ingestWithTier("the shared worldtierneedle body", { visibility: "world" })

    const out = (await reprocessOp.invoke(ctxFor(author), { documentId: docId })) as {
      status: string
    }
    expect(out.status).toBe("indexed")

    const tiers = await liveTiers(docId)
    expect(tiers.length).toBeGreaterThan(0)
    for (const t of tiers) expect(t).toEqual({ visibility: "world", user_id: null })
    expect(await searchHits(member, "worldtierneedle")).toContain(docId)
  })
})
