import { describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import type { GuardSets } from "./guard"
import { ACCOUNT_ID, LEGACY_REFUSED, namesOf } from "./resources"
import {
  ARTIFACT,
  BRAIN_CONFIG,
  checkArgv,
  checkRequest,
  type Deps,
  isSingleSelect,
  otherNames,
  parseArgs,
  RefusedError,
  type RequestPolicy,
  routeMatchesHost,
  runOp,
  UsageError,
  validateManifest,
  WRANGLER,
} from "./run"
import { artifactFor, type Config, configFor, SETS } from "./test-fixtures"
import type { SpawnRequest, SpawnResult } from "./types"

const TOKEN = "tok-SECRET-1"
const ACCT = `/accounts/${ACCOUNT_ID}`
const NONE: RequestPolicy = { legacyRead: false, readOnly: false }
const LEGACY_READ: RequestPolicy = { legacyRead: true, readOnly: true }

interface Sent {
  readonly method: string
  readonly url: string
  readonly body: unknown
  readonly auth: string | null
}

type SpawnHandler = (req: SpawnRequest) => SpawnResult | undefined
type FetchHandler = (method: string, url: string, body: unknown) => Response | undefined

const ok = (stdout = ""): SpawnResult => ({ code: 0, stdout, stderr: "" })
const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })
/** The runner spawns wrangler by absolute path under the repo root. */
const isWranglerBin = (cmd0: string | undefined): boolean => cmd0?.endsWith(`/${WRANGLER}`) === true
const isWrangler = (req: SpawnRequest, ...args: string[]): boolean =>
  isWranglerBin(req.cmd[0]) && args.every((a, i) => req.cmd[i + 1] === a)

/** Fake deps: every spawn and fetch is recorded; anything unhandled throws. */
const harness = (opts: { spawn?: SpawnHandler; fetch?: FetchHandler; sets?: GuardSets } = {}) => {
  const root = mkdtempSync(join(tmpdir(), "v2-run-"))
  const spawns: SpawnRequest[] = []
  const sent: Sent[] = []
  const logs: string[] = []
  let tokenCalls = 0
  const deps: Deps = {
    repoRoot: root,
    spawn: async (req) => {
      spawns.push(req)
      if (isWrangler(req, "auth", "token", "--json")) {
        tokenCalls++
        return ok(JSON.stringify({ type: "oauth", token: `${TOKEN}${tokenCalls > 1 ? "b" : ""}` }))
      }
      const r = opts.spawn?.(req)
      if (!r) throw new Error(`unexpected spawn: ${req.cmd.join(" ")}`)
      return r
    },
    fetch: async (url, init) => {
      const headers = new Headers(init.headers)
      sent.push({
        method: init.method ?? "GET",
        url,
        body: init.body,
        auth: headers.get("authorization"),
      })
      const r = opts.fetch?.(init.method ?? "GET", url, init.body)
      if (!r) throw new Error(`unexpected fetch: ${init.method} ${url}`)
      return r
    },
    ledgerPath: join(root, "ledger", "v2-ledger.ndjson"),
    sets: opts.sets ?? SETS,
    log: (l) => logs.push(l),
    now: () => new Date("2026-12-01T00:00:00Z"),
    baseEnv: { PATH: "/usr/bin", CLOUDFLARE_ENV: "staging" },
    exists: existsSync,
    importModule: (p) => import(p),
  }
  const write = (rel: string, cfg: Config): void => {
    mkdirSync(dirname(join(root, rel)), { recursive: true })
    writeFileSync(join(root, rel), JSON.stringify(cfg))
  }
  const ledger = (): Record<string, unknown>[] =>
    existsSync(deps.ledgerPath)
      ? readFileSync(deps.ledgerPath, "utf8")
          .trim()
          .split("\n")
          .map((l) => JSON.parse(l) as Record<string, unknown>)
      : []
  const ledgerText = (): string =>
    existsSync(deps.ledgerPath) ? readFileSync(deps.ledgerPath, "utf8") : ""
  const tokens = (): number => tokenCalls
  return { root, deps, spawns, sent, logs, write, ledger, ledgerText, tokens }
}

const refused = (fn: () => void, pattern?: RegExp): void => {
  expect(fn).toThrow(RefusedError)
  if (pattern) expect(fn).toThrow(pattern)
}

