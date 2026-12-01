// Reads every page of a Cloudflare list endpoint through a policed CfRest client.

import type { CfRest } from "./types"

const MAX_PAGES = 500

const resultOf = (body: unknown): unknown =>
  typeof body === "object" && body !== null && "result" in body ? body.result : undefined

const totalPages = (body: unknown): number | undefined => {
  const info =
    typeof body === "object" && body !== null && "result_info" in body
      ? body.result_info
      : undefined
  const total =
    typeof info === "object" && info !== null && "total_pages" in info
      ? info.total_pages
      : undefined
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
    const result = resultOf(r.body)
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
