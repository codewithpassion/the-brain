/**
 * `runBatchIngestCore` — the platform-neutral document ingestion pipeline, MINUS entity
 * extraction (Phase 4 KG). Entity extraction is handled separately in apps/api so this core
 * can run in both the Worker (via runBatchIngest, which adds entity extraction) and the surface
 * catalog's inline fallback (which skips entity extraction). All steps use the frozen
 * `ScopedServices` chokepoints; no raw binding is ever touched here.
 *
 * The pipeline is split into plain phase functions (ruling 40), each fenced on the run's owner:
 *   - claim (`ScopedDB.claimIngest`): record the owner + payload, status → processing
 *   - `planAndInsertChunks`: read R2 → markdown → chunk + part plan → reuse or insert rows
 *   - `embedBatch`: embed ≤ EMBED_BATCH_SIZE chunks → one `upsertBatch` → mark embedded
 *   - `finalizeParts`: every part → indexed (D1 preview only; body stays in R2)
 *   - `markFailed`: root + parts → failed with `ingest_error`
 * `runBatchIngestCore` runs them in sequence under an `inline-<uuid>` owner; `runSteppedIngest`
 * runs them one per durable step for `BatchIngestWorkflow`. A run that lost its claim to a newer
 * owner writes nothing and ends quietly.
 */
import {
  type ChunkPart,
  chunkDocument,
  markdownPreview,
  type PlanPartsOptions,
  planParts,
  toMarkdown,
  UnsupportedContentTypeError,
} from "@brain/ingest"
import { EMBED_BATCH_SIZE, EMBEDDING_DIMS, EMBEDDING_MODEL } from "@brain/shared"
import type { IngestFamily } from "./scoped/db"
import type { ScopedServices } from "./services"

/** Per-document ingestion references — R2 keys only (cap-safe), never an inline body. */
export interface BatchIngestParams {
  documentId: string
  r2Key: string
  contentType: string
  scope?: string | null
  teamId?: string | null
  /** Chunk author (v3/W3) — set for a PRIVATE backing page so its author can search it. */
  userId?: string | null
  visibility?: string
  /** Path namespace mirrored onto every produced chunk (e.g. "/project/x"). */
  path?: string | null
  /**
   * Override the per-part ceilings (§4.3). Defaults to MAX_CHUNKS_PER_DOC / MAX_BODY_BYTES;
   * a caller (or canary) may shrink them to force an oversized-doc split.
   */
  partLimits?: PlanPartsOptions
  /**
   * When true, `runBatchIngest` SKIPS KG entity extraction for this document (v3/W3): an
   * AGENT-authored page's backing doc is searchable (chunks/FTS/vectors) but must NEVER emit
   * `sourceKind='chunk'` mentions — else the dream's own synthesis feeds the graph (anti-loop).
   * `runBatchIngestCore` never extracts, so this only gates the full `runBatchIngest` path.
   */
  skipEntityExtraction?: boolean
}

export interface BatchIngestResult {
  documentId: string
  chunkCount: number
  /** `superseded`: a newer owner claimed the document mid-run, so this run wrote nothing more. */
  status: "indexed" | "failed" | "superseded"
  /**
   * Child part `documents` ids materialized for an oversized split (§4.3), empty otherwise. The
   * caller runs KG entity extraction over these too, so a split doc's overflow chunks aren't
   * skipped (extraction is keyed per documentId).
   */
  partDocumentIds: string[]
}

/** One finalized part as the chunk step plans it: ids and counts only, never a body. */
export interface IngestPartPlan {
  documentId: string
  partIndex: number
  chunkCount: number
  /** `markdown_preview` for the part (bounded by `MARKDOWN_PREVIEW_MAX`). */
  preview: string
}

/**
 * The chunk step's output. It stays far below the 1 MiB step-output cap: part ids, counts,
 * previews and the ids of the chunks that still need embedding.
 */