describe("argument parsing", () => {
  test("unknown op fails with usage, no spawn, no ledger", async () => {
    const h = harness()
    expect(await runOp(["destroy-everything", "--env", "prod"], h.deps)).toBe(2)
    expect(h.spawns).toEqual([])
    expect(h.ledger()).toEqual([])
    expect(() => parseArgs(["nope", "--env", "spike"])).toThrow(UsageError)
  })

  test("missing --env fails", async () => {
    const h = harness()
    expect(await runOp(["preflight"], h.deps)).toBe(2)
    expect(await runOp(["preflight", "--env", "staging"], h.deps)).toBe(2)
    expect(h.spawns).toEqual([])
  })

  test("no passthrough: unknown flags and extra arguments fail", async () => {
    const h = harness()
    expect(await runOp(["deploy", "--env", "spike", "--config", "x.json"], h.deps)).toBe(2)
    expect(await runOp(["deploy", "--env", "spike", "extra"], h.deps)).toBe(2)
    expect(h.spawns).toEqual([])
  })

  test("--env=value and positional args parse", () => {
    expect(parseArgs(["check", "postload-d1", "/d", "--env=prod"])).toEqual({
      op: "check",
      env: "prod",
      args: ["postload-d1", "/d"],
    })
  })
})

describe("argv refusal", () => {
  test("every LEGACY value is refused in argv, also after =", () => {
    for (const env of ["spike", "prod"] as const)
      for (const v of LEGACY_REFUSED) {
        refused(() => checkArgv(["d1", "info", v], otherNames(env, SETS), false), /LEGACY/)
        refused(() => checkArgv([`--name=${v}`], otherNames(env, SETS), false), /LEGACY/)
      }
  })

  test("legacy read ops may name LEGACY in argv", () => {
    for (const v of LEGACY_REFUSED)
      checkArgv(["bun", "scripts/backup/d1-backup.ts", v], otherNames("prod", SETS), true)
  })

  test("every SPIKE name is refused under prod and every NEW name under spike", () => {
    for (const n of namesOf(SETS.spike))
      refused(() => checkArgv(["x", n], otherNames("prod", SETS), true), /other environment/)
    for (const n of namesOf(SETS.prod))
      refused(() => checkArgv(["x", n], otherNames("spike", SETS), true), /other environment/)
    refused(() =>
      checkArgv(["vectorize", "delete", "brain-v2-spike-chunks"], otherNames("prod", SETS), false),
    )
    refused(() =>
      checkArgv(["vectorize", "delete", "brain-v2-chunks"], otherNames("spike", SETS), false),
    )
  })

  test("brain-v2-batch-ingest passes under prod; spike names pass under spike", () => {
    checkArgv(["workflows", "delete", "brain-v2-batch-ingest"], otherNames("prod", SETS), false)
    for (const n of namesOf(SETS.spike)) checkArgv(["x", n], otherNames("spike", SETS), false)
  })
})

