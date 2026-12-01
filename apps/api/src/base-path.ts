/**
 * Mount-prefix helpers for `createOAuthWorker({ basePath })`. The merged Worker serves the API
 * under `/api`; the OAuthProvider sees the real URL, and everything behind it (the Hono app, the
 * MCP handler, `resolveExternalToken`) sees the path with the prefix removed. With `basePath = ""`
 * both helpers are no-ops.
 */

/** Remove one leading `basePath` from `pathname` on a segment boundary; `basePath` alone ⇒ `/`. */
export const stripBasePath = (pathname: string, basePath: string): string => {
  if (basePath === "") return pathname
  if (pathname === basePath) return "/"
  if (pathname.startsWith(`${basePath}/`)) return pathname.slice(basePath.length)
  return pathname
}

/**
 * `request` with `basePath` removed from its pathname. Method, headers, body stream, signal and
 * query string are kept. Returns the same Request when the pathname does not change.
 */
export const stripBase = (request: Request, basePath: string): Request => {
  const url = new URL(request.url)
  const pathname = stripBasePath(url.pathname, basePath)
  if (pathname === url.pathname) return request
  url.pathname = pathname
  return new Request(url, request)
}