export type IngestPlan =
  | { kind: "not-owner" }
  | { kind: "failed"; reason: "missing-body" | "unsupported" | "empty"; error: string }
  | { kind: "planned"; parts: IngestPartPlan[]; embedChunkIds: string[]; chunkCount: number }

/** Retry policy for every `BatchIngestWorkflow` step (about 8 minutes worst case per step). */
export const INGEST_STEP_CONFIG = {
  retries: { limit: 5, delay: "15 seconds", backoff: "exponential" },
} as const

/** The slice of `WorkflowStep` the stepped ingest needs (a fake in tests, the real step at deploy). */
export interface IngestStep {
  do<T>(name: string, config: typeof INGEST_STEP_CONFIG, callback: () => Promise<T>): Promise<T>
}

const chunkId = (documentId: string, chunkIndex: number): string => `${documentId}:${chunkIndex}`

/** Parse a `documents.tags` JSON column into a string[] (empty on null/malformed). */
const parseTags = (raw: string | null | undefined): string[] => {
  if (!raw) return []
  try {
    const v = JSON.parse(raw)
    return Array.isArray(v) ? (v as string[]) : []
  } catch {
    return []
  }
}

const errorMessage = (err: unknown): string => (err instanceof Error ? err.message : String(err))

/** A result that indexed nothing: superseded, or failed. */
const emptyResult = (
  documentId: string,
  status: BatchIngestResult["status"],
): BatchIngestResult => ({ documentId, chunkCount: 0, status, partDocumentIds: [] })

/** The `indexed` result of a finalized plan; `partDocumentIds` excludes the root. */
const indexedResult = (
  documentId: string,
  plan: Extract<IngestPlan, { kind: "planned" }>,
): BatchIngestResult => ({
  documentId,
  chunkCount: plan.chunkCount,
  status: "indexed",
  partDocumentIds: plan.parts.map((p) => p.documentId).filter((id) => id !== documentId),
})

/** An access tier: the visibility, team and author a chunk row carries. */
export interface ChunkTier {
  visibility: string
  teamId: string | null
  userId: string | null
}

/** The distinct access tiers of a family's live chunks (empty when it has none). */
export const liveChunkTiers = (family: IngestFamily): ChunkTier[] => {
  const tiers = new Map<string, ChunkTier>()
  for (const c of family.chunks) {
    if (c.deletedAt !== null) continue
    const tier = { visibility: c.visibility, teamId: c.teamId, userId: c.userId }
    tiers.set(JSON.stringify(tier), tier)
  }
  return [...tiers.values()]
}

/** A planned chunk row before insert. */
interface PlannedChunk {
  id: string
  documentId: string
  chunkIndex: number
  content: string
  headingPath: string | null
  tokenCount: number
  scope: string | null
  teamId: string | null
  userId: string | null
  visibility: string
  path: string | null
}

/**
 * True when the existing family can be kept as is: every live child sits on a planned part slug,
 * no planned child slug is held by a soft-deleted row, and every existing chunk id is planned with
 * the same content and tier. Anything else means the family must be rebuilt from scratch.
 */
const familyMatchesPlan = (
  family: IngestFamily,
  baseSlug: string,
  partCount: number,
  planned: Map<string, PlannedChunk>,
): boolean => {
  const plannedSlugs = new Set<string>()
  for (let i = 1; i < partCount; i++) plannedSlugs.add(`${baseSlug}-p${i}`)
  for (const child of family.children) {
    if (child.deletedAt !== null || !plannedSlugs.has(child.slug)) return false
  }
  for (const row of family.chunks) {
    const want = planned.get(row.id)
    if (
      want === undefined ||
      row.deletedAt !== null ||
      row.content !== want.content ||
      row.visibility !== want.visibility ||
      row.teamId !== want.teamId ||
      row.userId !== want.userId ||
      row.scope !== want.scope
    ) {
      return false
    }
  }
  return true
}

