import { describe, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { checkConfig, DEFAULT_SETS, type GuardEnv, guardFile, parseConfig } from "./guard"
import { LEGACY_REFUSED, NEW, namesOf, SPIKE } from "./resources"
import { artifactFor, type Config, clone, configFor, IDS, SETS } from "./test-fixtures"

const repo = resolve(import.meta.dir, "..", "..")
const spike = (): Config => configFor(SETS.spike)
const prod = (): Config => configFor(SETS.prod)
const check = (cfg: Config, env: GuardEnv): string[] => checkConfig(cfg, env, SETS)
const fails = (cfg: Config, env: GuardEnv, pattern: RegExp): void => {
  const errors = check(cfg, env)
  expect(
    errors.some((e) => pattern.test(e)),
    `expected ${pattern} in ${JSON.stringify(errors)}`,
  ).toBe(true)
}
const rec = (cfg: Config, key: string): Record<string, unknown> =>
  cfg[key] as Record<string, unknown>
const list = (cfg: Config, key: string): Record<string, unknown>[] =>
  cfg[key] as Record<string, unknown>[]
const queues = (cfg: Config, key: "producers" | "consumers"): Record<string, unknown>[] =>
  rec(cfg, "queues")[key] as Record<string, unknown>[]
const tmp = (): string => mkdtempSync(join(tmpdir(), "v2-guard-"))

describe("valid inputs", () => {
  test("the committed apps/brain/wrangler.jsonc passes --env spike with its ids recorded", () => {
    const text = readFileSync(join(repo, "apps/brain/wrangler.jsonc"), "utf8")
    const cfg = parseConfig(text) as Config
    const d1 = (cfg.d1_databases as { database_id: string }[])[0]?.database_id ?? ""
    const kv = (cfg.kv_namespaces as { id: string }[])[0]?.id ?? ""
    const sets = { prod: SETS.prod, spike: { ...SPIKE, ids: { d1, kv } } }
    expect(checkConfig(cfg, "spike", sets)).toEqual([])
  })

  test("the committed config fails only on the unrecorded ids with the real resources.ts", () => {
    const errors = guardFile(join(repo, "apps/brain/wrangler.jsonc"), "spike", DEFAULT_SETS)
    expect(errors.length).toBe(2)
    expect(errors.every((e) => /not recorded in resources\.ts/.test(e))).toBe(true)
  })

  test("the committed apps/api/wrangler.test.jsonc passes --env test", () => {
    expect(guardFile(join(repo, "apps/api/wrangler.test.jsonc"), "test")).toEqual([])
  })

  test("generated spike and prod source configs pass their env", () => {
    expect(check(spike(), "spike")).toEqual([])
    expect(check(prod(), "prod")).toEqual([])
  })

  test("built artifacts (plain JSON with vite-plugin metadata and empty defaults) pass", () => {
    const dir = tmp()
    for (const [env, set] of [
      ["spike", SETS.spike],
      ["prod", SETS.prod],
    ] as const) {
      const file = join(dir, `${env}.json`)
      writeFileSync(file, JSON.stringify(artifactFor(set), null, 2))
      expect(guardFile(file, env, SETS)).toEqual([])
    }
  })

  test("JSONC comments and trailing commas parse", () => {
    const file = join(tmp(), "w.jsonc")
    const body = JSON.stringify(spike(), null, 2).replace(/\n}$/, ",\n}")
    writeFileSync(file, `// comment\n/* block */\n${body}`)
    expect(guardFile(file, "spike", SETS)).toEqual([])
  })

  test("brain-v2-batch-ingest passes under prod", () => {
    const names = list(prod(), "workflows").map((w) => w.name)
    expect(names).toContain("brain-v2-batch-ingest")
    expect(check(prod(), "prod")).toEqual([])
  })
})