describe("REST policy", () => {
  const other = otherNames("prod", SETS)

  test("every LEGACY value is refused in a URL path or query outside legacy read ops", () => {
    for (const v of LEGACY_REFUSED) {
      refused(
        () => checkRequest("GET", `${ACCT}/workers/services/${v}`, undefined, NONE, other),
        /LEGACY/,
      )
      refused(
        () => checkRequest("GET", `${ACCT}/queues?name=${v}`, undefined, NONE, other),
        /LEGACY/,
      )
    }
  })

  test("every SPIKE name is refused under prod and every NEW name under spike, in URLs", () => {
    for (const n of namesOf(SETS.spike))
      refused(() =>
        checkRequest("GET", `${ACCT}/x/${encodeURIComponent(n)}`, undefined, LEGACY_READ, other),
      )
    for (const n of namesOf(SETS.prod))
      refused(() =>
        checkRequest(
          "GET",
          `${ACCT}/x/${encodeURIComponent(n)}`,
          undefined,
          LEGACY_READ,
          otherNames("spike", SETS),
        ),
      )
  })

  test("a legacy read op refuses a non-GET request", () => {
    for (const m of ["PUT", "POST", "DELETE"] as const)
      refused(() =>
        checkRequest(m, `${ACCT}/r2/buckets/the-brain-bodies/objects/a`, "x", LEGACY_READ, other),
      )
    checkRequest(
      "GET",
      `${ACCT}/r2/buckets/the-brain-bodies/objects/a`,
      undefined,
      LEGACY_READ,
      other,
    )
  })

  test("a legacy read op refuses a non-SELECT statement", () => {
    const q = `${ACCT}/d1/database/597cc1a7-bca6-4687-8b1a-f9bb1082b37d/query`
    for (const sql of [
      "DELETE FROM documents",
      "INSERT INTO x VALUES (1)",
      "PRAGMA foreign_keys = off",
      "SELECT 1; DROP TABLE documents",
      "  select 1 ;  delete from x",
    ])
      refused(() => checkRequest("POST", q, JSON.stringify({ sql }), LEGACY_READ, other))
    refused(() => checkRequest("POST", q, "not json", LEGACY_READ, other))
    refused(() =>
      checkRequest(
        "POST",
        q.replace(/query$/, "raw"),
        JSON.stringify({ sql: "SELECT 1" }),
        LEGACY_READ,
        other,
      ),
    )
    checkRequest(
      "POST",
      q,
      JSON.stringify({ sql: "SELECT * FROM d1_migrations;" }),
      LEGACY_READ,
      other,
    )
  })

  test("a legacy read op refuses any Vectorize call other than get_by_ids", () => {
    const idx = `${ACCT}/vectorize/v2/indexes/brain-chunks`
    for (const op of ["upsert", "insert", "query", "delete_by_ids"])
      refused(() => checkRequest("POST", `${idx}/${op}`, "{}", LEGACY_READ, other))
    refused(() => checkRequest("DELETE", idx, undefined, LEGACY_READ, other))
    checkRequest("POST", `${idx}/get_by_ids`, JSON.stringify({ ids: ["a"] }), LEGACY_READ, other)
  })

  test("a read-only client refuses writes to the env's own resources too", () => {
    const own = `${ACCT}/vectorize/v2/indexes/brain-v2-chunks`
    refused(() =>
      checkRequest("POST", `${own}/upsert`, "{}", { legacyRead: false, readOnly: true }, other),
    )
    checkRequest("POST", `${own}/upsert`, "{}", NONE, other)
  })

  test("wrong account, zone writes and odd paths are refused", () => {
    refused(
      () =>
        checkRequest(
          "GET",
          "/accounts/ffffffffffffffffffffffffffffffff/workers/scripts",
          undefined,
          NONE,
          other,
        ),
      /account/,
    )
    refused(() => checkRequest("POST", "/zones/abc/workers/routes", "{}", NONE, other), /zones/)
    refused(() => checkRequest("GET", "/user/tokens", undefined, NONE, other))
    refused(() => checkRequest("GET", `${ACCT}/../other`, undefined, NONE, other))
  })

  test("DELETE only on the delete-spike bucket's objects", () => {
    const spikeOther = otherNames("spike", SETS)
    const obj = `${ACCT}/r2/buckets/brain-v2-spike-bodies/objects/a/b.md`
    refused(() => checkRequest("DELETE", obj, undefined, NONE, spikeOther))
    checkRequest(
      "DELETE",
      obj,
      undefined,
      { ...NONE, deleteBucket: "brain-v2-spike-bodies" },
      spikeOther,
    )
    refused(() =>
      checkRequest(
        "DELETE",
        `${ACCT}/r2/buckets/the-brain-bodies/objects/a`,
        undefined,
        { legacyRead: true, readOnly: false, deleteBucket: "the-brain-bodies" },
        spikeOther,
      ),
    )
  })

  test("object keys with dots pass; dot segments are refused", () => {
    const spikeOther = otherNames("spike", SETS)
    const obj = `${ACCT}/r2/buckets/brain-v2-spike-bodies/objects`
    checkRequest("PUT", `${obj}/notes/Wait...%20what.md`, "x", NONE, spikeOther)
    checkRequest("PUT", `${obj}/a//b.md`, "x", NONE, spikeOther)
    refused(() => checkRequest("PUT", `${obj}/a/../b`, "x", NONE, spikeOther), /malformed/)
    refused(
      () => checkRequest("GET", `${ACCT}/x/%2E%2e/y`, undefined, NONE, spikeOther),
      /malformed/,
    )
  })

  test("isSingleSelect", () => {
    expect(isSingleSelect("SELECT 1")).toBe(true)
    expect(isSingleSelect("select\n*\nfrom x;")).toBe(true)
    expect(isSingleSelect("WITH x AS (SELECT 1) DELETE FROM y")).toBe(false)
    expect(isSingleSelect("SELECT 1;SELECT 2")).toBe(false)
  })

  test("routeMatchesHost", () => {
    expect(routeMatchesHost("*.hei.dev/*", "brain.hei.dev")).toBe(true)
    expect(routeMatchesHost("*hei.dev/*", "brain.hei.dev")).toBe(true)
    expect(routeMatchesHost("brain.hei.dev/api/*", "brain.hei.dev")).toBe(true)
    expect(routeMatchesHost("hei.dev/*", "brain.hei.dev")).toBe(false)
    expect(routeMatchesHost("www.hei.dev/*", "brain.hei.dev")).toBe(false)
  })
})

