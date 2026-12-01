import { env } from "cloudflare:test"
import {
  type BrainBindings,
  type ClerkIdentity,
  type ClerkVerifier,
  nowSeconds,
  signUploadToken,
  VAULT_OPS,
} from "@brain/db"
import { beforeAll, describe, expect, test } from "vitest"
import { stripBase, stripBasePath, toMcpPath } from "../src/base-path"
import { createOAuthWorker, queue } from "../src/lib"
import { seedMembership, seedOrg } from "./seed"

/**
 * The API mounted the way the merged Worker (`apps/brain`) builds it:
 * `createOAuthWorker({ basePath: "/api", mcpPath: "/mcp", meet: false })`. The OAuth endpoints,
 * tRPC, DAV, uploads and health are reached under `/api` and the Hono app sees the prefix
 * stripped. MCP is served at `/mcp` and `/mcp/<tenant>`, and `/api/mcp` is not served.
 */

const BASE = "https://brain.test"
const USER = "prefix-user"
const TENANT = `org_${USER}`
const SLUG = "prefix-org"
const SECRET = "test-device-flow-secret"
const BEARER = "fake.prefix-user.jwt"

const fakeVerifier: ClerkVerifier = {
  verify: async (token: string): Promise<ClerkIdentity | null> =>
    token === BEARER ? { userId: USER } : null,
}

const worker = createOAuthWorker({
  basePath: "/api",
  mcpPath: "/mcp",
  meet: false,
  clerkVerifier: fakeVerifier,
})

/** The test env as the merged Worker sees it: `API_URL` carries the `/api` prefix. */
const prefixEnv = {
  ...(env as unknown as BrainBindings),
  API_URL: `${BASE}/api`,
  DEVICE_FLOW_SECRET: SECRET,
}

const makeCtx = (): ExecutionContext =>
  ({
    waitUntil: () => {},
    passThroughOnException: () => {},
    props: {},
  }) as unknown as ExecutionContext

const call = (path: string, init: RequestInit = {}): Promise<Response> =>
  worker.fetch(new Request(`${BASE}${path}`, init), prefixEnv, makeCtx())

const AUTH = { Authorization: `Bearer ${BEARER}`, "X-Brain-Tenant": TENANT }

const MCP_HEADERS = {
  ...AUTH,
  "Content-Type": "application/json",
  Accept: "application/json, text/event-stream",
}

const initialize = JSON.stringify({
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "prefix-test", version: "0.0.0" },
  },
})

const basicAuth = (u: string, p: string): string => `Basic ${btoa(`${u}:${p}`)}`

let davUser = ""
let davPass = ""

beforeAll(async () => {
  await seedOrg(TENANT, SLUG)
  await seedMembership({ tenantId: TENANT, userId: USER, role: "owner" })
  const [createCredential] = VAULT_OPS
  const cred = await createCredential.handler(
    {
      env: prefixEnv,
      principal: {
        tenantId: TENANT,
        userId: USER,
        teamIds: [],
        role: "owner",
        allowedScopes: "*",
        capabilities: ["read", "write", "admin"],
        readOnly: false,
      },
    },
    {},
  )
  // Ruling 7: the endpoint shown for Remotely Save derives from API_URL.
  expect(cred.endpoint).toBe(`${BASE}/api/dav`)
  davUser = cred.username
  davPass = cred.password
})

describe("stripBase", () => {
  test("removes one leading prefix on a segment boundary; the prefix alone maps to /", () => {
    expect(stripBasePath("/api", "/api")).toBe("/")
    expect(stripBasePath("/api/", "/api")).toBe("/")
    expect(stripBasePath("/api/mcp/x", "/api")).toBe("/mcp/x")
    expect(stripBasePath("/api/api/x", "/api")).toBe("/api/x")
    expect(stripBasePath("/apix", "/api")).toBe("/apix")
    expect(stripBasePath("/mcp", "")).toBe("/mcp")
  })

  test("keeps method, headers, body and query; returns the same Request when nothing changes", async () => {
    const abort = new AbortController()
    const original = new Request(`${BASE}/api/trpc/x?input=1`, {
      method: "POST",
      headers: { "X-Test": "yes" },
      body: "payload",
      signal: abort.signal,
    })
    const stripped = stripBase(original, "/api")
    expect(new URL(stripped.url).pathname).toBe("/trpc/x")
    expect(new URL(stripped.url).search).toBe("?input=1")
    expect(stripped.method).toBe("POST")
    expect(stripped.headers.get("X-Test")).toBe("yes")
    expect(await stripped.text()).toBe("payload")
    abort.abort()
    expect(stripped.signal.aborted).toBe(true)

    const root = new Request(`${BASE}/health`)
    expect(stripBase(root, "")).toBe(root)
  })

  test("toMcpPath maps mcpPath onto /mcp on a segment boundary", () => {
    expect(toMcpPath("/api/mcp", "/api/mcp")).toBe("/mcp")
    expect(toMcpPath("/api/mcp/org", "/api/mcp")).toBe("/mcp/org")
    expect(toMcpPath("/api/mcpx", "/api/mcp")).toBe("/api/mcpx")
    expect(toMcpPath("/mcp/org", "/mcp")).toBe("/mcp/org")
  })

  test("createOAuthWorker rejects an mcpPath that does not end in /mcp", () => {
    expect(() => createOAuthWorker({ basePath: "/api", mcpPath: "/tools" })).toThrow(/mcpPath/)
  })
})

