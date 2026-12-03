/**
 * Admin op CONTRACTS + bound handlers (PRD §7.1/§7.2, §9.2.2 "Admin scope only").
 *
 * `mint_api_key` (scope-bounded `bk_` minting — never escalates past the minter), `get_token_spend`
 * (the tenant's window spend from the `token_spend` ledger), and `memberships` (list/inspect this
 * tenant's memberships). All are `capability: "admin"` and fail CLOSED via `scopeSatisfied` BEFORE
 * touching data — a non-admin (or read-only) principal never reaches a query.
 *
 * Unlike the search/graph `BoundOp`s (which receive pre-built `ScopedServices`), admin handlers
 * receive `{ env, principal }` and build their OWN minimal deps: `mint_api_key` needs the raw
 * `BrainDrizzle` (the auth `mintApiKey` signature), which the scoped bundle deliberately never
 * exposes. Building `drizzle(env.DB)` here is legal — `packages/db` is the ONE sanctioned home of
 * raw bindings (invariant 2); the handlers never hand a raw binding back out.
 */
import {
  type AnyOpDef,
  type Capability,
  CapabilitySchema,
  defineOp,
  MONTHLY_COST_CEILING_USD,
  type OpRegistry,
  type Principal,
  scopeSatisfied,
  slugify,
} from "@brain/shared"
import { and, desc, eq, isNull, or, sql } from "drizzle-orm"
import { drizzle } from "drizzle-orm/d1"
import { z } from "zod"
import { AuthError } from "../auth/errors"
import { mintApiKey } from "../auth/mint"
import type { BrainBindings } from "../env"
import {
  apiKeys,
  backfillRuns,
  chunks,
  documents,
  entities,
  facts,
  memberships as membershipsTable,
  memoryAudit,
  orgs as orgsTable,
  sessions as sessionsTable,
} from "../schema"
import { type BrainDrizzle, ScopedDB } from "../scoped/db"
import { liveEntityPredicate, notSoftExpired, scopePredicate } from "../scoped/predicates"
import { monthlyWindow, USD_PER_NEURON } from "../search/ports"
import { sqlStartsWith } from "../sql-utils"

/** The per-request deps an admin handler builds from (`env` + the resolved `Principal`). */
export interface AdminOpContext {
  env: BrainBindings
  principal: Principal
}

/** A frozen `OpDef` contract paired with its admin runtime handler (mirrors search `BoundOp`). */
export interface AdminBoundOp<I, O> {
  def: AnyOpDef
  handler: (ctx: AdminOpContext, input: I) => Promise<O>
}

/** Fail CLOSED with 403 when the principal lacks the admin capability (or is read-only). */
const assertAdmin = (principal: Principal): void => {
  if (!scopeSatisfied("admin", principal)) {
    throw new AuthError(403, "admin capability required")
  }
}

// ── Op contracts (handler-free; registered into the shared registry) ──────────────

const ScopeGrantSchema = z.union([z.array(z.string()), z.literal("*")])

/** `mint_api_key` — issue a scope-bounded `bk_` key (intersected DOWN to the minter; no escalation). */
export const MINT_API_KEY_OP = defineOp({
  name: "mint_api_key",
  description:
    "Mint a bk_ API key bounded to a subset of the caller's own scopes and capabilities. The new key can never exceed the minter's own access — escalation is impossible.",
  capability: "admin",
  readOnly: false,
  input: z.object({
    name: z.string().min(1),
    requestedScopes: ScopeGrantSchema.optional(),
    requestedCapabilities: z.array(CapabilitySchema).optional(),
    readOnly: z.boolean().optional(),
    expiresAt: z.string().optional().describe("ISO 8601 expiry datetime for the key."),
  }),
  output: z.object({ token: z.string(), keyId: z.string() }),
})

/** `get_token_spend` — the tenant's window spend from the `token_spend` ledger (tenant-scoped). */
export const GET_TOKEN_SPEND_OP = defineOp({
  name: "get_token_spend",
  description:
    "Return this tenant's AI spend (neurons + USD) for a monthly window vs the configured cost ceiling. " +
    "Use to check budget before triggering expensive AI operations.",
  capability: "admin",
  readOnly: true,
  input: z.object({
    window: z
      .string()
      .optional()
      .describe("Month window in 'YYYY-MM' format. Defaults to the current calendar month."),
  }),
  output: z.object({
    window: z.string(),
    neurons: z.number(),
    usd: z.number(),
    ceilingUsd: z.number(),
  }),
})

/** `memberships` — list/inspect this tenant's memberships (owner/admin only). */
export const MEMBERSHIPS_OP = defineOp({
  name: "memberships",
  description:
    "List the memberships in the active tenant, including role and allowed-scopes per member. Optionally filter to a single userId.",
  capability: "admin",
  readOnly: true,
  input: z.object({
    userId: z
      .string()
      .optional()
      .describe("Filter to a specific user's membership. Omit to list all tenant members."),
  }),
  output: z.object({
    memberships: z.array(
      z.object({
        userId: z.string(),
        role: z.string(),
        teamId: z.string().nullable(),
        allowedScopes: z.string().nullable(),
      }),
    ),
  }),
})

// ── Bound handlers ────────────────────────────────────────────────────────────

export interface MintApiKeyOpInput {
  name: string
  requestedScopes?: readonly string[] | "*"
  requestedCapabilities?: readonly Capability[]
  readOnly?: boolean
  expiresAt?: string
}

/**
 * `mint_api_key` — the minter's grant is the HARD ceiling: `mintApiKey` intersects the request
 * with `minter.{allowedScopes,capabilities}` and ORs `readOnly`, so a restricted admin can only
 * ever produce a SUBSET of its own access (PRD §7.1 iter-3 escalation fix). This op is a thin,
 * gated wrapper; the no-escalation proof lives in `mintApiKey`.
 */
/**
 * The core of `mint_api_key`, operating on a `BrainDrizzle` (the seam the bound handler builds via
 * `drizzle(env.DB)` and the unit tests pass a bun:sqlite Drizzle into). The minter's grant is the
 * HARD ceiling: `mintApiKey` intersects the request with `minter.{allowedScopes,capabilities}` and
 * ORs `readOnly`, so a restricted admin can only ever produce a SUBSET of its own access (PRD §7.1
 * iter-3 escalation fix). This op is a thin, gated wrapper; the no-escalation proof lives in
 * `mintApiKey`.
 */
export const mintApiKeyCore = async (
  db: BrainDrizzle,
  principal: Principal,
  input: MintApiKeyOpInput,
): Promise<{ token: string; keyId: string }> => {
  assertAdmin(principal)
  return mintApiKey(db, principal, {
    name: input.name,
    ...(input.requestedScopes !== undefined ? { requestedScopes: input.requestedScopes } : {}),
    ...(input.requestedCapabilities !== undefined
      ? { requestedCapabilities: input.requestedCapabilities }
      : {}),
    ...(input.readOnly !== undefined ? { readOnly: input.readOnly } : {}),
    ...(input.expiresAt !== undefined ? { expiresAt: input.expiresAt } : {}),
  })
}

export const mintApiKeyOp: AdminBoundOp<MintApiKeyOpInput, { token: string; keyId: string }> = {
  def: MINT_API_KEY_OP,
  handler: (ctx, input) => mintApiKeyCore(drizzle(ctx.env.DB), ctx.principal, input),
}

export interface TokenSpendOpOutput {
  window: string
  neurons: number
  usd: number
  ceilingUsd: number
}

/** `get_token_spend` core — tenant-scoped sum via `ScopedDB` (tenant_id is FORCED; never cross-tenant). */
export const getTokenSpendCore = async (
  db: BrainDrizzle,
  principal: Principal,
  input: { window?: string },
): Promise<TokenSpendOpOutput> => {
  assertAdmin(principal)
  const window = input.window ?? monthlyWindow()
  const neurons = await new ScopedDB(db, principal).readWindowSpendNeurons(window)
  return { window, neurons, usd: neurons * USD_PER_NEURON, ceilingUsd: MONTHLY_COST_CEILING_USD }
}

export const getTokenSpendOp: AdminBoundOp<{ window?: string }, TokenSpendOpOutput> = {
  def: GET_TOKEN_SPEND_OP,
  handler: (ctx, input) => getTokenSpendCore(drizzle(ctx.env.DB), ctx.principal, input),
}

export interface MembershipOpRow {
  userId: string
  role: string
  teamId: string | null
  allowedScopes: string | null
}

/** `memberships` core — read THIS tenant's membership rows (tenant_id pinned to `principal.tenantId`). */
export const membershipsCore = async (
  db: BrainDrizzle,
  principal: Principal,
  input: { userId?: string },
): Promise<{ memberships: MembershipOpRow[] }> => {
  assertAdmin(principal)
  const tenantFilter = eq(membershipsTable.tenantId, principal.tenantId)
  const where =
    input.userId !== undefined
      ? and(tenantFilter, eq(membershipsTable.userId, input.userId))
      : tenantFilter
  const rows = await db
    .select({
      userId: membershipsTable.userId,
      role: membershipsTable.role,
      teamId: membershipsTable.teamId,
      allowedScopes: membershipsTable.allowedScopes,
    })
    .from(membershipsTable)
    .where(where)
  return { memberships: rows }
}