describe("guard before migrate, deploy and secret", () => {
  test("deploy never runs when the built artifact fails the guard", async () => {
    const h = harness({
      spawn: (req) => {
        if (req.cmd.join(" ") === "bun run --cwd apps/brain build") {
          h.write(ARTIFACT, artifactFor(SETS.prod))
          return ok()
        }
        return undefined
      },
    })
    expect(await runOp(["deploy", "--env", "spike"], h.deps)).toBe(1)
    expect(h.spawns.map((s) => s.cmd.join(" "))).toEqual(["bun run --cwd apps/brain build"])
    expect(h.ledger()[0]).toMatchObject({ op: "deploy", env: "spike", result: "refused" })
  })

  test("deploy runs after the build and the guard, with --config on the guarded artifact", async () => {
    const h = harness({
      spawn: (req) => {
        if (req.cmd.join(" ") === "bun run --cwd apps/brain build") {
          h.write(ARTIFACT, artifactFor(SETS.spike))
          return ok()
        }
        return isWrangler(req, "deploy") ? ok() : undefined
      },
    })
    expect(await runOp(["deploy", "--env", "spike"], h.deps)).toBe(0)
    expect(h.spawns.map((s) => s.cmd.join(" "))).toEqual([
      "bun run --cwd apps/brain build",
      `${join(h.root, WRANGLER)} deploy --config ${ARTIFACT}`,
    ])
    const deploy = h.spawns[1]
    expect(deploy?.cwd).toBe(h.root)
    expect(deploy?.env.CI).toBe("1")
    expect(deploy?.env.WRANGLER_SEND_METRICS).toBe("false")
    expect(deploy?.env.CLOUDFLARE_ACCOUNT_ID).toBe(ACCOUNT_ID)
    expect(deploy?.env.CLOUDFLARE_ENV).toBeUndefined()
    expect(h.logs).toContain(`guard: ok (${ARTIFACT}, spike)`)
    expect(h.ledger()[0]).toMatchObject({
      op: "deploy",
      env: "spike",
      result: "ok",
      target: "brain-v2-spike",
    })
  })

  test("a failed build stops deploy before the guard", async () => {
    const h = harness({ spawn: () => ({ code: 1, stdout: "", stderr: "" }) })
    expect(await runOp(["deploy", "--env", "prod"], h.deps)).toBe(1)
    expect(h.spawns).toHaveLength(1)
  })

  test("secret never runs without a guarded artifact", async () => {
    const none = harness()
    expect(await runOp(["secret", "CLERK_SECRET_KEY", "--env", "spike"], none.deps)).toBe(1)
    expect(none.spawns).toEqual([])

    const bad = harness()
    bad.write(ARTIFACT, artifactFor(SETS.prod))
    expect(await runOp(["secret", "CLERK_SECRET_KEY", "--env", "spike"], bad.deps)).toBe(1)
    expect(bad.spawns).toEqual([])
    expect(bad.ledger()[0]).toMatchObject({ op: "secret", result: "refused" })
  })

  test("secret puts the named secret from stdin against the artifact", async () => {
    const h = harness({ spawn: (req) => (isWrangler(req, "secret", "put") ? ok() : undefined) })
    h.write(ARTIFACT, artifactFor(SETS.prod))
    expect(await runOp(["secret", "DEVICE_FLOW_SECRET", "--env", "prod"], h.deps)).toBe(0)
    expect(h.spawns[0]?.cmd).toEqual([
      join(h.root, WRANGLER),
      "secret",
      "put",
      "DEVICE_FLOW_SECRET",
      "--config",
      ARTIFACT,
    ])
    expect(h.spawns[0]?.stdin).toBe("inherit")
    expect(await runOp(["secret", "lower-case", "--env", "prod"], h.deps)).toBe(2)
  })

  test("migrate never runs when the source config fails the guard", async () => {
    const h = harness()
    h.write(BRAIN_CONFIG, configFor(SETS.spike))
    expect(await runOp(["migrate", "--env", "prod"], h.deps)).toBe(1)
    expect(h.spawns).toEqual([])

    const good = harness({
      spawn: (req) => (isWrangler(req, "d1", "migrations", "apply") ? ok() : undefined),
    })
    good.write(BRAIN_CONFIG, configFor(SETS.prod))
    expect(await runOp(["migrate", "--env", "prod"], good.deps)).toBe(0)
    expect(good.spawns[0]?.cmd).toEqual([
      join(good.root, WRANGLER),
      "d1",
      "migrations",
      "apply",
      "DB",
      "--remote",
      "--config",
      BRAIN_CONFIG,
    ])
  })
})

