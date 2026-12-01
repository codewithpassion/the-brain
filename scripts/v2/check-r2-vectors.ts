// The R2 and Vectorize post-load checks (plan 6.5, 6.6). check.ts calls these for
// `check postload-r2` and `check postload-vectors`; both take CheckRun's arguments and only read.
//
// runPostloadR2: lists the env's bucket and compares it with the export manifest (key set and
// sizes; extra keys allowed only for audit-cursors' `*-migration-backfill.ndjson`), compares each
// single-part etag with the MD5 of the local file (downloading and hashing objects whose new etag
// has a "-"), and checks that every `documents.body_r2_key` in the env's D1 resolves to
// `<tenant_id>/<body_r2_key>` in the bucket. Only orphans that the export did not already have fail.
//
// runPostloadVectors: reads `<dir>/vectors.report.json` and requires returned = upserted = read
// back for both kinds. Then it compares chunks.embedded_at in the env's D1 with the export:
// exactly the chunk ids the report lists as gaps, and no others, may differ, and those must be NULL.

import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { objectPath, r2Dir, readManifest } from "./r2-upload"
import { ACCOUNT_ID, type ResourceSet } from "./resources"
import type { CfRest, CheckRun, OpOutcome } from "./types"
import { KINDS, openExportDb, REPORT_FILE, type VectorsReport } from "./vectors-copy"

const get = (o: unknown, k: string): unknown =>
  typeof o === "object" && o !== null ? Reflect.get(o, k) : undefined

const BACKFILL_KEY = /^[^/]+\/audit\/\d{4}-\d{2}\/[^/]+-migration-backfill\.ndjson$/
const D1_PAGE = 5000

const md5 = (bytes: Uint8Array): string => new Bun.CryptoHasher("md5").update(bytes).digest("hex")
const bareEtag = (etag: string): string => etag.replaceAll('"', "")

interface Listed {
  readonly size: number
  readonly etag: string
}

const listBucket = async (rest: CfRest, bucket: string): Promise<Map<string, Listed>> => {
  const base = `/accounts/${ACCOUNT_ID}/r2/buckets/${bucket}/objects?per_page=1000`
  const out = new Map<string, Listed>()
  let cursor: string | undefined
  do {
    const r = await rest.get(`${base}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`)
    const result = get(r.body, "result")
    if (!(r.ok && Array.isArray(result))) throw new Error(`listing ${bucket} failed (${r.status})`)
    for (const o of result) {
      const key = get(o, "key")
      const size = get(o, "size")
      const etag = get(o, "etag")
      if (typeof key === "string" && typeof size === "number" && typeof etag === "string")
        out.set(key, { size, etag: bareEtag(etag) })
    }
    const info = get(r.body, "result_info")
    const next = get(info, "cursor")
    cursor = get(info, "is_truncated") === true && typeof next === "string" ? next : undefined
  } while (cursor)
  return out
}

/**
 * Every row of `select` from the env's D1, paged by rowid. `select` must read `rowid AS r` and
 * end in a WHERE clause that this appends `rowid > ?` to.
 */
const d1All = async (
  rest: CfRest,
  set: ResourceSet,
  select: string,
): Promise<Record<string, unknown>[]> => {
  const path = `/accounts/${ACCOUNT_ID}/d1/database/${set.ids.d1}/query`
  const rows: Record<string, unknown>[] = []
  let after = 0
  for (;;) {
    const sql = `${select} AND rowid > ? ORDER BY rowid LIMIT ${D1_PAGE}`
    const r = await rest.post(path, JSON.stringify({ sql, params: [after] }))
    const results = get(get(r.body, "result"), "0")
    const page = get(results, "results")
    if (!(r.ok && Array.isArray(page))) throw new Error(`D1 query failed (${r.status}): ${sql}`)
    rows.push(...(page as Record<string, unknown>[]))
    const last = page.at(-1)
    const r2 = get(last, "r")
    if (page.length < D1_PAGE || typeof r2 !== "number") return rows
    after = r2
  }
}

const fail = (problems: readonly string[], what: string): OpOutcome => ({
  ok: false,
  summary: `${what}: ${problems.length} problem(s): ${problems.slice(0, 8).join("; ")}${problems.length > 8 ? "; ..." : ""}`,
})

