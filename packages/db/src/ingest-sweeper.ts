/**
 * Ingest sweeper (ruling 27, 40, 44; plan 4.3) — recovers documents whose ingest run died, from
 * the 5-minute `scheduled` handler, and fails Dream rows whose dispatch was lost.
 *
 * Candidates are live ROOT documents (`deleted_at IS NULL AND parent_document_id IS NULL`) in
 * `pending`/`processing` whose `COALESCE(updated_at, created_at)` is over 30 minutes old; rows with
 * no timestamp are reported, never touched, and split children are handled through their root.
 * A candidate is eligible only when its recorded owner is provably not live:
 *   - owner set: `BATCH_INGEST.get(owner).status()`; queued/running/paused/waiting/waitingForPause
 *     skip; `unknown` skips until 6 hours; errored/terminated/complete (on a non-final doc) are
 *     eligible; a throwing `get` is eligible (a new claim fences out any old run still alive);
 *   - no owner: eligible after 60 minutes;
 *   - backoff: only when older than `30 minutes * 2^ingest_attempts`; past 3 attempts the root
 *     and its parts end `failed` with `ingest_error = "sweeper: gave up after 3 attempts"`.
 * An eligible document is claimed with a conditional update (`sweep-<docId>-<n>`, attempts = n),
 * then dispatched under that instance id: through `syncBackingDoc` for a page's backing doc, from
 * `ingest_payload` when recorded, else derived from the row and its chunks (copied documents),
 * failing closed when that is ambiguous. At most 3 sweeper-owned instances are in flight and at
 * most 20 status checks are made per tick; anything not proven dead counts as live.
 */
import { workflowInstanceId } from "@brain/ingest"
import type { Principal } from "@brain/shared"
import { and, eq, inArray, isNull, lt, sql } from "drizzle-orm"
import { drizzle } from "drizzle-orm/d1"
import { principalFromMessage } from "./backfill/tenant"
import { isDuplicateInstanceError } from "./dream/dispatch"
import { DreamRunStore } from "./dream/runs"
import type { BrainBindings } from "./env"
import type { BatchIngestParams } from "./ingest"
import { deleteBackingDoc, syncBackingDoc } from "./pages/backing-doc"
import { chunks, documents, dreamRuns } from "./schema"
import type { BrainDrizzle } from "./scoped/db"
import { createScopedServices, type ScopedServices } from "./services"
import { listTenantIds } from "./sessions/idle"

const MINUTE = 60 * 1000
const STALE_MS = 30 * MINUTE
const NO_OWNER_MS = 60 * MINUTE
const UNKNOWN_MS = 6 * 60 * MINUTE
const DREAM_STALE_MS = 6 * 60 * MINUTE
export const SWEEP_MAX_ATTEMPTS = 3
export const SWEEP_MAX_IN_FLIGHT = 3
export const SWEEP_MAX_STATUS_CHECKS = 20
const SWEEP_PREFIX = "sweep-"

/** Workflow instance statuses that mean the instance may still run. */
const LIVE = new Set(["queued", "running", "paused", "waiting", "waitingForPause"])

/** The slice of a Workflow binding the sweeper reads. */
export interface WorkflowStatusHandle {
  get(id: string): Promise<{ status(): Promise<{ status: string }> }>
}

/** `BATCH_INGEST` as the sweeper uses it. */
export interface BatchIngestHandle extends WorkflowStatusHandle {
  create(options: {
    id: string
    params: { principal: Principal; ingest: BatchIngestParams }
  }): Promise<unknown>
}

export interface IngestSweepDeps {
  /** Raw Drizzle over the D1 binding, for the tenant-forced candidate reads. */
  db: BrainDrizzle
  tenantIds: string[]
  /** The tenant's system principal and its scoped services; `null` for an unknown org. */
  servicesFor: (
    tenantId: string,
  ) => Promise<{ principal: Principal; services: ScopedServices } | null>
  batchIngest: BatchIngestHandle
  dream?: WorkflowStatusHandle
  now?: number
}

export interface IngestSweepResult {
  /** Root document ids handed to a new `BATCH_INGEST` instance this tick. */
  dispatched: string[]
  /** Root document ids ended `failed` (gave up, or failed closed). */
  failed: string[]
  /** Backing documents whose page is gone, cascaded instead of re-ingested. */
  deleted: string[]
  /** Candidates with neither `updated_at` nor `created_at`: reported, not touched. */
  noTimestamp: string[]
  statusChecks: number
  /** Dream run ids set to `failure` with `lost dispatch` (ruling 44). */
  dreamFailed: string[]
}

