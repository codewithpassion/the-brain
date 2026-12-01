// `r2-upload <dir>` (plan 6.5, ruling 31): REST object PUT of every manifest object from the
// export into the env's bucket, under the same key. Content-Type comes from the manifest's
// http_metadata.contentType when it has one. Keys that succeed are appended to
// `<r2>/uploaded.<bucket>.log`, so a rerun skips them and a spike log never counts for prod.

import { appendFileSync, existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { ACCOUNT_ID } from "./resources"
import type { OpOutcome, R2UploadRun, RestResult } from "./types"

export interface ManifestObject {
  readonly key: string
  readonly size: number
  readonly etag: string
  readonly contentType: string | undefined
  readonly customMetadataKeys: number
}

export interface Manifest {
  readonly bucket: string
  readonly failures: readonly unknown[]
  readonly objects: readonly ManifestObject[]
}

/**
 * The export's R2 folder (r2-backup.ts output: manifest.json and objects/). The plan passes
 * `$D/r2` and types.ts says `<dir>/r2`, so both are accepted: `<dir>` itself when it holds
 * manifest.json, else `<dir>/r2`.
 */
export const r2Dir = (dir: string): string =>
  existsSync(join(dir, "manifest.json")) ? dir : join(dir, "r2")

const get = (o: unknown, k: string): unknown =>
  typeof o === "object" && o !== null ? Reflect.get(o, k) : undefined

export const readManifest = (r2: string): Manifest => {
  const raw: unknown = JSON.parse(readFileSync(join(r2, "manifest.json"), "utf8"))
  const bucket = get(raw, "bucket")
  const failures = get(raw, "failures")
  const objects = get(raw, "objects")
  if (!(typeof bucket === "string" && Array.isArray(failures) && Array.isArray(objects)))
    throw new Error(`${r2}/manifest.json is not an r2-backup manifest`)
  return {
    bucket,
    failures,
    objects: objects.map((o: unknown, i): ManifestObject => {
      const key = get(o, "key")
      const size = get(o, "size")
      const etag = get(o, "etag")
      if (!(typeof key === "string" && key && typeof size === "number" && typeof etag === "string"))
        throw new Error(`manifest object ${i} lacks key, size or etag`)
      const ct = get(get(o, "http_metadata"), "contentType")
      const custom = get(o, "custom_metadata")
      return {
        key,
        size,
        etag,
        contentType: typeof ct === "string" && ct !== "" ? ct : undefined,
        customMetadataKeys:
          typeof custom === "object" && custom !== null ? Object.keys(custom).length : 0,
      }
    }),
  }
}

/** REST path of one object; each key segment encoded on its own. */
export const objectPath = (bucket: string, key: string): string =>
  `/accounts/${ACCOUNT_ID}/r2/buckets/${bucket}/objects/${key.split("/").map(encodeURIComponent).join("/")}`

export type Sleep = (ms: number) => Promise<void>

/** At most `perSecond` request starts per second, also across concurrent callers (each reserves its slot before sleeping). */
export const pacer = (now: () => number, sleep: Sleep, perSecond: number) => {
  let next = 0
  return async (): Promise<void> => {
    const t = now()
    const slot = Math.max(t, next)
    next = slot + 1000 / perSecond
    if (slot > t) await sleep(slot - t)
  }
}

/**
 * Calls again on 429 and 5xx with exponential backoff (1 s doubling, about 255 s over 9 attempts,
 * as r2-backup.ts waits); other statuses return at once.
 */
export const retrying = async (
  call: () => Promise<RestResult>,
  sleep: Sleep,
  attempts = 9,
): Promise<RestResult> => {
  for (let i = 0; ; i++) {
    const r = await call()
    if (r.ok || !(r.status === 429 || r.status >= 500) || i + 1 >= attempts) return r
    await sleep(1000 * 2 ** i)
  }
}

export interface UploadOptions {
  readonly concurrency: number
  readonly sleep: Sleep
  readonly now: () => number
  /** Request starts per second across all workers (the API allows 1,200 per five minutes). */
  readonly perSecond: number
}

export const uploadR2 = async (
  args: Parameters<R2UploadRun>[0],
  opts: UploadOptions,
): Promise<OpOutcome> => {
  const { set, rest, log } = args
  const r2 = r2Dir(args.dir)
  const manifest = readManifest(r2)
  if (manifest.failures.length)
    return { ok: false, summary: `manifest lists ${manifest.failures.length} failed export(s)` }
  const custom = manifest.objects.filter((o) => o.customMetadataKeys > 0)
  if (custom.length)
    return {
      ok: false,
      summary: `${custom.length} object(s) carry custom metadata (e.g. ${custom[0]?.key})`,
    }

  const logPath = join(r2, `uploaded.${set.r2}.log`)
  const done = new Set(
    existsSync(logPath) ? readFileSync(logPath, "utf8").split("\n").filter(Boolean) : [],
  )
  const queue = manifest.objects.filter((o) => !done.has(o.key))
  log(
    `r2-upload: ${queue.length} to upload to ${set.r2}, ${manifest.objects.length - queue.length} already done`,
  )

  const failures: string[] = []
  let uploaded = 0
  const pace = pacer(opts.now, opts.sleep, opts.perSecond)
  const worker = async (): Promise<void> => {
    for (let o = queue.shift(); o; o = queue.shift()) {
      const file = join(r2, "objects", o.key)
      if (!existsSync(file)) {
        failures.push(`${o.key} (missing locally)`)
        continue
      }
      const bytes = new Uint8Array(readFileSync(file))
      if (bytes.length !== o.size) {
        failures.push(`${o.key} (local ${bytes.length} bytes, manifest ${o.size})`)
        continue
      }
      const put = async (): Promise<RestResult> => {
        await pace()
        return rest.put(objectPath(set.r2, o.key), bytes, o.contentType)
      }
      const r = await retrying(put, opts.sleep)
      if (!r.ok) {
        failures.push(`${o.key} (${r.status})`)
        continue
      }
      appendFileSync(logPath, `${o.key}\n`)
      if (++uploaded % 250 === 0) log(`r2-upload: ${uploaded} uploaded`)
    }
  }
  await Promise.all(Array.from({ length: opts.concurrency }, worker))
  if (failures.length)
    return {
      ok: false,
      summary: `${failures.length} object(s) failed, ${uploaded} uploaded this run: ${failures.slice(0, 5).join("; ")}`,
    }
  return {
    ok: true,
    summary: `${uploaded} object(s) uploaded to ${set.r2} (${manifest.objects.length} in manifest)`,
  }
}

export const run: R2UploadRun = (args) =>
  uploadR2(args, { concurrency: 4, sleep: Bun.sleep, now: Date.now, perSecond: 3 })
