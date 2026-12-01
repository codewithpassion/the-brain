// `audit-cursors <dir>` (plan 6.7, ruling 21). Per tenant:
// - covered ids: those in `<r2>/objects/<tenant>/audit/**/*.ndjson` of the export, plus any
//   `*-migration-backfill.ndjson` already in the env's bucket (an earlier run of this op);
// - D1 `memory_audit` rows not covered are written once, ordered by (at, id), to
//   `<tenant>/audit/<YYYY-MM>/<now>-migration-backfill.ndjson` in the env's bucket, in the
//   exporter's line format (packages/db governance auditExport);
// - the object is read back and coverage checked again; anything still missing fails the op;
// - archive ids with no D1 row go to `<dir>/audit-report.json` and stay as copied history;
// - KV `audit-export-cursor:<tenant>` in the env's namespace gets `"<at>:<id>"` of the largest
//   (at, id) in D1. A tenant without rows gets no key.

import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { objectPath, r2Dir, retrying, type Sleep } from "./r2-upload"
import { ACCOUNT_ID } from "./resources"
import type { AuditCursorsRun, CfRest, OpOutcome } from "./types"
import { openExportDb } from "./vectors-copy"

interface AuditRow {
  readonly id: string
  readonly tenant_id: string
  readonly user_id: string
  readonly action: string
  readonly target_id: string | null
  readonly at: number
  readonly diff: string | null
}

/** One archive line, with the keys in the exporter's order (AuditRow in governance/store.ts). */
export const archiveLine = (r: AuditRow): string =>
  JSON.stringify({
    id: r.id,
    tenantId: r.tenant_id,
    userId: r.user_id,
    action: r.action,
    targetId: r.target_id,
    at: r.at,
    diff: r.diff,
  })

const BACKFILL_SUFFIX = "-migration-backfill.ndjson"
export const REPORT_FILE = "audit-report.json"

const get = (o: unknown, k: string): unknown =>
  typeof o === "object" && o !== null ? Reflect.get(o, k) : undefined

const idsOf = (ndjson: string): string[] =>
  ndjson
    .split("\n")
    .filter((l) => l.trim())
    .map((l) => {
      const id = get(JSON.parse(l), "id")
      if (typeof id !== "string") throw new Error(`audit line without id: ${l.slice(0, 80)}`)
      return id
    })

const ndjsonFiles = (root: string): string[] => {
  if (!existsSync(root)) return []
  return readdirSync(root, { recursive: true, encoding: "utf8" })
    .filter((f) => f.endsWith(".ndjson"))
    .map((f) => join(root, f))
}

/** Keys of earlier backfill objects for a tenant in the env's bucket (cursor-paged listing). */
const listBackfills = async (rest: CfRest, bucket: string, tenant: string): Promise<string[]> => {
  const base = `/accounts/${ACCOUNT_ID}/r2/buckets/${bucket}/objects?per_page=1000&prefix=${encodeURIComponent(`${tenant}/audit/`)}`
  const keys: string[] = []
  let cursor: string | undefined
  do {
    const r = await rest.get(`${base}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`)
    const result = get(r.body, "result")
    if (!(r.ok && Array.isArray(result))) throw new Error(`listing ${bucket} failed (${r.status})`)
    for (const o of result) {
      const key = get(o, "key")
      if (
        typeof key === "string" &&
        key.startsWith(`${tenant}/audit/`) &&
        key.endsWith(BACKFILL_SUFFIX)
      )
        keys.push(key)
    }
    const info = get(r.body, "result_info")
    const next = get(info, "cursor")
    cursor = get(info, "is_truncated") === true && typeof next === "string" ? next : undefined
  } while (cursor)
  return keys
}

const readObjectIds = async (rest: CfRest, bucket: string, key: string): Promise<string[]> => {
  const r = await rest.getBytes(objectPath(bucket, key))
  if (!r.ok) throw new Error(`reading ${key} failed (${r.status})`)
  return idsOf(new TextDecoder().decode(r.bytes))
}

interface TenantReport {
  readonly d1Rows: number
  readonly archiveIds: number
  readonly earlierBackfills: readonly string[]
  readonly backfill: { readonly key: string; readonly rows: number } | null
  readonly archiveOnly: readonly string[]
  readonly cursor: string | null
}

export interface AuditOptions {
  /** ISO timestamp used in the backfill key. */
  readonly now: () => string
  readonly sleep: Sleep
}

