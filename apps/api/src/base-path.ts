/**
 * Mount helpers for `createOAuthWorker({ basePath, mcpPath })`. The merged Worker serves the API
 * under `/api` and MCP at `/mcp`; the OAuthProvider sees the real URL. The Hono app sees the path
 * with `basePath` removed, and the MCP handler and `resolveExternalToken` see it with `mcpPath`
 * mapped onto `/mcp`. With `basePath = ""` and `mcpPath = "/mcp"` every helper is a no-op.
 */

/** Remove one leading `basePath` from `pathname` on a segment boundary; `basePath` alone ⇒ `/`. */
export const stripBasePath = (pathname: string, basePath: string): string => {
  if (basePath === "") return pathname
  if (pathname === basePath) return "/"
  if (pathname.startsWith(`${basePath}/`)) return pathname.slice(basePath.length)
  return pathname
}

/**
 * Map `mcpPath` and the paths below it onto `/mcp` on a segment boundary (`/api/mcp/x` ⇒
 * `/mcp/x` for `mcpPath = "/api/mcp"`). Other paths are returned unchanged.
 */
export const toMcpPath = (pathname: string, mcpPath: string): string => {
  if (pathname === mcpPath) return "/mcp"
  if (pathname.startsWith(`${mcpPath}/`)) return `/mcp${pathname.slice(mcpPath.length)}`
  return pathname
}

/**
 * `request` with its pathname passed through `map`. Method, headers, body stream, signal and
 * query string are kept. Returns the same Request when the pathname does not change.
 */
const mapPathname = (request: Request, map: (pathname: string) => string): Request => {
  const url = new URL(request.url)
  const pathname = map(url.pathname)
  if (pathname === url.pathname) return request
  url.pathname = pathname
  return new Request(url, request)
}

/** `request` with `basePath` removed from its pathname (see `stripBasePath`). */
export const stripBase = (request: Request, basePath: string): Request =>
  mapPathname(request, (pathname) => stripBasePath(pathname, basePath))

/** `request` with `mcpPath` mapped onto `/mcp` (see `toMcpPath`). */
export const toMcpRequest = (request: Request, mcpPath: string): Request =>
  mapPathname(request, (pathname) => toMcpPath(pathname, mcpPath))
