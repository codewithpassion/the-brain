// Plain fetch client with a bearer token for the backup CLIs (their original behaviour).
// scripts/v2/run.ts hands the backups a policed REST client instead.
import type { D1QueryClient } from "./d1-backup"
import type { R2ReadClient } from "./r2-backup"

const API = "https://api.cloudflare.com/client/v4"

/** The response body as JSON, or the raw text when it is not JSON. */
const parse = (text: string): unknown => {
  try {
    return JSON.parse(text)
  } catch {
    return text
  }
}

export const cfFetch = (token: string): R2ReadClient & D1QueryClient => {
  const auth = { Authorization: `Bearer ${token}` }
  return {
    async get(path) {
      const res = await fetch(`${API}${path}`, { headers: auth })
      return { ok: res.ok, status: res.status, body: parse(await res.text()) }
    },
    async getBytes(path) {
      const res = await fetch(`${API}${path}`, { headers: auth })
      return { ok: res.ok, status: res.status, bytes: new Uint8Array(await res.arrayBuffer()) }
    },
    async post(path, body) {
      const res = await fetch(`${API}${path}`, {
        method: "POST",
        headers: { ...auth, "Content-Type": "application/json" },
        body,
      })
      return { ok: res.ok, status: res.status, body: parse(await res.text()) }
    },
  }
}
