// Legacy snapshot (docs/single-worker-hei-dev-plan.md, 0.3). Read calls only.
// Run it through the runner, which hands in a read-only REST client:
//   bun run scripts/v2/run.ts snapshot <dir> --env prod
// Writes <dir>/legacy-snapshot.json. Every read is recorded with its status and the snapshot
// carries on. A 401 or 403 is listed under `denied` and does not fail the op: plan 0.1 found the
// login gets 403 on hei.dev DNS records and cannot reach the AI Gateway API. Any other failed
// read is listed under `failures` and fails the op after the file is written.

import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { listPages, type Paged } from "./paging"
import { ACCOUNT_ID, AI_GATEWAY_ID, LEGACY, ZONE } from "./resources"
import type { CfRest, Log, OpOutcome } from "./types"

interface Read {
  readonly path: string
  readonly status: number
  readonly ok: boolean
  readonly body: unknown
}

const acct = `/accounts/${ACCOUNT_ID}`
const enc = encodeURIComponent

const resultOf = (r: Read): unknown =>
  typeof r.body === "object" && r.body !== null && "result" in r.body ? r.body.result : undefined

const firstId = (r: Read): string | undefined => {
  const result = resultOf(r)
  if (!Array.isArray(result)) return undefined
  const first: unknown = result[0]
  return typeof first === "object" &&
    first !== null &&
    "id" in first &&
    typeof first.id === "string"
    ? first.id
    : undefined
}

export const takeLegacySnapshot = async (
  rest: CfRest,
  dir: string,
  log: Log,
  now: () => Date = () => new Date(),
): Promise<OpOutcome> => {
  const failures: string[] = []
  const denied: string[] = []
  const note = (what: string, status: number): void => {
    ;(status === 401 || status === 403 ? denied : failures).push(`${what} → ${status}`)
  }
  /** `absentOk`: a 404 means "none configured" (R2 event notifications), not a failed read. */
  const get = async (path: string, absentOk = false): Promise<Read> => {
    const r = await rest.get(path)
    if (!r.ok && !(absentOk && r.status === 404)) note(`GET ${path}`, r.status)
    return { path, status: r.status, ok: r.ok, body: r.body }
  }
  const select = async (dbId: string, sql: string): Promise<Read> => {
    const path = `${acct}/d1/database/${dbId}/query`
    const r = await rest.post(path, JSON.stringify({ sql }))
    if (!r.ok) note(`POST ${path} (${sql})`, r.status)
    return { path, status: r.status, ok: r.ok, body: r.body }
  }

  const workers: Record<string, unknown> = {}
  for (const name of LEGACY.workers)
    workers[name] = {
      deployments: await get(`${acct}/workers/scripts/${enc(name)}/deployments`),
      versions: await get(`${acct}/workers/scripts/${enc(name)}/versions`),
    }

  const d1: Record<string, unknown> = {}
  for (const db of LEGACY.d1)
    d1[db.name] = {
      info: await get(`${acct}/d1/database/${db.id}`),
      migrations: await select(db.id, "SELECT * FROM d1_migrations"),
    }

  const list = async (path: string): Promise<Paged> => {
    const r = await listPages(rest, path)
    if (!r.ok) note(`GET ${path} (paged)`, r.status)
    return r
  }

  const queueList = await list(`${acct}/queues`)
  const queues: Record<string, unknown> = { list: queueList }
  for (const q of queueList.items) {
    if (typeof q !== "object" || q === null) continue
    const name = "queue_name" in q ? q.queue_name : undefined
    const id = "queue_id" in q ? q.queue_id : undefined
    if (typeof name === "string" && typeof id === "string" && LEGACY.queues.some((n) => n === name))
      queues[name] = { consumers: await get(`${acct}/queues/${id}/consumers`) }
  }

  const vectorize: Record<string, unknown> = {}
  for (const name of LEGACY.vectorize)
    vectorize[name] = {
      config: await get(`${acct}/vectorize/v2/indexes/${name}`),
      info: await get(`${acct}/vectorize/v2/indexes/${name}/info`),
      metadataIndexes: await get(`${acct}/vectorize/v2/indexes/${name}/metadata_index/list`),
    }

  const r2: Record<string, unknown> = {}
  for (const name of LEGACY.r2)
    r2[name] = {
      info: await get(`${acct}/r2/buckets/${name}`),
      eventNotifications: await get(`${acct}/event_notifications/r2/${name}/configuration`, true),
    }

  const kv = await list(`${acct}/storage/kv/namespaces`)
  const aiGateways = await list(`${acct}/ai-gateway/gateways`)
  const aiDefault = await get(`${acct}/ai-gateway/gateways/${AI_GATEWAY_ID}`)

  const zoneLookup = await get(`/zones?name=${enc(ZONE)}`)
  const zoneId = firstId(zoneLookup)
  if (!zoneId) failures.push(`zone ${ZONE}: id not found`)
  const zone = {
    lookup: zoneLookup,
    dnsRecords: zoneId ? await list(`/zones/${zoneId}/dns_records`) : null,
    routes: zoneId ? await get(`/zones/${zoneId}/workers/routes`) : null,
    customDomains: await get(`${acct}/workers/domains?zone_name=${enc(ZONE)}`),
  }

  const snapshot = {
    takenAt: now().toISOString(),
    account: ACCOUNT_ID,
    failures,
    denied,
    workers,
    d1,
    queues,
    vectorize,
    r2,
    kv,
    aiGateway: { list: aiGateways, default: aiDefault },
    zone,
  }
  mkdirSync(dir, { recursive: true })
  const file = join(dir, "legacy-snapshot.json")
  writeFileSync(file, `${JSON.stringify(snapshot, null, 2)}\n`)
  log(`snapshot: wrote ${file}`)
  for (const d of denied) log(`snapshot: denied (recorded): ${d}`)
  for (const f of failures) log(`snapshot: read failed: ${f}`)
  return failures.length
    ? { ok: false, summary: `${failures.length} read(s) failed; see failures in ${file}` }
    : { ok: true, summary: `${file} (${denied.length} denied)` }
}

if (import.meta.main) {
  console.error("Run this through the runner: bun run scripts/v2/run.ts snapshot <dir> --env prod")
  process.exit(2)
}