export const membershipsOp: AdminBoundOp<{ userId?: string }, { memberships: MembershipOpRow[] }> =
  {
    def: MEMBERSHIPS_OP,
    handler: (ctx, input) => membershipsCore(drizzle(ctx.env.DB), ctx.principal, input),
  }

// ── Shared limit schema for list ops ──────────────────────────────────────
const listLimitInput = z.object({
  // `.max(200)` clamps the range declaratively (1–200) — NOT `.transform()`, which strips the
  // numeric `type` from the generated JSON Schema and breaks CLI flag coercion (limit would derive
  // as a string and a `--limit 5` would fail `.parse()`). Default 50 when omitted.
  limit: z
    .number()
    .int()
    .min(1)
    .max(200)
    .default(50)
    .describe("Max items to return (1–200, default 50)."),
})

// ── LIST_DOCUMENTS_OP ─────────────────────────────────────────────────────

/** `list_documents` — newest-first tenant doc list for the dashboard, with optional filters. */
export const LIST_DOCUMENTS_OP = defineOp({
  name: "list_documents",
  description:
    "List this tenant's ingested documents newest-first. Filter by tag, path prefix, or date range. " +
    "Use for document browsing or audit; use search/think for content retrieval.",
  capability: "read",
  readOnly: true,
  input: listLimitInput.extend({
    tag: z.string().optional().describe("Filter to documents that contain exactly this tag."),
    path: z
      .string()
      .optional()
      .describe(
        "Filter to documents whose path equals or is under this prefix, e.g. '/project/x'.",
      ),
    since: z
      .string()
      .optional()
      .describe("ISO 8601 date; return only documents created at or after this timestamp."),
    until: z
      .string()
      .optional()
      .describe("ISO 8601 date; return only documents created at or before this timestamp."),
  }),
  output: z.object({
    documents: z.array(
      z.object({
        id: z.string(),
        slug: z.string(),
        title: z.string().nullable(),
        status: z.string(),
        chunkCount: z.number().int(),
        userId: z.string(), // authorship — the user who ingested the document
        createdAt: z.string().nullable(),
        tags: z.array(z.string()),
        path: z.string().nullable(),
        /** Dashboard deep link to this document — present when DASHBOARD_URL is configured. */
        url: z.string().optional(),
      }),
    ),
  }),
})

export interface ListDocumentsInput {
  limit?: number
  tag?: string
  path?: string
  since?: string
  until?: string
}

export type ListDocumentsRow = {
  id: string
  slug: string
  title: string | null
  status: string
  chunkCount: number
  userId: string
  createdAt: string | null
  tags: string[]
  path: string | null
}

export const listDocumentsCore = async (
  db: BrainDrizzle,
  principal: Principal,
  input: ListDocumentsInput,
): Promise<{ documents: ListDocumentsRow[] }> => {
  const limit = input.limit ?? 50
  const rows = await db
    .select({
      id: documents.id,
      slug: documents.slug,
      title: documents.title,
      status: documents.status,
      chunkCount: documents.chunkCount,
      userId: documents.userId,
      createdAt: documents.createdAt,
      tags: documents.tags,
      path: documents.path,
    })
    .from(documents)
    .where(
      and(
        eq(documents.tenantId, principal.tenantId),
        scopePredicate(principal, documents.scope),
        // §4.3 (W4.5): hide child part rows of an oversized split — they're an internal chunking
        // artifact, not user-facing documents. Only roots + un-split docs (parent_document_id NULL).
        isNull(documents.parentDocumentId),
        // tag filter: JSON array contains the given tag (exact element match)
        input.tag !== undefined
          ? sql`EXISTS (SELECT 1 FROM json_each(${documents.tags}) WHERE value = ${input.tag})`
          : undefined,
        // path filter: exact match OR true child (prefix + "/"). LIKE-free (`sqlStartsWith`):
        // Cloudflare D1 caps LIKE patterns at 50 bytes, so `path LIKE ${path}/%` throws on long paths.
        input.path !== undefined
          ? or(eq(documents.path, input.path), sqlStartsWith(documents.path, `${input.path}/`))
          : undefined,
        // date range filters on created_at (ISO 8601 sorts lexicographically)
        input.since !== undefined ? sql`${documents.createdAt} >= ${input.since}` : undefined,
        input.until !== undefined ? sql`${documents.createdAt} <= ${input.until}` : undefined,
      ),
    )
    .orderBy(desc(documents.createdAt))
    .limit(limit)
  return {
    documents: rows.map((r) => ({
      id: r.id,
      slug: r.slug,
      title: r.title ?? null,
      status: r.status,
      chunkCount: r.chunkCount ?? 0,
      userId: r.userId,
      createdAt: r.createdAt ?? null,
      tags: JSON.parse(r.tags ?? "[]") as string[],
      path: r.path ?? null,
    })),
  }
}

export const listDocumentsOp: AdminBoundOp<ListDocumentsInput, { documents: ListDocumentsRow[] }> =
  {
    def: LIST_DOCUMENTS_OP,
    handler: (ctx, input) => listDocumentsCore(drizzle(ctx.env.DB), ctx.principal, input),
  }

// ── LIST_SESSIONS_OP ──────────────────────────────────────────────────────

/** `list_sessions` — newest-activity-first tenant session list for the dashboard (admin only). */
export const LIST_SESSIONS_OP = defineOp({
  name: "list_sessions",
  description:
    "List all sessions in the active tenant newest-activity-first (all users' sessions). Admin-only. " +
    "Use for session audit or dashboard views.",
  capability: "admin",
  readOnly: true,
  input: listLimitInput,
  output: z.object({
    sessions: z.array(
      z.object({
        id: z.string(),
        client: z.string(),
        title: z.string().nullable(),
        status: z.string(),
        turnCount: z.number().int(),
        userId: z.string(), // authorship — the user who owns the session
        lastActivityAt: z.string(),
        startedAt: z.string(),
        /** Dashboard deep link to this session — present when DASHBOARD_URL is configured. */
        url: z.string().optional(),
      }),
    ),
  }),
})

export type ListSessionRow = {
  id: string
  client: string
  title: string | null
  status: string
  turnCount: number
  userId: string
  lastActivityAt: string
  startedAt: string
}

export const listSessionsCore = async (
  db: BrainDrizzle,
  principal: Principal,
  input: { limit?: number },
): Promise<{ sessions: ListSessionRow[] }> => {
  assertAdmin(principal)
  const limit = input.limit ?? 50
  const rows = await db
    .select({
      id: sessionsTable.id,
      client: sessionsTable.client,
      title: sessionsTable.title,
      status: sessionsTable.status,
      turnCount: sessionsTable.turnCount,
      userId: sessionsTable.userId,
      lastActivityAt: sessionsTable.lastActivityAt,
      startedAt: sessionsTable.startedAt,
    })
    .from(sessionsTable)
    .where(
      and(
        eq(sessionsTable.tenantId, principal.tenantId),
        scopePredicate(principal, sessionsTable.scope),
      ),
    )
    .orderBy(desc(sessionsTable.lastActivityAt))
    .limit(limit)
  return { sessions: rows.map((r) => ({ ...r, title: r.title ?? null })) }
}

export const listSessionsOp: AdminBoundOp<{ limit?: number }, { sessions: ListSessionRow[] }> = {
  def: LIST_SESSIONS_OP,
  handler: (ctx, input) => listSessionsCore(drizzle(ctx.env.DB), ctx.principal, input),
}

// ── LIST_BACKFILL_RUNS_OP ─────────────────────────────────────────────────

/** `list_backfill_runs` — newest-first tenant job/sync run list for the dashboard. */
export const LIST_BACKFILL_RUNS_OP = defineOp({
  name: "list_backfill_runs",
  description:
    "List recent backfill and sync job runs newest-first. " +
    "Use to monitor ingest pipeline health or diagnose stuck jobs.",
  capability: "read",
  readOnly: true,
  input: listLimitInput,
  output: z.object({
    runs: z.array(
      z.object({
        id: z.string(),
        sourceId: z.string(),
        kind: z.string(),
        direction: z.string(),
        status: z.string(),
        attempts: z.number().int(),
        createdAt: z.string(),
        updatedAt: z.string(),
      }),
    ),
  }),
})

export type ListBackfillRunRow = {
  id: string
  sourceId: string
  kind: string
  direction: string
  status: string
  attempts: number
  createdAt: string
  updatedAt: string
}

export const listBackfillRunsCore = async (
  db: BrainDrizzle,
  principal: Principal,
  input: { limit?: number },
): Promise<{ runs: ListBackfillRunRow[] }> => {
  const limit = input.limit ?? 50
  const rows = await db
    .select({
      id: backfillRuns.id,
      sourceId: backfillRuns.sourceId,
      kind: backfillRuns.kind,
      direction: backfillRuns.direction,
      status: backfillRuns.status,
      attempts: backfillRuns.attempts,
      createdAt: backfillRuns.createdAt,
      updatedAt: backfillRuns.updatedAt,
    })
    .from(backfillRuns)
    .where(eq(backfillRuns.tenantId, principal.tenantId))
    .orderBy(desc(backfillRuns.createdAt))
    .limit(limit)
  return { runs: rows }
}