describe("refused strings anywhere in the config", () => {
  test("every LEGACY value fails under spike, prod and test", () => {
    expect(LEGACY_REFUSED.size).toBeGreaterThan(30)
    for (const v of LEGACY_REFUSED) {
      for (const [env, base] of [
        ["spike", spike()],
        ["prod", prod()],
      ] as const) {
        const cfg = clone(base)
        rec(cfg, "vars").PROBE = v
        fails(cfg, env, /LEGACY value/)
      }
      const test = parseConfig(
        readFileSync(join(repo, "apps/api/wrangler.test.jsonc"), "utf8"),
      ) as Config
      rec(test, "vars").PROBE = v
      fails(test, "test", /LEGACY value/)
    }
  })

  test("a LEGACY name in a binding fails (old queue as a producer)", () => {
    const cfg = prod()
    const first = queues(cfg, "producers")[0]
    if (first) first.queue = "brain-backfill"
    fails(cfg, "prod", /LEGACY value "brain-backfill"/)
  })

  test("every SPIKE name fails under prod", () => {
    for (const n of namesOf(SETS.spike)) {
      const cfg = prod()
      rec(cfg, "vars").PROBE = n
      fails(cfg, "prod", /belongs to another environment/)
    }
  })

  test("every NEW name fails under spike", () => {
    for (const n of namesOf(SETS.prod)) {
      const cfg = spike()
      rec(cfg, "vars").PROBE = n
      fails(cfg, "spike", /belongs to another environment/)
    }
  })

  test("brain-v2-spike-chunks under prod and brain-v2-chunks under spike fail", () => {
    const p = prod()
    const pv = list(p, "vectorize")[0]
    if (pv) pv.index_name = "brain-v2-spike-chunks"
    fails(p, "prod", /"brain-v2-spike-chunks" belongs to another environment/)
    const s = spike()
    const sv = list(s, "vectorize")[0]
    if (sv) sv.index_name = "brain-v2-chunks"
    fails(s, "spike", /"brain-v2-chunks" belongs to another environment/)
  })

  test("NEW and SPIKE names fail in the test config", () => {
    for (const n of [...namesOf(SETS.prod), ...namesOf(SETS.spike)]) {
      const cfg = parseConfig(
        readFileSync(join(repo, "apps/api/wrangler.test.jsonc"), "utf8"),
      ) as Config
      rec(cfg, "vars").PROBE = n
      fails(cfg, "test", /belongs to another environment/)
    }
  })

  test("NEW, SPIKE and the LEGACY refusal set are pairwise disjoint", () => {
    const n = new Set(namesOf(NEW))
    const s = new Set(namesOf(SPIKE))
    for (const x of n) expect(s.has(x) || LEGACY_REFUSED.has(x)).toBe(false)
    for (const x of s) expect(LEGACY_REFUSED.has(x)).toBe(false)
  })
})

describe("environment and account", () => {
  test("wrong account fails", () => {
    const cfg = spike()
    cfg.account_id = "ffffffffffffffffffffffffffffffff"
    fails(cfg, "spike", /account_id/)
  })

  test("a spike artifact under --env prod fails, and the reverse", () => {
    const s = check(artifactFor(SETS.spike), "prod")
    expect(s.some((e) => /^name: must be "brain-v2"/.test(e))).toBe(true)
    expect(s.some((e) => /belongs to another environment/.test(e))).toBe(true)
    const p = check(artifactFor(SETS.prod), "spike")
    expect(p.some((e) => /^name: must be "brain-v2-spike"/.test(e))).toBe(true)
    expect(p.some((e) => /belongs to another environment/.test(e))).toBe(true)
  })

  test("a D1 or KV id that differs from resources.ts fails", () => {
    const cfg = prod()
    const db = list(cfg, "d1_databases")[0]
    if (db) db.database_id = IDS.spike.d1
    fails(cfg, "prod", /database_id must be/)
    const kv = prod()
    const ns = list(kv, "kv_namespaces")[0]
    if (ns) ns.id = "33333333333333333333333333333333"
    fails(kv, "prod", /kv_namespaces: id must be/)
  })

  test("workers_dev: true under prod fails; false or absent under spike fails; absent under prod fails", () => {
    const p = prod()
    p.workers_dev = true
    fails(p, "prod", /workers_dev: must be false/)
    const s = spike()
    s.workers_dev = false
    fails(s, "spike", /workers_dev: must be true/)
    const a = prod()
    delete a.workers_dev
    fails(a, "prod", /workers_dev: must be false/)
  })

  test('vars.AI_GATEWAY_ID other than "default" fails', () => {
    const cfg = spike()
    rec(cfg, "vars").AI_GATEWAY_ID = "brain-v2"
    fails(cfg, "spike", /AI_GATEWAY_ID/)
    const none = spike()
    delete rec(none, "vars").AI_GATEWAY_ID
    fails(none, "spike", /AI_GATEWAY_ID/)
  })
})

