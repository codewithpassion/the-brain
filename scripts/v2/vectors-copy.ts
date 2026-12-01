// `vectors-copy <dir>` (plan 6.6, rulings 22-26): copies the live vectors of the export from the
// old indexes into the env's indexes.
//
// 1. Ids from the export's D1 file: live embedded chunks, and live, unmerged, embedded entities.
// 2. get_by_ids on brain-chunks / brain-entities in batches of `batchSize` (S7 measures it;
//    V2_VECTORS_BATCH overrides the default 20), at most 3 requests per second.
// 3. Namespace from the returned `namespace`, else `metadata.tenant_id`; it must equal the D1
//    tenant_id, and any mismatch stops the copy before that unit is upserted.
// 4. NDJSON upserts of up to 500 vectors; each unit of 500 requested ids is checkpointed to
//    `<dir>/vectors.progress.json` after its upsert. Then index info is polled until
//    processedUpToMutation equals the last mutationId (or a timeout; the read-back decides).
// 5. Every upserted id is read back from the env's index by id.
// 6. `<dir>/vectors.report.json`, and `<dir>/recovery/vector-gaps.sql` for chunk ids the old index
//    did not return (removed when there are none).
// The metadata indexes are created by `run.ts create`, not here.

import { Database } from "bun:sqlite"
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { pacer, retrying, type Sleep } from "./r2-upload"
import { ACCOUNT_ID, type ResourceSet } from "./resources"
import type { OpOutcome, RestResult, VectorsCopyRun } from "./types"

const SQLITE_OPEN_READONLY = 0x01
const SQLITE_OPEN_URI = 0x40

/** The export's D1 file: `d1-the-brain.sqlite` as export-legacy writes it (check-d1.ts reads the same), else the plan's `d1.sqlite`. */
export const exportDbPath = (dir: string): string => {
  const found = ["d1-the-brain.sqlite", "d1.sqlite"].map((f) => join(dir, f)).find(existsSync)
  if (!found) throw new Error(`${dir} has neither d1.sqlite nor d1-the-brain.sqlite`)
  return found
}

/** Opens the export read-only with immutable=1, so nothing (not even a WAL) is written. */
export const openExportDb = (dir: string): Database => {
  const path = encodeURI(exportDbPath(dir)).replaceAll("?", "%3F").replaceAll("#", "%23")
  return new Database(`file:${path}?immutable=1`, SQLITE_OPEN_READONLY | SQLITE_OPEN_URI)
}

export const KINDS = ["chunks", "entities"] as const
export type Kind = (typeof KINDS)[number]

const LEGACY_INDEX: Record<Kind, string> = { chunks: "brain-chunks", entities: "brain-entities" }

/** Ruling 22: the vectors worth copying. Vector ids are the row ids. */
export const ID_SQL: Record<Kind, string> = {
  chunks:
    "SELECT id, tenant_id FROM chunks WHERE deleted_at IS NULL AND embedded_at IS NOT NULL ORDER BY rowid",
  entities:
    "SELECT id, tenant_id FROM entities WHERE deleted_at IS NULL AND merged_into IS NULL AND embedded_at IS NOT NULL ORDER BY rowid",
}

const ownIndex = (set: ResourceSet, kind: Kind): string => set.vectorize[kind]
const indexPath = (name: string, tail: string): string =>
  `/accounts/${ACCOUNT_ID}/vectorize/v2/indexes/${name}/${tail}`

interface KindProgress {
  upserted: string[]
  notReturned: string[]
  readBack: string[]
  lastMutationId: string | null
}

interface Progress {
  readonly target: Record<Kind, string>
  readonly kinds: Record<Kind, KindProgress>
}

export interface KindReport {
  readonly index: string
  readonly requested: number
  readonly returned: number
  readonly upserted: number
  readonly readBack: number
  readonly notReturned: readonly string[]
  readonly notReadBack: readonly string[]
  readonly mutationReached: boolean
}

