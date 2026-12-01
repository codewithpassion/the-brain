/**
 * The merged Worker's router, kept free of the API and Start imports so tests can inject fakes.
 *
 * - `/.well-known/oauth-authorization-server`, `/.well-known/oauth-protected-resource[/*]`,
 *   `/api[/*]` and `/mcp[/*]` go to the API Worker unchanged.
 * - Everything else goes to Start, inside a request scope whose `ApiFetch` calls the API Worker
 *   at `<origin>/api<path>` with the same `env` and `ctx`.
 */
import { type ApiFetch, apiFetchStorage } from "./api-fetch"

type Awaitable<T> = T | Promise<T>

export interface RouteHandlers<E, C> {
  api: (request: Request, env: E, ctx: C) => Awaitable<Response>
  start: (request: Request) => Awaitable<Response>
}

const underPrefix = (pathname: string, prefix: string): boolean =>
  pathname === prefix || pathname.startsWith(`${prefix}/`)

/** Paths the API Worker owns. Matches on segment boundaries, so `/mcpx` and `/apix` are not. */
export const isApiWorkerPath = (pathname: string): boolean =>
  pathname === "/.well-known/oauth-authorization-server" ||
  underPrefix(pathname, "/.well-known/oauth-protected-resource") ||
  underPrefix(pathname, "/api") ||
  underPrefix(pathname, "/mcp")

export const createRequestHandler =
  <E, C>(handlers: RouteHandlers<E, C>) =>
  async (request: Request, env: E, ctx: C): Promise<Response> => {
    const url = new URL(request.url)
    if (isApiWorkerPath(url.pathname)) return handlers.api(request, env, ctx)
    const apiFetch: ApiFetch = async (path, init) =>
      handlers.api(new Request(`${url.origin}/api${path}`, init), env, ctx)
    return apiFetchStorage.run(apiFetch, async () => handlers.start(request))
  }