/**
 * Phase `chunk`: check ownership, read R2, chunk and plan parts, then reuse or (re)build the rows.
 * An existing child part is reused by its slug `${baseSlug}-pN`, and an existing chunk row that
 * matches the plan is reused; one already embedded with the current model is not embedded again.
 * If any existing row differs, the family's chunks, vectors, child rows and KG mentions are
 * removed (as supersede does) and fresh rows are inserted. Empty, unsupported or missing input is
 * returned as `failed`, never thrown, so a Workflow step does not retry it.
 */
export const planAndInsertChunks = async (
  services: ScopedServices,
  params: BatchIngestParams,
  owner: string,
): Promise<IngestPlan> => {
  const { documentId } = params
  if (!(await services.db.ownsIngest(documentId, owner))) return { kind: "not-owner" }

  const obj = await services.blobs.get(params.r2Key)
  if (obj === null) {
    return {
      kind: "failed",
      reason: "missing-body",
      error: `ingest: body not found in R2 at "${params.r2Key}"`,
    }
  }
  const raw = await obj.text()
  let markdown: string
  try {
    markdown = toMarkdown(raw, params.contentType)
  } catch (err) {
    if (err instanceof UnsupportedContentTypeError) {
      return { kind: "failed", reason: "unsupported", error: err.message }
    }
    throw err
  }
  if (markdown.trim().length === 0) {
    return { kind: "failed", reason: "empty", error: "ingest: document body is empty" }
  }

  // Chunk + part plan (§4.3). An oversized doc splits into parts that each honor
  // MAX_CHUNKS_PER_DOC / MAX_BODY_BYTES; each part becomes its OWN `documents` row.
  const docChunks = chunkDocument(markdown, { contentType: params.contentType })
  const parts = planParts(docChunks, params.partLimits)
  const parent = await services.db.getDocumentById(documentId)
  const baseSlug = parent?.slug ?? documentId

  const rowsFor = (partDocId: string, part: ChunkPart): PlannedChunk[] =>
    docChunks.slice(part.chunkStart, part.chunkEnd).map((chunk, index) => ({
      id: chunkId(partDocId, index),
      documentId: partDocId,
      chunkIndex: index,
      content: chunk.content,
      headingPath: chunk.headingPath,
      tokenCount: chunk.tokenCount,
      scope: params.scope ?? null,
      teamId: params.teamId ?? null,
      userId: params.userId ?? null,
      visibility: params.visibility ?? "world",
      path: params.path ?? null,
    }))

  // Plan rows against the parts that already have a row: the root, plus live children by slug.
  let family = await services.db.readIngestFamily(documentId)
  const childBySlug = new Map(
    family.children.filter((c) => c.deletedAt === null).map((c) => [c.slug, c.id]),
  )
  const knownOwner = (part: ChunkPart): string | undefined =>
    part.partIndex === 0 ? documentId : childBySlug.get(`${baseSlug}-p${part.partIndex}`)
  const planned = new Map<string, PlannedChunk>()
  for (const part of parts) {
    const partDocId = knownOwner(part)
    if (partDocId === undefined) continue
    for (const row of rowsFor(partDocId, part)) planned.set(row.id, row)
  }

  if (!familyMatchesPlan(family, baseSlug, parts.length, planned)) {
    const { chunkIds, partDocumentIds } = await services.db.hardDeleteDocumentChunks(documentId)
    if (chunkIds.length > 0) await services.vectors.deleteVectors(chunkIds)
    if (partDocumentIds.length > 0 || chunkIds.length > 0) {
      await services.graph.clearExtractionForFamily([documentId, ...partDocumentIds])
    }
    family = { children: [], chunks: [] }
  }

  const owners = await resolvePartOwners(services, params, documentId, parent, parts, family)
  const existing = new Map(family.chunks.map((row) => [row.id, row]))
  const embedChunkIds: string[] = []
  const partPlans: IngestPartPlan[] = []
  let chunkCount = 0
  for (const { documentId: partDocId, part } of owners) {
    const rows = rowsFor(partDocId, part)
    await services.db.insertChunks(rows.filter((row) => !existing.has(row.id)))
    for (const row of rows) {
      const prior = existing.get(row.id)
      const embedded =
        prior !== undefined && prior.embeddedAt !== null && prior.embeddingModel === EMBEDDING_MODEL
      if (!embedded) embedChunkIds.push(row.id)
    }
    chunkCount += rows.length
    const partText = rows.map((row) => row.content).join("\n\n")
    partPlans.push({
      documentId: partDocId,
      partIndex: part.partIndex,
      chunkCount: part.chunkCount,
      preview: partDocId === documentId ? markdownPreview(markdown) : markdownPreview(partText),
    })
  }
  return { kind: "planned", parts: partPlans, embedChunkIds, chunkCount }
}