export interface VectorsReport {
  readonly target: Record<Kind, string>
  readonly batchSize: number
  readonly kinds: Record<Kind, KindReport>
  /** Chunk ids the old index did not return; vector-gaps.sql sets their embedded_at to NULL. */
  readonly chunkGaps: { readonly file: string | null; readonly count: number }
}

export const PROGRESS_FILE = "vectors.progress.json"
/** Extra get_by_ids attempts for a batch that returned fewer ids than asked for. */
export const SHORT_READ_RETRIES = 4
const SHORT_READ_DELAY_MS = 2_000
export const REPORT_FILE = "vectors.report.json"
export const GAPS_FILE = join("recovery", "vector-gaps.sql")

const UNIT = 500
const GAP_IDS_PER_STATEMENT = 500

const get = (o: unknown, k: string): unknown =>
  typeof o === "object" && o !== null ? Reflect.get(o, k) : undefined

const chunk = <T>(xs: readonly T[], n: number): T[][] => {
  const out: T[][] = []
  for (let i = 0; i < xs.length; i += n) out.push(xs.slice(i, i + n))
  return out
}

const sqlQuote = (s: string): string => `'${s.replaceAll("'", "''")}'`

export const gapSql = (ids: readonly string[]): string =>
  chunk(ids, GAP_IDS_PER_STATEMENT)
    .map(
      (part) =>
        `UPDATE chunks SET embedded_at = NULL WHERE id IN (${part.map(sqlQuote).join(", ")});\n`,
    )
    .join("")

interface Vector {
  readonly id: string
  readonly values: readonly number[]
  readonly namespace: string
  readonly metadata: unknown
}

export interface CopyOptions {
  readonly batchSize: number
  readonly sleep: Sleep
  readonly now: () => number
  readonly pollIntervalMs: number
  readonly pollTimeoutMs: number
  readonly readBackPasses: number
}

const emptyProgress = (target: Record<Kind, string>): Progress => ({
  target,
  kinds: {
    chunks: { upserted: [], notReturned: [], readBack: [], lastMutationId: null },
    entities: { upserted: [], notReturned: [], readBack: [], lastMutationId: null },
  },
})

const isNumbers = (v: unknown): v is number[] =>
  Array.isArray(v) && v.length > 0 && v.every((x) => typeof x === "number")

