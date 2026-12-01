/**
 * `ScopedDB` — the ONLY way to read tenant D1 data (PRD §7.3/§7.4, invariants 1–4, 8).
 *
 * Constructed from a Drizzle SQLite database + a `Principal`. Every method injects
 * `tenant_id = p.tenantId` (invariant 1) and routes visibility-bearing reads through
 * `scopePredicate` + `visibilityPredicate` (invariants 5, 8). There is NO raw-SQL
 * passthrough: the only way out is the typed predicate methods below.
 *
 * The load-bearing security property is the **D1 re-check** (invariant 3): ids handed
 * back from a Vectorize OR FTS arm are JOINed back to the live, scoped base table; any
 * id that is cross-tenant / out-of-scope / out-of-visibility / soft-deleted is silently
 * DROPPED (drop-don't-error — no existence leak, no throw). Isolation does NOT rest on
 * the Vectorize namespace; it rests here.
 *
 * Typed on the portable `BaseSQLiteDatabase` base so the SAME query builder runs against
 * D1 (`drizzle-orm/d1`, runtime) and bun:sqlite (`drizzle-orm/bun-sqlite`, tests).
 *
 * WRITE PATH (deferred): tenant-injecting write methods land with the ingestion/
 * governance phases and MUST go through `db.batch([...])` (invariant 11) — no interactive
 * cross-await transaction, no raw passthrough. This file ships the read chokepoints only.
 */
import type { Principal } from "@brain/shared"
import { CHUNK_DB_BATCH_SIZE, EMBEDDING_DIMS, EMBEDDING_MODEL } from "@brain/shared"
import { and, desc, eq, inArray, isNull, or, type SQL, sql } from "drizzle-orm"
import type { BatchItem } from "drizzle-orm/batch"
import { alias, type BaseSQLiteDatabase } from "drizzle-orm/sqlite-core"
import {
  chunks,
  documents,
  facts,
  memoryRecallTraces,
  memoryUsePolicy,
  pages,
  tokenSpend,
} from "../schema"
import { sqlStartsWith } from "../sql-utils"
import { type AuditSpec, batchWithAudit } from "./audit"
import {
  notSoftExpired,
  notSoftExpiredSql,
  scopePredicate,
  visibilityPredicate,
} from "./predicates"

/** Alias of `documents` for the parent-part JOIN (§4.3 citation → parent resolution, W4.5). */
const parentDocAlias = alias(documents, "parent_doc")

/**
 * Alias of `pages` for the backing-document → PAGE reverse-map (v3/W3). A chunk whose (root) document
 * is a page's backing doc cites the PAGE slug, not the raw doc slug — uniform for wiki/entity backing
 * docs (where the slugs already match) AND the shared insight document (page slug `insights/<k>` wins
 * over the doc slug `insight-<k>-<fp>`). NULL for a non-page-backed document (citation unchanged).
 */
const citePageAlias = alias(pages, "cite_page")

/** Both `drizzle-orm/d1` (async) and `drizzle-orm/bun-sqlite` (sync) satisfy this. */
export type BrainDrizzle = BaseSQLiteDatabase<"sync" | "async", unknown>

/** A runnable Drizzle insert/update/delete statement, for atomic batch execution. */
type BatchStatement = BatchItem<"sqlite">

/**
 * The atomicity primitive (invariant 11). D1 exposes `.batch([...])`, which runs all the
 * statements in ONE all-or-nothing transaction — the only sanctioned way to write (no
 * interactive cross-await transaction). The portable read base type does not declare it;
 * the runtime D1 binding and the workerd canary's `drizzle(env.DB)` both have it natively,
 * and the bun:sqlite unit tests inject an equivalent `.batch` shim (a synchronous
 * `db.transaction`) so the SAME all-or-nothing semantics hold there.
 */
interface BatchCapable {
  batch(statements: [BatchStatement, ...BatchStatement[]]): Promise<unknown>
}

/**
 * Optional filter applied during the D1 re-check (recheckChunks). Both predicates join to
 * the already-inner-joined `documents` table, so they scope retrieval by namespace/tag.
 */
export interface ScopedSearchFilter {
  /** Restrict to documents whose path equals or is a child of this prefix. */
  path?: string
  /** Restrict to documents whose tags JSON array contains this exact value. */
  tag?: string
}

/**
 * Normalize a path namespace string:
 *   - Collapse duplicate slashes, ensure a leading "/", remove trailing "/".
 *   - Returns null for absent/empty input.
 * Examples: "project/x" → "/project/x", "/project/x/" → "/project/x"
 */
export const normalizePath = (raw: string | null | undefined): string | null => {
  if (!raw) return null
  const trimmed = raw.trim()
  if (!trimmed) return null
  let p = trimmed.replace(/\/+/g, "/")
  if (!p.startsWith("/")) p = `/${p}`
  if (p.length > 1 && p.endsWith("/")) p = p.slice(0, -1)
  return p
}

/** `insertDocument` input — `tenantId` is NEVER accepted; the chokepoint forces it. */
export interface InsertDocumentInput {
  id?: string
  slug: string
  fingerprint: string
  title?: string | null
  scope?: string | null
  teamId?: string | null
  contentType?: string | null
  bodyR2Key?: string | null
  markdownPreview?: string | null
  status?: string
  sourceId?: string | null
  sourceKind?: string | null
  sourceUri?: string | null
  ingestedVia?: string | null
  tags?: string[] | null
  path?: string | null
  /** Provenance marker; `'dream'` flags a reflection insight (D2 anti-loop D-i2). Default NULL. */
  origin?: string | null
  /** Oversized-upload split (§4.3): the root document this part belongs to. Default NULL (a root). */
  parentDocumentId?: string | null
  /** 0-based part index within the split. Default NULL (an un-split document). */
  partIndex?: number | null
  /** Total parts in the split. Default NULL (an un-split document). */
  partCount?: number | null
}

/** `insertChunks` per-row input — `tenantId` is NEVER accepted; the chokepoint forces it. */
export interface InsertChunkInput {
  id: string
  documentId: string
  chunkIndex: number
  content: string
  scope?: string | null
  teamId?: string | null
  userId?: string | null
  visibility?: string
  headingPath?: string | null
  tokenCount?: number | null
  chunkSource?: string | null
}

/** `updateChunkEmbedding` patch — marks a chunk embedded (or records an embed failure). */
export interface UpdateChunkEmbeddingInput {
  embeddingModel: string
  embeddedAt: string
  embedError?: string | null
}

/**
 * `updateDocumentStatus` patch — drives a `documents` row through its lifecycle
 * (`pending → processing → indexed | failed`, §4.11). `tenant_id` is NEVER accepted; the
 * chokepoint scopes the UPDATE to the principal's tenant. Optional fields are written only
 * when present (so a status flip never clobbers the preview/chunk_count).
 */
export interface UpdateDocumentStatusInput {
  status: string
  markdownPreview?: string | null
  chunkCount?: number | null
  bodyR2Key?: string | null
  ingestedAt?: string | null
  /** Oversized-upload split (§4.3): stamp the root's own part identity at finalize. */
  partIndex?: number | null
  partCount?: number | null
}

/**
 * `recordSpend` input — one increment into the per-tenant `token_spend` ledger (the
 * window+model row). `tenant_id` is FORCED from the Principal; the cost cap reads it back
 * through `readWindowSpendNeurons` (invariant 16). Attribution-only in v1.
 */
export interface RecordSpendInput {
  /** Spend window key, e.g. `'2026-06'` (monthly) or `'YYYY-MM-DD'`. */
  window: string
  model: string
  surface?: string | null
  inputTokens?: number
  outputTokens?: number
  /** `@cf/`-neuron accounting (v1 billed unit). */
  neurons: number
}

/** `upsertMemoryPolicy` input — `trust_grade` lives ONLY here (invariant 6). */
export interface UpsertMemoryPolicyInput {
  trustGrade: string
  scopes: readonly string[]
  expiresAt?: string | null
}

/** `appendRecallTrace` input — append-only; `tenantId`/`userId`/`at` are stamped here. */
export interface RecallTraceInput {
  query: string
  targetId: string
  score: number
  clientId: string
  /** Epoch-ms; defaults to `Date.now()` at write time. */
  at?: number
}

/** A chunk row after the re-check JOIN-back (the citation-bearing projection). */
export interface ScopedChunk {
  id: string
  documentId: string
  content: string
  headingPath: string | null
  chunkSource: string | null
  embeddedAt: string | null
  embeddingModel: string
  updatedAt: string
  slug: string
  title: string | null
  sourceId: string | null
  /** LEFT-JOINed from `memory_use_policy`, default `'evidence'` (invariant 6). */
  trustGrade: string
}