export const listBackfillRunsOp: AdminBoundOp<{ limit?: number }, { runs: ListBackfillRunRow[] }> =
  {
    def: LIST_BACKFILL_RUNS_OP,
    handler: (ctx, input) => listBackfillRunsCore(drizzle(ctx.env.DB), ctx.principal, input),
  }

// ── LIST_AUDIT_OP ─────────────────────────────────────────────────────────

/** `list_audit` — newest-first tenant memory audit log for the dashboard (admin only). */
export const LIST_AUDIT_OP = defineOp({
  name: "list_audit",
  description:
    "List memory audit entries newest-first (all users' actions). Admin-only. " +
    "Use for compliance review or to trace who changed what; use audit_export for durable tamper-evident archival.",
  capability: "admin",
  readOnly: true,
  input: listLimitInput,
  output: z.object({
    entries: z.array(
      z.object({
        id: z.string(),
        userId: z.string(),
        action: z.string(),
        targetId: z.string().nullable(),
        at: z.number().int(),
      }),
    ),
  }),
})

export type ListAuditEntry = {
  id: string
  userId: string
  action: string
  targetId: string | null
  at: number
}

export const listAuditCore = async (
  db: BrainDrizzle,
  principal: Principal,
  input: { limit?: number },
): Promise<{ entries: ListAuditEntry[] }> => {
  assertAdmin(principal)
  const limit = input.limit ?? 50
  const rows = await db
    .select({
      id: memoryAudit.id,
      userId: memoryAudit.userId,
      action: memoryAudit.action,
      targetId: memoryAudit.targetId,
      at: memoryAudit.at,
    })
    .from(memoryAudit)
    .where(eq(memoryAudit.tenantId, principal.tenantId))
    .orderBy(desc(memoryAudit.at))
    .limit(limit)
  return { entries: rows.map((r) => ({ ...r, targetId: r.targetId ?? null })) }
}

export const listAuditOp: AdminBoundOp<{ limit?: number }, { entries: ListAuditEntry[] }> = {
  def: LIST_AUDIT_OP,
  handler: (ctx, input) => listAuditCore(drizzle(ctx.env.DB), ctx.principal, input),
}

// ── GET_STATS_OP ──────────────────────────────────────────────────────────

/** `get_stats` — full tenant aggregate counts + current-month spend vs ceiling (admin only). */
export const GET_STATS_OP = defineOp({
  name: "get_stats",
  description:
    "Return tenant-wide counts (documents, chunks, entities, sessions, facts) and current-month token spend vs the cost ceiling. Admin-only. " +
    "Use for a dashboard health summary.",
  capability: "admin",
  readOnly: true,
  input: z.object({}),
  output: z.object({
    documents: z.number().int(),
    chunks: z.number().int(),
    entities: z.number().int(),
    sessions: z.number().int(),
    facts: z.number().int(),
    tokenSpendNeurons: z.number(),
    monthlyCeilingUsd: z.number(),
  }),
})

export interface GetStatsOutput {
  documents: number
  chunks: number
  entities: number
  sessions: number
  facts: number
  tokenSpendNeurons: number
  monthlyCeilingUsd: number
}

export const getStatsCore = async (
  db: BrainDrizzle,
  principal: Principal,
): Promise<GetStatsOutput> => {
  assertAdmin(principal)
  const tid = principal.tenantId
  const [docsRes, chunksRes, entitiesRes, sessionsRes, factsRes] = await Promise.all([
    db
      .select({ count: sql<number>`COUNT(*)` })
      .from(documents)
      // §4.3 (W4.5): count a split doc as ONE — exclude child part rows (match list_documents).
      .where(and(eq(documents.tenantId, tid), isNull(documents.parentDocumentId))),
    db
      .select({ count: sql<number>`COUNT(*)` })
      .from(chunks)
      .where(and(eq(chunks.tenantId, tid), isNull(chunks.deletedAt))),
    db
      .select({ count: sql<number>`COUNT(*)` })
      .from(entities)
      .where(and(eq(entities.tenantId, tid), liveEntityPredicate(entities))), // exclude D4 dedup losers
    db
      .select({ count: sql<number>`COUNT(*)` })
      .from(sessionsTable)
      .where(eq(sessionsTable.tenantId, tid)),
    db
      .select({ count: sql<number>`COUNT(*)` })
      .from(facts)
      .where(
        and(
          eq(facts.tenantId, tid),
          isNull(facts.expiredAt),
          notSoftExpired(facts.validUntil, new Date().toISOString()), // D5: decayed facts aren't "active"
        ),
      ),
  ])
  const tokenSpendNeurons = await new ScopedDB(db, principal).readWindowSpendNeurons(
    monthlyWindow(),
  )
  return {
    documents: Number(docsRes[0]?.count ?? 0),
    chunks: Number(chunksRes[0]?.count ?? 0),
    entities: Number(entitiesRes[0]?.count ?? 0),
    sessions: Number(sessionsRes[0]?.count ?? 0),
    facts: Number(factsRes[0]?.count ?? 0),
    tokenSpendNeurons,
    monthlyCeilingUsd: MONTHLY_COST_CEILING_USD,
  }
}

export const getStatsOp: AdminBoundOp<Record<string, never>, GetStatsOutput> = {
  def: GET_STATS_OP,
  handler: (ctx, _input) => getStatsCore(drizzle(ctx.env.DB), ctx.principal),
}

// ── CREATE_ORG_OP ─────────────────────────────────────────────────────────────

/**
 * `create_org` — create a new org with the calling user as OWNER. Any authenticated user can call
 * this; it does not modify the caller's current tenant, it creates a brand-new one. `slug` defaults
 * to a slugified `name` if omitted. On slug conflict the op fails with a clear error (no silent
 * upsert). Auditable: the caller's userId is stored as `created_by` on the new org row.
 */
export const CREATE_ORG_OP = defineOp({
  name: "create_org",
  description:
    "Create a new organization and become its owner. Slug defaults to a slugified name; conflicts are rejected. Returns the new org id and slug.",
  capability: "write",
  readOnly: false,
  // rest-only: cross-tenant by nature (creates a brand-new tenant). Exposing on mcp/cli would let
  // a bk_ API key (scoped to the caller's current tenant) or a bdev_ machine token create
  // unrelated tenants, which is outside the key's intended tenant scope.
  surfaces: ["rest"],
  input: z.object({
    name: z.string().min(1).max(128),
    slug: z
      .string()
      .min(1)
      .max(64)
      .regex(
        /^[a-z0-9][a-z0-9-]*[a-z0-9]$|^[a-z0-9]$/,
        "slug must be lowercase alphanumeric with hyphens",
      )
      .optional(),
  }),
  output: z.object({ id: z.string(), slug: z.string() }),
})

export interface CreateOrgInput {
  name: string
  slug?: string
}

/** Derive a URL-safe org slug from a name (shared slugify, org fallback). */
const slugifyName = (name: string): string => slugify(name, "org")

/** Membership id for a new org: same deterministic pattern as auto-provision. */
const newMembershipId = (tenantId: string, userId: string): string => `mem_${tenantId}_${userId}`

export const createOrgCore = async (
  db: BrainDrizzle,
  principal: Principal,
  input: CreateOrgInput,
): Promise<{ id: string; slug: string }> => {
  const slug = input.slug ?? slugifyName(input.name)
  // Check slug uniqueness before inserting (gives a clear error vs a raw constraint error).
  const existing = await db
    .select({ id: orgsTable.id })
    .from(orgsTable)
    .where(eq(orgsTable.slug, slug))
    .limit(1)
  if (existing.length > 0) {
    throw new AuthError(409, `slug "${slug}" is already taken`)
  }
  const id = crypto.randomUUID()
  await db.insert(orgsTable).values({
    id,
    name: input.name,
    slug,
    createdBy: principal.userId,
  })
  await db.insert(membershipsTable).values({
    id: newMembershipId(id, principal.userId),
    tenantId: id,
    userId: principal.userId,
    teamId: null,
    role: "owner",
    allowedScopes: null, // NULL = '*' (unrestricted)
    createdBy: principal.userId, // owner created their own membership when creating the org
  })
  return { id, slug }
}

export const createOrgOp: AdminBoundOp<CreateOrgInput, { id: string; slug: string }> = {
  def: CREATE_ORG_OP,
  handler: (ctx, input) => createOrgCore(drizzle(ctx.env.DB), ctx.principal, input),
}

// ── RENAME_ORG_OP ─────────────────────────────────────────────────────────────

/**
 * `rename_org` — change the display name of the ACTIVE org (owner/admin only). The org is always
 * `principal.tenantId`, never taken from input. The slug is left alone: it lives in the tenant
 * cookie, `/mcp/<slug>` URLs and OAuth tenant scopes, so changing it would break connected clients.
 */
export const RENAME_ORG_OP = defineOp({
  name: "rename_org",
  description: "Rename the active organization (display name only; the slug does not change).",
  capability: "admin",
  readOnly: false,
  surfaces: ["rest"],
  input: z.object({ name: z.string().trim().min(1).max(128) }),
  output: z.object({ id: z.string(), name: z.string() }),
})