describe("delete-spike", () => {
  test("refuses a NEW name before spawning anything", async () => {
    const sets: GuardSets = { prod: SETS.prod, spike: { ...SETS.spike, worker: "brain-v2" } }
    const h = harness({ sets })
    expect(await runOp(["delete-spike", "--env", "spike"], h.deps)).toBe(1)
    expect(h.spawns).toEqual([])
    expect(h.sent).toEqual([])
    expect(h.ledger()[0]).toMatchObject({ op: "delete-spike", result: "refused" })
  })

  test("refuses a name outside the canonical SPIKE set", async () => {
    const sets: GuardSets = {
      prod: SETS.prod,
      spike: { ...SETS.spike, d1: "brain-v2-spike-other" },
    }
    const h = harness({ sets })
    expect(await runOp(["delete-spike", "--env", "spike"], h.deps)).toBe(1)
    expect(h.spawns).toEqual([])
  })

  test("refuses --env prod", async () => {
    const h = harness()
    expect(await runOp(["delete-spike", "--env", "prod"], h.deps)).toBe(1)
    expect(h.spawns).toEqual([])
  })

  test("deletes only spike resources and empties the spike bucket through REST", async () => {
    const h = harness({
      spawn: (req) => (isWranglerBin(req.cmd[0]) ? ok() : undefined),
      fetch: (method, url) => {
        if (method === "GET" && url.includes("/r2/buckets/brain-v2-spike-bodies/objects?"))
          return json({ result: [{ key: "a/b.md" }], result_info: { is_truncated: false } })
        if (method === "DELETE" && url.endsWith("/r2/buckets/brain-v2-spike-bodies/objects/a/b.md"))
          return json({ success: true })
        return undefined
      },
    })
    expect(await runOp(["delete-spike", "--env", "spike"], h.deps)).toBe(0)
    const wrangler = h.spawns
      .filter((s) => !isWrangler(s, "auth"))
      .map((s) => s.cmd.slice(1).join(" "))
    expect(wrangler[0]).toBe("delete --name brain-v2-spike --force")
    expect(wrangler).toContain("d1 delete brain-v2-spike -y")
    expect(wrangler).toContain("r2 bucket delete brain-v2-spike-bodies")
    expect(wrangler).toContain(`kv namespace delete --namespace-id ${SETS.spike.ids.kv} -y`)
    expect(wrangler.filter((w) => w.startsWith("queues delete"))).toHaveLength(8)
    expect(wrangler.filter((w) => w.startsWith("workflows delete"))).toHaveLength(5)
    expect(h.sent.map((s) => s.method)).toEqual(["GET", "DELETE"])
  })
})

