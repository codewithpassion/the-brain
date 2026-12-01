// Gate S12 load test (plan 4.5 step 4, ruling 42). Posts five distinct ~300 KB synthetic
// markdown transcripts at the same time to `POST <origin>/api/documents` with
// `Content-Type: text/markdown` and a bearer for the load-test tenant, then records the
// document ids. It talks only to the new Worker's HTTP API, never to Cloudflare REST.
//
//   BRAIN_LOAD_TOKEN=<bearer> bun scripts/v2/ingest-load.ts <origin> [<out.json>]
//
// <origin> must be https://brain-v2-spike.dominik-fretz.workers.dev or https://brain.hei.dev.
// The bodies differ in their words and carry a per-run nonce, so fingerprint dedup folds neither
// two of them nor a rerun into an earlier document.

import { writeFileSync } from "node:fs"
import type { Log } from "./types"

export const ALLOWED_HOSTS = ["brain-v2-spike.dominik-fretz.workers.dev", "brain.hei.dev"] as const
export const TOKEN_ENV = "BRAIN_LOAD_TOKEN"

/** The origin as `https://<host>`, or an error for anything but the two new Worker hosts. */
export const checkOrigin = (raw: string): string => {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new Error(`origin ${raw} is not a URL`)
  }
  const bare = url.pathname === "/" && !url.search && !url.hash && !url.username && !url.password
  if (
    !(url.protocol === "https:" && bare && (ALLOWED_HOSTS as readonly string[]).includes(url.host))
  )
    throw new Error(`origin must be https://${ALLOWED_HOSTS.join(" or https://")}, got ${raw}`)
  return `https://${url.host}`
}

const WORDS = (
  "agenda budget customer deadline estimate feedback goal handover issue journey kickoff latency " +
  "milestone network onboarding pipeline quarter release scope tradeoff upgrade vendor workflow " +
  "backlog capacity dependency escalation forecast governance hiring integration metrics outage " +
  "pricing roadmap security staffing testing uptime velocity warehouse analytics billing contract"
).split(" ")
const SPEAKERS = ["Alex", "Blair", "Casey", "Devon", "Emery", "Finley"]

/** Small deterministic PRNG (mulberry32), so each transcript is reproducible from its seed. */
const prng = (seed: number): (() => number) => {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** A markdown meeting transcript of at least `bytes` UTF-8 bytes. */
export const transcript = (nonce: string, index: number, bytes: number): string => {
  const seed = [...nonce].reduce((n, c) => (Math.imul(n, 31) + c.charCodeAt(0)) | 0, index + 1)
  const rand = prng(seed)
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)] as T
  const lines = [`# Load test transcript ${index + 1}`, "", `Run ${nonce}, part ${index + 1}.`, ""]
  let size = lines.join("\n").length
  for (let turn = 0; size < bytes; turn++) {
    if (turn % 40 === 0) lines.push("", `## Segment ${turn / 40 + 1}`, "")
    const words = Array.from({ length: 12 + Math.floor(rand() * 24) }, () => pick(WORDS))
    const line = `**${pick(SPEAKERS)}:** ${words.join(" ")} (${nonce}-${index}-${turn}).`
    lines.push(line)
    size += line.length + 1
  }
  return `${lines.join("\n")}\n`
}

export interface LoadResult {
  readonly index: number
  readonly status: number
  readonly documentId: string | null
  readonly responseStatus: string | null
  readonly bytes: number
}

export interface LoadOptions {
  readonly origin: string
  readonly token: string
  readonly fetch: (url: string, init: RequestInit) => Promise<Response>
  readonly log: Log
  readonly nonce: string
  readonly count?: number
  readonly bytes?: number
}

const field = (o: unknown, k: string): unknown =>
  typeof o === "object" && o !== null ? Reflect.get(o, k) : undefined

/** Posts the transcripts concurrently. ok only if every one is accepted with its own id. */
export const ingestLoad = async (
  opts: LoadOptions,
): Promise<{ readonly ok: boolean; readonly results: readonly LoadResult[] }> => {
  const origin = checkOrigin(opts.origin)
  const count = opts.count ?? 5
  const bodies = Array.from({ length: count }, (_, i) =>
    transcript(opts.nonce, i, opts.bytes ?? 300_000),
  )
  const results = await Promise.all(
    bodies.map(async (body, index): Promise<LoadResult> => {
      const title = encodeURIComponent(`load test ${opts.nonce} ${index + 1}`)
      const res = await opts.fetch(`${origin}/api/documents?title=${title}`, {
        method: "POST",
        headers: { Authorization: `Bearer ${opts.token}`, "Content-Type": "text/markdown" },
        body,
      })
      let json: unknown
      try {
        json = await res.json()
      } catch {
        json = undefined
      }
      const id = field(json, "documentId")
      const status = field(json, "status")
      return {
        index,
        status: res.status,
        documentId: typeof id === "string" ? id : null,
        responseStatus: typeof status === "string" ? status : null,
        bytes: new TextEncoder().encode(body).length,
      }
    }),
  )
  for (const r of results)
    opts.log(
      `#${r.index + 1}: HTTP ${r.status}, ${r.responseStatus ?? "no status"}, ${r.documentId ?? "no id"} (${r.bytes} bytes)`,
    )
  const ids = new Set(results.map((r) => r.documentId).filter((id) => id !== null))
  const ok =
    results.every((r) => r.status === 200 && r.responseStatus === "accepted" && r.documentId) &&
    ids.size === count
  return { ok, results }
}

if (import.meta.main) {
  const [origin, out] = Bun.argv.slice(2)
  if (!origin)
    throw new Error(
      `usage: ${TOKEN_ENV}=<bearer> bun scripts/v2/ingest-load.ts <origin> [<out.json>]`,
    )
  checkOrigin(origin)
  const token = process.env[TOKEN_ENV]
  if (!token) throw new Error(`${TOKEN_ENV} is not set`)
  const nonce = new Date().toISOString()
  const { ok, results } = await ingestLoad({ origin, token, fetch, log: console.log, nonce })
  const ids = results.map((r) => r.documentId).filter((id) => id !== null)
  const record = { origin, nonce, ok, results }
  if (out) writeFileSync(out, JSON.stringify(record, null, 2))
  console.log(JSON.stringify(record, null, 2))
  console.log(
    `Workflow ids: SELECT id, status, chunk_count, ingest_workflow_id FROM documents WHERE id IN (${ids.map((id) => `'${id}'`).join(", ")});`,
  )
  if (!ok) process.exit(1)
}