export interface RenameOrgInput {
  name: string
}

export const renameOrgCore = async (
  db: BrainDrizzle,
  principal: Principal,
  input: RenameOrgInput,
): Promise<{ id: string; name: string }> => {
  assertAdmin(principal)
  const name = input.name.trim()
  if (name.length === 0) throw new AuthError(400, "name must not be empty")
  await db.update(orgsTable).set({ name }).where(eq(orgsTable.id, principal.tenantId))
  await db.insert(memoryAudit).values({
    id: crypto.randomUUID(),
    tenantId: principal.tenantId,
    userId: principal.userId,
    action: "org.rename",
    targetId: principal.tenantId,
    at: Date.now(),
  })
  return { id: principal.tenantId, name }
}

export const renameOrgOp: AdminBoundOp<RenameOrgInput, { id: string; name: string }> = {
  def: RENAME_ORG_OP,
  handler: (ctx, input) => renameOrgCore(drizzle(ctx.env.DB), ctx.principal, input),
}

// ── LIST_ORGS_OP ──────────────────────────────────────────────────────────────

/**
 * `list_orgs` — list all orgs the calling user is a member of. This op is intentionally
 * cross-tenant: it reads `memberships` by `user_id` (not `tenant_id`) so it returns the full set
 * of orgs regardless of which tenant is currently active. This is safe — it only returns the
 * caller's own memberships, never another user's. Powers the dashboard org switcher.
 */
export const LIST_ORGS_OP = defineOp({
  name: "list_orgs",
  description:
    "List all organizations the current user belongs to across all tenants. Powers the org switcher. " +
    "Returns only the caller's own memberships — never another user's.",
  capability: "read",
  readOnly: true,
  // rest-only: cross-tenant enumeration is intentional for the dashboard switcher but should not
  // be reachable via bk_ API keys (which are scoped to a single tenant) or bdev_ machine tokens.
  surfaces: ["rest"],
  input: z.object({}),
  output: z.object({
    orgs: z.array(
      z.object({
        id: z.string(),
        slug: z.string(),
        name: z.string(),
        role: z.string(),
      }),
    ),
  }),
})

export interface OrgListRow {
  id: string
  slug: string
  name: string
  role: string
}

/**
 * `list_orgs` core — reads memberships by `principal.userId` across ALL tenants, then JOINs
 * orgs to resolve slug + name. Cross-tenant by design and safe: it returns only the caller's
 * own memberships. The highest role per org is surfaced (mirrors `aggregateMemberships`).
 */
export const listOrgsCore = async (
  db: BrainDrizzle,
  principal: Principal,
): Promise<{ orgs: OrgListRow[] }> => {
  const rows = await db
    .select({
      id: orgsTable.id,
      slug: orgsTable.slug,
      name: orgsTable.name,
      role: membershipsTable.role,
    })
    .from(membershipsTable)
    .innerJoin(orgsTable, eq(membershipsTable.tenantId, orgsTable.id))
    .where(eq(membershipsTable.userId, principal.userId))
  // Deduplicate by org id, keeping the highest role (mirrors aggregateMemberships).
  const ROLE_RANK: Record<string, number> = { owner: 3, admin: 2, member: 1, readonly: 0 }
  const byId = new Map<string, OrgListRow>()
  for (const row of rows) {
    const existing = byId.get(row.id)
    const existingRank = existing ? (ROLE_RANK[existing.role] ?? 0) : -1
    const rowRank = ROLE_RANK[row.role] ?? 0
    if (!existing || rowRank > existingRank) {
      byId.set(row.id, { id: row.id, slug: row.slug, name: row.name, role: row.role })
    }
  }
  return { orgs: [...byId.values()] }
}

export const listOrgsOp: AdminBoundOp<Record<string, never>, { orgs: OrgListRow[] }> = {
  def: LIST_ORGS_OP,
  handler: (ctx, _input) => listOrgsCore(drizzle(ctx.env.DB), ctx.principal),
}

// ── SEARCH_USER_BY_EMAIL_OP ───────────────────────────────────────────────────

/**
 * Internal shape of a Clerk BAPI user object (only the fields we consume).
 * `GET https://api.clerk.com/v1/users?email_address=<email>` → array of these.
 */
interface ClerkBapiEmailAddress {
  id: string
  email_address: string
}

interface ClerkBapiUser {
  id: string
  email_addresses: ClerkBapiEmailAddress[]
  primary_email_address_id: string | null
  first_name: string | null
  last_name: string | null
  image_url: string
}

export interface ClerkUserResult {
  userId: string
  email: string
  firstName?: string
  lastName?: string
  imageUrl?: string
}

/** `search_user_by_email` — look up a Brain user by email via the Clerk Backend API. */
export const SEARCH_USER_BY_EMAIL_OP = defineOp({
  name: "search_user_by_email",
  description:
    "Look up a Brain user by email via the auth provider. Returns user info if they have signed in at least once, or null. " +
    "Use before add_member to resolve an email address to a userId.",
  capability: "admin",
  readOnly: true,
  surfaces: ["rest"],
  input: z.object({ email: z.string().email() }),
  output: z.object({
    user: z
      .object({
        userId: z.string(),
        email: z.string(),
        firstName: z.string().optional(),
        lastName: z.string().optional(),
        imageUrl: z.string().optional(),
      })
      .nullable(),
  }),
})

/**
 * `search_user_by_email` core — fetches from the Clerk BAPI. Injectable `fetcher` (default =
 * global `fetch`) lets tests pass a stub without network access.
 */
export const searchUserByEmailCore = async (
  clerkSecretKey: string | undefined,
  email: string,
  fetcher: typeof fetch = fetch,
): Promise<ClerkUserResult | null> => {
  if (!clerkSecretKey) {
    throw new AuthError(500, "CLERK_SECRET_KEY is not configured")
  }
  const url = `https://api.clerk.com/v1/users?email_address=${encodeURIComponent(email)}`
  const resp = await fetcher(url, {
    headers: { Authorization: `Bearer ${clerkSecretKey}` },
  })
  if (!resp.ok) {
    throw new AuthError(502, `Clerk BAPI error: ${resp.status}`)
  }
  // The Clerk BAPI returns a bare array in most documented examples, but some versions wrap it in
  // { data: [...] }. Tolerate both so a future Clerk update doesn't silently break lookups.
  const payload = (await resp.json()) as ClerkBapiUser[] | { data: ClerkBapiUser[] }
  const users = Array.isArray(payload)
    ? payload
    : ((payload as { data?: ClerkBapiUser[] }).data ?? [])
  if (users.length === 0) return null
  const user = users[0]
  if (user === undefined) return null
  const primaryEmail =
    user.email_addresses.find((e) => e.id === user.primary_email_address_id)?.email_address ??
    user.email_addresses[0]?.email_address ??
    email
  return {
    userId: user.id,
    email: primaryEmail,
    ...(user.first_name ? { firstName: user.first_name } : {}),
    ...(user.last_name ? { lastName: user.last_name } : {}),
    ...(user.image_url ? { imageUrl: user.image_url } : {}),
  }
}

export const searchUserByEmailOp: AdminBoundOp<
  { email: string },
  { user: ClerkUserResult | null }
> = {
  def: SEARCH_USER_BY_EMAIL_OP,
  handler: (ctx, input) =>
    searchUserByEmailCore(ctx.env.CLERK_SECRET_KEY, input.email).then((user) => ({ user })),
}

// ── ADD_MEMBER_OP ─────────────────────────────────────────────────────────────

/** `add_member` — add a Brain user to the active org by email (owner/admin only). */
export const ADD_MEMBER_OP = defineOp({
  name: "add_member",
  description:
    "Add a user to the active org by email address. The user must have signed in at least once. Rejects if already a member. " +
    "Use search_user_by_email first to confirm the user exists.",
  capability: "admin",
  readOnly: false,
  surfaces: ["rest"],
  input: z.object({
    email: z.string().email(),
    role: z.enum(["owner", "admin", "member", "readonly"]),
    allowedScopes: ScopeGrantSchema.optional(),
  }),
  output: z.object({ userId: z.string(), membershipId: z.string() }),
})

export interface AddMemberInput {
  email: string
  role: "owner" | "admin" | "member" | "readonly"
  allowedScopes?: readonly string[] | "*"
}