export const auditCursors = async (
  args: Parameters<AuditCursorsRun>[0],
  opts: AuditOptions,
): Promise<OpOutcome> => {
  const { set, rest, dir, log } = args
  const objects = join(r2Dir(dir), "objects")

  const db = openExportDb(dir)
  const byTenant = new Map<string, AuditRow[]>()
  try {
    const rows = db
      .query(
        "SELECT id, tenant_id, user_id, action, target_id, at, diff FROM memory_audit ORDER BY tenant_id, at, id",
      )
      .all() as AuditRow[]
    for (const r of rows) {
      const list = byTenant.get(r.tenant_id)
      if (list) list.push(r)
      else byTenant.set(r.tenant_id, [r])
    }
  } finally {
    db.close()
  }
  const archiveTenants = existsSync(objects)
    ? readdirSync(objects).filter((t) => existsSync(join(objects, t, "audit")))
    : []
  const tenants = [...new Set([...byTenant.keys(), ...archiveTenants])].sort()

  const now = opts.now()
  const report: Record<string, TenantReport> = {}
  const problems: string[] = []
  for (const tenant of tenants) {
    const rows = byTenant.get(tenant) ?? []
    const archived = new Set(
      ndjsonFiles(join(objects, tenant, "audit")).flatMap((f) => idsOf(readFileSync(f, "utf8"))),
    )
    const covered = new Set(archived)
    const earlier = rows.length ? await listBackfills(rest, set.r2, tenant) : []
    for (const key of earlier)
      for (const id of await readObjectIds(rest, set.r2, key)) covered.add(id)

    let backfill: TenantReport["backfill"] = null
    const missing = rows.filter((r) => !covered.has(r.id))
    if (missing.length) {
      const key = `${tenant}/audit/${now.slice(0, 7)}/${now}${BACKFILL_SUFFIX}`
      const body = new TextEncoder().encode(`${missing.map(archiveLine).join("\n")}\n`)
      const put = await retrying(() => rest.put(objectPath(set.r2, key), body), opts.sleep)
      if (!put.ok) return { ok: false, summary: `writing ${key} failed (${put.status})` }
      for (const id of await readObjectIds(rest, set.r2, key)) covered.add(id)
      backfill = { key, rows: missing.length }
      log(`audit-cursors: ${tenant}: backfilled ${missing.length} row(s) to ${key}`)
    }
    const stillMissing = rows.filter((r) => !covered.has(r.id)).length
    if (stillMissing) problems.push(`${tenant}: ${stillMissing} row(s) still not covered`)

    const d1Ids = new Set(rows.map((r) => r.id))
    const last = rows.at(-1)
    report[tenant] = {
      d1Rows: rows.length,
      archiveIds: archived.size,
      earlierBackfills: earlier,
      backfill,
      archiveOnly: [...archived].filter((id) => !d1Ids.has(id)),
      cursor: last ? `${last.at}:${last.id}` : null,
    }
  }
  writeFileSync(
    join(dir, REPORT_FILE),
    JSON.stringify({ bucket: set.r2, kv: set.ids.kv, tenants: report }, null, 2),
  )
  if (problems.length) return { ok: false, summary: `coverage incomplete: ${problems.join("; ")}` }

  for (const [tenant, t] of Object.entries(report)) {
    if (t.cursor === null) continue
    const key = encodeURIComponent(`audit-export-cursor:${tenant}`)
    const path = `/accounts/${ACCOUNT_ID}/storage/kv/namespaces/${set.ids.kv}/values/${key}`
    const cursor = t.cursor
    const r = await retrying(() => rest.put(path, cursor, "text/plain"), opts.sleep)
    if (!r.ok) return { ok: false, summary: `KV cursor for ${tenant} failed (${r.status})` }
  }
  const withCursor = Object.values(report).filter((t) => t.cursor !== null).length
  const backfilled = Object.values(report).filter((t) => t.backfill !== null).length
  const archiveOnly = Object.values(report).reduce((n, t) => n + t.archiveOnly.length, 0)
  return {
    ok: true,
    summary: `${withCursor} cursor(s) written, ${backfilled} tenant(s) backfilled, ${archiveOnly} archive-only row(s) in ${REPORT_FILE}`,
  }
}

export const run: AuditCursorsRun = (args) =>
  auditCursors(args, { now: () => new Date().toISOString(), sleep: Bun.sleep })