/**
 * Phase `embed-<i>`: embed one batch of chunk ids and upsert the vectors in ONE call. Ownership is
 * checked before inference and again right before the upsert; the fenced D1 write also touches
 * the root's `updated_at` (the run's heartbeat). Each chunk must get one EMBEDDING_DIMS vector, or
 * the step throws and retries. Vectors never cross a step boundary. Returns false when a newer
 * owner holds the document (nothing was written).
 */
export const embedBatch = async (
  services: ScopedServices,
  rootId: string,
  owner: string,
  chunkIds: string[],
): Promise<boolean> => {
  if (!(await services.db.ownsIngest(rootId, owner))) return false
  const byId = new Map((await services.db.readChunksForEmbed(chunkIds)).map((r) => [r.id, r]))
  const rows = chunkIds.flatMap((id) => {
    const row = byId.get(id)
    return row === undefined ? [] : [row]
  })
  const vectors = rows.length > 0 ? await services.ai.embedForIndex(rows.map((r) => r.content)) : []
  if (vectors.length !== rows.length || vectors.some((v) => v.length !== EMBEDDING_DIMS)) {
    throw new Error(
      `ingest: expected ${rows.length} vectors of ${EMBEDDING_DIMS} values, got ${vectors.length}`,
    )
  }
  if (!(await services.db.ownsIngest(rootId, owner))) return false
  await services.vectors.upsertBatch(
    rows.map((row, i) => ({
      id: row.id,
      values: vectors[i] ?? [],
      scope: row.scope,
      teamId: row.teamId,
      visibility: row.visibility,
      embeddingModel: EMBEDDING_MODEL,
    })),
  )
  return services.db.updateChunkEmbeddings(
    rows.map((row) => row.id),
    rootId,
    owner,
    { embeddingModel: EMBEDDING_MODEL, embeddedAt: new Date().toISOString() },
  )
}

/**
 * Phase `finalize`: every part → `indexed` with its preview and chunk count, `ingest_error`
 * cleared. Children first and the root last, so a root reads `indexed` only once its parts are.
 * The root always records its part identity (0/N when split, null/null when not) so a
 * split→unsplit supersede doesn't leave stale values. Returns false when a newer owner holds it.
 */
export const finalizeParts = async (
  services: ScopedServices,
  rootId: string,
  owner: string,
  parts: IngestPartPlan[],
): Promise<boolean> => {
  const ingestedAt = new Date().toISOString()
  const split = parts.length > 1
  const ordered = [...parts].sort(
    (a, b) => Number(a.documentId === rootId) - Number(b.documentId === rootId),
  )
  for (const part of ordered) {
    const isRoot = part.documentId === rootId
    const landed = await services.db.fencedUpdateDocuments([part.documentId], rootId, owner, {
      status: "indexed",
      markdownPreview: part.preview,
      chunkCount: part.chunkCount,
      ingestedAt,
      ingestError: null,
      ...(isRoot ? { partIndex: split ? 0 : null, partCount: split ? parts.length : null } : {}),
    })
    if (!landed) return false
  }
  return true
}

