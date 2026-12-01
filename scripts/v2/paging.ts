// Reads every page of a Cloudflare list endpoint through a policed CfRest client.

import { field } from "./json"
import { ACCT } from "./resources"
import type { CfRest } from "./types"

const MAX_PAGES = 500

const totalPages = (body: unknown): number | undefined => {
  const total = field(field(body, "result_info"), "total_pages")
  return typeof total === "number" ? total : undefined
}

export interface Paged {
  readonly ok: boolean
  /** Status of the last request (0 when the page cap was hit). */
  readonly status: number
  readonly items: unknown[]
}

/**
 * Fetches `page=1,2,...` with `per_page=100` until an empty page, `result_info.total_pages`,
 * or a page identical to the one before (an endpoint that ignores paging). A short page is not
 * treated as the last one, because some endpoints cap `per_page` below the requested size.
 */
export const listPages = async (rest: CfRest, path: string): Promise<Paged> => {
  const sep = path.includes("?") ? "&" : "?"
  const items: unknown[] = []
  let previous = ""
  for (let page = 1; page <= MAX_PAGES; page++) {
    const r = await rest.get(`${path}${sep}per_page=100&page=${page}`)
    const result = field(r.body, "result")
    if (!(r.ok && Array.isArray(result))) return { ok: false, status: r.status, items }
    const signature = JSON.stringify(result)
    if (result.length === 0 || signature === previous) return { ok: true, status: r.status, items }
    items.push(...(result as unknown[]))
    previous = signature
    const total = totalPages(r.body)
    if (total !== undefined && page >= total) return { ok: true, status: r.status, items }
  }
  return { ok: false, status: 0, items }
}

/**
 * Every object listed in an R2 bucket (optionally under `prefix`), following
 * `result_info.cursor` while `is_truncated`. Throws if a page fails.
 */
export const listR2Objects = async (
  rest: CfRest,
  bucket: string,
  prefix?: string,
): Promise<unknown[]> => {
  const base = `${ACCT}/r2/buckets/${bucket}/objects?per_page=1000${prefix === undefined ? "" : `&prefix=${encodeURIComponent(prefix)}`}`
  const out: unknown[] = []
  let cursor: string | undefined
  do {
    const r = await rest.get(`${base}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`)
    const result = field(r.body, "result")
    if (!(r.ok && Array.isArray(result))) throw new Error(`listing ${bucket} failed (${r.status})`)
    out.push(...(result as unknown[]))
    const info = field(r.body, "result_info")
    const next = field(info, "cursor")
    cursor = field(info, "is_truncated") === true && typeof next === "string" ? next : undefined
  } while (cursor)
  return out
}
