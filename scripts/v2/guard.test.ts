import { describe, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { checkConfig, DEFAULT_SETS, type GuardEnv, guardFile, parseConfig } from "./guard"
import { IDS_FILE, LEGACY_REFUSED, NEW, namesOf, normName, parseIds, SPIKE } from "./resources"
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

  test("the committed prod config passes with the real resources.ts and fails under spike", () => {
    const file = join(repo, "apps/brain/wrangler.jsonc")
    expect(guardFile(file, "prod", DEFAULT_SETS)).toEqual([])
    expect(guardFile(file, "spike", DEFAULT_SETS).length).toBeGreaterThan(0)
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

describe("migrations, vars, preview fields and spelling variants", () => {
  test("only { tag, new_sqlite_classes: [BrainMCP] } migrations pass", () => {
    const ok = artifactFor(SETS.prod)
    ok.migrations = [
      { tag: "v1", new_sqlite_classes: ["BrainMCP"] },
      { tag: "v2", new_sqlite_classes: ["BrainMCP"] },
    ]
    expect(check(ok, "prod")).toEqual([])
    for (const m of [
      { tag: "v2", transferred_classes: [{ from: "BrainMCP", from_script: "x", to: "Y" }] },
      { tag: "v2", renamed_classes: [{ from: "A", to: "B" }] },
      { tag: "v2", deleted_classes: ["BrainMCP"] },
      { tag: "v2", new_sqlite_classes: ["Other"] },
      { tag: "v2", new_classes: ["BrainMCP"] },
      { new_sqlite_classes: ["BrainMCP"] },
      { tag: "v2", new_sqlite_classes: ["BrainMCP"], deleted_classes: [] },
    ]) {
      const cfg = artifactFor(SETS.prod)
      cfg.migrations = [{ tag: "v1", new_sqlite_classes: ["BrainMCP"] }, m]
      fails(cfg, "prod", /^migrations\[1\]: only/)
    }
    const notList = prod()
    notList.migrations = { tag: "v1" }
    fails(notList, "prod", /^migrations: must be a list/)
  })

  test("a transferred class from a legacy script in another case fails", () => {
    const cfg = artifactFor(SETS.prod)
    cfg.migrations = [
      { tag: "v1", new_sqlite_classes: ["BrainMCP"] },
      { tag: "v2", transferred_classes: [{ from: "BrainMCP", from_script: "Brain-API", to: "X" }] },
    ]
    fails(cfg, "prod", /LEGACY value "Brain-API"/)
    fails(cfg, "prod", /^migrations\[1\]/)
  })

  test("HB_*, MEET_*, NOTION_*, OPENAI_* and BRAIN_API_URL vars fail in every env", () => {
    for (const key of [
      "HB_URL",
      "MEET_INGEST_SECRET",
      "NOTION_CLIENT_ID",
      "OPENAI_API_KEY",
      "BRAIN_API_URL",
    ])
      for (const [env, cfg] of [
        ["prod", prod()],
        ["spike", spike()],
      ] as const) {
        rec(cfg, "vars")[key] = "x"
        fails(cfg, env, new RegExp(`^vars\\.${key}: `))
      }
  })

  test("a var value containing a LEGACY name fails; a workers.dev value fails under prod only", () => {
    const legacy = prod()
    rec(legacy, "vars").API_URL = "https://brain-api.dominik-fretz.workers.dev"
    fails(legacy, "prod", /vars\.API_URL: contains LEGACY name "brain-api"/)
    fails(legacy, "prod", /vars\.API_URL: a workers\.dev URL is not allowed under prod/)
    const upper = spike()
    rec(upper, "vars").X = "https://CONTROL-PLANE-ENGINE-PRODUCTION.example/hb"
    fails(upper, "spike", /vars\.X: contains LEGACY name/)
    expect(check(spike(), "spike")).toEqual([])
    const nested = prod()
    rec(nested, "vars").CONFIG = { upstream: ["https://brain-api.example"] }
    fails(nested, "prod", /vars\.CONFIG\.upstream\[0\]: contains LEGACY name/)
  })

  test("previews.vars follow the same rules", () => {
    const cfg = artifactFor(SETS.prod)
    cfg.previews = { vars: { HB_URL: "x", API_URL: "https://x.workers.dev" } }
    fails(cfg, "prod", /^previews\.vars\.HB_URL: /)
    fails(cfg, "prod", /^previews\.vars\.API_URL: a workers\.dev URL/)
  })

  test("preview_urls must be false under prod; spike may set it", () => {
    for (const v of [true, "true", 1, undefined, null]) {
      const cfg = artifactFor(SETS.prod)
      cfg.preview_urls = v
      fails(cfg, "prod", /^preview_urls: must be false under prod/)
    }
    const off = artifactFor(SETS.prod)
    off.preview_urls = false
    expect(check(off, "prod")).toEqual([])
    const s = artifactFor(SETS.spike)
    s.preview_urls = true
    expect(check(s, "spike")).toEqual([])
  })

  test("preview_* binding fields fail", () => {
    const cfg = artifactFor(SETS.spike)
    const d1 = list(cfg, "d1_databases")[0]
    if (d1) d1.preview_database_id = IDS.spike.d1
    const kv = list(cfg, "kv_namespaces")[0]
    if (kv) kv.preview_id = IDS.spike.kv
    const r2 = list(cfg, "r2_buckets")[0]
    if (r2) r2.preview_bucket_name = SETS.spike.r2
    fails(cfg, "spike", /d1_databases\[0\]\.preview_database_id: preview_\* fields are not allowed/)
    fails(cfg, "spike", /kv_namespaces\[0\]\.preview_id: preview_\*/)
    fails(cfg, "spike", /r2_buckets\[0\]\.preview_bucket_name: preview_\*/)
  })

  test("LEGACY values and other-env names fail in upper case and without dashes", () => {
    for (const v of [
      "BRAIN-API",
      "The-Brain-Bodies",
      "597CC1A7-BCA6-4687-8B1A-F9BB1082B37D",
      "597cc1a7bca646878b1af9bb1082b37d",
      "3D8B770BD7424FCA8F692667A756F416",
    ]) {
      const cfg = prod()
      rec(cfg, "vars").X = v
      fails(cfg, "prod", /LEGACY value/)
    }
    const other = prod()
    rec(other, "vars").X = IDS.spike.d1.replaceAll("-", "")
    fails(other, "prod", /belongs to another environment/)
  })

  test("binding and class names are identifiers, compared exactly", () => {
    const cfg = prod()
    expect(list(cfg, "workflows").map((w) => w.binding)).toContain("DREAM")
    expect(check(cfg, "prod")).toEqual([])
    const legacy = prod()
    const w = list(legacy, "workflows")[4]
    if (w) w.binding = "dream"
    fails(legacy, "prod", /workflows\[4\]\.binding: LEGACY value "dream"/)
  })
})

describe("recorded ids file", () => {
  test("the committed ids.json parses", () => {
    expect(() => parseIds(readFileSync(IDS_FILE, "utf8"))).not.toThrow()
  })

  test("parseIds refuses malformed or upper-case ids", () => {
    const ids = (d1: string, kv: string): string =>
      JSON.stringify({ spike: { d1, kv }, prod: { d1: "", kv: "" } })
    expect(parseIds(ids(IDS.spike.d1, IDS.spike.kv)).spike).toEqual(IDS.spike)
    expect(() => parseIds(ids("ABCDEF01-1111-4111-8111-111111111111", ""))).toThrow(/spike\.d1/)
    expect(() => parseIds(ids("", "xyz"))).toThrow(/spike\.kv/)
    expect(() => parseIds(JSON.stringify({ spike: { d1: "", kv: "" } }))).toThrow(/prod\.d1/)
  })

  test("normName lower-cases and drops dashes from hex ids only", () => {
    expect(normName("597CC1A7-BCA6-4687-8B1A-F9BB1082B37D")).toBe(
      "597cc1a7bca646878b1af9bb1082b37d",
    )
    expect(normName("Brain-API")).toBe("brain-api")
    expect(normName("brain-v2-spike")).toBe("brain-v2-spike")
  })
})

describe("API_URL and DASHBOARD_URL", () => {
  test("must be the env's own origin, with /api for the API", () => {
    const cfg = configFor(SETS.prod)
    expect(check(cfg, "prod")).toEqual([])
    const vars = cfg.vars as Record<string, unknown>
    vars.API_URL = "https://brain.hei.dev"
    expect(check(cfg, "prod").join("\n")).toContain("vars.API_URL")
    vars.API_URL = "https://brain.hei.dev/api"
    vars.DASHBOARD_URL = "https://brain.hei.dev/api"
    expect(check(cfg, "prod").join("\n")).toContain("vars.DASHBOARD_URL")
  })
})

describe("triggers", () => {
  test("must be present so a deploy replaces the schedule", () => {
    const cfg = configFor(SETS.prod)
    delete cfg.triggers
    expect(check(cfg, "prod").join("\n")).toContain("triggers: must be present")
  })
})