/** Phase `mark-failed`: root and its live parts → `failed` with `ingest_error`, fenced. */
export const markFailed = async (
  services: ScopedServices,
  rootId: string,
  owner: string,
  error: string,
): Promise<boolean> => {
  const parts = await services.db.childPartDocIds(rootId, { liveOnly: true })
  return services.db.markIngestFailed([rootId, ...parts], rootId, owner, error)
}

/**
 * Inline ingest (local runs, the surface fallback and the `apps/api` suite): claims under
 * `inline-<uuid>` and runs the phases in sequence, with no entity extraction. Returns `indexed`,
 * `failed` for an empty body, or `superseded` when a newer owner took over. A missing body or
 * an unsupported content type marks the document failed and throws, as it always has; any other
 * error marks it failed and is rethrown.
 */
export const runBatchIngestCore = async (
  services: ScopedServices,
  params: BatchIngestParams,
): Promise<BatchIngestResult> => {
  const { documentId } = params
  const owner = `inline-${crypto.randomUUID()}`
  await services.db.claimIngest(documentId, owner, params)
  let plan: IngestPlan
  try {
    plan = await planAndInsertChunks(services, params, owner)
  } catch (err) {
    await markFailed(services, documentId, owner, errorMessage(err))
    throw err
  }
  if (plan.kind === "not-owner") return emptyResult(documentId, "superseded")
  if (plan.kind === "failed") {
    await markFailed(services, documentId, owner, plan.error)
    if (plan.reason === "unsupported") throw new UnsupportedContentTypeError(params.contentType)
    if (plan.reason === "missing-body") throw new Error(plan.error)
    return emptyResult(documentId, "failed")
  }
  try {
    for (let i = 0; i < plan.embedChunkIds.length; i += EMBED_BATCH_SIZE) {
      const batch = plan.embedChunkIds.slice(i, i + EMBED_BATCH_SIZE)
      if (!(await embedBatch(services, documentId, owner, batch))) {
        return emptyResult(documentId, "superseded")
      }
    }
    if (!(await finalizeParts(services, documentId, owner, plan.parts))) {
      return emptyResult(documentId, "superseded")
    }
    return indexedResult(documentId, plan)
  } catch (err) {
    await markFailed(services, documentId, owner, errorMessage(err))
    throw err
  }
}

/**
 * The stepped ingest `BatchIngestWorkflow` runs: `claim`, `chunk`, one `embed-<i>` per batch of
 * EMBED_BATCH_SIZE chunk ids (sliced from the cached `chunk` output, never re-queried), `finalize`,
 * then `extract-<docId>` for the root and each part unless `skipEntityExtraction`. `owner` is the
 * Workflow instance id. When `chunk`, an `embed-<i>` or `finalize` fails for good, or the input is
 * empty or unsupported, `mark-failed` records the error on the root and its parts and the run
 * ends. A lost ownership check ends it quietly: a newer owner exists. `extract` is non-fatal.
 */