describe("REST client", () => {
  test("refetches the bearer once after a 401", async () => {
    let first = true
    const h = harness({
      fetch: (_m, url) => {
        if (first) {
          first = false
          return json({ success: false }, 401)
        }
        return url.includes("per_page") ? json({ result: [] }) : json({ success: false }, 404)
      },
    })
    expect(await runOp(["preflight", "--env", "spike"], h.deps)).toBe(0)
    expect(h.tokens()).toBe(2)
    expect(h.sent[0]?.auth).toBe(`Bearer ${TOKEN}`)
    expect(h.sent[1]?.auth).toBe(`Bearer ${TOKEN}b`)
  })

  test("list reads continue past short pages until an empty page", async () => {
    const page = (url: string): number => Number(new URL(url).searchParams.get("page"))
    const h = harness({
      fetch: (_m, url) => {
        if (url.includes("/queues?")) {
          const p = page(url)
          if (p > 3) return json({ result: [] })
          const items = Array.from({ length: 20 }, (_, i) => ({ queue_name: `q-${p}-${i}` }))
          if (p === 3) items.push({ queue_name: "brain-v2-spike-backfill-dlq" })
          return json({ result: items })
        }
        return url.includes("per_page") ? json({ result: [] }) : json({}, 404)
      },
    })
    expect(await runOp(["preflight", "--env", "spike"], h.deps)).toBe(1)
    expect(h.logs.some((l) => /queue brain-v2-spike-backfill-dlq already exists/.test(l))).toBe(
      true,
    )
  })

  test("a list endpoint that ignores paging stops after the repeated page", async () => {
    const h = harness({
      fetch: (_m, url) => {
        if (url.includes("/d1/database?")) return json({ result: [{ name: "other-db" }] })
        return url.includes("per_page") ? json({ result: [] }) : json({}, 404)
      },
    })
    expect(await runOp(["preflight", "--env", "spike"], h.deps)).toBe(0)
    expect(h.sent.filter((s) => s.url.includes("/d1/database?"))).toHaveLength(2)
  })

  test("preflight fails when an env name already exists", async () => {
    const h = harness({
      fetch: (_m, url) => {
        if (url.endsWith("/workers/services/brain-v2-spike")) return json({ result: {} })
        if (url.includes("/queues?"))
          return json({ result: [{ queue_name: "brain-v2-spike-reembed" }] })
        return url.includes("per_page") ? json({ result: [] }) : json({}, 404)
      },
    })
    expect(await runOp(["preflight", "--env", "spike"], h.deps)).toBe(1)
    expect(h.logs.some((l) => /Worker brain-v2-spike already exists/.test(l))).toBe(true)
    expect(h.logs.some((l) => /queue brain-v2-spike-reembed already exists/.test(l))).toBe(true)
  })

  test("prod preflight fails when brain.hei.dev resolves or a route matches", async () => {
    const h = harness({
      spawn: (req) =>
        req.cmd[0] === "dig" ? ok(req.cmd[3] === "A" ? "1.2.3.4\n" : "") : undefined,
      fetch: (_m, url) => {
        if (url.includes("/zones?name=hei.dev")) return json({ result: [{ id: "zone1" }] })
        if (url.includes("/zones/zone1/workers/routes"))
          return json({ result: [{ pattern: "*.hei.dev/*" }] })
        return url.includes("per_page") || url.includes("zone_name")
          ? json({ result: [] })
          : json({}, 404)
      },
    })
    expect(await runOp(["preflight", "--env", "prod"], h.deps)).toBe(1)
    expect(h.logs.some((l) => /A resolves: 1\.2\.3\.4/.test(l))).toBe(true)
    expect(h.logs.some((l) => /route \*\.hei\.dev\/\* matches/.test(l))).toBe(true)
  })
})