describe("OAuth discovery and registration under /api", () => {
  test("authorization-server metadata advertises the prefixed endpoints", async () => {
    const res = await call("/.well-known/oauth-authorization-server")
    expect(res.status).toBe(200)
    const meta = (await res.json()) as Record<string, unknown>
    expect(meta.issuer).toBe(BASE)
    expect(meta.authorization_endpoint).toBe(`${BASE}/api/authorize`)
    expect(meta.token_endpoint).toBe(`${BASE}/api/oauth/token`)
    expect(meta.registration_endpoint).toBe(`${BASE}/api/register`)
  })

  test("protected-resource metadata names /mcp", async () => {
    const res = await call("/.well-known/oauth-protected-resource/mcp")
    expect(res.status).toBe(200)
    const meta = (await res.json()) as { resource: string; authorization_servers: string[] }
    expect(meta.resource).toBe(`${BASE}/mcp`)
    expect(meta.authorization_servers).toEqual([BASE])
  })

  test("POST /api/register registers a client; /register at the root does not", async () => {
    const body = JSON.stringify({
      client_name: "prefix-client",
      redirect_uris: [`${BASE}/cb`],
      grant_types: ["authorization_code"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    })
    const headers = { "Content-Type": "application/json" }
    const res = await call("/api/register", { method: "POST", headers, body })
    expect(res.status).toBe(201)
    expect(((await res.json()) as { client_id: string }).client_id).toBeTruthy()

    const root = await call("/register", { method: "POST", headers, body })
    expect(root.status).not.toBe(201)
  })
})

describe("consent page under /api/authorize", () => {
  const registerClient = async (): Promise<string> => {
    const res = await call("/api/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        client_name: "consent-client",
        redirect_uris: [`${BASE}/cb`],
        grant_types: ["authorization_code"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      }),
    })
    return ((await res.json()) as { client_id: string }).client_id
  }

  test("serves HTML whose fetches are relative and resolve under the prefix", async () => {
    const clientId = await registerClient()
    const query = new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: `${BASE}/cb`,
      code_challenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
      code_challenge_method: "S256",
      scope: "brain:read",
    })
    const pagePath = `/api/authorize?${query}`
    const res = await call(pagePath)
    expect(res.status).toBe(200)
    expect(res.headers.get("Content-Type")).toContain("text/html")
    const html = await res.text()
    expect(html).toContain("fetch('authorize/orgs'")
    expect(html).toContain("fetch('callback'")
    expect(html).not.toContain("fetch('/")

    // How the browser resolves the relative fetches, at both mount points.
    const pageUrl = `${BASE}${pagePath}`
    expect(new URL("authorize/orgs", pageUrl).pathname).toBe("/api/authorize/orgs")
    expect(new URL("callback", pageUrl).pathname).toBe("/api/callback")
    const rootPage = `${BASE}/authorize?${query}`
    expect(new URL("authorize/orgs", rootPage).pathname).toBe("/authorize/orgs")
    expect(new URL("callback", rootPage).pathname).toBe("/callback")
  })

  test("/api/authorize/ (trailing slash) is not the consent page", async () => {
    // The relative fetches would resolve to /api/authorize/authorize/orgs there, so it must 404.
    const withBearer = await call("/api/authorize/", { headers: AUTH })
    expect(withBearer.status).toBe(404)
    const anonymous = await call("/api/authorize/")
    expect(anonymous.status).not.toBe(200)
    expect(anonymous.headers.get("Content-Type") ?? "").not.toContain("text/html")
  })

  test("POST /api/authorize/orgs lists the user's orgs", async () => {
    const res = await call("/api/authorize/orgs", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: BEARER }),
    })
    expect(res.status).toBe(200)
    const { orgs } = (await res.json()) as { orgs: { id: string }[] }
    expect(orgs.map((o) => o.id)).toContain(TENANT)
  })

  test("POST /api/callback reaches the callback handler", async () => {
    const res = await call("/api/callback", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: BEARER, state: "unknown-state" }),
    })
    // The handler ran: an unknown state is a JSON 400, not a 404 or a 401 from the auth layer.
    expect(res.status).toBe(400)
    expect(((await res.json()) as { error?: string }).error).toBeTruthy()
  })
})