export const runSteppedIngest = async (
  services: ScopedServices,
  params: BatchIngestParams,
  owner: string,
  step: IngestStep,
  extract?: (documentId: string) => Promise<unknown>,
): Promise<BatchIngestResult> => {
  const { documentId } = params
  await step.do("claim", INGEST_STEP_CONFIG, () =>
    services.db.claimIngest(documentId, owner, params),
  )

  let failure = ""
  let planned: Extract<IngestPlan, { kind: "planned" }> | null = null
  try {
    const plan = await step.do("chunk", INGEST_STEP_CONFIG, () =>
      planAndInsertChunks(services, params, owner),
    )
    if (plan.kind === "not-owner") return emptyResult(documentId, "superseded")
    if (plan.kind === "failed") {
      failure = plan.error
    } else {
      for (let i = 0; i * EMBED_BATCH_SIZE < plan.embedChunkIds.length; i++) {
        const batch = plan.embedChunkIds.slice(i * EMBED_BATCH_SIZE, (i + 1) * EMBED_BATCH_SIZE)
        const owned = await step.do(`embed-${i}`, INGEST_STEP_CONFIG, () =>
          embedBatch(services, documentId, owner, batch),
        )
        if (!owned) return emptyResult(documentId, "superseded")
      }
      const done = await step.do("finalize", INGEST_STEP_CONFIG, () =>
        finalizeParts(services, documentId, owner, plan.parts),
      )
      if (!done) return emptyResult(documentId, "superseded")
      planned = plan
    }
  } catch (err) {
    failure = errorMessage(err)
  }

  if (planned === null) {
    await step.do("mark-failed", INGEST_STEP_CONFIG, () =>
      markFailed(services, documentId, owner, failure),
    )
    return emptyResult(documentId, "failed")
  }

  const indexed = indexedResult(documentId, planned)
  if (extract !== undefined && params.skipEntityExtraction !== true) {
    for (const docId of [documentId, ...indexed.partDocumentIds]) {
      await step.do(`extract-${docId}`, INGEST_STEP_CONFIG, async () => {
        await extract(docId).catch((err: unknown) => {
          console.error("entity-extraction failed for", docId, err)
        })
        return true
      })
    }
  }
  return indexed
}

/**
 * Resolve each planned `ChunkPart` to the `documents` row that owns its chunks (§4.3). Part 0
 * reuses the original `documentId`; each additional part reuses a live child found by its slug
 * `${baseSlug}-pN` (a retried chunk step), else is materialized as a child row
 * (`parent_document_id` + `part_index` + `part_count`) inheriting the parent's scope/team/path.
 * A single-part doc returns just the original — no child rows, behaviour unchanged. `parent` is the
 * root row the chunk step already read.
 */
const resolvePartOwners = async (
  services: ScopedServices,
  params: BatchIngestParams,
  documentId: string,
  parent: Awaited<ReturnType<ScopedServices["db"]["getDocumentById"]>>,
  parts: ChunkPart[],
  family: IngestFamily,
): Promise<{ documentId: string; part: ChunkPart }[]> => {
  if (parts.length <= 1) {
    const only = parts[0]
    return only ? [{ documentId, part: only }] : []
  }
  const baseSlug = parent?.slug ?? documentId
  const baseFingerprint = parent?.fingerprint ?? documentId
  // Children inherit the parent's tags so the search tag-filter (which matches on documents.tags)
  // includes a child part's chunks; path is likewise inherited (see below).
  const baseTags = parseTags(parent?.tags)
  const liveChildren = new Map(
    family.children.filter((c) => c.deletedAt === null).map((c) => [c.slug, c.id]),
  )
  const owners: { documentId: string; part: ChunkPart }[] = []
  for (const part of parts) {
    if (part.partIndex === 0) {
      owners.push({ documentId, part })
      continue
    }
    const slug = `${baseSlug}-p${part.partIndex}`
    const reused = liveChildren.get(slug)
    if (reused !== undefined) {
      owners.push({ documentId: reused, part })
      continue
    }
    const childId = await services.db.insertDocument({
      slug,
      fingerprint: `${baseFingerprint}-p${part.partIndex}`,
      title: parent?.title ?? null,
      contentType: params.contentType,
      scope: params.scope ?? null,
      teamId: params.teamId ?? null,
      path: params.path ?? null,
      tags: baseTags,
      // Inherit provenance from the parent: `origin` keeps a split dream-insight's parts behind the
      // D2 anti-loop filter; `sourceId` so a child-part citation reports the parent's source, not null.
      origin: parent?.origin ?? null,
      sourceId: parent?.sourceId ?? null,
      status: "processing",
      parentDocumentId: documentId,
      partIndex: part.partIndex,
      partCount: parts.length,
    })
    owners.push({ documentId: childId, part })
  }
  return owners
}