describe("attach-domain", () => {
  test("is prod only", async () => {
    const h = harness()
    expect(await runOp(["attach-domain", "--env", "spike"], h.deps)).toBe(1)
    expect(h.spawns).toEqual([])
    expect(h.sent).toEqual([])
  })

  test("a conflicting changeset stops before the PUT", async () => {
    const h = harness({
      spawn: (req) => (req.cmd[0] === "dig" ? ok("") : undefined),
      fetch: (method, url) => {
        if (url.includes("/zones?name=hei.dev")) return json({ result: [{ id: "zone1" }] })
        if (url.includes("/domains/changeset"))
          return json({ result: { updated: [], conflicting: [{ hostname: "brain.hei.dev" }] } })
        if (method === "GET") return json({ result: [] })
        return undefined
      },
    })
    expect(await runOp(["attach-domain", "--env", "prod"], h.deps)).toBe(1)
    expect(h.sent.some((s) => s.method === "PUT")).toBe(false)
  })

  test("attaches with every override false and verifies the service", async () => {
    let attached = false
    const h = harness({
      spawn: (req) => (req.cmd[0] === "dig" ? ok("") : undefined),
      fetch: (method, url) => {
        if (url.includes("/zones?name=hei.dev")) return json({ result: [{ id: "zone1" }] })
        if (url.includes("/domains/changeset"))
          return json({ result: { updated: [], conflicting: [] } })
        if (method === "PUT" && url.endsWith("/workers/scripts/brain-v2/domains/records")) {
          attached = true
          return json({ success: true })
        }
        if (url.includes("/workers/domains?hostname="))
          return json({
            result: attached ? [{ hostname: "brain.hei.dev", service: "brain-v2" }] : [],
          })
        if (method === "GET") return json({ result: [] })
        return undefined
      },
    })
    expect(await runOp(["attach-domain", "--env", "prod"], h.deps)).toBe(0)
    const put = h.sent.find((s) => s.method === "PUT")
    expect(JSON.parse(String(put?.body))).toEqual({
      override_scope: true,
      override_existing_origin: false,
      override_existing_dns_record: false,
      origins: [{ hostname: "brain.hei.dev", zone_name: "hei.dev" }],
    })
  })
})

describe("legacy read ops", () => {
  test("check precopy-assert gets a client that refuses legacy writes and allows get_by_ids", async () => {
    const h = harness({
      fetch: (_m, url) => (url.endsWith("/get_by_ids") ? json({ result: [] }) : undefined),
    })
    const deps: Deps = {
      ...h.deps,
      exists: (p) => p.endsWith("scripts/v2/check.ts"),
      importModule: async () => ({
        run: async (args: { rest: { post(p: string, b: string): Promise<unknown> } }) => {
          await args.rest.post(
            `${ACCT}/vectorize/v2/indexes/brain-chunks/get_by_ids`,
            '{"ids":["a"]}',
          )
          await args.rest.post(`${ACCT}/vectorize/v2/indexes/brain-chunks/upsert`, "{}")
          return { ok: true, summary: "unreachable" }
        },
      }),
    }
    expect(await runOp(["check", "precopy-assert", h.root, "--env", "prod"], deps)).toBe(1)
    expect(h.sent).toHaveLength(1)
    expect(h.ledger()[0]).toMatchObject({ op: "check", result: "refused" })
  })

  test("snapshot sends only reads", async () => {
    const h = harness({
      fetch: (method, url) => {
        expect(method === "GET" || url.endsWith("/query")).toBe(true)
        return url.includes("/zones?name=")
          ? json({ result: [{ id: "zone1" }] })
          : json({ result: [] })
      },
    })
    const dir = join(h.root, "snap")
    expect(await runOp(["snapshot", dir, "--env", "prod"], h.deps)).toBe(0)
    const snap = JSON.parse(readFileSync(join(dir, "legacy-snapshot.json"), "utf8")) as Record<
      string,
      unknown
    >
    expect(Object.keys(snap)).toContain("zone")
    expect(h.sent.filter((s) => s.method === "POST")).toHaveLength(2)
  })

  test("export-legacy passes the bearer in CF_TOKEN, never in argv or the ledger", async () => {
    const h = harness({ spawn: (req) => (req.cmd[0] === "bun" ? ok() : undefined) })
    const dir = join(h.root, "export")
    expect(await runOp(["export-legacy", dir, "--env", "prod"], h.deps)).toBe(0)
    const scripts = h.spawns.filter((s) => s.cmd[0] === "bun")
    expect(scripts.map((s) => s.cmd.slice(1, 4))).toEqual([
      ["scripts/backup/d1-backup.ts", ACCOUNT_ID, "597cc1a7-bca6-4687-8b1a-f9bb1082b37d"],
      ["scripts/backup/r2-backup.ts", ACCOUNT_ID, "the-brain-bodies"],
    ])
    for (const s of scripts) {
      expect(s.env.CF_TOKEN).toBe(TOKEN)
      expect(s.cmd.join(" ")).not.toContain(TOKEN)
    }
    expect(h.ledgerText()).not.toContain(TOKEN)
    expect(h.logs.join("\n")).not.toContain(TOKEN)
  })

  test("export-legacy fails on a non-empty directory", async () => {
    const h = harness()
    writeFileSync(join(h.root, "x"), "")
    expect(await runOp(["export-legacy", h.root, "--env", "prod"], h.deps)).toBe(1)
    expect(h.spawns).toEqual([])
  })

  test("readback refuses an existing output and reads the env's own D1 id", async () => {
    const h = harness({ spawn: (req) => (req.cmd[0] === "bun" ? ok() : undefined) })
    expect(await runOp(["readback", h.root, "--env", "prod"], h.deps)).toBe(1)
    expect(await runOp(["readback", join(h.root, "rb.sqlite"), "--env", "prod"], h.deps)).toBe(0)
    const rb = h.spawns.find((s) => s.cmd[0] === "bun")
    expect(rb?.cmd[3]).toBe(SETS.prod.ids.d1)
  })
})

