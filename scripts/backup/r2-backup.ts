// Read-only R2 backup: lists every object in a bucket via the Cloudflare REST API and
// downloads each one to <outDir>/<key>. Writes a manifest with key, size and etag.
// Usage: bun r2-backup.ts <accountId> <bucket> <outDir>   (token in CF_TOKEN)
import { mkdir, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"

const [accountId, bucket, outDir] = Bun.argv.slice(2)
const token = process.env.CF_TOKEN
if (!(accountId && bucket && outDir && token)) throw new Error("usage: CF_TOKEN=… bun r2-backup.ts <account> <bucket> <outDir>")

const base = `https://api.cloudflare.com/client/v4/accounts/${accountId}/r2/buckets/${bucket}/objects`
const headers = { Authorization: `Bearer ${token}` }

type Obj = { key: string; size: number; etag: string; last_modified: string }
const objects: Obj[] = []
let cursor: string | undefined
do {
  const url = new URL(base)
  url.searchParams.set("per_page", "1000")
  if (cursor) url.searchParams.set("cursor", cursor)
  const res = await fetch(url, { headers })
  if (!res.ok) throw new Error(`list ${res.status}: ${await res.text()}`)
  const body = (await res.json()) as { result: Obj[]; result_info?: { cursor?: string; is_truncated?: boolean } }
  objects.push(...body.result)
  cursor = body.result_info?.is_truncated ? body.result_info.cursor : undefined
} while (cursor)
console.log(`listed ${objects.length} objects`)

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
      const res = await fetch(`${base}/${encoded}`, { headers })
      if (res.ok) {
        const bytes = new Uint8Array(await res.arrayBuffer())
        if (bytes.length !== o.size) throw new Error(`size mismatch ${o.key}: ${bytes.length} vs ${o.size}`)
        await mkdir(dirname(path), { recursive: true })
        await writeFile(path, bytes)
        ok = true
      } else {
        lastStatus = res.status
        await Bun.sleep(1000 * 2 ** attempt)
      }
    }
    if (!ok) failures.push(`${o.key} (${lastStatus})`)
    if (++done % 250 === 0) console.log(`${done}/${objects.length}`)
  }
}
await Promise.all(Array.from({ length: 3 }, worker))
await writeFile(join(outDir, "manifest.json"), JSON.stringify({ bucket, count: objects.length, failures, objects }, null, 2))
console.log(`done: ${objects.length - failures.length} ok, ${failures.length} failed`)
if (failures.length) process.exit(1)
