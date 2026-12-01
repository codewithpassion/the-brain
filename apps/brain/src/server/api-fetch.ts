/**
 * Request-scoped access to the in-process API. The Worker entry (`src/server.ts`) runs every Start
 * request inside `apiFetchStorage.run(apiFetch, ...)`, so server code reaches the API Worker by a
 * direct call with the real `env` and `ctx`, with no network hop and no service binding.
 */
import { AsyncLocalStorage } from "node:async_hooks"

/** Calls the API at `path` (relative to `/api`, query included), e.g. `/trpc/get_stats?input=...`. */
export type ApiFetch = (path: string, init?: RequestInit) => Promise<Response>

export const apiFetchStorage = new AsyncLocalStorage<ApiFetch>()

/** The current request's `ApiFetch`. Throws outside a request. */
export const getApiFetch = (): ApiFetch => {
  const apiFetch = apiFetchStorage.getStore()
  if (apiFetch === undefined) throw new Error("getApiFetch called outside a request")
  return apiFetch
}