interface CandidateRow {
  id: string
  status: string
  owner: string | null
  payload: string | null
  attempts: number
  updatedAt: string | null
  createdAt: string | null
  sourceKind: string | null
  sourceId: string | null
  bodyR2Key: string | null
  contentType: string | null
  scope: string | null
  path: string | null
  origin: string | null
}

type OwnerState = "live" | "dead"

/** Live, sweeper-owned, non-final root documents across every tenant (the in-flight count). */
const countInFlight = async (db: BrainDrizzle): Promise<number> => {
  const rows = await db
    .select({ n: sql<number>`COUNT(*)` })
    .from(documents)
    .where(
      and(
        isNull(documents.deletedAt),
        isNull(documents.parentDocumentId),
        inArray(documents.status, ["pending", "processing"]),
        sql`${documents.ingestWorkflowId} LIKE ${`${SWEEP_PREFIX}%`}`,
      ),
    )
  return Number(rows[0]?.n ?? 0)
}

/** Re-embed gate: the number of sweeper-owned ingest runs in flight (ruling 41). */
export const sweeperInFlight = (env: BrainBindings): Promise<number> =>
  countInFlight(drizzle(env.DB))

/**
 * One sweep tick over `deps.tenantIds`. Pass 1 classifies every candidate within the status-check
 * budget; pass 2 gives up or claims and dispatches the eligible ones under the in-flight cap;
 * pass 3 applies the Dream rule.
 */
export const sweepIngest = async (deps: IngestSweepDeps): Promise<IngestSweepResult> => {
  const now = deps.now ?? Date.now()
  const result: IngestSweepResult = {
    dispatched: [],
    failed: [],
    deleted: [],
    noTimestamp: [],
    statusChecks: 0,
    dreamFailed: [],
  }
  const statusOf = async (handle: WorkflowStatusHandle, id: string): Promise<string | null> => {
    result.statusChecks++
    try {
      return (await (await handle.get(id)).status()).status
    } catch {
      return null // missing or invalid id
    }
  }
  const budgetLeft = (): boolean => result.statusChecks < SWEEP_MAX_STATUS_CHECKS

  let inFlight = await countInFlight(deps.db)
  const eligible: { tenantId: string; row: CandidateRow }[] = []

  for (const tenantId of deps.tenantIds) {
    const rows: CandidateRow[] = await deps.db
      .select({
        id: documents.id,
        status: documents.status,
        owner: documents.ingestWorkflowId,
        payload: documents.ingestPayload,
        attempts: documents.ingestAttempts,
        updatedAt: documents.updatedAt,
        createdAt: documents.createdAt,
        sourceKind: documents.sourceKind,
        sourceId: documents.sourceId,
        bodyR2Key: documents.bodyR2Key,
        contentType: documents.contentType,
        scope: documents.scope,
        path: documents.path,
        origin: documents.origin,
      })
      .from(documents)
      .where(
        and(
          eq(documents.tenantId, tenantId),
          isNull(documents.deletedAt),
          isNull(documents.parentDocumentId),
          inArray(documents.status, ["pending", "processing"]),
        ),
      )
    for (const row of rows) {
      const stamp = row.updatedAt ?? row.createdAt
      if (stamp === null) {
        result.noTimestamp.push(row.id)
        continue
      }
      const age = now - Date.parse(stamp)
      if (age < STALE_MS || age < STALE_MS * 2 ** row.attempts) continue
      let state: OwnerState
      if (row.owner === null) {
        state = age >= NO_OWNER_MS ? "dead" : "live"
      } else if (!budgetLeft()) {
        state = "live"
      } else {
        const status = await statusOf(deps.batchIngest, row.owner)
        if (status === null) state = "dead"
        else if (LIVE.has(status)) state = "live"
        else if (status === "unknown") state = age >= UNKNOWN_MS ? "dead" : "live"
        else state = "dead" // errored, terminated, or complete on a non-final document
      }
      if (state === "live") continue
      if (row.owner?.startsWith(SWEEP_PREFIX)) inFlight--
      eligible.push({ tenantId, row })
    }
  }

  const scoped = new Map<string, { principal: Principal; services: ScopedServices } | null>()
  const servicesFor = async (tenantId: string) => {
    if (!scoped.has(tenantId)) scoped.set(tenantId, await deps.servicesFor(tenantId))
    return scoped.get(tenantId) ?? null
  }

  for (const { tenantId, row } of eligible) {
    const tenant = await servicesFor(tenantId)
    if (tenant === null) continue
    const { services } = tenant
    if (row.attempts >= SWEEP_MAX_ATTEMPTS) {
      const owner = row.owner ?? `${SWEEP_PREFIX}${row.id}-${row.attempts}`
      if (
        row.owner === null &&
        !(await services.db.sweepClaimIngest(row.id, null, owner, row.attempts))
      ) {
        continue
      }
      const reason = `sweeper: gave up after ${SWEEP_MAX_ATTEMPTS} attempts`
      if (await failFamily(services, row.id, owner, reason)) result.failed.push(row.id)
      continue
    }
    if (inFlight >= SWEEP_MAX_IN_FLIGHT) continue
    const attempt = row.attempts + 1
    const owner = `${SWEEP_PREFIX}${row.id}-${attempt}`
    if (!(await services.db.sweepClaimIngest(row.id, row.owner, owner, attempt))) continue
    inFlight++
    try {
      await recover(deps, tenant, row, owner, result)
      // A document that failed closed or was cascaded holds no run: free its slot.
      if (!result.dispatched.includes(row.id)) inFlight--
    } catch (err) {
      // The claim stands: next tick sees a dead owner and retries with attempts + 1.
      console.error("ingest sweeper: dispatch failed for", row.id, err)
    }
  }

  if (deps.dream !== undefined) {
    await sweepDream(deps, deps.dream, now, statusOf, budgetLeft, result)
  }
  return result
}