describe("later-phase modules", () => {
  test("missing modules fail with not implemented yet", async () => {
    for (const argv of [
      ["r2-upload", "/d"],
      ["vectors-copy", "/d"],
      ["audit-cursors", "/d"],
      ["check", "postload-d1", "/d"],
    ]) {
      const h = harness()
      expect(await runOp([...argv, "--env", "prod"], h.deps)).toBe(1)
      expect(h.logs.some((l) => l.includes("not implemented yet"))).toBe(true)
    }
  })

  test("an unknown check name fails", async () => {
    const h = harness()
    expect(await runOp(["check", "everything", "/d", "--env", "prod"], h.deps)).toBe(2)
  })
})

describe("D1 load", () => {
  test("validateManifest refuses reset, undo and path entries", () => {
    expect(validateManifest(["001-a.sql", "", "# note", "002-b.sql"])).toEqual([
      "001-a.sql",
      "002-b.sql",
    ])
    refused(() => validateManifest(["000-reset.sql"]))
    refused(() => validateManifest(["001-a.undo.sql"]))
    refused(() => validateManifest(["recovery/x.sql"]))
    refused(() => validateManifest(["notes.txt"]))
  })

  test("d1-load-manifest loads in order, records loaded.log and skips loaded files", async () => {
    const h = harness({ spawn: (req) => (isWrangler(req, "d1", "execute") ? ok() : undefined) })
    h.write(BRAIN_CONFIG, configFor(SETS.spike))
    const dir = join(h.root, "sql")
    mkdirSync(dir)
    writeFileSync(join(dir, "manifest.txt"), "001-a.sql\n002-b.sql\n003-c.sql\n")
    writeFileSync(join(dir, "loaded.log"), "001-a.sql\n")
    expect(await runOp(["d1-load-manifest", dir, "--env", "spike"], h.deps)).toBe(0)
    expect(h.spawns.map((s) => s.cmd.at(-1))).toEqual([
      join(dir, "002-b.sql"),
      join(dir, "003-c.sql"),
    ])
    expect(h.spawns[0]?.cmd.slice(1, 7)).toEqual([
      "d1",
      "execute",
      "DB",
      "--remote",
      "--config",
      BRAIN_CONFIG,
    ])
    expect(readFileSync(join(dir, "loaded.log"), "utf8")).toBe("001-a.sql\n002-b.sql\n003-c.sql\n")
  })

  test("d1-load-manifest stops at the first failure", async () => {
    const h = harness({
      spawn: (req) =>
        String(req.cmd.at(-1)).endsWith("002-b.sql") ? { code: 1, stdout: "", stderr: "" } : ok(),
    })
    h.write(BRAIN_CONFIG, configFor(SETS.spike))
    const dir = join(h.root, "sql")
    mkdirSync(dir)
    writeFileSync(join(dir, "manifest.txt"), "001-a.sql\n002-b.sql\n003-c.sql\n")
    expect(await runOp(["d1-load-manifest", dir, "--env", "spike"], h.deps)).toBe(1)
    expect(h.spawns).toHaveLength(2)
    expect(readFileSync(join(dir, "loaded.log"), "utf8")).toBe("001-a.sql\n")
  })
})

describe("ledger", () => {
  test("each op appends op, env, target, time and result", async () => {
    const h = harness()
    await runOp(["secret", "X", "--env", "prod"], h.deps)
    expect(h.ledger()).toEqual([
      {
        op: "secret",
        env: "prod",
        target: "brain-v2 X",
        result: "refused",
        detail: expect.stringContaining("guard failed") as unknown as string,
        time: "2026-12-01T00:00:00.000Z",
      },
    ])
  })
})