/** A fact row after the scoped + visibility-gated read. */
export interface ScopedFact {
  id: number
  entitySlug: string | null
  fact: string
  kind: string
  visibility: string
  notability: string
  validFrom: string
  source: string
}

/** A fenced document patch (ruling 40): the status patch plus the recorded ingest error. */
export interface FencedDocumentPatch extends UpdateDocumentStatusInput {
  ingestError?: string | null
}

/** A chunk as the ingest embed step needs it (visibility-agnostic, write path only). */
export interface ChunkForEmbed {
  id: string
  content: string
  scope: string | null
  teamId: string | null
  visibility: string
}

/** A root's split family as the ingest chunk step sees it (soft-deleted rows included). */
export interface IngestFamily {
  children: { id: string; slug: string; partIndex: number | null; deletedAt: string | null }[]
  chunks: {
    id: string
    documentId: string
    content: string
    scope: string | null
    teamId: string | null
    userId: string | null
    visibility: string
    embeddedAt: string | null
    embeddingModel: string
    deletedAt: string | null
  }[]
}

/** A document row after the scoped read (documents have NO visibility column). */
export interface ScopedDocument {
  id: string
  slug: string
  title: string | null
  scope: string | null
  status: string
  fingerprint: string
}

/** The single break-glass event handed to the audit/alert sink. */
export interface BreakGlassEvent {
  tenantId: string
  actorUserId: string
  actorRole: string
  targetIds: string[]
  reason: string
}

/**
 * Sink for an audited+alerted break-glass read (invariant 8). Injected at construction;
 * if absent, `breakGlass` fails closed — an UNAUDITED break-glass is impossible by
 * construction. The real sink writes a `memory_audit` row in the same `db.batch` as the
 * read and fires a high-severity alert (wired in a later phase).
 */
export type BreakGlassAudit = (event: BreakGlassEvent) => Promise<void>

const visibilityCols = {
  chunk: { visibility: chunks.visibility, teamId: chunks.teamId, userId: chunks.userId },
  fact: { visibility: facts.visibility, teamId: facts.teamId, userId: facts.userId },
} as const