/** Mark the root and its live parts failed, fenced on `owner`. */
const failFamily = async (
  services: ScopedServices,
  rootId: string,
  owner: string,
  reason: string,
): Promise<boolean> => {
  const { children } = await services.db.readIngestFamily(rootId)
  const parts = children.filter((c) => c.deletedAt === null).map((c) => c.id)
  return services.db.markIngestFailed([rootId, ...parts], rootId, owner, reason)
}

/** Dispatch one claimed document under instance id `owner`. */
const recover = async (
  deps: IngestSweepDeps,
  tenant: { principal: Principal; services: ScopedServices },
  row: CandidateRow,
  owner: string,
  result: IngestSweepResult,
): Promise<void> => {
  const { principal, services } = tenant
  let dispatched = false
  const create = async (ingest: BatchIngestParams): Promise<void> => {
    try {
      await deps.batchIngest.create({ id: owner, params: { principal, ingest } })
    } catch (err) {
      if (!isDuplicateInstanceError(err)) throw err // an existing id means it was dispatched
    }
    dispatched = true
  }
  const failClosed = async (reason: string): Promise<void> => {
    if (await failFamily(services, row.id, owner, `sweeper: ${reason}`)) result.failed.push(row.id)
  }

  if (row.sourceKind === "page" && row.sourceId !== null) {
    const page = await services.graph.getPageForBackingDoc(row.sourceId)
    if (page === null) {
      // The page row is gone: run deleteBackingDoc's cascade by document id.
      const { chunkIds, partDocumentIds } = await services.db.softDeleteDocument(row.id)
      if (chunkIds.length > 0) await services.vectors.deleteVectors(chunkIds)
      await services.graph.clearExtractionForFamily([row.id, ...partDocumentIds])
      result.deleted.push(row.id)
      return
    }
    if (page.documentId !== row.id) {
      await failClosed("page links a different backing document")
      return
    }
    if (page.deletedAt !== null) {
      await deleteBackingDoc(services, page.id)
      result.deleted.push(row.id)
      return
    }
    // The claim left updated_at alone, so syncBackingDoc sees a stuck doc and supersedes it from
    // the live page (visibility, team, author, scope, path, skipEntityExtraction).
    await syncBackingDoc(services, page.id, create)
    if (dispatched) result.dispatched.push(row.id)
    return
  }

  if (row.payload !== null) {
    let ingest: BatchIngestParams | null = null
    try {
      ingest = JSON.parse(row.payload) as BatchIngestParams
    } catch {
      ingest = null
    }
    if (ingest === null || ingest.documentId !== row.id) {
      await failClosed("recorded payload does not match the document")
      return
    }
    await create(ingest)
    result.dispatched.push(row.id)
    return
  }

  // A copied document: derive the inputs from the row and its existing chunks.
  if (row.origin !== null) {
    await failClosed(`origin '${row.origin}' is not recoverable`)
    return
  }
  const { children } = await services.db.readIngestFamily(row.id)
  const familyIds = [row.id, ...children.map((c) => c.id)]
  const tiers = await deps.db
    .selectDistinct({ visibility: chunks.visibility, teamId: chunks.teamId, userId: chunks.userId })
    .from(chunks)
    .where(
      and(
        eq(chunks.tenantId, principal.tenantId),
        inArray(chunks.documentId, familyIds),
        isNull(chunks.deletedAt),
      ),
    )
  const tier = tiers[0]
  if (tier === undefined) {
    await failClosed("no chunks to derive the access tier from")
    return
  }
  if (tiers.length > 1) {
    await failClosed("chunks disagree on the access tier")
    return
  }
  const r2Key = row.bodyR2Key ?? `documents/${row.id}`
  if ((await services.blobs.head(r2Key)) === null) {
    await failClosed(`body missing in R2 at "${r2Key}"`)
    return
  }
  await create({
    documentId: row.id,
    r2Key,
    // The reprocess_document rule: a stored body is always extracted text.
    contentType:
      row.contentType === "voice" ? "text/markdown" : (row.contentType ?? "text/markdown"),
    scope: row.scope,
    teamId: tier.teamId,
    userId: tier.userId,
    visibility: tier.visibility,
    ...(row.path !== null ? { path: row.path } : {}),
  })
  result.dispatched.push(row.id)
}