export const addMemberCore = async (
  db: BrainDrizzle,
  principal: Principal,
  input: AddMemberInput,
  clerkSecretKey: string | undefined,
  fetcher: typeof fetch = fetch,
): Promise<{ userId: string; membershipId: string }> => {
  assertAdmin(principal)

  // Resolve email → Clerk userId via the BAPI.
  const clerkUser = await searchUserByEmailCore(clerkSecretKey, input.email, fetcher)
  if (!clerkUser) {
    throw new AuthError(404, "no Brain user with that email — they must sign in once first")
  }

  const { userId } = clerkUser
  const membershipId = `mem_${principal.tenantId}_${userId}`

  // Reject duplicates (same user already a member of this tenant).
  const existing = await db
    .select({ id: membershipsTable.id })
    .from(membershipsTable)
    .where(
      and(eq(membershipsTable.tenantId, principal.tenantId), eq(membershipsTable.userId, userId)),
    )
    .limit(1)
  if (existing.length > 0) {
    throw new AuthError(409, `user ${userId} is already a member of this org`)
  }

  const allowedScopes =
    input.allowedScopes !== undefined
      ? input.allowedScopes === "*"
        ? null
        : JSON.stringify(input.allowedScopes)
      : null // NULL = '*' (unrestricted)

  await db.insert(membershipsTable).values({
    id: membershipId,
    tenantId: principal.tenantId,
    userId,
    teamId: null,
    role: input.role,
    allowedScopes,
    createdBy: principal.userId, // the admin who added this member
  })

  // Audit: actor = principal.userId, target = the newly added userId.
  await db.insert(memoryAudit).values({
    id: crypto.randomUUID(),
    tenantId: principal.tenantId,
    userId: principal.userId,
    action: "member.add",
    targetId: userId,
    at: Date.now(),
  })

  return { userId, membershipId }
}

export const addMemberOp: AdminBoundOp<AddMemberInput, { userId: string; membershipId: string }> = {
  def: ADD_MEMBER_OP,
  handler: (ctx, input) =>
    addMemberCore(drizzle(ctx.env.DB), ctx.principal, input, ctx.env.CLERK_SECRET_KEY),
}

// ── UPDATE_MEMBER_OP ──────────────────────────────────────────────────────────

/** `update_member` — update a member's role or allowed scopes (owner/admin only). */
export const UPDATE_MEMBER_OP = defineOp({
  name: "update_member",
  description:
    "Update a member's role or allowed scopes in the active org. Guards against demoting the last owner. " +
    "Returns updated=false when nothing changed.",
  capability: "admin",
  readOnly: false,
  surfaces: ["rest"],
  input: z.object({
    userId: z.string().min(1),
    role: z.enum(["owner", "admin", "member", "readonly"]).optional(),
    allowedScopes: ScopeGrantSchema.optional(),
  }),
  output: z.object({ userId: z.string(), updated: z.boolean() }),
})

export interface UpdateMemberInput {
  userId: string
  role?: "owner" | "admin" | "member" | "readonly"
  allowedScopes?: readonly string[] | "*"
}

/** Count owner-role memberships in this tenant (for the last-owner guard). */
const countOwners = async (db: BrainDrizzle, tenantId: string): Promise<number> => {
  const rows = await db
    .select({ count: sql<number>`COUNT(*)` })
    .from(membershipsTable)
    .where(and(eq(membershipsTable.tenantId, tenantId), eq(membershipsTable.role, "owner")))
  return Number(rows[0]?.count ?? 0)
}

export const updateMemberCore = async (
  db: BrainDrizzle,
  principal: Principal,
  input: UpdateMemberInput,
): Promise<{ userId: string; updated: boolean }> => {
  assertAdmin(principal)

  // Fetch the current membership to check role.
  const existing = await db
    .select({ id: membershipsTable.id, role: membershipsTable.role })
    .from(membershipsTable)
    .where(
      and(
        eq(membershipsTable.tenantId, principal.tenantId),
        eq(membershipsTable.userId, input.userId),
      ),
    )
    .limit(1)

  if (existing.length === 0) {
    throw new AuthError(404, `user ${input.userId} is not a member of this org`)
  }

  const current = existing[0]
  if (current === undefined)
    throw new AuthError(404, `user ${input.userId} is not a member of this org`)

  // Last-owner guard: prevent demoting the last owner.
  if (current.role === "owner" && input.role !== undefined && input.role !== "owner") {
    const ownerCount = await countOwners(db, principal.tenantId)
    if (ownerCount <= 1) {
      throw new AuthError(409, "cannot demote the last owner of the org")
    }
  }

  if (input.role === undefined && input.allowedScopes === undefined) {
    return { userId: input.userId, updated: false }
  }

  await db
    .update(membershipsTable)
    .set({
      ...(input.role !== undefined ? { role: input.role } : {}),
      ...(input.allowedScopes !== undefined
        ? {
            allowedScopes: input.allowedScopes === "*" ? null : JSON.stringify(input.allowedScopes),
          }
        : {}),
    })
    .where(
      and(
        eq(membershipsTable.tenantId, principal.tenantId),
        eq(membershipsTable.userId, input.userId),
      ),
    )

  const diff: Record<string, unknown> = {}
  if (input.role !== undefined) diff.role = input.role
  if (input.allowedScopes !== undefined) diff.allowedScopes = input.allowedScopes

  await db.insert(memoryAudit).values({
    id: crypto.randomUUID(),
    tenantId: principal.tenantId,
    userId: principal.userId,
    action: "member.update",
    targetId: input.userId,
    at: Date.now(),
    diff: JSON.stringify(diff),
  })

  return { userId: input.userId, updated: true }
}

export const updateMemberOp: AdminBoundOp<UpdateMemberInput, { userId: string; updated: boolean }> =
  {
    def: UPDATE_MEMBER_OP,
    handler: (ctx, input) => updateMemberCore(drizzle(ctx.env.DB), ctx.principal, input),
  }

// ── REMOVE_MEMBER_OP ──────────────────────────────────────────────────────────

/** `remove_member` — remove a member from the active org (owner/admin only). */
export const REMOVE_MEMBER_OP = defineOp({
  name: "remove_member",
  description:
    "Remove a member from the active org. Guards against removing the last owner. Returns removed=false if the user is not a member (no-op).",
  capability: "admin",
  readOnly: false,
  surfaces: ["rest"],
  input: z.object({ userId: z.string().min(1) }),
  output: z.object({ userId: z.string(), removed: z.boolean() }),
})

export const removeMemberCore = async (
  db: BrainDrizzle,
  principal: Principal,
  input: { userId: string },
): Promise<{ userId: string; removed: boolean }> => {
  assertAdmin(principal)

  // Fetch the current membership to check role.
  const existing = await db
    .select({ id: membershipsTable.id, role: membershipsTable.role })
    .from(membershipsTable)
    .where(
      and(
        eq(membershipsTable.tenantId, principal.tenantId),
        eq(membershipsTable.userId, input.userId),
      ),
    )
    .limit(1)

  if (existing.length === 0) {
    return { userId: input.userId, removed: false }
  }

  const current = existing[0]
  if (current === undefined) return { userId: input.userId, removed: false }

  // Last-owner guard: prevent removing the last owner.
  if (current.role === "owner") {
    const ownerCount = await countOwners(db, principal.tenantId)
    if (ownerCount <= 1) {
      throw new AuthError(409, "cannot remove the last owner of the org")
    }
  }

  await db
    .delete(membershipsTable)
    .where(
      and(
        eq(membershipsTable.tenantId, principal.tenantId),
        eq(membershipsTable.userId, input.userId),
      ),
    )

  await db.insert(memoryAudit).values({
    id: crypto.randomUUID(),
    tenantId: principal.tenantId,
    userId: principal.userId,
    action: "member.remove",
    targetId: input.userId,
    at: Date.now(),
  })

  return { userId: input.userId, removed: true }
}

export const removeMemberOp: AdminBoundOp<
  { userId: string },
  { userId: string; removed: boolean }
> = {
  def: REMOVE_MEMBER_OP,
  handler: (ctx, input) => removeMemberCore(drizzle(ctx.env.DB), ctx.principal, input),
}

// ── LIST_API_KEYS_OP ──────────────────────────────────────────────────────────

/** `list_api_keys` — REDACTED tenant key listing (no key_hash, no raw token). */
export const LIST_API_KEYS_OP = defineOp({
  name: "list_api_keys",
  description:
    "List this tenant's API keys with metadata (no raw secret returned). Admin-only. " +
    "Use to review active keys before revoking; use revoke_api_key to disable a key.",
  capability: "admin",
  readOnly: true,
  surfaces: ["rest"],
  input: z.object({}),
  output: z.object({
    keys: z.array(
      z.object({
        id: z.string(),
        name: z.string(),
        keyPrefix: z.string(),
        scopes: z.array(z.string()),
        allowedScopes: z.string().nullable(),
        readOnly: z.boolean(),
        createdAt: z.string().nullable(),
        lastUsedAt: z.string().nullable(),
        revokedAt: z.string().nullable(),
      }),
    ),
  }),
})

export interface ApiKeyRow {
  id: string
  name: string
  keyPrefix: string
  scopes: string[]
  allowedScopes: string | null
  readOnly: boolean
  createdAt: string | null
  lastUsedAt: string | null
  revokedAt: string | null
}

export const listApiKeysCore = async (
  db: BrainDrizzle,
  principal: Principal,
): Promise<{ keys: ApiKeyRow[] }> => {
  assertAdmin(principal)
  const rows = await db
    .select({
      id: apiKeys.id,
      name: apiKeys.name,
      keyPrefix: apiKeys.keyPrefix,
      scopes: apiKeys.scopes,
      allowedScopes: apiKeys.allowedScopes,
      readOnly: apiKeys.readOnly,
      createdAt: apiKeys.createdAt,
      lastUsedAt: apiKeys.lastUsedAt,
      revokedAt: apiKeys.revokedAt,
    })
    .from(apiKeys)
    .where(eq(apiKeys.tenantId, principal.tenantId))
    .orderBy(desc(apiKeys.createdAt))
  return {
    keys: rows.map((r) => ({
      id: r.id,
      name: r.name,
      keyPrefix: r.keyPrefix,
      scopes: JSON.parse(r.scopes) as string[],
      allowedScopes: r.allowedScopes,
      readOnly: r.readOnly === 1,
      createdAt: r.createdAt,
      lastUsedAt: r.lastUsedAt,
      revokedAt: r.revokedAt,
    })),
  }
}

