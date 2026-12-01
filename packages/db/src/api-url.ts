/**
 * The public base URL of the API (`API_URL` with any trailing slash removed), for example
 * `https://brain.hei.dev/api`. Absent (tests, local dev without the var) ⇒ `""`, so callers
 * build path-only URLs.
 */
export const apiBase = (env: { API_URL?: string }): string => (env.API_URL ?? "").replace(/\/$/, "")
