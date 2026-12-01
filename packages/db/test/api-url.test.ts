import { describe, expect, test } from "bun:test"
import { apiBase } from "../src/api-url"
import type { BrainBindings } from "../src/env"
import { buildNotionAuthorizeUrl, notionRedirectUri } from "../src/notion/oauth"

/** Ruling 7: public URLs derive from `API_URL`, so the `/api` mount prefix carries through. */
describe("API_URL-derived URLs", () => {
  const env = (API_URL?: string): BrainBindings =>
    (API_URL === undefined ? {} : { API_URL }) as BrainBindings

  test("apiBase drops a trailing slash and is empty when API_URL is unset", () => {
    expect(apiBase(env("https://brain.hei.dev/api"))).toBe("https://brain.hei.dev/api")
    expect(apiBase(env("https://brain.hei.dev/api/"))).toBe("https://brain.hei.dev/api")
    expect(apiBase(env())).toBe("")
  })

  test("the Notion redirect URI sits under the API base", () => {
    const e = env("https://brain.hei.dev/api")
    expect(notionRedirectUri(e)).toBe("https://brain.hei.dev/api/notion/callback")
    const url = new URL(buildNotionAuthorizeUrl(e, "client", "nonce"))
    expect(url.searchParams.get("redirect_uri")).toBe("https://brain.hei.dev/api/notion/callback")
  })
})