export const listApiKeysOp: AdminBoundOp<Record<string, never>, { keys: ApiKeyRow[] }> = {
  def: LIST_API_KEYS_OP,
  handler: (ctx, _input) => listApiKeysCore(drizzle(ctx.env.DB), ctx.principal),
}

// ── CREATE_API_KEY_OP ─────────────────────────────────────────────────────────

/** `create_api_key` — tenant-admin CRUD entry for minting a `bk_` key (one-clear-create-path). */
export const CREATE_API_KEY_OP = defineOp({
  name: "create_api_key",
  description:
    "Mint a new bk_ API key bound to this tenant. Returns the raw token ONCE — store it immediately. Admin-only. " +
    "Use to provision API access for integrations.",
  capability: "admin",
  readOnly: false,
  surfaces: ["rest"],
  input: z.object({
    name: z.string().min(1),
    scopes: z.array(CapabilitySchema).optional(),
    allowedScopes: ScopeGrantSchema.optional(),
    readOnly: z.boolean().optional(),
  }),
  output: z.object({
    token: z.string(),
    keyId: z.string(),
    keyPrefix: z.string(),
    name: z.string(),
    scopes: z.array(z.string()),
  }),
})

export interface CreateApiKeyInput {
  name: string
  scopes?: readonly Capability[]
  allowedScopes?: readonly string[] | "*"
  readOnly?: boolean
}

export interface CreateApiKeyOutput {
  token: string
  keyId: string
  keyPrefix: string
  name: string
  scopes: string[]
}

/**
 * `create_api_key` core — calls `mintApiKey` (the one minting path; no duplication), writes an
 * `apikey.create` audit row, and returns the raw token ONCE alongside the stored metadata. The
 * `scopes` input maps to capabilities (`requestedCapabilities`); `allowedScopes` is the
 * DATA-partition grant (`requestedScopes`). The escalation guard lives in `mintApiKey`.
 */
export const createApiKeyCore = async (
  db: BrainDrizzle,
  principal: Principal,
  input: CreateApiKeyInput,
): Promise<CreateApiKeyOutput> => {
  assertAdmin(principal)
  const { token, keyId } = await mintApiKey(db, principal, {
    name: input.name,
    ...(input.scopes !== undefined ? { requestedCapabilities: input.scopes } : {}),
    ...(input.allowedScopes !== undefined ? { requestedScopes: input.allowedScopes } : {}),
    ...(input.readOnly !== undefined ? { readOnly: input.readOnly } : {}),
  })
  await db.insert(memoryAudit).values({
    id: crypto.randomUUID(),
    tenantId: principal.tenantId,
    userId: principal.userId,
    action: "apikey.create",
    targetId: keyId,
    at: Date.now(),
  })
  // Read back the stored scopes (intersection happened inside mintApiKey).
  const rows = await db
    .select({ scopes: apiKeys.scopes })
    .from(apiKeys)
    .where(eq(apiKeys.id, keyId))
    .limit(1)
  const storedScopes = rows[0]?.scopes ? (JSON.parse(rows[0].scopes) as string[]) : []
  return { token, keyId, keyPrefix: token.slice(0, 11), name: input.name, scopes: storedScopes }
}

export const createApiKeyOp: AdminBoundOp<CreateApiKeyInput, CreateApiKeyOutput> = {
  def: CREATE_API_KEY_OP,
  handler: (ctx, input) => createApiKeyCore(drizzle(ctx.env.DB), ctx.principal, input),
}

// ── REVOKE_API_KEY_OP ─────────────────────────────────────────────────────────

/** `revoke_api_key` — set `revoked_at` on an api_key row (tenant-scoped; no-op if not in tenant). */
export const REVOKE_API_KEY_OP = defineOp({
  name: "revoke_api_key",
  description:
    "Revoke a bk_ API key by id. No-op if the key does not belong to this tenant. Admin-only. " +
    "Use when a key is compromised or no longer needed.",
  capability: "admin",
  readOnly: false,
  surfaces: ["rest"],
  input: z.object({ keyId: z.string().min(1).describe("The key id from list_api_keys.") }),
  output: z.object({ keyId: z.string(), revoked: z.boolean() }),
})

export const revokeApiKeyCore = async (
  db: BrainDrizzle,
  principal: Principal,
  input: { keyId: string },
): Promise<{ keyId: string; revoked: boolean }> => {
  assertAdmin(principal)
  const existing = await db
    .select({ id: apiKeys.id })
    .from(apiKeys)
    .where(and(eq(apiKeys.id, input.keyId), eq(apiKeys.tenantId, principal.tenantId)))
    .limit(1)
  if (existing.length === 0) {
    return { keyId: input.keyId, revoked: false } // not in this tenant — no-op
  }
  const now = new Date().toISOString()
  await db
    .update(apiKeys)
    .set({ revokedAt: now })
    .where(and(eq(apiKeys.id, input.keyId), eq(apiKeys.tenantId, principal.tenantId)))
  await db.insert(memoryAudit).values({
    id: crypto.randomUUID(),
    tenantId: principal.tenantId,
    userId: principal.userId,
    action: "apikey.revoke",
    targetId: input.keyId,
    at: Date.now(),
  })
  return { keyId: input.keyId, revoked: true }
}

export const revokeApiKeyOp: AdminBoundOp<{ keyId: string }, { keyId: string; revoked: boolean }> =
  {
    def: REVOKE_API_KEY_OP,
    handler: (ctx, input) => revokeApiKeyCore(drizzle(ctx.env.DB), ctx.principal, input),
  }

// ── INGEST_DOCUMENT_OP ────────────────────────────────────────────────────────

/**
 * `ingest_document` — ingest a document (text/markdown or text/plain) into the knowledge
 * base with optional namespace path and tags. Capability `write`; surfaces all three.
 * The full pipeline (fingerprint → R2 → documents row → chunk → embed → index) runs via the
 * BATCH_INGEST Workflow when the binding is present, or inline otherwise. Handler lives in
 * `packages/surface/src/catalog.ts` (it needs `ScopedServices` for R2/AI/Vectorize).
 */
export const INGEST_DOCUMENT_OP = defineOp({
  name: "ingest_document",
  description:
    "Ingest a text or markdown document into the searchable knowledge base. Returns 'accepted' (async workflow) or 'indexed' (inline) status. " +
    "Use to add content that search/think can retrieve. Not for durable agent memory (use memory_set) or transient observations (those become facts). " +
    "This call carries the whole text through your context: for a file on disk or anything large, use request_upload + complete_ingest instead (upload the file with curl, no content in context).",
  capability: "write",
  readOnly: false,
  input: z.object({
    content: z.string().min(1),
    title: z.string().optional(),
    path: z
      .string()
      .optional()
      .describe(
        "Optional namespace path for the document, e.g. '/project/x'. Used for filtering in list_documents and search.",
      ),
    tags: z
      .array(z.string())
      .optional()
      .describe(
        "Tags to attach for filtering. Searchable via tag filter in list_documents and search.",
      ),
    contentType: z.enum(["text/markdown", "text/plain"]).optional().default("text/markdown"),
  }),
  output: z.object({
    documentId: z.string().nullable(),
    slug: z.string(),
    status: z.enum(["accepted", "indexed", "duplicate"]),
    chunkCount: z.number().int(),
    /** Dashboard deep link — present when DASHBOARD_URL is configured. */
    url: z.string().optional(),
  }),
})

// ── REQUEST_UPLOAD_OP / COMPLETE_INGEST_OP (ingest a file without loading it into context) ──────

/**
 * `request_upload` + `complete_ingest` — a two-step ingest for content an agent holds as a FILE:
 * `request_upload` mints a short-lived, signed `PUT` URL; the agent uploads the file with `curl -T`
 * (bytes go disk → Worker → R2, never through the model); `complete_ingest` then runs the normal ingest
 * pipeline over the staged blob. Handlers live in the surface catalog (need ScopedServices).
 */
export const REQUEST_UPLOAD_OP = defineOp({
  name: "request_upload",
  description:
    "Step 1 of 2 to ingest a FILE without loading it into your context. Returns a one-time PUT url (valid 15 min, max 8 MiB) and a ready-to-run curl command; " +
    "run the curl from a shell (no auth header needed), then call complete_ingest with the returned uploadId. " +
    "Use instead of ingest_document for files on disk or large text. Text/markdown only.",
  capability: "write",
  readOnly: false,
  input: z.object({
    contentType: z
      .enum(["text/markdown", "text/plain"])
      .optional()
      .default("text/markdown")
      .describe("Type of the file you will upload."),
    filename: z
      .string()
      .optional()
      .describe("Local file name; only used to fill the curl command (default 'file')."),
  }),
  output: z.object({
    uploadId: z.string(),
    url: z.string().describe("PUT target. Treat as a secret until used; expires at expiresAt."),
    expiresAt: z.string().describe("ISO-8601 expiry of the url."),
    maxBytes: z.number().int(),
    curl: z.string().describe("Shell command that uploads the file to url."),
  }),
})

