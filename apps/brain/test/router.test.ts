import { describe, expect, test } from "bun:test"
import { getApiFetch } from "../src/server/api-fetch"
import { createRequestHandler } from "../src/server/route-request"

const ORIGIN = "https://brain.example"
const ENV = { tag: "env" }
const CTX = { tag: "ctx" }

interface ApiCall {
  url: string
  method: string
  headers: Headers
  env: unknown
  ctx: unknown
}

const setup = (
  start: (request: Request) => Promise<Response> = async () => new Response("start"),
) => {
  const apiCalls: ApiCall[] = []
  const startCalls: string[] = []
  const handle = createRequestHandler<typeof ENV, typeof CTX>({
    api: (request, env, ctx) => {
      apiCalls.push({
        url: request.url,
        method: request.method,
        headers: request.headers,
        env,
        ctx,
      })
      return new Response("api")
    },
    start: (request) => {
      startCalls.push(request.url)
      return start(request)
    },
  })
  const get = (path: string) => handle(new Request(`${ORIGIN}${path}`), ENV, CTX)
  return { apiCalls, startCalls, handle, get }
}

describe("merged Worker router", () => {
  const apiPaths = [
    "/.well-known/oauth-authorization-server",
    "/.well-known/oauth-protected-resource",
    "/.well-known/oauth-protected-resource/mcp",
    "/api",
    "/api/",
    "/api/health",
    "/api/trpc/get_stats?input=%7B%7D",
    "/api/authorize",
    "/api/dav/notes/a.md",
    "/mcp",
    "/mcp/t",
    "/mcp/org_user_1",
  ]
  for (const path of apiPaths) {
    test(`${path} reaches the API unchanged, with env and ctx`, async () => {
      const { apiCalls, startCalls, get } = setup()
      expect(await (await get(path)).text()).toBe("api")
      expect(startCalls).toEqual([])
      expect(apiCalls).toHaveLength(1)
      expect(apiCalls[0]?.url).toBe(`${ORIGIN}${path}`)
      expect(apiCalls[0]?.env).toBe(ENV)
      expect(apiCalls[0]?.ctx).toBe(CTX)
    })
  }

  const startPaths = [
    "/",
    "/documents",
    "/sessions/x",
    "/wiki/x",
    "/graph",
    "/cli/activate",
    "/wiki-media/abc",
    "/mcpx",
    "/apix",
    "/.well-known/oauth-protected-resourcex",
    "/.well-known/oauth-authorization-server/mcp",
    "/documents/api",
  ]
  for (const path of startPaths) {
    test(`${path} reaches Start, not the API`, async () => {
      const { apiCalls, startCalls, get } = setup()
      expect(await (await get(path)).text()).toBe("start")
      expect(apiCalls).toEqual([])
      expect(startCalls).toEqual([`${ORIGIN}${path}`])
    })
  }
})

describe("request-scoped apiFetch", () => {
  test("Start code reaches the API at /api<path>, keeping query, init, env and ctx", async () => {
    const { apiCalls, get } = setup(async () => {
      const res = await getApiFetch()("/trpc/get_stats?batch=1&input=%7B%7D", {
        method: "POST",
        headers: { authorization: "Bearer t", "x-brain-tenant": "org_u" },
        body: "{}",
      })
      return new Response(`start saw ${await res.text()}`)
    })
    expect(await (await get("/documents")).text()).toBe("start saw api")
    expect(apiCalls).toHaveLength(1)
    const call = apiCalls[0]
    expect(call?.url).toBe(`${ORIGIN}/api/trpc/get_stats?batch=1&input=%7B%7D`)
    expect(call?.method).toBe("POST")
    expect(call?.headers.get("authorization")).toBe("Bearer t")
    expect(call?.headers.get("x-brain-tenant")).toBe("org_u")
    expect(call?.env).toBe(ENV)
    expect(call?.ctx).toBe(CTX)
  })

  test("the scope survives an await and a deferred task", async () => {
    const { apiCalls, get } = setup(async () => {
      await new Promise((resolve) => setTimeout(resolve, 1))
      await getApiFetch()("/wiki/media/m1")
      return new Response("ok")
    })
    await get("/wiki-media/m1")
    expect(apiCalls.map((c) => c.url)).toEqual([`${ORIGIN}/api/wiki/media/m1`])
  })

  test("each request gets its own origin", async () => {
    const { apiCalls, handle } = setup(async () => {
      await getApiFetch()("/health")
      return new Response("ok")
    })
    await handle(new Request("https://a.example/"), ENV, CTX)
    await handle(new Request("http://localhost:3001/"), ENV, CTX)
    expect(apiCalls.map((c) => c.url)).toEqual([
      "https://a.example/api/health",
      "http://localhost:3001/api/health",
    ])
  })

  test("API paths run outside the scope", async () => {
    let inside: unknown = "unset"
    const handle = createRequestHandler<typeof ENV, typeof CTX>({
      api: () => {
        try {
          getApiFetch()
          inside = true
        } catch {
          inside = false
        }
        return new Response("api")
      },
      start: () => new Response("start"),
    })
    await handle(new Request(`${ORIGIN}/api/health`), ENV, CTX)
    expect(inside).toBe(false)
  })

  test("getApiFetch throws outside a request", () => {
    expect(() => getApiFetch()).toThrow("outside a request")
  })
})