/** The run-row suffix and the dispatch kinds that create a row of each Dream kind. */
const DREAM_ROW: Record<string, { suffix: string; kinds: string[] }> = {
  consolidation: { suffix: "", kinds: ["all", "consolidation"] },
  reflection: { suffix: "-reflection", kinds: ["all", "reflection"] },
  hygiene: { suffix: "-hygiene", kinds: ["all", "hygiene"] },
  dedup: { suffix: "-dedup", kinds: ["dedup"] },
  entitypages: { suffix: "-entitypages", kinds: ["entitypages"] },
  indexes: { suffix: "-indexes", kinds: ["indexes"] },
}

/**
 * Ruling 44: a `queued`/`running` Dream row older than 6 hours becomes `failure` with error
 * `lost dispatch`, but only when every Workflow instance that could drive it
 * (`workflowInstanceId(`${baseRunId}-${kind}`)`) is missing or terminal, and only if the row is
 * unchanged since it was read.
 */
const sweepDream = async (
  deps: IngestSweepDeps,
  dream: WorkflowStatusHandle,
  now: number,
  statusOf: (handle: WorkflowStatusHandle, id: string) => Promise<string | null>,
  budgetLeft: () => boolean,
  result: IngestSweepResult,
): Promise<void> => {
  const cutoff = new Date(now - DREAM_STALE_MS).toISOString()
  for (const tenantId of deps.tenantIds) {
    const rows = await deps.db
      .select({
        id: dreamRuns.id,
        kind: dreamRuns.kind,
        status: dreamRuns.status,
        updatedAt: dreamRuns.updatedAt,
      })
      .from(dreamRuns)
      .where(
        and(
          eq(dreamRuns.tenantId, tenantId),
          inArray(dreamRuns.status, ["queued", "running"]),
          lt(dreamRuns.updatedAt, cutoff),
        ),
      )
    for (const row of rows) {
      const shape = DREAM_ROW[row.kind]
      if (shape === undefined || !row.id.endsWith(shape.suffix)) continue
      const baseRunId = row.id.slice(0, row.id.length - shape.suffix.length)
      let lost = true
      for (const kind of shape.kinds) {
        if (!budgetLeft()) {
          lost = false
          break
        }
        const status = await statusOf(dream, await workflowInstanceId(`${baseRunId}-${kind}`))
        if (status !== null && (LIVE.has(status) || status === "unknown")) {
          lost = false
          break
        }
      }
      if (!lost) continue
      const tenant = await deps.servicesFor(tenantId)
      if (tenant === null) continue
      const store = new DreamRunStore(deps.db, tenant.principal)
      if (await store.failLostDispatch(row.id, row.status, row.updatedAt, "lost dispatch")) {
        result.dreamFailed.push(row.id)
      }
    }
  }
}

/**
 * The `scheduled` entry: wires `sweepIngest` to the live bindings. A no-op without the
 * `BATCH_INGEST` binding (nothing to dispatch to). Each tenant runs under its system principal
 * (`principalFromMessage`, user `system`, role member).
 */
export const runIngestSweep = async (
  env: BrainBindings,
  handles: {
    batchIngest?: BatchIngestHandle | undefined
    dream?: WorkflowStatusHandle | undefined
  },
): Promise<IngestSweepResult | null> => {
  if (handles.batchIngest === undefined) return null
  return sweepIngest({
    db: drizzle(env.DB),
    tenantIds: await listTenantIds(env),
    servicesFor: async (tenantId) => {
      const principal = await principalFromMessage(env, { tenantId })
      return principal === null
        ? null
        : { principal, services: createScopedServices(env, principal) }
    },
    batchIngest: handles.batchIngest,
    ...(handles.dream !== undefined ? { dream: handles.dream } : {}),
  })
}