/** R2 key (tenant-relative) of a staged upload; shared by the `PUT /uploads` route and `complete_ingest`. */
export const stagedUploadKey = (uploadId: string): string => `uploads/${uploadId}`

export const COMPLETE_INGEST_OP = defineOp({
  name: "complete_ingest",
  description:
    "Step 2 of 2 (after request_upload and the curl PUT): ingest the uploaded file into the searchable knowledge base. " +
    "Same result as ingest_document ('accepted' | 'indexed' | 'duplicate'). Fails with 'upload not found' if the PUT has not happened, the upload expired, or it was already completed.",
  capability: "write",
  readOnly: false,
  input: z.object({
    uploadId: z.string().min(1).describe("The uploadId returned by request_upload."),
    title: z.string().optional(),
    path: z
      .string()
      .optional()
      .describe("Optional namespace path, e.g. '/project/x'. Used for filtering."),
    tags: z.array(z.string()).optional().describe("Tags to attach for filtering."),
  }),
  output: INGEST_DOCUMENT_OP.output,
})

// ── ADD_THOUGHT_OP (W3.3 — quick thoughts) ────────────────────────────────────
/**
 * `add_thought` — capture one quick thought as a small document through the NORMAL ingest spine,
 * filed under `brain/thoughts/<yyyy-mm>` with the `thought` tag. It is ordinary searchable content
 * (search/think retrieve it), NOT durable agent memory (memory_set) or a transient fact. Each capture
 * is its own document (time-based slug + timestamped fingerprint → repeated thoughts aren't deduped).
 *
 * NOTE: `extractFacts` is deliberately NOT offered — there is no cheap synchronous fact-extraction
 * path (session promotion runs the extractor inside an async workflow), and the brief says not to
 * build new extraction machinery here.
 */
export const ADD_THOUGHT_OP = defineOp({
  name: "add_thought",
  description:
    "Capture a quick thought as a small searchable document (filed under brain/thoughts/<month>, tagged 'thought'). " +
    "Use for a passing note/idea you want to find later by meaning; use memory_set for durable preferences/decisions.",
  capability: "write",
  readOnly: false,
  input: z.object({
    thought: z.string().min(1).describe("The thought text."),
    tags: z
      .array(z.string())
      .optional()
      .describe("Extra tags to attach (the 'thought' tag is always added)."),
  }),
  output: z.object({
    documentId: z.string().nullable(),
    slug: z.string(),
    status: z.enum(["accepted", "indexed", "duplicate"]),
    chunkCount: z.number().int(),
    /** Dashboard deep link — present when DASHBOARD_URL is configured. */
    url: z.string().optional(),
  }),
})

// ── DELETE_DOCUMENT_OP ────────────────────────────────────────────────────────

/**
 * `delete_document` — soft-delete a document (and its chunks + Vectorize vectors) by id or slug.
 * Handler lives in the surface catalog (needs ScopedServices for DB + Vectorize access).
 */
export const DELETE_DOCUMENT_OP = defineOp({
  name: "delete_document",
  description:
    "Soft-delete a document by id or slug: marks it and its chunks deleted and removes their vectors from the search index. Idempotent. " +
    "Provide exactly one of documentId or slug.",
  capability: "write",
  readOnly: false,
  // Flat optional object (not a z.union) so the MCP inputSchema is a valid JSON Schema object
  // and the CLI generator can derive --documentId / --slug flags. The handler enforces the xor.
  input: z.object({
    documentId: z
      .string()
      .min(1)
      .optional()
      .describe("Document id from ingest_document or list_documents."),
    slug: z
      .string()
      .min(1)
      .optional()
      .describe("Document slug (alternative to documentId — provide exactly one)."),
  }),
  output: z.object({
    documentId: z.string().nullable(),
    deleted: z.boolean(),
  }),
})

// ── GET_DOCUMENT_OP ───────────────────────────────────────────────────────────

/**
 * `get_document` — retrieve a document by id with its full markdown body from R2.
 * Handler lives in the surface catalog (needs ScopedServices for blobs + db).
 */
export const GET_DOCUMENT_OP = defineOp({
  name: "get_document",
  description:
    "Retrieve a document's metadata and full markdown body by id. Body is fetched from object storage (empty string when the object is missing). " +
    "Use list_documents to discover document ids.",
  capability: "read",
  readOnly: true,
  input: z.object({
    documentId: z.string().min(1).describe("Document id from ingest_document or list_documents."),
  }),
  output: z.object({
    id: z.string(),
    slug: z.string(),
    title: z.string().nullable(),
    status: z.string(),
    contentType: z.string().nullable(),
    body: z.string(),
    chunkCount: z.number().int(),
    tags: z.array(z.string()),
    path: z.string().nullable(),
    scope: z.string().nullable(),
    createdAt: z.string().nullable(),
    updatedAt: z.string().nullable(),
    /** Dashboard deep link to this document — present when DASHBOARD_URL is configured. */
    url: z.string().optional(),
  }),
})

// ── REPROCESS_DOCUMENT_OP ─────────────────────────────────────────────────────

/**
 * `reprocess_document` — re-drive the full ingest pipeline for a document that is stuck
 * in `processing` (0 chunks) or needs re-extraction after an entity-extraction failure.
 * Handler lives in the surface catalog (needs ScopedServices + BATCH_INGEST workflow).
 */
export const REPROCESS_DOCUMENT_OP = defineOp({
  name: "reprocess_document",
  description:
    "Re-run the full ingest pipeline (chunk, embed, entity extraction) on an existing document. " +
    "Use when a document is stuck in 'processing' with 0 chunks, or after an extraction failure.",
  capability: "write",
  readOnly: false,
  input: z.object({
    documentId: z.string().min(1).describe("Document id from ingest_document or list_documents."),
  }),
  output: z.object({
    documentId: z.string(),
    status: z.string(),
    /** Dashboard deep link — present when DASHBOARD_URL is configured. */
    url: z.string().optional(),
  }),
})

// ── UPDATE_DOCUMENT_OP ────────────────────────────────────────────────────────

/**
 * `update_document` — replace a document's body in-place, preserving its id and slug,
 * and re-run the full ingest pipeline on the new content.
 * Handler lives in the surface catalog (needs ScopedServices + BATCH_INGEST workflow).
 */
export const UPDATE_DOCUMENT_OP = defineOp({
  name: "update_document",
  description:
    "Replace a document's content in-place and re-run the ingest pipeline. Preserves the document id and slug. " +
    "Use to refresh an existing document with updated content.",
  capability: "write",
  readOnly: false,
  input: z.object({
    documentId: z.string().min(1).describe("Document id from ingest_document or list_documents."),
    content: z.string().min(1),
    contentType: z.enum(["text/markdown", "text/plain"]).default("text/markdown"),
  }),
  output: z.object({
    documentId: z.string(),
    status: z.string(),
    /** Dashboard deep link — present when DASHBOARD_URL is configured. */
    url: z.string().optional(),
  }),
})

// ── PROPOSE_CORRECTIONS_OP / APPLY_CORRECTIONS_OP ─────────────────────────────

/** 'document' targets an ingested doc by id; 'wiki' targets a page by slug/id. */
const CorrectionTargetSchema = z.enum(["document", "wiki"])

/**
 * `propose_corrections` — DRY-RUN. Runs one LLM pass over a document/wiki body with the caller's
 * instruction and returns anchored before/after changes (each anchor verbatim + validated to occur
 * exactly once) plus a `skipped` list for ambiguous/not-found anchors. Writes nothing. Handler in
 * the surface catalog (needs ScopedServices for blobs/wiki/ai).
 */
export const PROPOSE_CORRECTIONS_OP = defineOp({
  name: "propose_corrections",
  description:
    "Propose text corrections for a document or wiki page WITHOUT changing anything. Runs an LLM pass " +
    "over the body using your instruction and returns anchored before/after changes (each anchor is a " +
    "verbatim snippet that matches exactly once) plus a diff preview and a 'skipped' list for ambiguous " +
    "anchors. Review the changes, then pass the approved subset to apply_corrections. Nothing is written. " +
    "For text that repeats many times (relabelling speakers), use replace_in_document instead — every " +
    "anchor here must be unique, so a bulk relabel does not fit.",
  capability: "read",
  readOnly: true,
  input: z.object({
    targetType: CorrectionTargetSchema.describe(
      "'document' (an ingested doc id) or 'wiki' (a page slug/id).",
    ),
    target: z.string().min(1).describe("Document id (from list_documents) or wiki page slug/id."),
    instruction: z
      .string()
      .min(1)
      .describe(
        "What to correct, e.g. \"fix speech-to-text errors where 'Claude' was transcribed as 'Cloud' or 'Claw'; leave 'Cloudflare' and 'Cloud Con' unchanged\".",
      ),
  }),
  output: z.object({
    targetType: CorrectionTargetSchema,
    target: z.string(),
    changes: z.array(
      z.object({
        id: z.number().int(),
        before: z.string(),
        after: z.string(),
        reason: z.string(),
        preview: z.string(),
      }),
    ),
    skipped: z.array(
      z.object({ before: z.string(), after: z.string(), reason: z.string(), why: z.string() }),
    ),
    /** Why an EMPTY result is empty (model failure / unparseable, likely truncated, output). */
    note: z.string().optional(),
  }),
})