/** Quote each whitespace term so a hostile query cannot inject FTS5 operators. */
const sanitizeFts = (query: string): string =>
  query
    .split(/\s+/)
    .map((term) => term.replace(/["()*]/g, "").trim())
    .filter(Boolean)
    .map((term) => `"${term}"`)
    .join(" ")

export class ScopedDB {
  private readonly db: BrainDrizzle
  private readonly p: Principal
  private readonly audit: BreakGlassAudit | undefined

  constructor(db: BrainDrizzle, principal: Principal, audit?: BreakGlassAudit) {
    this.db = db
    this.p = principal
    this.audit = audit
  }

  /**
   * The re-check projection: chunk + its citation fields + LEFT-JOINed trust_grade. For a chunk
   * belonging to a child part of an oversized split (§4.3, W4.5), the citation fields resolve to
   * the PARENT document (COALESCE over the `parentDoc` alias) so a hit surfaces ONE coherent
   * source (`slug`/`title`/`documentId` of the user-facing doc), not `slug-p3`. Un-split docs have
   * `parent_document_id = NULL`, so COALESCE falls through to the doc's own fields (unchanged).
   */
  private chunkProjection() {
    return {
      id: chunks.id,
      documentId: sql<string>`COALESCE(${documents.parentDocumentId}, ${chunks.documentId})`,
      content: chunks.content,
      headingPath: chunks.headingPath,
      chunkSource: chunks.chunkSource,
      embeddedAt: chunks.embeddedAt,
      embeddingModel: chunks.embeddingModel,
      updatedAt: chunks.updatedAt,
      // W3: a page-backed document's chunk cites the PAGE slug (reverse-map via pages.document_id).
      slug: sql<string>`COALESCE(${citePageAlias.slug}, ${parentDocAlias.slug}, ${documents.slug})`,
      title: sql<
        string | null
      >`COALESCE(${citePageAlias.title}, ${parentDocAlias.title}, ${documents.title})`,
      sourceId: sql<string | null>`COALESCE(${parentDocAlias.sourceId}, ${documents.sourceId})`,
      trustGrade: sql<string>`COALESCE(${memoryUsePolicy.trustGrade}, 'evidence')`,
    }
  }

  /**
   * The mandatory D1 re-check (invariant 3). JOIN the candidate ids back to the live
   * `chunks` base table (tenant + scope + soft-delete + visibility), INNER-JOIN
   * `documents` on `(id, tenant_id)`, LEFT-JOIN the trust sidecar. Any id failing ANY
   * predicate is simply absent from the result — dropped, never errored. The id list is
   * chunked into `CHUNK_DB_BATCH_SIZE` groups to respect D1's 100 bound-param cap
   * (invariant 11). `breakGlass` drops only the visibility arm; tenant + scope stay.
   * Optional `filter` restricts by document path prefix and/or tag (via json_each).
   */
  private async recheckChunks(
    ids: string[],
    breakGlass = false,
    filter?: ScopedSearchFilter,
  ): Promise<ScopedChunk[]> {
    if (ids.length === 0) return []
    // `parentDocAlias` (module-level) is the PARENT document of a split doc's child part (§4.3,
    // W4.5) — LEFT-JOINed so a child-part chunk's citation resolves to the parent (COALESCE in
    // chunkProjection). NULL for un-split docs (parent_document_id IS NULL), projection unchanged.
    const out: ScopedChunk[] = []
    for (let i = 0; i < ids.length; i += CHUNK_DB_BATCH_SIZE) {
      const batch = ids.slice(i, i + CHUNK_DB_BATCH_SIZE)
      const rows = await this.db
        .select(this.chunkProjection())
        .from(chunks)
        .innerJoin(
          documents,
          and(eq(documents.id, chunks.documentId), eq(documents.tenantId, chunks.tenantId)),
        )
        .leftJoin(
          parentDocAlias,
          and(
            eq(parentDocAlias.id, documents.parentDocumentId),
            eq(parentDocAlias.tenantId, documents.tenantId),
          ),
        )
        // W3 reverse-map: the page whose backing doc is this chunk's ROOT document (index ix_pages_document).
        .leftJoin(
          citePageAlias,
          and(
            eq(
              citePageAlias.documentId,
              sql`COALESCE(${documents.parentDocumentId}, ${documents.id})`,
            ),
            eq(citePageAlias.tenantId, documents.tenantId),
            isNull(citePageAlias.deletedAt),
          ),
        )
        .leftJoin(
          memoryUsePolicy,
          and(
            eq(memoryUsePolicy.targetId, chunks.id),
            eq(memoryUsePolicy.tenantId, chunks.tenantId),
          ),
        )
        .where(
          and(
            eq(chunks.tenantId, this.p.tenantId),
            inArray(chunks.id, batch),
            isNull(chunks.deletedAt),
            isNull(documents.deletedAt), // exclude soft-deleted document's chunks (D1 — Deliverable 1)
            scopePredicate(this.p, chunks.scope),
            breakGlass ? undefined : visibilityPredicate(this.p, visibilityCols.chunk),
            // path filter on the INNER-JOINed documents table:
            // exact match OR true child (e.g. /project matches /project/x but not /projectfoo).
            // LIKE-free (`sqlStartsWith`): D1 caps LIKE patterns at 50 bytes, so `LIKE ${path}/%`
            // throws on long paths.
            filter?.path !== undefined
              ? or(
                  eq(documents.path, filter.path),
                  sqlStartsWith(documents.path, `${filter.path}/`),
                )
              : undefined,
            // tag filter: document's JSON tags array contains this exact value (exact element match).
            filter?.tag !== undefined
              ? sql`EXISTS (SELECT 1 FROM json_each(${documents.tags}) WHERE value = ${filter.tag})`
              : undefined,
          ),
        )
      out.push(...rows)
    }
    return out
  }

  /** Re-check a set of ids (from a vector OR FTS arm) → the surviving scoped chunk rows. */
  async getChunksByIds(ids: string[], filter?: ScopedSearchFilter): Promise<ScopedChunk[]> {
    return this.recheckChunks(ids, false, filter)
  }

  /** Same re-check, keyed by id for the caller to re-attach vector/FTS scores by id. */
  async hydrateChunks(
    ids: string[],
    filter?: ScopedSearchFilter,
  ): Promise<Map<string, ScopedChunk>> {
    const rows = await this.recheckChunks(ids, false, filter)
    return new Map(rows.map((row) => [row.id, row]))
  }

  /** Scoped + visibility-gated fact read (invariant 8); only live (`expired_at IS NULL`) rows. */
  async readFacts(opts?: { entitySlug?: string }): Promise<ScopedFact[]> {
    return this.db
      .select({
        id: facts.id,
        entitySlug: facts.entitySlug,
        fact: facts.fact,
        kind: facts.kind,
        visibility: facts.visibility,
        notability: facts.notability,
        validFrom: facts.validFrom,
        source: facts.source,
      })
      .from(facts)
      .where(
        and(
          eq(facts.tenantId, this.p.tenantId),
          isNull(facts.expiredAt),
          notSoftExpired(facts.validUntil, new Date().toISOString()), // D5 decay soft-expire
          scopePredicate(this.p, facts.scope),
          visibilityPredicate(this.p, visibilityCols.fact),
          opts?.entitySlug ? eq(facts.entitySlug, opts.entitySlug) : undefined,
        ),
      )
  }

  /**
   * Instruction-grade facts (W2 session-context snapshot): active facts carrying a
   * `memory_use_policy.trust_grade = 'instruction'` (invariant 6 — trust lives ONLY there). Same
   * tenant + scope + visibility gate + active (not expired/soft-expired/superseded/consolidated) as
   * every fact read; the JOIN keys on `target_id = CAST(id AS TEXT)`.
   */
  async readInstructionFacts(limit = 20): Promise<ScopedFact[]> {
    const now = new Date().toISOString()
    return this.db
      .select({
        id: facts.id,
        entitySlug: facts.entitySlug,
        fact: facts.fact,
        kind: facts.kind,
        visibility: facts.visibility,
        notability: facts.notability,
        validFrom: facts.validFrom,
        source: facts.source,
      })
      .from(facts)
      .innerJoin(
        memoryUsePolicy,
        and(
          eq(memoryUsePolicy.tenantId, facts.tenantId),
          eq(memoryUsePolicy.targetId, sql`CAST(${facts.id} AS TEXT)`),
          eq(memoryUsePolicy.trustGrade, "instruction"),
        ),
      )
      .where(
        and(
          eq(facts.tenantId, this.p.tenantId),
          isNull(facts.expiredAt),
          isNull(facts.supersededBy),
          isNull(facts.consolidatedInto),
          notSoftExpired(facts.validUntil, now),
          scopePredicate(this.p, facts.scope),
          visibilityPredicate(this.p, visibilityCols.fact),
        ),
      )
      .orderBy(desc(facts.createdAt), desc(facts.id)) // fully deterministic under LIMIT (id tiebreak)
      .limit(limit)
  }

  /**
   * The newest timestamp across the session-context snapshot's inputs (W2 cheap staleness check):
   * a fact CREATED, FORGOTTEN (`expired_at`), or DECAYED (`valid_until`), OR an instruction-promotion
   * (`memory_use_policy.updated_at`). If the snapshot's own `created_at` is ≥ this, the cron skips
   * re-assembly. Two tenant-scoped MAX reads (facts is indexed by `(tenant, created_at)`).
   */
  async snapshotInputWatermark(): Promise<string | null> {
    const [factRows, policyRows] = await Promise.all([
      this.db
        .select({
          v: sql<
            string | null
          >`MAX(MAX(COALESCE(${facts.createdAt}, '')), MAX(COALESCE(${facts.expiredAt}, '')), MAX(COALESCE(${facts.validUntil}, '')))`,
        })
        .from(facts)
        .where(eq(facts.tenantId, this.p.tenantId)),
      this.db
        .select({ v: sql<string | null>`MAX(${memoryUsePolicy.updatedAt})` })
        .from(memoryUsePolicy)
        .where(eq(memoryUsePolicy.tenantId, this.p.tenantId)),
    ])
    const candidates = [factRows[0]?.v, policyRows[0]?.v].filter(
      (v): v is string => typeof v === "string" && v.length > 0,
    )
    return candidates.length > 0 ? candidates.reduce((a, b) => (a > b ? a : b)) : null
  }

  /** Scoped document read — live docs only (`deleted_at IS NULL`). Tenant + scope gated. */
  async listDocuments(opts?: { status?: string }): Promise<ScopedDocument[]> {
    return this.db
      .select({
        id: documents.id,
        slug: documents.slug,
        title: documents.title,
        scope: documents.scope,
        status: documents.status,
        fingerprint: documents.fingerprint,
      })
      .from(documents)
      .where(
        and(
          eq(documents.tenantId, this.p.tenantId),
          isNull(documents.deletedAt), // live docs only
          // v3/W3: a page's backing document (sourceKind='page') is an internal search index, not a
          // user-facing document — never list it (the wiki page is the user-facing surface).
          sql`(${documents.sourceKind} IS NULL OR ${documents.sourceKind} <> 'page')`,
          scopePredicate(this.p, documents.scope),
          opts?.status ? eq(documents.status, opts.status) : undefined,
        ),
      )
  }

  /**
   * Point-lookup by slug on the `(tenant_id, slug)` unique index — O(1), not a full scan.
   * Used by the backfill consumer's idempotent recovery path AND the Phase-2 supersede check.
   * Returns BOTH live and soft-deleted rows (slug is still "occupied" when deleted, so callers
   * can handle resurrection). No scope predicate — internal recovery lookup (the system principal
   * has `allowedScopes: '*'`); tenant isolation is enforced by `this.p.tenantId`.
   */
  async getDocumentBySlug(
    slug: string,
  ): Promise<{ id: string; status: string; fingerprint: string; deletedAt: string | null } | null> {
    const rows = await this.db
      .select({
        id: documents.id,
        status: documents.status,
        fingerprint: documents.fingerprint,
        deletedAt: documents.deletedAt,
      })
      .from(documents)
      .where(and(eq(documents.tenantId, this.p.tenantId), eq(documents.slug, slug)))
      .limit(1)
    return rows[0] ?? null
  }

  /**
   * Return live Phase-2 obsidian docs (sourceKind='obsidian', deleted_at IS NULL) for a given
   * sourceId — used by the deletion-reconcile step to diff vault vs DB and soft-delete vanished
   * notes. Phase-1 docs (slug starts with 'bf-') are excluded by the sourceKind filter.
   */
  async getDocumentsBySource(sourceId: string): Promise<{ id: string; slug: string }[]> {
    return this.db
      .select({ id: documents.id, slug: documents.slug })
      .from(documents)
      .where(
        and(
          eq(documents.tenantId, this.p.tenantId),
          eq(documents.sourceId, sourceId),
          eq(documents.sourceKind, "obsidian"),
          isNull(documents.deletedAt),
        ),
      )
  }

  /**
   * Point-lookup by id — returns the full live document row for a single tenant-scoped doc,
   * or `null` when the id is missing, cross-tenant, or soft-deleted. Used by the dashboard
   * get/reprocess/update ops (which need bodyR2Key, contentType, chunkCount, tags, etc.).
   * No scope predicate — the caller holds a tenant-scoped principal; scope is returned as a
   * field so the surface op can mirror it into re-ingest params (same pattern as getDocumentBySlug).
   */
  async getDocumentById(documentId: string): Promise<{
    id: string
    slug: string
    title: string | null
    status: string
    contentType: string | null
    bodyR2Key: string | null
    fingerprint: string
    scope: string | null
    path: string | null
    tags: string | null
    origin: string | null
    sourceId: string | null
    chunkCount: number | null
    createdAt: string | null
    updatedAt: string | null
  } | null> {
    const rows = await this.db
      .select({
        id: documents.id,
        slug: documents.slug,
        title: documents.title,
        status: documents.status,
        contentType: documents.contentType,
        bodyR2Key: documents.bodyR2Key,
        fingerprint: documents.fingerprint,
        scope: documents.scope,
        path: documents.path,
        tags: documents.tags,
        origin: documents.origin,
        sourceId: documents.sourceId,
        chunkCount: documents.chunkCount,
        createdAt: documents.createdAt,
        updatedAt: documents.updatedAt,
      })
      .from(documents)
      .where(
        and(
          eq(documents.tenantId, this.p.tenantId),
          eq(documents.id, documentId),
          isNull(documents.deletedAt),
        ),
      )
      .limit(1)
    return rows[0] ?? null
  }

  /**
   * A backing document's sync fields by id, INCLUDING soft-deleted rows (v3/W3). Unlike
   * `getDocumentById` (live only), this lets `syncBackingDoc` find a soft-deleted backing doc after
   * a page delete → RESURRECT it (supersede + `deleted_at=null`) instead of a fresh INSERT that would
   * collide on the unique `(tenant,slug)`/`(tenant,scope,fingerprint)` indexes (they span soft-deletes).
   */
  async getBackingDocById(documentId: string): Promise<{
    id: string
    fingerprint: string
    status: string
    bodyR2Key: string | null
    deletedAt: string | null
    updatedAt: string | null
  } | null> {
    const rows = await this.db
      .select({
        id: documents.id,
        fingerprint: documents.fingerprint,
        status: documents.status,
        bodyR2Key: documents.bodyR2Key,
        deletedAt: documents.deletedAt,
        updatedAt: documents.updatedAt,
      })
      .from(documents)
      .where(and(eq(documents.tenantId, this.p.tenantId), eq(documents.id, documentId)))
      .limit(1)
    return rows[0] ?? null
  }

  /**
   * Audited break-glass read of chunks across the visibility tier (invariant 8). Fails
   * CLOSED: non-owner/admin → throws; missing audit sink → throws (no unaudited path).
   * NEVER bypasses `tenant_id` or `scopePredicate` — it only drops the visibility arm.
   */
  async breakGlass(ids: string[], reason: string): Promise<ScopedChunk[]> {
    if (this.p.role !== "owner" && this.p.role !== "admin") {
      throw new Error("break-glass denied: requires owner or admin role")
    }
    if (!this.audit) {
      throw new Error("break-glass denied: no audit sink configured")
    }
    await this.audit({
      tenantId: this.p.tenantId,
      actorUserId: this.p.userId,
      actorRole: this.p.role,
      targetIds: ids,
      reason,
    })
    return this.recheckChunks(ids, true)
  }

  /**
   * FTS5 keyword arm for chunks (invariant 4). MATCH stays PURE TEXT against the
   * external-content `chunks_fts` table (which carries no tenant_id); the result JOINs
   * back to the scoped `chunks` base table **by rowid** (`content_rowid='rowid'`), where
   * tenant + soft-delete + scope are re-checked BEFORE any id leaves. Returns ids only —
   * the caller still hydrates through the full re-check above. A MATCH-then-unscoped-read
   * is impossible through this API.
   */
  async ftsChunkIds(query: string, topK: number): Promise<string[]> {
    const match = sanitizeFts(query)
    if (match.length === 0) return []
    const scopeFragment =
      this.p.allowedScopes === "*"
        ? sql``
        : sql` AND c.scope IN (${sql.join(
            [...this.p.allowedScopes].map((scope) => sql`${scope}`),
            sql`, `,
          )})`
    const statement = sql`
      SELECT c.id AS id
      FROM chunks_fts f
      JOIN chunks c ON c.rowid = f.rowid
      WHERE chunks_fts MATCH ${match}
        AND c.tenant_id = ${this.p.tenantId}
        AND c.deleted_at IS NULL${scopeFragment}
      ORDER BY bm25(chunks_fts)
      LIMIT ${topK}`
    try {
      const rows = await this.db.all<{ id: string }>(statement)
      return rows.map((row) => row.id)
    } catch {
      return []
    }
  }

  /**
   * FTS5 keyword arm for facts (invariant 4). Unlike chunks/entities, `facts_fts` is
   * `content_rowid='id'` (facts' INTEGER AUTOINCREMENT pk), so the JOIN-back is **by id**
   * (`f.rowid` IS `facts.id`) — NOT by the chunks-style rowid. Tenant + scope + visibility
   * + live (`expired_at IS NULL`) are re-checked on the base table before any id leaves.
   */
  async ftsFactIds(
    query: string,
    topK: number,
    includeSuperseded = false,
    includeSoftExpired = false,
  ): Promise<number[]> {
    const match = sanitizeFts(query)
    if (match.length === 0) return []
    const scopeFragment =
      this.p.allowedScopes === "*"
        ? sql``
        : sql` AND x.scope IN (${sql.join(
            [...this.p.allowedScopes].map((scope) => sql`${scope}`),
            sql`, `,
          )})`
    const teamFragment =
      this.p.teamIds.length > 0
        ? sql` OR (x.visibility = 'team' AND x.team_id IN (${sql.join(
            [...this.p.teamIds].map((team) => sql`${team}`),
            sql`, `,
          )}))`
        : sql``
    // Hide Dream-superseded/consolidated facts by default (parity with SessionStore.recall — so
    // the keyword arm doesn't starve the visible top-K with rows the default view would drop).
    const activeFragment = includeSuperseded
      ? sql``
      : sql` AND x.superseded_by IS NULL AND x.consolidated_into IS NULL`
    // Soft-expiry is a SEPARATE axis from includeSuperseded — revealed only by includeSoftExpired.
    const softExpireFragment = includeSoftExpired
      ? sql``
      : sql` AND ${notSoftExpiredSql("x", new Date().toISOString())}`
    const statement = sql`
      SELECT x.id AS id
      FROM facts_fts f
      JOIN facts x ON x.id = f.rowid
      WHERE facts_fts MATCH ${match}
        AND x.tenant_id = ${this.p.tenantId}
        AND x.expired_at IS NULL${activeFragment}${softExpireFragment}${scopeFragment}
        AND (x.visibility = 'world'
             OR (x.visibility = 'private' AND x.user_id = ${this.p.userId})${teamFragment})
      ORDER BY bm25(facts_fts)
      LIMIT ${topK}`
    try {
      const rows = await this.db.all<{ id: number }>(statement)
      return rows.map((row) => row.id)
    } catch {
      return []
    }
  }

  // ── WRITE PATH (invariants 1, 10, 11) ────────────────────────────────────────
  // tenant_id is ALWAYS forced from the Principal, NEVER read from the caller's payload.
  // Every MUTATING method funnels through `batchWithAudit`, so its `memory_audit` row is
  // physically un-skippable — written in the SAME `db.batch` as its change (invariant 10),
  // all-or-nothing (invariant 11). There is NO generic `exec`/raw `batch` passthrough: the
  // only writes are the typed methods below, so an un-scoped or un-audited write is
  // impossible by construction. The lone audit-exempt path is the append-only recall trace
  // (`appendRecallTrace*`), which IS itself the audit-grade record (invariant 10) — it
  // carries no separate audit row and is not gated by `readOnly` (a read-only principal's
  // `think` still emits traces off the read path).

  /** Authorize an EXPLICIT scope on a write; `'*'` may name any scope, else it must be granted. */
  private assertScopeAllowed(scope: string): void {
    if (this.p.allowedScopes === "*") {
      return
    }
    if (!this.p.allowedScopes.includes(scope)) {
      throw new Error(`scope '${scope}' not in this principal's allowedScopes`)
    }
  }

  /** Run statements atomically (invariant 11). See `BatchCapable` for the D1/test seam. */
  private async commitBatch(statements: BatchStatement[]): Promise<void> {
    const [first, ...rest] = statements
    if (first === undefined) {
      return
    }
    await (this.db as unknown as BatchCapable).batch([first, ...rest])
  }

  /**
   * The single funnel for every mutating write (invariant 10). Rejects a read-only
   * principal, builds the `memory_audit` row with `tenant_id` + actor `user_id` FORCED
   * from the Principal (never the caller), and commits it in the SAME batch as the change
   * — so the change and its audit either both land or neither does.
   */
  private async batchWithAudit(statements: BatchStatement[], audit: AuditSpec): Promise<void> {
    await batchWithAudit(this.db, this.p, statements, audit)
  }

  /**
   * Insert a `documents` row with `tenant_id` + authorship `user_id` forced; returns the id.
   * An explicit `scope`/`teamId` is authorized against the Principal first. Audited in-batch.
   */
  async insertDocument(doc: InsertDocumentInput): Promise<string> {
    if (doc.scope) {
      this.assertScopeAllowed(doc.scope)
    }
    if (doc.teamId && !this.p.teamIds.includes(doc.teamId)) {
      throw new Error(`team '${doc.teamId}' not in this principal's teamIds`)
    }
    const id = doc.id ?? crypto.randomUUID()
    const now = new Date().toISOString()
    const insert = this.db.insert(documents).values({
      id,
      tenantId: this.p.tenantId, // forced
      userId: this.p.userId, // authorship forced
      teamId: doc.teamId ?? null,
      scope: doc.scope ?? null,
      slug: doc.slug,
      title: doc.title ?? null,
      contentType: doc.contentType ?? null,
      bodyR2Key: doc.bodyR2Key ?? null,
      markdownPreview: doc.markdownPreview ?? null,
      status: doc.status ?? "pending",
      fingerprint: doc.fingerprint,
      sourceId: doc.sourceId ?? null,
      sourceKind: doc.sourceKind ?? null,
      sourceUri: doc.sourceUri ?? null,
      ingestedVia: doc.ingestedVia ?? null,
      tags: doc.tags !== null && doc.tags !== undefined ? JSON.stringify(doc.tags) : "[]",
      path: doc.path ?? null,
      origin: doc.origin ?? null,
      parentDocumentId: doc.parentDocumentId ?? null,
      partIndex: doc.partIndex ?? null,
      partCount: doc.partCount ?? null,
      createdAt: now,
      updatedAt: now,
    })
    await this.batchWithAudit([insert], { action: "document.insert", targetId: id })
    return id
  }

  /**
   * Insert `chunks` rows with `tenant_id` forced, in batches of `CHUNK_DB_BATCH_SIZE` (10).
   * Each row is its OWN insert statement (~15 bound params), so every statement stays well
   * under D1's per-statement 100-param cap; a batch is 10 inserts + 1 audit row. The
   * `chunks_fts` shadow is kept in step by the DB triggers — never written here. Embedding
   * columns are seeded to the locked model/dims; `embedded_at` stays NULL until
   * `updateChunkEmbedding`. Returns the inserted ids in order.
   */
  async insertChunks(rows: InsertChunkInput[]): Promise<string[]> {
    if (rows.length === 0) {
      return []
    }
    const now = new Date().toISOString()
    for (let i = 0; i < rows.length; i += CHUNK_DB_BATCH_SIZE) {
      const slice = rows.slice(i, i + CHUNK_DB_BATCH_SIZE)
      const statements = slice.map((row) =>
        this.db
          .insert(chunks)
          .values({
            id: row.id,
            tenantId: this.p.tenantId, // forced
            documentId: row.documentId,
            scope: row.scope ?? null,
            teamId: row.teamId ?? null,
            userId: row.userId ?? null,
            visibility: row.visibility ?? "world",
            chunkIndex: row.chunkIndex,
            content: row.content,
            headingPath: row.headingPath ?? null,
            tokenCount: row.tokenCount ?? null,
            chunkSource: row.chunkSource ?? null,
            embeddingModel: EMBEDDING_MODEL,
            embeddingDims: EMBEDDING_DIMS,
            updatedAt: now,
          })
          // Idempotent on PK conflict: a resume of a partially-processed doc re-inserts the
          // same chunk ids (chunkId = documentId:index, deterministic). The pre-existing rows
          // are already correct — skipping is safe; the embed step runs regardless (upsert).
          .onConflictDoNothing(),
      )
      await this.batchWithAudit(statements, {
        action: "chunk.insert",
        targetId: slice[0]?.documentId ?? null,
        diff: JSON.stringify({ count: slice.length }),
      })
    }
    return rows.map((row) => row.id)
  }

  /**
   * Mark a chunk embedded (or record an embed failure). The WHERE is `tenant_id`-scoped, so
   * the update can never touch another tenant's chunk. Audited in-batch.
   */
  async updateChunkEmbedding(chunkId: string, patch: UpdateChunkEmbeddingInput): Promise<void> {
    const update = this.db
      .update(chunks)
      .set({
        embeddingModel: patch.embeddingModel,
        embeddedAt: patch.embeddedAt,
        embedError: patch.embedError ?? null,
      })
      .where(and(eq(chunks.id, chunkId), eq(chunks.tenantId, this.p.tenantId)))
    await this.batchWithAudit([update], { action: "chunk.embed", targetId: chunkId })
  }

  /**
   * Drive a `documents` row through its ingestion lifecycle (§4.11). The WHERE is
   * `tenant_id`-scoped so the update can never touch another tenant's document. Audited
   * in-batch. Only the fields present in `patch` are written (no clobber of preview/count).
   */
  async updateDocumentStatus(documentId: string, patch: UpdateDocumentStatusInput): Promise<void> {
    const update = this.db
      .update(documents)
      .set({
        status: patch.status,
        ...(patch.markdownPreview !== undefined ? { markdownPreview: patch.markdownPreview } : {}),
        ...(patch.chunkCount !== undefined ? { chunkCount: patch.chunkCount } : {}),
        ...(patch.bodyR2Key !== undefined ? { bodyR2Key: patch.bodyR2Key } : {}),
        ...(patch.ingestedAt !== undefined ? { ingestedAt: patch.ingestedAt } : {}),
        ...(patch.partIndex !== undefined ? { partIndex: patch.partIndex } : {}),
        ...(patch.partCount !== undefined ? { partCount: patch.partCount } : {}),
        updatedAt: new Date().toISOString(),
      })
      .where(and(eq(documents.id, documentId), eq(documents.tenantId, this.p.tenantId)))
    await this.batchWithAudit([update], {
      action: "document.status",
      targetId: documentId,
      diff: JSON.stringify({ status: patch.status }),
    })
  }

  // ── INGEST OWNERSHIP (ruling 40) ──────────────────────────────────────────
  //
  // The owner lives only on the ROOT document (`ingest_workflow_id`); split parts are fenced
  // through it. Every fenced write adds `EXISTS (root row with this owner)`, so a run that lost
  // its claim to a newer one writes nothing. Owner ids are unique per claim (a Workflow instance
  // id, `inline-<uuid>`, or `sweep-<docId>-<n>` won by a conditional update), so "did my write
  // land" is answered by re-reading ownership after the batch: ownership only ever moves forward.

  /** The fence predicate: the root still records `owner`. */
  private ingestFence(rootId: string, owner: string): SQL {
    return sql`EXISTS (SELECT 1 FROM documents AS fence WHERE fence.id = ${rootId} AND fence.tenant_id = ${this.p.tenantId} AND fence.ingest_workflow_id = ${owner})`
  }

  /**
   * Claim a document's ingest for `owner` (last writer wins): records the owner and the payload it
   * was claimed with, sets `processing`, and touches `updated_at`. Audited in-batch.
   */
  async claimIngest(documentId: string, owner: string, payload: object): Promise<void> {
    const update = this.db
      .update(documents)
      .set({
        ingestWorkflowId: owner,
        ingestPayload: JSON.stringify(payload),
        status: "processing",
        updatedAt: new Date().toISOString(),
      })
      .where(and(eq(documents.id, documentId), eq(documents.tenantId, this.p.tenantId)))
    await this.batchWithAudit([update], {
      action: "document.ingestClaim",
      targetId: documentId,
      diff: JSON.stringify({ owner }),
    })
  }

  /** True when the root document still records `owner` as its ingest owner. */
  async ownsIngest(rootId: string, owner: string): Promise<boolean> {
    const rows = await this.db
      .select({ id: documents.id })
      .from(documents)
      .where(
        and(
          eq(documents.id, rootId),
          eq(documents.tenantId, this.p.tenantId),
          eq(documents.ingestWorkflowId, owner),
        ),
      )
      .limit(1)
    return rows.length > 0
  }

  /**
   * Sweeper claim: hand the root to `newOwner` and record `attempts`, ONLY if it still holds
   * `observedOwner` (null-safe) and is a live `pending`/`processing` row. `updated_at` is left
   * alone so `syncBackingDoc` still sees the doc as stuck. The win is decided by the UPDATE's
   * changed rows (`.returning()`), so two overlapping sweeps cannot both claim; the audit row is
   * written after a win.
   */
  async sweepClaimIngest(
    documentId: string,
    observedOwner: string | null,
    newOwner: string,
    attempts: number,
  ): Promise<boolean> {
    if (this.p.readOnly) throw new Error("write denied: read-only principal")
    const won = await this.db
      .update(documents)
      .set({ ingestWorkflowId: newOwner, ingestAttempts: attempts })
      .where(
        and(
          eq(documents.id, documentId),
          eq(documents.tenantId, this.p.tenantId),
          isNull(documents.deletedAt),
          inArray(documents.status, ["pending", "processing"]),
          sql`${documents.ingestWorkflowId} IS ${observedOwner}`,
        ),
      )
      .returning({ id: documents.id })
    if (won.length === 0) return false
    await this.batchWithAudit([], {
      action: "document.ingestSweepClaim",
      targetId: documentId,
      diff: JSON.stringify({ from: observedOwner, owner: newOwner, attempts }),
    })
    return true
  }

  /**
   * Fenced status patch over `docIds` (the root and/or its parts). Writes nothing, not even an
   * audit row, when `owner` no longer holds the root. Returns whether the write landed.
   */
  async fencedUpdateDocuments(
    docIds: string[],
    rootId: string,
    owner: string,
    patch: FencedDocumentPatch,
  ): Promise<boolean> {
    if (docIds.length === 0 || !(await this.ownsIngest(rootId, owner))) return false
    const update = this.db
      .update(documents)
      .set({
        status: patch.status,
        ...(patch.markdownPreview !== undefined ? { markdownPreview: patch.markdownPreview } : {}),
        ...(patch.chunkCount !== undefined ? { chunkCount: patch.chunkCount } : {}),
        ...(patch.bodyR2Key !== undefined ? { bodyR2Key: patch.bodyR2Key } : {}),
        ...(patch.ingestedAt !== undefined ? { ingestedAt: patch.ingestedAt } : {}),
        ...(patch.partIndex !== undefined ? { partIndex: patch.partIndex } : {}),
        ...(patch.partCount !== undefined ? { partCount: patch.partCount } : {}),
        ...(patch.ingestError !== undefined ? { ingestError: patch.ingestError } : {}),
        updatedAt: new Date().toISOString(),
      })
      .where(
        and(
          inArray(documents.id, docIds),
          eq(documents.tenantId, this.p.tenantId),
          this.ingestFence(rootId, owner),
        ),
      )
    await this.batchWithAudit([update], {
      action: "document.status",
      targetId: rootId,
      diff: JSON.stringify({ status: patch.status, docs: docIds.length, owner }),
    })
    return this.ownsIngest(rootId, owner)
  }

  /**
   * Fenced: mark `chunkIds` embedded and touch the root's `updated_at` (the run's heartbeat) in
   * one audited batch. Returns whether the write landed.
   */
  async updateChunkEmbeddings(
    chunkIds: string[],
    rootId: string,
    owner: string,
    patch: UpdateChunkEmbeddingInput,
  ): Promise<boolean> {
    if (!(await this.ownsIngest(rootId, owner))) return false
    const statements: BatchStatement[] = []
    if (chunkIds.length > 0) {
      statements.push(
        this.db
          .update(chunks)
          .set({
            embeddingModel: patch.embeddingModel,
            embeddedAt: patch.embeddedAt,
            embedError: patch.embedError ?? null,
          })
          .where(
            and(
              inArray(chunks.id, chunkIds),
              eq(chunks.tenantId, this.p.tenantId),
              this.ingestFence(rootId, owner),
            ),
          ),
      )
    }
    statements.push(
      this.db
        .update(documents)
        .set({ updatedAt: new Date().toISOString() })
        .where(
          and(
            eq(documents.id, rootId),
            eq(documents.tenantId, this.p.tenantId),
            eq(documents.ingestWorkflowId, owner),
          ),
        ),
    )
    await this.batchWithAudit(statements, {
      action: "chunk.embed",
      targetId: rootId,
      diff: JSON.stringify({ count: chunkIds.length, owner }),
    })
    return this.ownsIngest(rootId, owner)
  }

  /** Fenced: set `docIds` to `failed` with `ingest_error`. Returns whether the write landed. */
  async markIngestFailed(
    docIds: string[],
    rootId: string,
    owner: string,
    error: string,
  ): Promise<boolean> {
    return this.fencedUpdateDocuments(docIds, rootId, owner, {
      status: "failed",
      ingestError: error,
    })
  }

  /**
   * Chunks by id for the ingest embed step. Visibility-AGNOSTIC like `ReembedStore` (the run must
   * embed private and team chunks too); `tenant_id` is still forced and soft-deleted rows dropped.
   * Write path only: never hand these rows to a caller as search results.
   */
  async readChunksForEmbed(chunkIds: string[]): Promise<ChunkForEmbed[]> {
    if (chunkIds.length === 0) return []
    const out: ChunkForEmbed[] = []
    for (let i = 0; i < chunkIds.length; i += CHUNK_DB_BATCH_SIZE * 5) {
      const rows = await this.db
        .select({
          id: chunks.id,
          content: chunks.content,
          scope: chunks.scope,
          teamId: chunks.teamId,
          visibility: chunks.visibility,
        })
        .from(chunks)
        .where(
          and(
            inArray(chunks.id, chunkIds.slice(i, i + CHUNK_DB_BATCH_SIZE * 5)),
            eq(chunks.tenantId, this.p.tenantId),
            isNull(chunks.deletedAt),
          ),
        )
      out.push(...rows)
    }
    return out
  }

  /**
   * A root's split family for the ingest chunk step: its child part rows and every chunk row of
   * the root and those children, soft-deleted ones included (they still hold the deterministic
   * chunk ids). Tenant-forced, visibility-agnostic.
   */
  async readIngestFamily(rootId: string): Promise<IngestFamily> {
    const children = await this.db
      .select({
        id: documents.id,
        slug: documents.slug,
        partIndex: documents.partIndex,
        deletedAt: documents.deletedAt,
      })
      .from(documents)
      .where(and(eq(documents.tenantId, this.p.tenantId), eq(documents.parentDocumentId, rootId)))
    const docIds = [rootId, ...children.map((child) => child.id)]
    const familyChunks = await this.db
      .select({
        id: chunks.id,
        documentId: chunks.documentId,
        content: chunks.content,
        scope: chunks.scope,
        teamId: chunks.teamId,
        userId: chunks.userId,
        visibility: chunks.visibility,
        embeddedAt: chunks.embeddedAt,
        embeddingModel: chunks.embeddingModel,
        deletedAt: chunks.deletedAt,
      })
      .from(chunks)
      .where(and(eq(chunks.tenantId, this.p.tenantId), inArray(chunks.documentId, docIds)))
    return { children, chunks: familyChunks }
  }

  // ── DOCUMENT LIFECYCLE (Phase 2 — deletion + supersede) ───────────────────

  /**
   * Soft-delete a document and ALL its live chunks in ONE audited batch (Deliverable 1).
   * The document row is marked `deleted_at = now`; all live (`deleted_at IS NULL`) chunks
   * for that doc are likewise soft-deleted. Returns the chunk ids that were live at the time
   * of deletion so the caller can drop the corresponding Vectorize vectors off-batch.
   * Tenant isolation is FORCED on every WHERE; the operation is a no-op if the document is
   * already deleted (the UPDATE with `WHERE deleted_at IS NULL` touches zero rows).
   */
  async softDeleteDocument(
    documentId: string,
  ): Promise<{ chunkIds: string[]; partDocumentIds: string[] }> {
    // §4.3 (W4.5): an oversized doc is split into child part rows (parent_document_id = this id).
    // Cascade the soft-delete to those live children so deleting the parent doesn't orphan live,
    // searchable part rows/chunks. `partDocumentIds` is returned so the caller can also clear the
    // KG mentions extracted from each part. The doc set = the target + its live children.
    const partDocumentIds = await this.childPartDocIds(documentId, { liveOnly: true })
    const docIds = [documentId, ...partDocumentIds]

    // SELECT live chunk ids across the whole set (needed for Vectorize deletion off-batch).
    const liveRows = await this.db
      .select({ id: chunks.id })
      .from(chunks)
      .where(
        and(
          eq(chunks.tenantId, this.p.tenantId),
          inArray(chunks.documentId, docIds),
          isNull(chunks.deletedAt),
        ),
      )
    const chunkIds = liveRows.map((r) => r.id)

    const now = new Date().toISOString()
    const deleteDocs = this.db
      .update(documents)
      .set({ deletedAt: now, updatedAt: now })
      .where(
        and(
          eq(documents.tenantId, this.p.tenantId),
          inArray(documents.id, docIds),
          isNull(documents.deletedAt), // idempotent: already-deleted doc → no-op
        ),
      )
    const deleteChunks = this.db
      .update(chunks)
      .set({ deletedAt: now })
      .where(
        and(
          eq(chunks.tenantId, this.p.tenantId),
          inArray(chunks.documentId, docIds),
          isNull(chunks.deletedAt), // idempotent: already-deleted chunks → no-op
        ),
      )
    await this.batchWithAudit([deleteDocs, deleteChunks], {
      action: "document.softDelete",
      targetId: documentId,
    })
    return { chunkIds, partDocumentIds }
  }

  /** Child part document ids of an oversized split (§4.3, W4.5). `liveOnly` excludes soft-deleted. */
  private async childPartDocIds(
    documentId: string,
    opts: { liveOnly: boolean },
  ): Promise<string[]> {
    const rows = await this.db
      .select({ id: documents.id })
      .from(documents)
      .where(
        and(
          eq(documents.tenantId, this.p.tenantId),
          eq(documents.parentDocumentId, documentId),
          opts.liveOnly ? isNull(documents.deletedAt) : undefined,
        ),
      )
    return rows.map((r) => r.id)
  }

  /**
   * Hard-delete ALL chunk rows for a document (Phase 2 — supersede path). Used instead of
   * soft-delete because chunk ids are deterministic (`${docId}:${chunkIndex}`): soft-deleted
   * rows still occupy the PK, so `insertChunks` (which uses `onConflictDoNothing`) would
   * silently skip re-inserting new content into the same ids. Hard-delete frees the PK space
   * so the re-ingest can write fresh chunks with the same ids. FTS5 DELETE triggers fire for
   * each removed row, keeping the FTS shadow in sync. Returns the deleted chunk ids for
   * Vectorize cleanup (called BEFORE this method to avoid orphan-vector leaks).
   */
  async hardDeleteDocumentChunks(
    documentId: string,
  ): Promise<{ chunkIds: string[]; partDocumentIds: string[] }> {
    // §4.3 (W4.5): a re-ingest on the supersede path re-splits the doc and creates FRESH child
    // part rows. The OLD children must be removed here — otherwise their chunks orphan AND the
    // deterministic child slug (`${parentSlug}-pN`) collides on the unique (tenant, slug) index,
    // failing the re-split. So this deletes ALL chunks (the parent's own + every child's) and the
    // child DOC rows. The parent doc row is kept — updateDocumentForSupersede updates it in place.
    // `partDocumentIds` is returned so the caller can clear the OLD parts' KG mentions before re-ingest.
    const partDocumentIds = await this.childPartDocIds(documentId, { liveOnly: false })
    const docIds = [documentId, ...partDocumentIds]

    // SELECT all chunk ids (live + soft-deleted) across the set before deletion for Vectorize cleanup.
    const allRows = await this.db
      .select({ id: chunks.id })
      .from(chunks)
      .where(and(eq(chunks.tenantId, this.p.tenantId), inArray(chunks.documentId, docIds)))
    const chunkIds = allRows.map((r) => r.id)

    const statements: BatchStatement[] = []
    if (chunkIds.length > 0) {
      statements.push(
        this.db
          .delete(chunks)
          .where(and(eq(chunks.tenantId, this.p.tenantId), inArray(chunks.documentId, docIds))),
      )
    }
    if (partDocumentIds.length > 0) {
      statements.push(
        this.db
          .delete(documents)
          .where(
            and(
              eq(documents.tenantId, this.p.tenantId),
              eq(documents.parentDocumentId, documentId),
            ),
          ),
      )
    }
    if (statements.length > 0) {
      await this.batchWithAudit(statements, {
        action: "chunk.supersede",
        targetId: documentId,
        diff: JSON.stringify({ chunks: chunkIds.length, childDocs: partDocumentIds.length }),
      })
    }
    return { chunkIds, partDocumentIds }
  }

  /**
   * Update a document row in-place for the supersede path (Phase 2 — D2). Sets the new
   * `fingerprint`, `body_r2_key`, clears `deleted_at` (for resurrection after deletion),
   * and resets `status = 'pending'` so the re-ingest pipeline runs from the start.
   * The `(tenant_id, scope, fingerprint)` UNIQUE index means if a different doc already holds
   * the new fingerprint the UPDATE throws — treat that as a genuine data-integrity conflict.
   * Audited in-batch.
   */
  async updateDocumentForSupersede(
    documentId: string,
    patch: {
      fingerprint: string
      bodyR2Key: string
      deletedAt: string | null
      /** New origin content-type. Set to clear a stale 'voice' marker when the body is replaced. */
      contentType?: string
      /**
       * Re-applied ONLY when provided (Notion/vault edits refresh these; omitted ⇒ unchanged).
       * `ingested_via` is intentionally NOT here — it is immutable after the original insert.
       */
      path?: string | null
      tags?: string[]
      /** New slug — a v3/W3 backing doc follows its page's rename (`wiki_move_page`). */
      slug?: string
    },
  ): Promise<void> {
    const update = this.db
      .update(documents)
      .set({
        fingerprint: patch.fingerprint,
        bodyR2Key: patch.bodyR2Key,
        deletedAt: patch.deletedAt,
        status: "pending",
        updatedAt: new Date().toISOString(),
        ...(patch.contentType !== undefined ? { contentType: patch.contentType } : {}),
        ...(patch.path !== undefined ? { path: patch.path } : {}),
        ...(patch.tags !== undefined ? { tags: JSON.stringify(patch.tags) } : {}),
        ...(patch.slug !== undefined ? { slug: patch.slug } : {}),
      })
      .where(and(eq(documents.id, documentId), eq(documents.tenantId, this.p.tenantId)))
    await this.batchWithAudit([update], {
      action: "document.supersede",
      targetId: documentId,
      diff: JSON.stringify({ fingerprint: patch.fingerprint }),
    })
  }

  /**
   * Write the `memory_use_policy` sidecar for a target (invariant 6 — the ONLY home of
   * `trust_grade`). There is no unique index on `(tenant_id, target_id)`, so the upsert is a
   * clean atomic replace: a `tenant_id`-scoped DELETE of any prior policy + the new INSERT,
   * both in ONE batch with the audit row. The DELETE carries `tenant_id` so it can never
   * clear another tenant's policy.
   */
  async upsertMemoryPolicy(targetId: string, policy: UpsertMemoryPolicyInput): Promise<void> {
    const remove = this.db
      .delete(memoryUsePolicy)
      .where(
        and(eq(memoryUsePolicy.tenantId, this.p.tenantId), eq(memoryUsePolicy.targetId, targetId)),
      )
    const insert = this.db.insert(memoryUsePolicy).values({
      id: crypto.randomUUID(),
      tenantId: this.p.tenantId, // forced
      targetId,
      trustGrade: policy.trustGrade,
      scopes: JSON.stringify(policy.scopes),
      expiresAt: policy.expiresAt ?? null,
      updatedAt: new Date().toISOString(), // W2: drives session-context staleness on promotion
    })
    await this.batchWithAudit([remove, insert], { action: "usePolicy.upsert", targetId })
  }

  /** Append-only single recall trace (invariant 10). See `appendRecallTraces`. */
  async appendRecallTrace(trace: RecallTraceInput): Promise<void> {
    await this.appendRecallTraces([trace])
  }

  /**
   * Append-only recall traces (invariant 10). Called OFF the synchronous read path by the
   * caller (via `ctx.waitUntil`); this method only does the append. `tenant_id` + the recall
   * author `user_id` are FORCED from the Principal; `at` is epoch-ms. NO audit row and NO
   * `readOnly` gate — the trace IS the audit-grade record, and a read-only principal's
   * `think` must still emit traces. Batched (≤10/statement-group) to respect the param cap.
   */
  async appendRecallTraces(traces: RecallTraceInput[]): Promise<void> {
    if (traces.length === 0) {
      return
    }
    for (let i = 0; i < traces.length; i += CHUNK_DB_BATCH_SIZE) {
      const slice = traces.slice(i, i + CHUNK_DB_BATCH_SIZE)
      const statements = slice.map((trace) =>
        this.db.insert(memoryRecallTraces).values({
          id: crypto.randomUUID(),
          tenantId: this.p.tenantId, // forced
          userId: this.p.userId, // recall author forced
          query: trace.query,
          targetId: trace.targetId,
          score: trace.score,
          clientId: trace.clientId,
          at: trace.at ?? Date.now(),
        }),
      )
      await this.commitBatch(statements)
    }
  }

  // ── COST CAP (invariant 16) ───────────────────────────────────────────────────
  // The enforcing per-tenant cap is the app-level `token_spend` 429 pre-check: a handler
  // reads the tenant's spend for the current window via `readWindowSpendNeurons` and 429s
  // BEFORE any `env.AI.run`. `recordSpend` is the attribution write (off the response path).
  // `tenant_id` is FORCED here too, so spend can never be read/written across tenants.

  /** Sum the tenant's `token_spend` neurons for a window (0 when no rows). Tenant-scoped. */
  async readWindowSpendNeurons(window: string): Promise<number> {
    const rows = await this.db
      .select({ total: sql<number>`COALESCE(SUM(${tokenSpend.neurons}), 0)` })
      .from(tokenSpend)
      .where(and(eq(tokenSpend.tenantId, this.p.tenantId), eq(tokenSpend.window, window)))
    return rows[0]?.total ?? 0
  }

  /**
   * Increment the per-tenant `token_spend` ledger for `(window, model)`. Append-on-conflict
   * (the `ux_token_spend_window` unique index): a fresh row inserts, a repeat increments the
   * running totals. NO audit row and NO `readOnly` gate — spend is an ops counter that must
   * be recorded regardless of who incurred it (a read-only principal's `think` still costs).
   */
  async recordSpend(input: RecordSpendInput): Promise<void> {
    const now = new Date().toISOString()
    const inputTokens = input.inputTokens ?? 0
    const outputTokens = input.outputTokens ?? 0
    const statement = this.db
      .insert(tokenSpend)
      .values({
        id: crypto.randomUUID(),
        tenantId: this.p.tenantId, // forced
        window: input.window,
        model: input.model,
        surface: input.surface ?? null,
        inputTokens,
        outputTokens,
        neurons: input.neurons,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        // Matches the surface-scoped unique index (COALESCE null→'') so dream/think/ingest spend
        // on the same model increment SEPARATE rows instead of colliding.
        target: [
          tokenSpend.tenantId,
          tokenSpend.window,
          tokenSpend.model,
          sql`coalesce(${tokenSpend.surface}, '')`,
        ],
        set: {
          inputTokens: sql`${tokenSpend.inputTokens} + ${inputTokens}`,
          outputTokens: sql`${tokenSpend.outputTokens} + ${outputTokens}`,
          neurons: sql`${tokenSpend.neurons} + ${input.neurons}`,
          updatedAt: now,
        },
      })
    await this.commitBatch([statement])
  }

  /**
   * Dream hygiene (D5) — the WHOLE LLM-free sweep (decay + soft-expire + notability boost) as ONE
   * atomic, audited `db.batch`. ID-FIRST: candidate ids are SELECTed up front, then every mutation
   * is driven by `id IN (chunked)` — so counts are exact (id-set sizes, not racy pre-counts), the
   * correlated subqueries run once (not per updated row), and a failure-resume re-selects and
   * re-applies exactly once (the batch is the last thing `processItem` does, so a `failure` means it
   * didn't commit). NOTE: decay is inherently non-idempotent (×factor^N); once-per-day rests on the
   * FSM's same-day-no-op, not this batch — the batch only prevents PARTIAL application.
   *
   * "active" is the SHARED lineage-aware definition everywhere (a future-valid fact counts as active:
   * it corroborates, and it can itself decay/boost). Decay candidate = active + `created_at` older
   * than the window + UNCORROBORATED (no active sibling with the same entity_slug+kind; a NULL slug
   * never corroborates) + UNRECALLED since `recallCutoffMs`. Boost = active, recalled ≥ thresholds in
   * the window, raise-only. The audit diff carries a CAPPED (`auditCap`) sample of ids + prior
   * confidence / notability (reversibility's real path is `revive_fact`'s explicit arg, not this).
   */
  async hygieneSweep(input: {
    now: string
    createdCutoff: string
    recallCutoffMs: number
    windowCutoffMs: number
    decayFactor: number
    floor: number
    toMedium: number
    toHigh: number
    auditCap: number
  }): Promise<{ decayed: number; softExpired: number; boosted: number }> {
    if (this.p.readOnly) throw new Error("dream hygiene denied: read-only principal")
    const t = this.p.tenantId
    const nowIso = input.now
    // The shared lineage-aware "active" gate (future-valid = active), as a reusable fragment.
    const active = (a: string): SQL =>
      sql`${sql.raw(a)}.expired_at IS NULL
        AND (${sql.raw(a)}.valid_until IS NULL OR ${sql.raw(a)}.valid_until > ${nowIso})
        AND ${sql.raw(a)}.superseded_by IS NULL AND ${sql.raw(a)}.consolidated_into IS NULL`

    // ── ID-FIRST selection ──────────────────────────────────────────────────────
    const decayRows = await this.db.all<{ id: number; confidence: number }>(sql`
      SELECT facts.id AS id, facts.confidence AS confidence FROM facts
      WHERE facts.tenant_id = ${t} AND ${active("facts")}
        AND facts.created_at < ${input.createdCutoff}
        AND NOT EXISTS (SELECT 1 FROM facts c WHERE c.tenant_id = ${t} AND c.id <> facts.id
          AND c.kind = facts.kind AND c.entity_slug = facts.entity_slug AND ${active("c")})
        AND NOT EXISTS (SELECT 1 FROM memory_recall_traces r WHERE r.tenant_id = ${t}
          AND r.target_id = CAST(facts.id AS TEXT) AND r.at >= ${input.recallCutoffMs})`)
    const round4 = (n: number): number => Math.round(n * 10000) / 10000
    const decayIds = decayRows.map((r) => r.id)
    const softExpireIds = decayRows
      .filter((r) => round4(r.confidence * input.decayFactor) < input.floor)
      .map((r) => r.id)

    const boostRows = await this.db.all<{ id: number; notability: string; cnt: number }>(sql`
      SELECT facts.id AS id, facts.notability AS notability,
        (SELECT COUNT(*) FROM memory_recall_traces r WHERE r.tenant_id = ${t}
          AND r.target_id = CAST(facts.id AS TEXT) AND r.at >= ${input.windowCutoffMs}) AS cnt
      FROM facts
      WHERE facts.tenant_id = ${t} AND ${active("facts")} AND facts.notability <> 'high'
        AND (SELECT COUNT(*) FROM memory_recall_traces r WHERE r.tenant_id = ${t}
          AND r.target_id = CAST(facts.id AS TEXT) AND r.at >= ${input.windowCutoffMs}) >= ${input.toMedium}`)
    const highIds = boostRows.filter((r) => r.cnt >= input.toHigh).map((r) => r.id)
    const medIds = boostRows
      .filter((r) => r.notability === "low" && r.cnt >= input.toMedium && r.cnt < input.toHigh)
      .map((r) => r.id)

    const decayed = decayIds.length
    const softExpired = softExpireIds.length
    const boosted = highIds.length + medIds.length
    if (decayed === 0 && boosted === 0) return { decayed: 0, softExpired: 0, boosted: 0 }

    // ── ONE atomic batch: decay → soft-expire → boost, all by id (chunked ≤90). ──
    const CHUNK = 90
    const chunks = <T>(xs: T[]): T[][] => {
      const out: T[][] = []
      for (let i = 0; i < xs.length; i += CHUNK) out.push(xs.slice(i, i + CHUNK))
      return out
    }
    const statements: BatchStatement[] = []
    for (const c of chunks(decayIds)) {
      statements.push(
        this.db
          .update(facts)
          .set({ confidence: sql`round(facts.confidence * ${input.decayFactor}, 4)` })
          .where(and(eq(facts.tenantId, t), inArray(facts.id, c))),
      )
    }
    for (const c of chunks(softExpireIds)) {
      statements.push(
        this.db
          .update(facts)
          .set({ validUntil: nowIso })
          .where(and(eq(facts.tenantId, t), inArray(facts.id, c))),
      )
    }
    for (const c of chunks(highIds)) {
      statements.push(
        this.db
          .update(facts)
          .set({ notability: "high" })
          .where(and(eq(facts.tenantId, t), inArray(facts.id, c))),
      )
    }
    for (const c of chunks(medIds)) {
      statements.push(
        this.db
          .update(facts)
          .set({ notability: "medium" })
          .where(and(eq(facts.tenantId, t), inArray(facts.id, c))),
      )
    }
    const diff = {
      decayed,
      softExpired,
      boosted,
      // Capped reversibility sample (full lists can be unbounded on a large sweep).
      decaySample: decayRows.slice(0, input.auditCap).map((r) => ({
        id: r.id,
        priorConfidence: r.confidence,
      })),
      boostSample: boostRows.slice(0, input.auditCap).map((r) => ({
        id: r.id,
        priorNotability: r.notability,
      })),
      capped: decayRows.length > input.auditCap || boostRows.length > input.auditCap,
    }
    await batchWithAudit(this.db, this.p, statements, {
      action: "dream.hygiene",
      diff: JSON.stringify(diff),
    })
    return { decayed, softExpired, boosted }
  }
}