export const runPostloadR2: CheckRun = async ({ set, rest, dir, log }) => {
  const r2 = r2Dir(dir)
  const manifest = readManifest(r2)
  const listed = await listBucket(rest, set.r2)
  log(`postload-r2: ${listed.size} object(s) in ${set.r2}, ${manifest.objects.length} in manifest`)
  const problems: string[] = []

  const expected = new Set(manifest.objects.map((o) => o.key))
  for (const key of listed.keys())
    if (!(expected.has(key) || BACKFILL_KEY.test(key))) problems.push(`extra key ${key}`)
  for (const o of manifest.objects) {
    const n = listed.get(o.key)
    if (!n) {
      problems.push(`missing ${o.key}`)
      continue
    }
    if (n.size !== o.size) problems.push(`${o.key}: size ${n.size}, manifest ${o.size}`)
    const file = join(r2, "objects", o.key)
    if (!existsSync(file)) {
      problems.push(`${o.key}: no local copy`)
      continue
    }
    const local = md5(readFileSync(file))
    if (!bareEtag(o.etag).includes("-") && bareEtag(o.etag) !== local)
      problems.push(`${o.key}: local copy differs from the exported etag`)
    if (n.etag.includes("-")) {
      const r = await rest.getBytes(objectPath(set.r2, o.key))
      if (!r.ok) problems.push(`${o.key}: download failed (${r.status})`)
      else if (md5(r.bytes) !== local) problems.push(`${o.key}: content differs`)
    } else if (n.etag !== local) problems.push(`${o.key}: etag ${n.etag}, local MD5 ${local}`)
  }

  // body_r2_key resolution: orphans in the env's D1 that the export did not already have.
  const db = openExportDb(dir)
  const exportKeys = new Set(manifest.objects.map((o) => o.key))
  let before: Set<string>
  try {
    const rows = db
      .query("SELECT tenant_id, body_r2_key FROM documents WHERE body_r2_key IS NOT NULL")
      .all() as { tenant_id: string; body_r2_key: string }[]
    before = new Set(
      rows.map((d) => `${d.tenant_id}/${d.body_r2_key}`).filter((k) => !exportKeys.has(k)),
    )
  } finally {
    db.close()
  }
  const docs = await d1All(
    rest,
    set,
    "SELECT rowid AS r, tenant_id, body_r2_key FROM documents WHERE body_r2_key IS NOT NULL",
  )
  let orphans = 0
  for (const d of docs) {
    const key = `${String(d.tenant_id)}/${String(d.body_r2_key)}`
    if (listed.has(key)) continue
    orphans++
    if (!before.has(key)) problems.push(`new orphan: documents.body_r2_key ${key}`)
  }
  if (problems.length) return fail(problems, "postload-r2")
  return {
    ok: true,
    summary: `${manifest.objects.length} object(s) match; ${docs.length} body key(s) checked, ${orphans} orphan(s) all present in the export`,
  }
}

export const runPostloadVectors: CheckRun = async ({ set, rest, dir, log }) => {
  const report = JSON.parse(readFileSync(join(dir, REPORT_FILE), "utf8")) as VectorsReport
  const problems: string[] = []
  for (const kind of KINDS) {
    const k = report.kinds[kind]
    if (k.index !== set.vectorize[kind])
      problems.push(`${kind}: report is for ${k.index}, not ${set.vectorize[kind]}`)
    if (!(k.returned === k.upserted && k.upserted === k.readBack && k.notReadBack.length === 0))
      problems.push(
        `${kind}: returned ${k.returned}, upserted ${k.upserted}, read back ${k.readBack}`,
      )
    if (k.requested !== k.upserted + k.notReturned.length)
      problems.push(`${kind}: requested ${k.requested} is not upserted + not returned`)
  }
  const gaps = new Set(report.kinds.chunks.notReturned)
  if (gaps.size !== report.chunkGaps.count)
    problems.push("chunk gap count differs from the gap list")

  const db = openExportDb(dir)
  const exported = new Map<string, string | null>()
  try {
    for (const c of db.query("SELECT id, embedded_at FROM chunks").all() as {
      id: string
      embedded_at: string | null
    }[])
      exported.set(c.id, c.embedded_at)
  } finally {
    db.close()
  }
  const now = await d1All(rest, set, "SELECT rowid AS r, id, embedded_at FROM chunks WHERE 1 = 1")
  log(`postload-vectors: ${now.length} chunk(s) in ${set.d1}, ${exported.size} in the export`)
  const seen = new Set<string>()
  for (const c of now) {
    const id = String(c.id)
    const at = c.embedded_at === null ? null : String(c.embedded_at)
    seen.add(id)
    if (!exported.has(id)) problems.push(`chunk ${id} is not in the export`)
    else if (gaps.has(id)) {
      if (at !== null) problems.push(`gap chunk ${id} still has embedded_at`)
    } else if (exported.get(id) !== at) problems.push(`chunk ${id} embedded_at changed`)
  }
  for (const id of exported.keys())
    if (!seen.has(id)) problems.push(`chunk ${id} is missing from ${set.d1}`)
  if (problems.length) return fail(problems, "postload-vectors")
  return {
    ok: true,
    summary: `chunks ${report.kinds.chunks.upserted} and entities ${report.kinds.entities.upserted} read back; ${gaps.size} chunk gap(s) have embedded_at NULL, no other chunk changed; ${report.kinds.entities.notReturned.length} entity gap(s) accepted`,
  }
}