describe("forbidden keys and binding kinds", () => {
  test("an arbitrary routes entry fails", () => {
    for (const routes of [[{ pattern: "brain.hei.dev", custom_domain: true }], ["example.com/*"]]) {
      const cfg = prod()
      cfg.routes = routes
      fails(cfg, "prod", /^routes: must be absent or empty/)
    }
    const single = spike()
    single.route = "example.com/*"
    fails(single, "spike", /^route: must be absent or empty/)
  })

  test("a Workflow binding with script_name fails", () => {
    const cfg = prod()
    const wf = list(cfg, "workflows")[0]
    if (wf) wf.script_name = "brain-v2"
    fails(cfg, "prod", /script_name is not allowed/)
  })

  test("a DO binding with script_name fails", () => {
    const cfg = spike()
    rec(cfg, "durable_objects").bindings = [
      { name: "BRAIN_MCP", class_name: "BrainMCP", script_name: "brain-v2-spike" },
    ]
    fails(cfg, "spike", /script_name is not allowed/)
  })

  test("a services entry fails", () => {
    const cfg = prod()
    cfg.services = [{ binding: "ENGINE", service: "some-engine" }]
    fails(cfg, "prod", /^services: must be absent or empty/)
  })

  test("tail_consumers and dispatch_namespaces entries fail", () => {
    const t = prod()
    t.tail_consumers = [{ service: "tail" }]
    fails(t, "prod", /^tail_consumers/)
    const d = prod()
    d.dispatch_namespaces = [{ binding: "D", namespace: "ns" }]
    fails(d, "prod", /^dispatch_namespaces/)
  })

  test("remote: true fails anywhere", () => {
    const ai = spike()
    rec(ai, "ai").remote = true
    fails(ai, "spike", /ai\.remote: remote: true/)
    const db = spike()
    const d1 = list(db, "d1_databases")[0]
    if (d1) d1.remote = true
    fails(db, "spike", /remote: true is not allowed/)
  })

  test("an extra queue producer fails", () => {
    const cfg = prod()
    queues(cfg, "producers").push({ binding: "EXTRA_QUEUE", queue: "brain-v2-extra" })
    fails(cfg, "prod", /queues\.producers: not in this env's set: brain-v2-extra/)
  })

  test("a misspelled queue consumer fails", () => {
    const cfg = prod()
    const c = queues(cfg, "consumers")[0]
    if (c) c.queue = "brain-v2-backfil"
    fails(cfg, "prod", /queues\.consumers: not in this env's set: brain-v2-backfil/)
    fails(cfg, "prod", /queues\.consumers: missing brain-v2-backfill/)
  })

  test("a wrong dead_letter_queue fails", () => {
    const cfg = spike()
    const c = queues(cfg, "consumers")[1]
    if (c) c.dead_letter_queue = "brain-v2-spike-backfill-dlq"
    fails(cfg, "spike", /dead_letter_queue must be brain-v2-spike-reembed-dlq/)
  })

  test("a missing or extra Workflow fails", () => {
    const cfg = prod()
    list(cfg, "workflows").pop()
    fails(cfg, "prod", /workflows: missing brain-v2-dream/)
  })

  test("a second R2 bucket or Vectorize index fails", () => {
    const cfg = spike()
    list(cfg, "r2_buckets").push({ binding: "OTHER", bucket_name: "brain-v2-spike-other" })
    fails(cfg, "spike", /r2_buckets: not in this env's set/)
    const v = spike()
    list(v, "vectorize").push({ binding: "X", index_name: "brain-v2-spike-x" })
    fails(v, "spike", /vectorize: not in this env's set/)
  })

  test("a binding kind outside the allowed list fails; empty defaults pass", () => {
    const cfg = artifactFor(SETS.prod)
    cfg.hyperdrive = [{ binding: "H", id: "x" }]
    fails(cfg, "prod", /^hyperdrive: binding kind or key not on the allowed list/)
    const unknown = prod()
    unknown.some_future_binding = { binding: "X" }
    fails(unknown, "prod", /^some_future_binding/)
    expect(check(artifactFor(SETS.prod), "prod")).toEqual([])
  })

  test("a second DO binding fails", () => {
    const cfg = prod()
    rec(cfg, "durable_objects").bindings = [
      { name: "BRAIN_MCP", class_name: "BrainMCP" },
      { name: "OTHER", class_name: "Other" },
    ]
    fails(cfg, "prod", /^durable_objects: only/)
  })

  test("an assets binding fails; assets.directory alone passes", () => {
    const cfg = artifactFor(SETS.spike)
    cfg.assets = { directory: "../client", binding: "ASSETS" }
    fails(cfg, "spike", /assets\.binding/)
  })

  test("previews other than vars fails", () => {
    const cfg = artifactFor(SETS.spike)
    cfg.previews = { vars: {}, services: [{ binding: "S", service: "x" }] }
    fails(cfg, "spike", /previews\.services/)
  })

  test("a named env block fails", () => {
    const cfg = prod()
    cfg.env = { staging: { name: "x" } }
    fails(cfg, "prod", /^env: must be absent or empty/)
  })
})

describe("triggers", () => {
  const withCrons = (cfg: Config, crons: string[]): Config => ({ ...cfg, triggers: { crons } })

  test("prod: absent, empty or exactly the two crons", () => {
    expect(check(withCrons(prod(), []), "prod")).toEqual([])
    expect(check(withCrons(prod(), ["*/5 * * * *", "0 3 * * *"]), "prod")).toEqual([])
    fails(withCrons(prod(), ["*/5 * * * *"]), "prod", /triggers\.crons/)
    fails(withCrons(prod(), ["0 3 * * *", "*/5 * * * *", "0 4 * * *"]), "prod", /triggers\.crons/)
  })

  test('spike: absent or exactly ["*/5 * * * *"] (S12b)', () => {
    expect(check(withCrons(spike(), ["*/5 * * * *"]), "spike")).toEqual([])
    fails(withCrons(spike(), ["*/5 * * * *", "0 3 * * *"]), "spike", /triggers\.crons/)
  })

  test("test: no crons", () => {
    const cfg = parseConfig(
      readFileSync(join(repo, "apps/api/wrangler.test.jsonc"), "utf8"),
    ) as Config
    fails(withCrons(cfg, ["*/5 * * * *"]), "test", /the test config has no crons/)
  })
})

describe("test config rules", () => {
  const base = (): Config =>
    parseConfig(readFileSync(join(repo, "apps/api/wrangler.test.jsonc"), "utf8")) as Config

  test("account_id present fails", () => {
    const cfg = base()
    cfg.account_id = "a12823016aa16d0a8dd2678b258bd751"
    fails(cfg, "test", /account_id: must be absent/)
  })

  test("a name without the brain-test prefix fails", () => {
    const cfg = base()
    const b = list(cfg, "r2_buckets")[0]
    if (b) b.bucket_name = "bodies"
    fails(cfg, "test", /r2_buckets: "bodies" must start with brain-test/)
  })

  test("a real-looking id fails", () => {
    const cfg = base()
    const ns = list(cfg, "kv_namespaces")[0]
    if (ns) ns.id = "abcdefabcdefabcdefabcdefabcdefab"
    fails(cfg, "test", /kv_namespaces: id must be an all-zero placeholder/)
  })

  test("services and remote fail", () => {
    const s = base()
    s.services = [{ binding: "ENGINE", service: "brain-test-engine" }]
    fails(s, "test", /^services/)
    const r = base()
    const d1 = list(r, "d1_databases")[0]
    if (d1) d1.remote = true
    fails(r, "test", /remote: true/)
  })
})