describe("full OAuth code flow under /api, MCP at /mcp", () => {
  const base64url = (buf: ArrayBuffer): string =>
    btoa(String.fromCharCode(...new Uint8Array(buf)))
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=/g, "")

  test("register → authorize → callback → /api/oauth/token → /mcp tools/list", async () => {
    const redirectUri = `${BASE}/flow-cb`
    const reg = await call("/api/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        client_name: "flow-client",
        redirect_uris: [redirectUri],
        grant_types: ["authorization_code"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      }),
    })
    const { client_id: clientId } = (await reg.json()) as { client_id: string }

    const verifier = base64url(crypto.getRandomValues(new Uint8Array(32)).buffer as ArrayBuffer)
    const challenge = base64url(
      await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)),
    )
    const page = await call(
      `/api/authorize?${new URLSearchParams({
        response_type: "code",
        client_id: clientId,
        redirect_uri: redirectUri,
        code_challenge: challenge,
        code_challenge_method: "S256",
        scope: "brain:read",
        resource: `${BASE}/mcp`,
      })}`,
    )
    const state = (await page.text()).match(/STATE_TOKEN\s*=\s*"([0-9a-f]{64})"/)?.[1] ?? ""
    expect(state).toBeTruthy()

    const cb = await call("/api/callback", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: BEARER, state, tenantId: TENANT }),
    })
    expect(cb.status).toBe(200)
    const { redirectTo } = (await cb.json()) as { redirectTo: string }
    const code = new URL(redirectTo).searchParams.get("code") ?? ""
    expect(code).toBeTruthy()

    const tok = await call("/api/oauth/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: redirectUri,
        client_id: clientId,
        code_verifier: verifier,
        resource: `${BASE}/mcp`,
      }).toString(),
    })
    expect(tok.status).toBe(200)
    const token = (await tok.json()) as { access_token: string; resource?: string }
    // The token's audience is the /mcp resource the discovery document names.
    expect(token.resource).toBe(`${BASE}/mcp`)

    const oauthHeaders = {
      Authorization: `Bearer ${token.access_token}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    }
    const toolsList = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} })
    const list = await call("/mcp", { method: "POST", headers: oauthHeaders, body: toolsList })
    expect(list.status).toBe(200)
    const body = (await list.json()) as { result?: { tools: unknown[] } }
    expect((body.result?.tools ?? []).length).toBeGreaterThan(0)

    // The old prefixed path does not serve MCP, for an OAuth token either.
    const old = await call("/api/mcp", { method: "POST", headers: oauthHeaders, body: toolsList })
    expect(old.status).toBe(404)
  })
})

describe("MCP at /mcp", () => {
  test("stateless /mcp answers initialize with a legacy bearer", async () => {
    const res = await call("/mcp", { method: "POST", headers: MCP_HEADERS, body: initialize })
    expect(res.status).toBe(200)
    const body = (await res.json()) as { result?: { serverInfo?: { name: string } } }
    expect(body.result?.serverInfo?.name).toBe("the-brain")
  })

  test("/mcp without a bearer is 401 with the /mcp resource metadata", async () => {
    const res = await call("/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: initialize,
    })
    expect(res.status).toBe(401)
    expect(res.headers.get("WWW-Authenticate")).toContain(
      `resource_metadata="${BASE}/.well-known/oauth-protected-resource/mcp"`,
    )
  })

  test("/mcp/<tenant> reaches the Durable Object transport", async () => {
    const res = await call(`/mcp/${SLUG}`, {
      method: "POST",
      headers: MCP_HEADERS,
      body: initialize,
    })
    expect(res.status).toBe(200)
    expect(res.headers.get("mcp-session-id")).toBeTruthy()
    await res.body?.cancel()
  })

  test("/mcp/<unknown slug> is 401", async () => {
    const res = await call("/mcp/not-a-real-tenant", {
      method: "POST",
      headers: MCP_HEADERS,
      body: initialize,
    })
    expect(res.status).toBe(401)
  })

  test("/api/mcp and /api/mcp/<tenant> are 404 with a valid bearer", async () => {
    for (const path of ["/api/mcp", `/api/mcp/${SLUG}`]) {
      const res = await call(path, { method: "POST", headers: MCP_HEADERS, body: initialize })
      expect(res.status).toBe(404)
    }
  })

  test("/mcpx and /api/mcpx are not served with a valid bearer", async () => {
    for (const path of ["/mcpx", "/api/mcpx"]) {
      const res = await call(path, { method: "POST", headers: MCP_HEADERS, body: initialize })
      expect(res.status).not.toBe(200)
      await res.body?.cancel()
    }
  })

  test("without mcpPath, MCP stays under basePath", async () => {
    const prefixed = createOAuthWorker({
      basePath: "/api",
      meet: false,
      clerkVerifier: fakeVerifier,
    })
    const res = await prefixed.fetch(
      new Request(`${BASE}/api/mcp`, { method: "POST", headers: MCP_HEADERS, body: initialize }),
      prefixEnv,
      makeCtx(),
    )
    expect(res.status).toBe(200)
    const body = (await res.json()) as { result?: { serverInfo?: { name: string } } }
    expect(body.result?.serverInfo?.name).toBe("the-brain")
  })
})

describe("device flow and tRPC under /api", () => {
  test("POST /api/device_authorization issues codes", async () => {
    const res = await call("/api/device_authorization", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ client_id: "brain-cli" }).toString(),
    })
    expect(res.status).toBe(200)
    const body = (await res.json()) as { device_code: string; verification_uri: string }
    expect(body.device_code).toMatch(/^dc_/)
    expect(body.verification_uri).toContain("/cli/activate")
  })

  test("POST /api/token reaches the device-flow token handler", async () => {
    const res = await call("/api/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
        device_code: "nonexistent-code",
      }).toString(),
    })
    expect(res.status).toBe(400)
    expect(typeof ((await res.json()) as { error?: string }).error).toBe("string")
  })

  test("GET /api/trpc/<op> dispatches through tRPC", async () => {
    const res = await call(`/api/trpc/memberships?input=${encodeURIComponent("{}")}`, {
      headers: AUTH,
    })
    expect(res.status).toBe(200)
    const body = (await res.json()) as { result?: { data?: unknown } }
    expect(body.result?.data).toBeDefined()
  })
})

describe("WebDAV under /api/dav", () => {
  const dav = (path: string, init: RequestInit = {}): Promise<Response> =>
    call(path, {
      ...init,
      headers: { Authorization: basicAuth(davUser, davPass), ...(init.headers ?? {}) },
    })

  test("OPTIONS needs no auth and allows Authorization, Depth, Destination", async () => {
    const res = await call("/api/dav/", { method: "OPTIONS" })
    expect(res.status).toBe(200)
    const allowed = res.headers.get("Access-Control-Allow-Headers") ?? ""
    for (const h of ["Authorization", "Depth", "Destination"]) expect(allowed).toContain(h)
  })

  test("PUT, GET, PROPFIND and DELETE; PROPFIND hrefs carry the /api prefix", async () => {
    const put = await dav("/api/dav/prefix-note.md", {
      method: "PUT",
      headers: { "Content-Type": "text/markdown" },
      body: "# Prefix note",
    })
    expect(put.status).toBeOneOf([201, 204])

    const get = await dav("/api/dav/prefix-note.md")
    expect(get.status).toBe(200)
    expect(await get.text()).toBe("# Prefix note")

    const prop = await dav("/api/dav/", { method: "PROPFIND", headers: { Depth: "1" } })
    expect(prop.status).toBe(207)
    const xml = await prop.text()
    expect(xml).toContain("<D:href>/api/dav/</D:href>")
    expect(xml).toContain("<D:href>/api/dav/prefix-note.md</D:href>")
    expect(xml).not.toContain("<D:href>/dav/")

    const del = await dav("/api/dav/prefix-note.md", { method: "DELETE" })
    expect(del.status).toBe(204)
    expect((await dav("/api/dav/prefix-note.md")).status).toBe(404)
  })
})

describe("uploads, Meet, health and queue under /api", () => {
  test("PUT /api/uploads/<token> stores the body", async () => {
    const token = await signUploadToken(SECRET, {
      tenantId: TENANT,
      userId: USER,
      uploadId: crypto.randomUUID(),
      contentType: "text/markdown",
      exp: nowSeconds() + 300,
    })
    const res = await call(`/api/uploads/${token}`, { method: "PUT", body: "# upload" })
    expect(res.status).toBe(200)
    expect(((await res.json()) as { bytes: number }).bytes).toBe("# upload".length)
  })

  test("/api/ingest/meet is not routed with meet: false (404 with a valid bearer)", async () => {
    const res = await call("/api/ingest/meet", {
      method: "POST",
      headers: { ...AUTH, "Content-Type": "application/json" },
      body: JSON.stringify({ activityId: "a" }),
    })
    expect(res.status).toBe(404)
    const anonymous = await call("/api/ingest/meet", { method: "POST", body: "{}" })
    expect(anonymous.status).toBe(401)
  })

  test("GET /api/health is ok", async () => {
    const res = await call("/api/health")
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ status: "ok" })
  })

  test("queue() throws on an unknown queue name", async () => {
    const batch = { queue: "other-queue", messages: [] } as unknown as Parameters<typeof queue>[0]
    await expect(queue(batch, prefixEnv as unknown as Parameters<typeof queue>[1])).rejects.toThrow(
      /other-queue/,
    )
  })
})