export const copyVectors = async (
  args: Parameters<VectorsCopyRun>[0],
  opts: CopyOptions,
): Promise<OpOutcome> => {
  const { set, legacyRead, rest, dir, log } = args
  if (!(Number.isInteger(opts.batchSize) && opts.batchSize >= 1 && opts.batchSize <= 100))
    return { ok: false, summary: `batch size ${opts.batchSize} must be an integer from 1 to 100` }
  const target: Record<Kind, string> = {
    chunks: ownIndex(set, "chunks"),
    entities: ownIndex(set, "entities"),
  }

  const progressPath = join(dir, PROGRESS_FILE)
  const progress: Progress = existsSync(progressPath)
    ? (JSON.parse(readFileSync(progressPath, "utf8")) as Progress)
    : emptyProgress(target)
  if (progress.target.chunks !== target.chunks || progress.target.entities !== target.entities)
    return {
      ok: false,
      summary: `${progressPath} belongs to ${progress.target.chunks}/${progress.target.entities}, not ${target.chunks}/${target.entities}`,
    }
  const save = (): void => writeFileSync(progressPath, JSON.stringify(progress))

  const db = openExportDb(dir)
  const tenants: Record<Kind, Map<string, string>> = { chunks: new Map(), entities: new Map() }
  try {
    for (const kind of KINDS)
      for (const row of db.query(ID_SQL[kind]).all() as { id: string; tenant_id: string }[])
        tenants[kind].set(row.id, row.tenant_id)
  } finally {
    db.close()
  }

  const pace = pacer(opts.now, opts.sleep, 3)
  const paced = (call: () => Promise<RestResult>): Promise<RestResult> =>
    retrying(async () => {
      await pace()
      return call()
    }, opts.sleep)
  const resultOf = (r: RestResult): unknown => get(r.body, "result")

  // Copy: get_by_ids from the old index, upsert into the env's index, unit by unit.
  for (const kind of KINDS) {
    const kp = progress.kinds[kind]
    const tenantOf = tenants[kind]
    // Ids recorded as not returned are asked for again on every run: on 2026-12-01 whole units
    // came back empty once and complete on the next request.
    kp.notReturned = []
    const settled = new Set(kp.upserted)
    const pending = [...tenantOf.keys()].filter((id) => !settled.has(id))
    log(`vectors-copy: ${kind}: ${tenantOf.size} live ids, ${pending.length} to copy`)
    for (const unit of chunk(pending, UNIT)) {
      const vectors: Vector[] = []
      for (const batch of chunk(unit, opts.batchSize)) {
        // A short answer is retried before any id counts as missing: get_by_ids sometimes
        // returns an empty result for ids that the next request returns in full.
        let result: unknown[] = []
        for (let attempt = 0; attempt <= SHORT_READ_RETRIES; attempt++) {
          if (attempt > 0) await opts.sleep(SHORT_READ_DELAY_MS * attempt)
          const r = await paced(() =>
            legacyRead.post(
              indexPath(LEGACY_INDEX[kind], "get_by_ids"),
              JSON.stringify({ ids: batch }),
            ),
          )
          const got = resultOf(r)
          if (!(r.ok && Array.isArray(got)))
            return { ok: false, summary: `get_by_ids on ${LEGACY_INDEX[kind]} failed (${r.status})` }
          result = got
          if (got.length >= batch.length) break
        }
        for (const v of result) {
          const id = get(v, "id")
          const values = get(v, "values")
          const metadata = get(v, "metadata")
          const ns = get(v, "namespace") || get(metadata, "tenant_id")
          if (typeof id !== "string" || !batch.includes(id))
            return {
              ok: false,
              summary: `${LEGACY_INDEX[kind]} returned an id that was not asked for`,
            }
          if (!isNumbers(values)) return { ok: false, summary: `${kind} ${id}: no values returned` }
          if (typeof ns !== "string" || !ns)
            return { ok: false, summary: `${kind} ${id}: neither namespace nor metadata.tenant_id` }
          if (ns !== tenantOf.get(id))
            return {
              ok: false,
              summary: `namespace mismatch: ${kind} ${id} has ${ns}, D1 tenant_id is ${tenantOf.get(id)}`,
            }
          vectors.push({ id, values, namespace: ns, metadata })
        }
      }
      if (vectors.length) {
        const ndjson = `${vectors
          .map((v) =>
            JSON.stringify({
              id: v.id,
              values: v.values,
              namespace: v.namespace,
              ...(v.metadata === undefined ? {} : { metadata: v.metadata }),
            }),
          )
          .join("\n")}\n`
        const r = await paced(() =>
          rest.post(indexPath(target[kind], "upsert"), ndjson, "application/x-ndjson"),
        )
        const mutationId = get(resultOf(r), "mutationId")
        if (!(r.ok && typeof mutationId === "string"))
          return { ok: false, summary: `upsert into ${target[kind]} failed (${r.status})` }
        kp.lastMutationId = mutationId
      }
      const got = new Set(vectors.map((v) => v.id))
      kp.upserted.push(...unit.filter((id) => got.has(id)))
      kp.notReturned.push(...unit.filter((id) => !got.has(id)))
      save()
    }
  }

  // Wait for the env's index to process the last mutation, then read every upserted id back.
  // Returns the kind's report, or the reason the read-back failed.
  const finish = async (kind: Kind): Promise<KindReport | string> => {
    const kp = progress.kinds[kind]
    const pendingReadBack = new Set(kp.upserted)
    for (const id of kp.readBack) pendingReadBack.delete(id)
    // Nothing left to read back (a rerun of a finished copy): skip the poll.
    let mutationReached = kp.lastMutationId === null || pendingReadBack.size === 0
    const deadline = opts.now() + opts.pollTimeoutMs
    while (!mutationReached && opts.now() < deadline) {
      const r = await paced(() => rest.get(indexPath(target[kind], "info")))
      if (r.ok && get(resultOf(r), "processedUpToMutation") === kp.lastMutationId)
        mutationReached = true
      else await opts.sleep(opts.pollIntervalMs)
    }
    if (!mutationReached)
      log(`vectors-copy: ${target[kind]} did not report mutation ${kp.lastMutationId} in time`)

    for (let pass = 0; pass < opts.readBackPasses; pass++) {
      const seen = new Set(kp.readBack)
      const left = kp.upserted.filter((id) => !seen.has(id))
      if (!left.length) break
      if (pass > 0) await opts.sleep(opts.pollIntervalMs)
      for (const batch of chunk(left, opts.batchSize)) {
        const r = await paced(() =>
          rest.post(indexPath(target[kind], "get_by_ids"), JSON.stringify({ ids: batch })),
        )
        const result = resultOf(r)
        if (!(r.ok && Array.isArray(result)))
          return `read-back get_by_ids on ${target[kind]} failed (${r.status})`
        const expected = tenants[kind]
        for (const v of result) {
          const id = get(v, "id")
          const ns = get(v, "namespace")
          if (
            typeof id === "string" &&
            batch.includes(id) &&
            (ns === undefined || ns === expected.get(id))
          )
            kp.readBack.push(id)
        }
        save()
      }
    }
    const readBack = new Set(kp.readBack)
    return {
      index: target[kind],
      requested: tenants[kind].size,
      returned: kp.upserted.length,
      upserted: kp.upserted.length,
      readBack: readBack.size,
      notReturned: kp.notReturned,
      notReadBack: kp.upserted.filter((id) => !readBack.has(id)),
      mutationReached,
    }
  }
  const chunksReport = await finish("chunks")
  if (typeof chunksReport === "string") return { ok: false, summary: chunksReport }
  const entitiesReport = await finish("entities")
  if (typeof entitiesReport === "string") return { ok: false, summary: entitiesReport }
  const reports: Record<Kind, KindReport> = { chunks: chunksReport, entities: entitiesReport }

  const gaps = progress.kinds.chunks.notReturned
  const gapPath = join(dir, GAPS_FILE)
  if (gaps.length) {
    mkdirSync(join(dir, "recovery"), { recursive: true })
    writeFileSync(gapPath, gapSql(gaps))
  } else rmSync(gapPath, { force: true })
  const report: VectorsReport = {
    target,
    batchSize: opts.batchSize,
    kinds: reports,
    chunkGaps: { file: gaps.length ? gapPath : null, count: gaps.length },
  }
  writeFileSync(join(dir, REPORT_FILE), JSON.stringify(report, null, 2))

  const counts = KINDS.map(
    (k) =>
      `${k}: ${reports[k].requested} requested, ${reports[k].upserted} upserted, ${reports[k].readBack} read back, ${reports[k].notReturned.length} not returned`,
  ).join("; ")
  const notReadBack = KINDS.reduce((n, k) => n + reports[k].notReadBack.length, 0)
  if (notReadBack)
    return { ok: false, summary: `${notReadBack} upserted id(s) not read back; ${counts}` }
  const gapNote = gaps.length
    ? `run d1-run ${gapPath} (${gaps.length} chunk gap(s))`
    : "no chunk gaps, no vector-gaps.sql to run"
  return { ok: true, summary: `${counts}; ${gapNote}` }
}

const batchFromEnv = (): number => {
  const raw = process.env.V2_VECTORS_BATCH
  return raw === undefined || raw === "" ? 20 : Number(raw)
}

export const run: VectorsCopyRun = (args) =>
  copyVectors(args, {
    batchSize: batchFromEnv(),
    sleep: Bun.sleep,
    now: Date.now,
    pollIntervalMs: 10_000,
    pollTimeoutMs: 30 * 60_000,
    readBackPasses: 3,
  })
