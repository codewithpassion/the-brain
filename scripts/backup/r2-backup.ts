// Read-only R2 backup: lists every object in a bucket via the Cloudflare REST API and
// downloads each one to <outDir>/<key>. Writes a manifest with key, size and etag.
// Usage: bun r2-backup.ts <accountId> <bucket> <outDir>   (token in CF_TOKEN)
// scripts/v2/run.ts imports backupR2 and hands it a policed REST client instead of the token.
import { mkdir, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"

/** The two REST reads this backup makes: a JSON listing and raw object bytes. */
export interface R2ReadClient {
  get(path: string): Promise<{ readonly ok: boolean; readonly status: number; readonly body: unknown }>
  getBytes(path: string): Promise<{ readonly ok: boolean; readonly status: number; readonly bytes: Uint8Array }>
}

/** Plain fetch client with a bearer token (the CLI's original behaviour). */
export const fetchClient = (token: string): R2ReadClient => {
  const get = (path: string) =>
    fetch(`https://api.cloudflare.com/client/v4${path}`, { headers: { Authorization: `Bearer ${token}` } })
  return {
    async get(path) {
      const res = await get(path)
      const text = await res.text()
      let parsed: unknown = text
      try {
        parsed = JSON.parse(text)
      } catch {}
      return { ok: res.ok, status: res.status, body: parsed }
    },
    async getBytes(path) {
      const res = await get(path)
      return { ok: res.ok, status: res.status, bytes: new Uint8Array(await res.arrayBuffer()) }
    },
  }
}

type Obj = { key: string; size: number; etag: string; last_modified: string }

/** Downloads every object into `outDir/objects`. Returns false if any object failed. */
export const backupR2 = async (
  client: R2ReadClient,
  accountId: string,
  bucket: string,
  outDir: string,
  log: (line: string) => void = console.log,
): Promise<boolean> => {
  const base = `/accounts/${accountId}/r2/buckets/${bucket}/objects`
  const objects: Obj[] = []
  let cursor: string | undefined
  do {
    const res = await client.get(`${base}?per_page=1000${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`)
    if (!res.ok) throw new Error(`list ${res.status}: ${JSON.stringify(res.body)}`)
    const body = res.body as { result: Obj[]; result_info?: { cursor?: string; is_truncated?: boolean } }
    objects.push(...body.result)
    cursor = body.result_info?.is_truncated ? body.result_info.cursor : undefined
  } while (cursor)
  log(`listed ${objects.length} objects`)

  const failures: string[] = []
  let done = 0
  const queue = [...objects]
  const worker = async () => {
    for (let o = queue.shift(); o; o = queue.shift()) {
      const path = join(outDir, "objects", o.key)
      const encoded = o.key.split("/").map(encodeURIComponent).join("/")
      let ok = (await Bun.file(path).exists()) && Bun.file(path).size === o.size
      let lastStatus = 0
      for (let attempt = 0; attempt < 8 && !ok; attempt++) {
        const res = await client.getBytes(`${base}/${encoded}`)
        if (res.ok) {
          if (res.bytes.length !== o.size) throw new Error(`size mismatch ${o.key}: ${res.bytes.length} vs ${o.size}`)
          await mkdir(dirname(path), { recursive: true })
          await writeFile(path, res.bytes)
          ok = true
        } else {
          lastStatus = res.status
          await Bun.sleep(1000 * 2 ** attempt)
        }
      }
      if (!ok) failures.push(`${o.key} (${lastStatus})`)
      if (++done % 250 === 0) log(`${done}/${objects.length}`)
    }
  }
  await Promise.all(Array.from({ length: 3 }, worker))
  await writeFile(join(outDir, "manifest.json"), JSON.stringify({ bucket, count: objects.length, failures, objects }, null, 2))
  log(`done: ${objects.length - failures.length} ok, ${failures.length} failed`)
  return failures.length === 0
}

if (import.meta.main) {
  const [accountId, bucket, outDir] = Bun.argv.slice(2)
  const token = process.env.CF_TOKEN
  if (!(accountId && bucket && outDir && token)) throw new Error("usage: CF_TOKEN=… bun r2-backup.ts <account> <bucket> <outDir>")
  if (!(await backupR2(fetchClient(token), accountId, bucket, outDir))) process.exit(1)
}
