/**
 * `ScopedVectorize` — the ONLY way to touch a Vectorize V2 index (PRD §7.3/§7.4,
 * invariants 1, 3).
 *
 * Hard-wires `namespace = p.tenantId` (NEVER `userId`) on EVERY upsert AND query, so a
 * forgotten namespace is impossible — the caller never builds the raw query. `topK` is
 * capped at `VECTORIZE_TOPK_MAX` (100). `foldPartitionFilter` folds a restricted
 * `allowedScopes` grant into the metadata filter as `{scope:{$in:[...]}}` so the topK
 * budget is spent INSIDE the granted partition (the recall-cliff fix).
 *
 * Isolation does NOT rest on the namespace (invariant 3): Cloudflare does not document it
 * as a security boundary. Every id this returns is re-checked at the D1 gate
 * (`ScopedDB.getChunksByIds`), which drops anything cross-tenant. This wrapper returns
 * `{id, score}` only — no values, no metadata leave it.
 */
import type { Principal } from "@brain/shared"
import { VECTORIZE_TOPK_MAX } from "@brain/shared"

/** A scored vector match, stripped to the two fields the re-check needs. */
export interface VectorMatch {
  id: string
  score: number
}

/** Upsert input; the wrapper stamps `namespace`/`tenant_id` itself (callers cannot). */
export interface ScopedUpsert {
  id: string
  values: number[]
  /** Mirrored from the chunk; folded into the metadata filter for scope partitioning. */
  scope?: string | null
  /** Set only when `visibility = 'team'`. */
  teamId?: string | null
  visibility: string
  /** Carried for the re-embed migration (invariant 12); a stale-model vector is re-embedded. */
  embeddingModel: string
}

export interface ScopedVectorQuery {
  values: number[]
  topK: number
  filter?: VectorizeVectorMetadataFilter
}

const namedScopes = (value: VectorizeVectorMetadataFilter["scope"]): string[] => {
  if (typeof value === "string") return [value]
  if (value && typeof value === "object" && "$in" in value && Array.isArray(value.$in)) {
    return value.$in.filter((entry): entry is string => typeof entry === "string")
  }
  return []
}

export class ScopedVectorize {
  private readonly index: Vectorize
  private readonly p: Principal

  constructor(index: Vectorize, principal: Principal) {
    this.index = index
    this.p = principal
  }

  /**
   * Fold a restricted scope grant into the metadata filter (`{scope:{$in:[...]}}`) so a
   * single query covers any number of granted scopes. `'*'` passes the caller filter
   * through unchanged. Visibility is deliberately NOT folded — pushing it into Vectorize
   * would drop the principal's own private chunks the D1 re-check can never recover, so
   * visibility stays authoritative at D1.
   */
  foldPartitionFilter(
    filter?: VectorizeVectorMetadataFilter,
  ): VectorizeVectorMetadataFilter | undefined {
    if (this.p.allowedScopes === "*") return filter
    return { ...filter, scope: { $in: [...this.p.allowedScopes] } }
  }

  /** Reject an EXPLICIT scope filter that names a scope outside the grant (iter-2 fix). */
  private assertScopeAuthorized(filter?: VectorizeVectorMetadataFilter): void {
    if (!filter || this.p.allowedScopes === "*" || filter.scope === undefined) return
    const allowed = this.p.allowedScopes
    const bad = namedScopes(filter.scope).find((scope) => !allowed.includes(scope))
    if (bad !== undefined) {
      throw new Error(`scope '${bad}' not in allowedScopes`)
    }
  }

  /**
   * Query the index. `namespace = tenantId` is stamped here and cannot be forgotten;
   * `topK` is capped at 100. We request neither `returnValues` nor `returnMetadata:'all'`,
   * so the full topK=100 budget stays available even with a metadata filter. Returns
   * `{id, score}` only — the mandatory D1 re-check still runs downstream.
   */
  async query(input: ScopedVectorQuery): Promise<VectorMatch[]> {
    this.assertScopeAuthorized(input.filter)
    const res = await this.index.query(input.values, {
      topK: Math.min(input.topK, VECTORIZE_TOPK_MAX),
      namespace: this.p.tenantId,
      returnValues: false,
      returnMetadata: "indexed",
      ...(input.filter ? { filter: input.filter } : {}),
    })
    return res.matches.map((match) => ({ id: match.id, score: match.score }))
  }

  /**
   * Delete vectors by id (Phase 2 — document deletion + supersede). Batches calls to avoid
   * exceeding any per-call cap; each batch of VECTORIZE_DELETE_BATCH_SIZE ids is one
   * `deleteByIds` call. Vector ids are globally unique (UUID docId + ":"+chunkIdx), so no
   * namespace filter is required — only this tenant's vectors carry this tenant's doc UUID.
   */
  async deleteVectors(ids: string[]): Promise<void> {
    if (ids.length === 0) return
    // Vectorize `deleteByIds` rejects >100 ids per call (VECTOR_DELETE_ERROR 40007:
    // "too many ids in payload; max id count is 100"), so a doc with >100 chunks failed to
    // delete. Batch at the documented hard cap.
    const BATCH = 100
    for (let i = 0; i < ids.length; i += BATCH) {
      await this.index.deleteByIds(ids.slice(i, i + BATCH))
    }
  }

  /**
   * Fetch stored vector VALUES by id (Dream dedup D4 — reuse a page's already-embedded vectors so
   * the sweep doesn't re-embed under the per-invocation subrequest cap). Returns id→values for the
   * ids that exist; missing/stale ids are simply absent (caller re-embeds those). Batched at the
   * 100-id cap. Ids are globally-unique entity UUIDs the caller already owns (they came from a
   * tenant-scoped D1 read), so no namespace filter is needed.
   */
  async getByIds(ids: string[]): Promise<Map<string, number[]>> {
    const out = new Map<string, number[]>()
    if (ids.length === 0) return out
    const BATCH = 100
    for (let i = 0; i < ids.length; i += BATCH) {
      const rows = await this.index.getByIds(ids.slice(i, i + BATCH))
      for (const v of rows) if (v.values) out.set(v.id, [...v.values])
    }
    return out
  }

  /**
   * Upsert a vector. `namespace = tenantId` is hard-wired; `tenant_id` is also stamped
   * into metadata (belt-and-suspenders) alongside the scope/team/visibility/embedding_model
   * fields the metadata indexes and the re-embed migration read.
   */
  async upsert(vector: ScopedUpsert): Promise<void> {
    await this.index.upsert([this.stamp(vector)])
  }

  /**
   * Upsert a batch of vectors in ONE `index.upsert` call (ruling 40), stamped exactly like
   * `upsert`. The ingest embed step sends at most `EMBED_BATCH_SIZE` (50) per call, so a
   * transient Vectorize error retries one batch rather than one vector at a time.
   */
  async upsertBatch(vectors: ScopedUpsert[]): Promise<void> {
    if (vectors.length === 0) return
    await this.index.upsert(vectors.map((vector) => this.stamp(vector)))
  }

  /** The namespaced, metadata-stamped vector both upsert paths send. */
  private stamp(vector: ScopedUpsert): VectorizeVector {
    const metadata: Record<string, VectorizeVectorMetadata> = {
      tenant_id: this.p.tenantId,
      visibility: vector.visibility,
      embedding_model: vector.embeddingModel,
    }
    if (vector.scope != null) metadata.scope = vector.scope
    if (vector.teamId != null) metadata.team_id = vector.teamId
    return { id: vector.id, values: vector.values, namespace: this.p.tenantId, metadata }
  }
}
