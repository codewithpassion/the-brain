import { afterEach, describe, expect, test } from "bun:test"
import { assertNonLegacyApiUrl, type BrainConfig, DEFAULT_API_URL } from "../src/config"
import type { CliDeps } from "../src/deps"
import { buildProgram } from "../src/program"

afterEach(() => {
  process.exitCode = 0
})

const LEGACY = "https://brain-api.example.workers.dev"
const NEW_API = "https://brain.hei.dev/api"

const legacyConfig = (): BrainConfig => ({
  activeProfile: "default",
  profiles: { default: { apiUrl: LEGACY, token: "bk_legacy_1234", tenant: "org_x" } },
})

/** Fake deps recording output, saved configs, client sessions and fetched URLs. */
const harness = (over: Partial<CliDeps> = {}) => {
  const lines: string[] = []
  const saved: BrainConfig[] = []
  const sessions: string[] = []
  const fetched: string[] = []
  const deps: CliDeps = {
    env: {},
    loadConfig: legacyConfig,
    saveConfig: (config) => saved.push(config),
    createClient: (options) => {
      sessions.push(options.apiUrl)
      return { call: async () => ({}) }
    },
    deviceDeps: {
      fetch: async (input) => {
        const url = String(input)
        fetched.push(url)
        if (url.endsWith("/device_authorization")) {
          return Response.json({
            device_code: "dev",
            user_code: "ABCD-EFGH",
            verification_uri: `${NEW_API}/device`,
            expires_in: 900,
            interval: 1,
          })
        }
        return Response.json({ access_token: "at_fresh_5678", expires_in: 3600 })
      },
      sleep: async () => {},
      now: () => 0,
    },
    out: (line) => lines.push(line),
    err: (line) => lines.push(line),
    ...over,
  }
  return { deps, lines, saved, sessions, fetched }
}

describe("assertNonLegacyApiUrl", () => {
  test("refuses any *.workers.dev host with the repair hint", () => {
    expect(() => assertNonLegacyApiUrl(LEGACY)).toThrow(
      "run: brain auth login --api https://brain.hei.dev/api",
    )
  })

  test("refuses a fully qualified or upper-case *.workers.dev host", () => {
    for (const url of [
      "https://brain-api.example.workers.dev./api",
      "https://BRAIN-API.EXAMPLE.WORKERS.DEV./",
      "https://Brain-Api.Example.Workers.Dev",
    ]) {
      expect(() => assertNonLegacyApiUrl(url)).toThrow("brain auth login --api")
    }
    expect(() => assertNonLegacyApiUrl("https://brain.hei.dev./api")).not.toThrow()
  })

  test("accepts the new default and other hosts", () => {
    expect(DEFAULT_API_URL).toBe(NEW_API)
    expect(() => assertNonLegacyApiUrl(NEW_API)).not.toThrow()
    expect(() => assertNonLegacyApiUrl("http://localhost:8787")).not.toThrow()
  })
})

describe("legacy API URL refusal on the request path", () => {
  const okConfig = (): BrainConfig => ({
    activeProfile: "default",
    profiles: { default: { apiUrl: NEW_API, token: "bk_ok_1234" } },
  })

  test("from --api", async () => {
    const h = harness({ loadConfig: okConfig })
    await buildProgram(h.deps).parseAsync([
      "node",
      "brain",
      "think",
      "--query",
      "hi",
      "--api",
      LEGACY,
    ])
    expect(h.sessions).toEqual([])
    expect(process.exitCode).toBe(1)
    expect(h.lines.join("\n")).toContain("brain auth login --api https://brain.hei.dev/api")
  })

  test("from $BRAIN_API", async () => {
    const h = harness({ loadConfig: okConfig, env: { BRAIN_API: LEGACY } })
    await buildProgram(h.deps).parseAsync(["node", "brain", "think", "--query", "hi"])
    expect(h.sessions).toEqual([])
    expect(process.exitCode).toBe(1)
  })

  test("from the profile", async () => {
    const h = harness()
    await buildProgram(h.deps).parseAsync(["node", "brain", "think", "--query", "hi"])
    expect(h.sessions).toEqual([])
    expect(process.exitCode).toBe(1)
  })

  test("from the profile, on the hook path (context)", async () => {
    const h = harness()
    await buildProgram(h.deps).parseAsync(["node", "brain", "context"])
    expect(h.sessions).toEqual([])
    expect(process.exitCode).toBe(1)
  })

  test("auth login over a legacy profile without --api makes no request", async () => {
    const h = harness()
    await buildProgram(h.deps).parseAsync(["node", "brain", "auth", "login"])
    expect(h.fetched).toEqual([])
    expect(h.saved).toEqual([])
    expect(process.exitCode).toBe(1)
  })

  test("login --token over a legacy profile without --api saves nothing", async () => {
    const h = harness()
    await buildProgram(h.deps).parseAsync(["node", "brain", "login", "--token", "bk_new_9999"])
    expect(h.saved).toEqual([])
    expect(process.exitCode).toBe(1)
  })
})

describe("a legacy profile can still be inspected and repaired", () => {
  test("whoami works", async () => {
    const h = harness()
    await buildProgram(h.deps).parseAsync(["node", "brain", "whoami", "--json"])
    expect(process.exitCode).toBe(0)
    expect(h.lines.join("\n")).toContain(LEGACY)
  })

  test("auth status works", async () => {
    const h = harness()
    await buildProgram(h.deps).parseAsync(["node", "brain", "auth", "status", "--json"])
    expect(process.exitCode).toBe(0)
  })

  test("logout works", async () => {
    const h = harness()
    await buildProgram(h.deps).parseAsync(["node", "brain", "logout"])
    expect(process.exitCode).toBe(0)
    expect(h.saved[0]?.profiles.default).toEqual({ apiUrl: LEGACY, tenant: "org_x" })
  })

  test("auth login --api https://brain.hei.dev/api succeeds and rewrites the profile", async () => {
    const h = harness()
    await buildProgram(h.deps).parseAsync(["node", "brain", "auth", "login", "--api", NEW_API])
    expect(process.exitCode).toBe(0)
    expect(h.fetched).toEqual([`${NEW_API}/device_authorization`, `${NEW_API}/token`])
    expect(h.saved[0]?.profiles.default?.apiUrl).toBe(NEW_API)
    expect(h.saved[0]?.profiles.default?.accessToken).toBe("at_fresh_5678")
  })
})