/**
 * `apply_corrections` — apply an approved subset of anchored before/after changes to a document/wiki
 * body, then reprocess. Each anchor must match EXACTLY ONCE against the current body or the whole op
 * fails with nothing written (atomic, fail-closed — never a global replace). Handler in the catalog.
 */
export const APPLY_CORRECTIONS_OP = defineOp({
  name: "apply_corrections",
  description:
    "Apply approved anchored before/after corrections to a document or wiki page, then reprocess it. " +
    "Each 'before' anchor MUST match exactly once in the current body or the whole op fails with no " +
    "changes written (atomic, fail-closed — never a global replace). Get the changes from propose_corrections.",
  capability: "write",
  readOnly: false,
  input: z.object({
    targetType: CorrectionTargetSchema,
    target: z.string().min(1).describe("Document id or wiki page slug/id."),
    changes: z
      .array(z.object({ before: z.string().min(1), after: z.string() }))
      .min(1)
      .describe(
        "Approved anchored replacements. Each 'before' must occur exactly once in the current body.",
      ),
  }),
  output: z.object({
    targetType: CorrectionTargetSchema,
    target: z.string(),
    applied: z.number().int(),
    status: z.string(),
  }),
})

// ── REPLACE_IN_DOCUMENT_OP / SET_SPEAKER_MAP_OP ───────────────────────────────

/**
 * `replace_in_document` — bulk find/replace over a document body (the tool `apply_corrections`
 * cannot be: its anchors must match exactly once). Every rule matches against the ORIGINAL body in
 * one pass; a zero-match rule, an `expectedCount` mismatch, or overlapping matches abort the whole
 * call with nothing written. `dryRun` returns counts + a diff preview. Handler in the catalog.
 */
export const REPLACE_IN_DOCUMENT_OP = defineOp({
  name: "replace_in_document",
  description:
    "Bulk find/replace across a document body, then reprocess it. Use for relabelling text that " +
    "repeats many times (e.g. '**Speaker 0**:' → '**Zoe Smith**:' 791 times) — apply_corrections " +
    "cannot, since its anchors must match exactly once. Fail-closed and atomic: every rule is matched " +
    "against the ORIGINAL body in a single pass (rule 2 never sees rule 1's output); a rule matching " +
    "zero times, an expectedCount mismatch, or overlapping matches abort the call with nothing written " +
    "and the actual counts in the error. Use dryRun:true first to discover counts and preview a diff.",
  capability: "write",
  readOnly: false,
  input: z.object({
    documentId: z.string().min(1).describe("Document id from list_documents / get_document."),
    replacements: z
      .array(
        z.object({
          find: z.string().min(1).describe("Literal text to find (or a regex when isRegex)."),
          replaceWith: z
            .string()
            .describe("Replacement text. For regex rules $1 / $<name> / $& templates expand."),
          isRegex: z
            .boolean()
            .default(false)
            .describe("Treat 'find' as a JS regex (default literal)."),
          flags: z
            .string()
            .optional()
            .describe("Regex flags (default 'g'; 'g' is always forced). Only gimsuy allowed."),
          expectedCount: z
            .number()
            .int()
            .min(1)
            .optional()
            .describe("Abort unless the rule matches exactly this many times."),
        }),
      )
      .min(1),
    dryRun: z
      .boolean()
      .default(false)
      .describe("true = write nothing; return match counts + a diff preview (≤200 lines)."),
  }),
  output: z.object({
    documentId: z.string(),
    dryRun: z.boolean(),
    results: z.array(z.object({ find: z.string(), count: z.number().int() })),
    bytesBefore: z.number().int(),
    bytesAfter: z.number().int(),
    /** 'dry-run' | 'unchanged' | ingest status ('pending' / 'processing' / …). */
    status: z.string(),
    /** Present on dryRun: the capped line diff preview. */
    diff: z.string().optional(),
  }),
})

const SpeakerEntrySchema = z.object({
  name: z.string().min(1).describe("The person's full name, e.g. 'Zoe Smith'."),
  note: z.string().optional().describe("Short context, e.g. 'majority owner, Acme'."),
})

/**
 * `set_speaker_map` — record who each diarised label in a transcript is (durable agent memory at
 * `agent/meetings/speaker-map/<plaud-file-id | documentId>`, so a future re-ingest of the same audio
 * can be resolved without a human) and, by default, relabel the body in place via the
 * `replace_in_document` planner + emit the `## Speakers` header block. Handler in the catalog.
 */
export const SET_SPEAKER_MAP_OP = defineOp({
  name: "set_speaker_map",
  description:
    "Record who each diarised speaker label in a transcript document is ('Speaker 0' → 'Zoe Smith'), " +
    "storing the map as durable agent memory keyed by the recording (agent/meetings/speaker-map/<id>) " +
    "so a re-ingest of the same audio resolves automatically. With applyToBody (default true) the " +
    "body is relabelled in place ('**Speaker 0**' → '**Zoe Smith**'), a '## Speakers' block is " +
    "added once under the header, and the document is reprocessed. Labels absent from the body are " +
    "reported in skippedLabels, not fatal. Use a bucket description (not one name) for labels that " +
    "cover several people.",
  capability: "write",
  readOnly: false,
  input: z.object({
    documentId: z.string().min(1).describe("Transcript document id."),
    speakers: z
      .record(z.string().min(1), SpeakerEntrySchema)
      .describe('Label → person, e.g. {"Speaker 0": {"name": "Zoe Smith", "note": "Acme"}}.'),
    applyToBody: z
      .boolean()
      .default(true)
      .describe("Rewrite the labels in the body and reprocess (default true); false = store only."),
  }),
  output: z.object({
    documentId: z.string(),
    memorySlug: z.string(),
    key: z.string(),
    results: z.array(z.object({ find: z.string(), count: z.number().int() })),
    skippedLabels: z.array(z.string()),
    blockInserted: z.boolean(),
    /** 'stored' (applyToBody=false) | 'unchanged' | ingest status. */
    status: z.string(),
  }),
})

// ── VAULT_WRITEBACK_OP ────────────────────────────────────────────────────────

/**
 * `vault_writeback` — write Brain-authored files to the Obsidian vault's `Brain/` prefix in R2.
 * Stamps each file with `source: brain` frontmatter so the Obsidian importer skips them.
 * Accepts an OKF export bundle shape (`{ files: [{path, content}] }`). Handler in catalog.ts.
 */
export const VAULT_WRITEBACK_OP = defineOp({
  name: "vault_writeback",
  description:
    "Write Brain-authored markdown files to the Obsidian vault's Brain/ prefix in object storage. " +
    "Each file is stamped with 'source: brain' frontmatter to prevent re-ingestion by the Obsidian importer.",
  capability: "write",
  readOnly: false,
  input: z.object({
    files: z
      .array(
        z.object({
          path: z
            .string()
            .min(1)
            .describe("Relative path within the vault Brain/ prefix, e.g. 'concepts/foo.md'."),
          content: z.string(),
        }),
      )
      .min(1),
  }),
  output: z.object({ written: z.number().int() }),
})

/** Every bound admin op. */
export const ADMIN_OPS = [
  mintApiKeyOp,
  listApiKeysOp,
  createApiKeyOp,
  revokeApiKeyOp,
  getTokenSpendOp,
  membershipsOp,
  listDocumentsOp,
  listSessionsOp,
  listBackfillRunsOp,
  listAuditOp,
  getStatsOp,
  createOrgOp,
  renameOrgOp,
  listOrgsOp,
  searchUserByEmailOp,
  addMemberOp,
  updateMemberOp,
  removeMemberOp,
] as const

/** Register the admin op CONTRACTS into a shared `OpRegistry` (handlers bind in the surface layer). */
export const registerAdminOps = (registry: OpRegistry): OpRegistry => {
  for (const op of ADMIN_OPS) registry.register(op.def)
  // ingest_document, delete_document, vault_writeback, get_document, reprocess_document,
  // update_document: registered separately; handlers live in the surface catalog (need
  // ScopedServices for blobs/vectors/db/workflow).
  registry.register(INGEST_DOCUMENT_OP)
  registry.register(REQUEST_UPLOAD_OP)
  registry.register(COMPLETE_INGEST_OP)
  registry.register(ADD_THOUGHT_OP)
  registry.register(DELETE_DOCUMENT_OP)
  registry.register(VAULT_WRITEBACK_OP)
  registry.register(GET_DOCUMENT_OP)
  registry.register(REPROCESS_DOCUMENT_OP)
  registry.register(UPDATE_DOCUMENT_OP)
  registry.register(PROPOSE_CORRECTIONS_OP)
  registry.register(APPLY_CORRECTIONS_OP)
  registry.register(REPLACE_IN_DOCUMENT_OP)
  registry.register(SET_SPEAKER_MAP_OP)
  return registry
}
