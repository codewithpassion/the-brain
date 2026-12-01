import { describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import type { GuardSets } from "./guard"
import { ACCOUNT_ID, LEGACY_REFUSED, namesOf, parseIds } from "./resources"
import {
  ARTIFACT,
  attachBodies,
  BRAIN_CONFIG,
  checkArgv,
  checkRequest,
  assertCleanEnv,
  type Deps,
  EMPTY_ENV_FILE,
  IDS_REL,
  isSingleSelect,
  otherNames,
  parseArgs,
  parseCreatedId,
  policiesFor,
  RefusedError,
  type RequestPolicy,
  routeMatchesHost,
  runOp,
  UsageError,
  validateManifest,
  WRANGLER,
} from "./run"
import { artifactFor, type Config, configFor, SETS } from "./test-fixtures"
import { CHECK_NAMES, type HttpMethod, type SpawnRequest, type SpawnResult } from "./types"

const TOKEN = "tok-SECRET-1"
const ACCT = `/accounts/${ACCOUNT_ID}`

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
const stripEnvFile = (req: SpawnRequest, root: string): SpawnRequest => {
  const flag = `--env-file=${join(root, EMPTY_ENV_FILE)}`
  if (req.cmd.at(-1) !== flag) throw new Error(`wrangler spawned without ${flag}: ${req.cmd.join(" ")}`)
  return { ...req, cmd: req.cmd.slice(0, -1) }
}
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
    spawn: async (raw) => {
      // Every wrangler child must carry the empty env file; tests then look at the rest of argv.
      const req = isWranglerBin(raw.cmd[0]) ? stripEnvFile(raw, root) : raw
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
    baseEnv: { PATH: "/usr/bin", HOME: "/home/x", SECRET_THING: "s" },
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

const d1ExecuteArgs = ["d1", "execute", "DB", "--remote", "--config", BRAIN_CONFIG, "--file"]

const refused = (fn: () => void, pattern?: RegExp): void => {
  expect(fn).toThrow(RefusedError)
  if (pattern) expect(fn).toThrow(pattern)
}

/** A fake D1 /query endpoint: one table t(id, v) with one row. Undefined for other URLs. */
const fakeD1 = (url: string, body: unknown): Response | undefined => {
  if (!url.endsWith("/query")) return undefined
  const { sql, params } = JSON.parse(String(body)) as { sql: string; params?: unknown[] }
  let results: unknown[] = []
  if (sql.includes("sqlite_master"))
    results = [
      {
        type: "table",
        name: "t",
        tbl_name: "t",
        sql: "CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)",
      },
    ]
  else if (sql.startsWith("SELECT COUNT(*)")) results = [{ n: 1 }]
  else if (sql.includes("__rid"))
    results = Number(params?.[0]) < 1 ? [{ __rid: 1, id: 1, v: "x" }] : []
  return json({ success: true, result: [{ results }] })
}

/** A fake R2 bucket with one object `a/b.md` = "abc". */
const fakeR2 = (method: string, url: string): Response | undefined => {
  if (method !== "GET") return undefined
  if (url.includes("/objects?"))
    return json({
      result: [{ key: "a/b.md", size: 3, etag: "e", last_modified: "" }],
      result_info: { is_truncated: false },
    })
  if (url.endsWith("/objects/a/b.md")) return new Response("abc")
  return undefined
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
  const spikeOther = otherNames("spike", SETS)
  const P = policiesFor(SETS.prod)
  const S = policiesFor(SETS.spike)
  const LEGACY_DB = `${ACCT}/d1/database/597cc1a7-bca6-4687-8b1a-f9bb1082b37d/query`
  const select = (sql: string): string => JSON.stringify({ sql })
  const writeClients = (p: ReturnType<typeof policiesFor>): RequestPolicy[] => [
    p.r2Upload,
    p.vectorsWrite,
    p.auditCursors,
    p.attachDomain,
    p.d1ParamInsert,
    p.deleteSpike,
  ]

  test("every LEGACY value is refused in a URL path or query outside legacy read ops", () => {
    for (const v of LEGACY_REFUSED)
      for (const pol of [P.read, P.r2Upload, P.check("postload-d1")]) {
        refused(
          () => checkRequest("GET", `${ACCT}/workers/services/${v}`, undefined, pol, other),
          /LEGACY/,
        )
        refused(
          () => checkRequest("GET", `${ACCT}/queues?name=${v}`, undefined, pol, other),
          /LEGACY/,
        )
      }
  })

  test("upper-case and dashless LEGACY ids and names are refused", () => {
    for (const v of LEGACY_REFUSED)
      for (const variant of [v.toUpperCase(), v.replaceAll("-", "").toUpperCase()]) {
        if (variant !== v.toUpperCase() && !/^[0-9a-f-]{32,36}$/.test(v)) continue
        refused(() =>
          checkRequest("GET", `${ACCT}/x/${encodeURIComponent(variant)}`, undefined, P.read, other),
        )
      }
    refused(
      () =>
        checkRequest(
          "POST",
          `${ACCT}/d1/database/597CC1A7-BCA6-4687-8B1A-F9BB1082B37D/query`,
          select("DROP TABLE documents"),
          P.d1ParamInsert,
          other,
        ),
      /LEGACY/,
    )
    refused(
      () =>
        checkRequest(
          "POST",
          `${ACCT}/d1/database/597cc1a7bca646878b1af9bb1082b37d/query`,
          JSON.stringify({ sql: "INSERT INTO x VALUES (?)", params: [1] }),
          P.d1ParamInsert,
          other,
        ),
      /LEGACY/,
    )
    refused(
      () =>
        checkRequest(
          "PUT",
          `${ACCT}/storage/kv/namespaces/3D8B770BD7424FCA8F692667A756F416/values/k`,
          "v",
          P.auditCursors,
          other,
        ),
      /LEGACY/,
    )
  })

  test("every SPIKE name is refused under prod and every NEW name under spike, in any case", () => {
    for (const n of namesOf(SETS.spike))
      for (const v of [n, n.toUpperCase()])
        refused(() =>
          checkRequest("GET", `${ACCT}/x/${encodeURIComponent(v)}`, undefined, P.snapshot, other),
        )
    for (const n of namesOf(SETS.prod))
      refused(() =>
        checkRequest(
          "GET",
          `${ACCT}/x/${encodeURIComponent(n)}`,
          undefined,
          S.snapshot,
          spikeOther,
        ),
      )
  })

  test("a legacy read op refuses a non-GET request", () => {
    for (const pol of [P.snapshot, P.exportLegacy, P.vectorsRead, P.check("precopy-assert")])
      for (const m of ["PUT", "POST", "DELETE"] as const)
        refused(() =>
          checkRequest(m, `${ACCT}/r2/buckets/the-brain-bodies/objects/a`, "x", pol, other),
        )
    checkRequest(
      "GET",
      `${ACCT}/r2/buckets/the-brain-bodies/objects/a`,
      undefined,
      P.exportLegacy,
      other,
    )
  })

  test("a legacy read op refuses a non-SELECT statement", () => {
    for (const pol of [P.snapshot, P.exportLegacy, P.check("precopy-assert")]) {
      for (const sql of [
        "DELETE FROM documents",
        "INSERT INTO x VALUES (1)",
        "PRAGMA foreign_keys = off",
        "SELECT 1; DROP TABLE documents",
        "  select 1 ;  delete from x",
        "SELECT * FROM d1_migrations;",
        "/* x */ DELETE FROM documents",
        "SELECT 'unterminated",
      ])
        refused(() => checkRequest("POST", LEGACY_DB, select(sql), pol, other))
      refused(() => checkRequest("POST", LEGACY_DB, "not json", pol, other))
      refused(() =>
        checkRequest("POST", LEGACY_DB.replace(/query$/, "raw"), select("SELECT 1"), pol, other),
      )
      checkRequest("POST", LEGACY_DB, select("SELECT * FROM d1_migrations"), pol, other)
    }
  })

  test("D1 /query bodies: exact keys, scalar params, and the re-serialised body is sent", () => {
    const pol = P.snapshot
    for (const body of [
      JSON.stringify({ sql: "SELECT 1", batch: [{ sql: "DROP TABLE documents" }] }),
      JSON.stringify({ sql: "SELECT 1", params: [], extra: 1 }),
      JSON.stringify({ sql: "SELECT 1", params: [{ x: 1 }] }),
      JSON.stringify({ sql: "SELECT 1", params: "1" }),
      JSON.stringify([{ sql: "SELECT 1" }]),
      JSON.stringify({ batch: [{ sql: "SELECT 1" }] }),
    ])
      refused(() => checkRequest("POST", LEGACY_DB, body, pol, other))
    const dup = checkRequest(
      "POST",
      LEGACY_DB,
      '{"sql":"DELETE FROM documents","sql":"SELECT 1"}',
      pol,
      other,
    )
    expect(dup.body).toBe('{"sql":"SELECT 1"}')
    const quoted = checkRequest(
      "POST",
      LEGACY_DB,
      JSON.stringify({
        sql: 'SELECT ";" AS "a;b", \';\' FROM [x;y] -- ;\n',
        params: [1, "a", null],
      }),
      pol,
      other,
    )
    expect(quoted.body).toBe(
      JSON.stringify({
        sql: 'SELECT ";" AS "a;b", \';\' FROM [x;y] -- ;\n',
        params: [1, "a", null],
      }),
    )
  })

  test("a legacy read op refuses any Vectorize call other than get_by_ids", () => {
    const idx = `${ACCT}/vectorize/v2/indexes/brain-chunks`
    for (const pol of [P.vectorsRead, P.check("precopy-assert")]) {
      for (const op of ["upsert", "insert", "query", "delete_by_ids"])
        refused(() => checkRequest("POST", `${idx}/${op}`, "{}", pol, other))
      refused(() => checkRequest("DELETE", idx, undefined, pol, other))
      checkRequest("POST", `${idx}/get_by_ids`, JSON.stringify({ ids: ["a"] }), pol, other)
    }
  })

  test("the vectors-copy legacy client reads only the old indexes", () => {
    checkRequest(
      "GET",
      `${ACCT}/vectorize/v2/indexes/brain-entities/info`,
      undefined,
      P.vectorsRead,
      other,
    )
    refused(() => checkRequest("POST", LEGACY_DB, select("SELECT 1"), P.vectorsRead, other))
    refused(() =>
      checkRequest(
        "GET",
        `${ACCT}/r2/buckets/the-brain-bodies/objects/a`,
        undefined,
        P.vectorsRead,
        other,
      ),
    )
    refused(() =>
      checkRequest(
        "POST",
        `${ACCT}/vectorize/v2/indexes/brain-chunks-staging/get_by_ids`,
        JSON.stringify({ ids: ["a"] }),
        P.vectorsRead,
        other,
      ),
    )
  })

  test("write clients refuse every call off their allowlist", () => {
    const qid = "0123456789abcdef0123456789abcdef"
    const bad: [HttpMethod, string, string | undefined][] = [
      ["PUT", `${ACCT}/ai-gateway/gateways/default`, "{}"],
      ["POST", `${ACCT}/ai-gateway/gateways`, JSON.stringify({ id: "x" })],
      ["POST", `${ACCT}/queues/${qid}/messages`, "{}"],
      ["PUT", `${ACCT}/queues/${qid}`, "{}"],
      ["POST", `${ACCT}/queues`, JSON.stringify({ queue_name: "x" })],
      [
        "PUT",
        `${ACCT}/workers/domains`,
        JSON.stringify({ hostname: "hei.dev", service: "brain-v2", zone_name: "hei.dev" }),
      ],
      ["POST", `${ACCT}/queues/${qid}/consumers`, JSON.stringify({ script_name: "brain-api" })],
      ["PUT", `${ACCT}/workers/scripts/brain-v2`, "multipart"],
      [
        "PUT",
        `${ACCT}/workers/scripts/brain-v2/secrets`,
        JSON.stringify({ name: "X", text: "y", type: "secret_text" }),
      ],
      ["PATCH" as HttpMethod, `${ACCT}/workers/scripts/brain-v2/settings`, "{}"],
      ["POST", "/zones/abc/workers/routes", "{}"],
      ["POST", `${ACCT}/d1/database/${SETS.prod.ids.d1}/query`, select("DROP TABLE documents")],
      ["DELETE", `${ACCT}/r2/buckets/brain-v2-bodies/objects/a`, undefined],
      ["PUT", `${ACCT}/r2/buckets/brain-v2-bodies`, "{}"],
      ["DELETE", `${ACCT}/vectorize/v2/indexes/brain-v2-chunks`, undefined],
    ]
    for (const pol of writeClients(P))
      for (const [m, path, body] of bad) refused(() => checkRequest(m, path, body, pol, other))
  })

  test("each write client allows its own op's calls and nothing for the other env", () => {
    checkRequest(
      "PUT",
      `${ACCT}/r2/buckets/brain-v2-bodies/objects/t/a.md`,
      "brain-api",
      P.r2Upload,
      other,
    )
    refused(() =>
      checkRequest(
        "PUT",
        `${ACCT}/r2/buckets/brain-v2-bodies/objects/a?x=1`,
        "x",
        P.r2Upload,
        other,
      ),
    )
    refused(() =>
      checkRequest(
        "PUT",
        `${ACCT}/r2/buckets/brain-v2-spike-bodies/objects/a`,
        "x",
        P.r2Upload,
        other,
      ),
    )
    checkRequest(
      "POST",
      `${ACCT}/vectorize/v2/indexes/brain-v2-chunks/upsert`,
      '{"id":"a","values":[0],"metadata":{"text":"the-brain"}}\n',
      P.vectorsWrite,
      other,
    )
    checkRequest(
      "PUT",
      `${ACCT}/storage/kv/namespaces/${SETS.prod.ids.kv}/values/${encodeURIComponent("audit-export-cursor:t1")}`,
      "1:a",
      P.auditCursors,
      other,
    )
    refused(() =>
      checkRequest(
        "PUT",
        `${ACCT}/storage/kv/namespaces/${SETS.prod.ids.kv}/bulk`,
        "[]",
        P.auditCursors,
        other,
      ),
    )
    const insert = JSON.stringify({ sql: "INSERT INTO t (a) VALUES (?)", params: ["the-brain"] })
    checkRequest(
      "POST",
      `${ACCT}/d1/database/${SETS.prod.ids.d1}/query`,
      insert,
      P.d1ParamInsert,
      other,
    )
    refused(() =>
      checkRequest(
        "POST",
        `${ACCT}/d1/database/${SETS.prod.ids.d1}/query`,
        JSON.stringify({ sql: "INSERT INTO t VALUES (1); DELETE FROM t", params: [] }),
        P.d1ParamInsert,
        other,
      ),
    )
    refused(() =>
      checkRequest(
        "POST",
        `${ACCT}/d1/database/${SETS.spike.ids.d1}/query`,
        insert,
        P.d1ParamInsert,
        other,
      ),
    )
  })

  test("attach-domain allows only its exact two calls, and only under prod", () => {
    const script = `${ACCT}/workers/scripts/brain-v2/domains`
    const { changeset, records } = attachBodies()
    checkRequest("POST", `${script}/changeset?replace_state=true`, changeset, P.attachDomain, other)
    checkRequest("PUT", `${script}/records`, records, P.attachDomain, other)
    refused(() => checkRequest("POST", `${script}/changeset`, changeset, P.attachDomain, other))
    refused(() =>
      checkRequest(
        "PUT",
        `${script}/records`,
        records.replace('"override_existing_origin":false', '"override_existing_origin":true'),
        P.attachDomain,
        other,
      ),
    )
    refused(() =>
      checkRequest(
        "PUT",
        `${ACCT}/workers/scripts/brain-v2-spike/domains/records`,
        records,
        S.attachDomain,
        spikeOther,
      ),
    )
    expect(S.attachDomain.rules).toEqual([])
  })

  test("JSON bodies are scanned for LEGACY and other-env names", () => {
    const byIds = `${ACCT}/vectorize/v2/indexes/brain-v2-chunks/get_by_ids`
    checkRequest("POST", byIds, JSON.stringify({ ids: ["a"] }), P.vectorsWrite, other)
    refused(() =>
      checkRequest("POST", byIds, JSON.stringify({ ids: ["BRAIN-API"] }), P.vectorsWrite, other),
    )
    refused(() =>
      checkRequest("POST", byIds, JSON.stringify({ "brain-v2-spike": 1 }), P.vectorsWrite, other),
    )
  })

  test("a segment hiding / or \\ behind percent-encoding is refused", () => {
    for (const path of [
      `${ACCT}/r2/buckets/the-brain-bodies%2Fobjects/x`,
      `${ACCT}/r2/buckets/brain-v2-bodies%2fobjects/x`,
      `${ACCT}/r2/buckets/brain-v2-bodies/objects/a%5Cb`,
      `${ACCT}/r2/buckets/brain-v2-bodies/objects/%E0%A4%A`,
      `${ACCT}/r2/buckets/brain-v2-bodies/objects/a b`,
    ])
      refused(() => checkRequest("PUT", path, "x", P.r2Upload, other), /malformed/)
  })

  test("wrong account, zone writes and odd paths are refused", () => {
    refused(
      () =>
        checkRequest(
          "GET",
          "/accounts/ffffffffffffffffffffffffffffffff/workers/scripts",
          undefined,
          P.read,
          other,
        ),
      /account/,
    )
    refused(
      () => checkRequest("POST", "/zones/abc/workers/routes", "{}", P.r2Upload, other),
      /zones/,
    )
    refused(() => checkRequest("GET", "/user/tokens", undefined, P.read, other))
    refused(() => checkRequest("GET", `${ACCT}/../other`, undefined, P.read, other))
  })

  test("DELETE only on the delete-spike bucket's objects", () => {
    const obj = `${ACCT}/r2/buckets/brain-v2-spike-bodies/objects/a/b.md`
    refused(() => checkRequest("DELETE", obj, undefined, S.r2Upload, spikeOther))
    checkRequest("DELETE", obj, undefined, S.deleteSpike, spikeOther)
    refused(() =>
      checkRequest(
        "DELETE",
        `${ACCT}/r2/buckets/brain-v2-spike-bodies`,
        undefined,
        S.deleteSpike,
        spikeOther,
      ),
    )
    refused(() =>
      checkRequest(
        "DELETE",
        `${ACCT}/r2/buckets/the-brain-bodies/objects/a`,
        undefined,
        S.deleteSpike,
        spikeOther,
      ),
    )
  })

  test("object and KV key segments are data; the bucket and namespace stay checked", () => {
    const own = `${ACCT}/r2/buckets/brain-v2-spike-bodies/objects`
    for (const key of ["the-brain/x.md", "Dream/notes.md", "t/brain-v2/a.md"]) {
      checkRequest("PUT", `${own}/${key}`, "x", S.r2Upload, spikeOther)
      checkRequest("DELETE", `${own}/${key}`, undefined, S.deleteSpike, spikeOther)
    }
    checkRequest(
      "PUT",
      `${ACCT}/storage/kv/namespaces/${SETS.prod.ids.kv}/values/brain-api`,
      "1",
      P.auditCursors,
      other,
    )
    refused(
      () =>
        checkRequest(
          "PUT",
          `${ACCT}/r2/buckets/the-brain-bodies/objects/a`,
          "x",
          S.r2Upload,
          spikeOther,
        ),
      /LEGACY/,
    )
    refused(
      () =>
        checkRequest(
          "PUT",
          `${ACCT}/r2/buckets/brain-v2-bodies/objects/a`,
          "x",
          S.r2Upload,
          spikeOther,
        ),
      /other environment/,
    )
  })

  test("object keys with dots pass; dot segments are refused", () => {
    const obj = `${ACCT}/r2/buckets/brain-v2-spike-bodies/objects`
    checkRequest("PUT", `${obj}/notes/Wait...%20what.md`, "x", S.r2Upload, spikeOther)
    checkRequest("PUT", `${obj}/a//b.md`, "x", S.r2Upload, spikeOther)
    refused(() => checkRequest("PUT", `${obj}/a/../b`, "x", S.r2Upload, spikeOther), /malformed/)
    refused(
      () => checkRequest("GET", `${ACCT}/x/%2E%2e/y`, undefined, S.read, spikeOther),
      /malformed/,
    )
  })

  test("check clients: own SELECTs; LEGACY only for precopy-assert", () => {
    const own = `${ACCT}/d1/database/${SETS.prod.ids.d1}/query`
    for (const name of CHECK_NAMES) {
      checkRequest("POST", own, select("SELECT COUNT(*) FROM documents"), P.check(name), other)
      refused(() =>
        checkRequest("POST", own, select("DELETE FROM documents"), P.check(name), other),
      )
    }
    refused(() =>
      checkRequest("POST", LEGACY_DB, select("SELECT 1"), P.check("postload-d1"), other),
    )
    checkRequest("POST", LEGACY_DB, select("SELECT 1"), P.check("precopy-assert"), other)
  })

  test("rules naming an unrecorded id are dropped", () => {
    const empty = policiesFor({ ...SETS.prod, ids: { d1: "", kv: "" } })
    expect(empty.readback.rules).toEqual([])
    expect(empty.d1ParamInsert.rules).toEqual([])
    expect(empty.auditCursors.rules).toHaveLength(1)
  })

  test("isSingleSelect", () => {
    expect(isSingleSelect("SELECT 1")).toBe(true)
    expect(isSingleSelect("select\n*\nfrom x")).toBe(true)
    expect(isSingleSelect("select * from x;")).toBe(false)
    expect(isSingleSelect("WITH x AS (SELECT 1) DELETE FROM y")).toBe(false)
    expect(isSingleSelect("SELECT 1;SELECT 2")).toBe(false)
    expect(isSingleSelect("SELECT 1 -- trailing ; comment")).toBe(true)
    expect(isSingleSelect('SELECT "a"";" FROM x')).toBe(true)
    expect(isSingleSelect("SELECT 1 /* unterminated")).toBe(false)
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
    expect(deploy?.env.SECRET_THING).toBeUndefined()
    expect(deploy?.env.HOME).toBe("/home/x")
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

  test("refuses a LEGACY or prod KV id, in any spelling", async () => {
    for (const kv of [
      "3d8b770bd7424fca8f692667a756f416",
      "3D8B770BD7424FCA8F692667A756F416",
      "fc04b1fd751b491bb7578a0d645e318f",
      SETS.prod.ids.kv,
      SETS.prod.ids.kv.toUpperCase(),
    ]) {
      const sets: GuardSets = {
        prod: SETS.prod,
        spike: { ...SETS.spike, ids: { ...SETS.spike.ids, kv } },
      }
      const h = harness({ sets })
      expect(await runOp(["delete-spike", "--env", "spike"], h.deps)).toBe(1)
      expect(h.spawns).toEqual([])
      expect(h.sent).toEqual([])
      expect(h.ledger()[0]).toMatchObject({ op: "delete-spike", result: "refused" })
    }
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
    expect(wrangler.slice(0, 5)).toEqual([
      ...SETS.spike.queues.map((q) => `queues consumer remove ${q} brain-v2-spike`),
      "delete --name brain-v2-spike --force",
    ])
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

  test("export-legacy runs both backups in-process on a policed legacy-read client", async () => {
    const h = harness({ fetch: (m, url, body) => fakeD1(url, body) ?? fakeR2(m, url) })
    const dir = join(h.root, "export")
    expect(await runOp(["export-legacy", dir, "--env", "prod"], h.deps)).toBe(0)
    expect(h.spawns.filter((s) => !isWrangler(s, "auth"))).toEqual([])
    for (const s of h.sent) {
      const ok =
        (s.method === "POST" &&
          s.url.endsWith("/d1/database/597cc1a7-bca6-4687-8b1a-f9bb1082b37d/query")) ||
        (s.method === "GET" && s.url.includes("/r2/buckets/the-brain-bodies/objects"))
      expect(ok).toBe(true)
    }
    expect(readFileSync(join(dir, "r2", "objects", "a", "b.md"), "utf8")).toBe("abc")
    expect(existsSync(join(dir, "d1-the-brain.sqlite"))).toBe(true)
    expect(h.ledgerText()).not.toContain(TOKEN)
    expect(h.logs.join("\n")).not.toContain(TOKEN)
  })

  test("the export-legacy client refuses non-SELECT statements and other buckets", () => {
    const pol = policiesFor(SETS.prod).exportLegacy
    const other = otherNames("prod", SETS)
    const q = `${ACCT}/d1/database/597cc1a7-bca6-4687-8b1a-f9bb1082b37d/query`
    refused(() =>
      checkRequest("POST", q, JSON.stringify({ sql: "DELETE FROM t", params: [] }), pol, other),
    )
    refused(() =>
      checkRequest(
        "POST",
        `${ACCT}/d1/database/bea1a27f-8815-45ab-9c00-5e1ada124be3/query`,
        JSON.stringify({ sql: "SELECT 1" }),
        pol,
        other,
      ),
    )
    refused(() =>
      checkRequest(
        "GET",
        `${ACCT}/r2/buckets/the-brain-bodies-staging/objects`,
        undefined,
        pol,
        other,
      ),
    )
    refused(() => checkRequest("GET", `${ACCT}/workers/scripts/brain-api`, undefined, pol, other))
  })

  test("export-legacy fails on a non-empty directory", async () => {
    const h = harness()
    writeFileSync(join(h.root, "x"), "")
    expect(await runOp(["export-legacy", h.root, "--env", "prod"], h.deps)).toBe(1)
    expect(h.sent).toEqual([])
  })

  test("readback refuses an existing output and SELECTs only from the env's own D1", async () => {
    const h = harness({ fetch: (_m, url, body) => fakeD1(url, body) })
    expect(await runOp(["readback", h.root, "--env", "prod"], h.deps)).toBe(1)
    expect(await runOp(["readback", join(h.root, "rb.sqlite"), "--env", "prod"], h.deps)).toBe(0)
    expect(h.sent.length).toBeGreaterThan(0)
    for (const s of h.sent) {
      expect(s.method).toBe("POST")
      expect(s.url).toBe(
        `https://api.cloudflare.com/client/v4${ACCT}/d1/database/${SETS.prod.ids.d1}/query`,
      )
    }
    expect(h.spawns.filter((s) => !isWrangler(s, "auth"))).toEqual([])
  })
})

describe("recorded ids", () => {
  const unrecorded: GuardSets = {
    prod: { ...SETS.prod, ids: { d1: "", kv: "" } },
    spike: { ...SETS.spike, ids: { d1: SETS.spike.ids.d1, kv: "" } },
  }

  test("every op except preflight, create, snapshot and export-legacy refuses until ids are recorded", async () => {
    for (const env of ["prod", "spike"] as const)
      for (const argv of [
        ["migrate"],
        ["deploy"],
        ["secret", "X"],
        ["attach-domain"],
        ["d1-load-manifest", "/d"],
        ["d1-run", "/d/x.sql"],
        ["d1-param-insert", "/d/x.ndjson"],
        ["readback", "/d/rb.sqlite"],
        ["r2-upload", "/d"],
        ["vectors-copy", "/d"],
        ["audit-cursors", "/d"],
        ["check", "postload-d1", "/d"],
        ["delete-spike"],
      ]) {
        const h = harness({ sets: unrecorded })
        expect(await runOp([...argv, "--env", env], h.deps)).toBe(1)
        expect(h.spawns).toEqual([])
        expect(h.sent).toEqual([])
        expect(h.ledger()[0]).toMatchObject({ result: "refused" })
        expect(String(h.ledger()[0]?.detail)).toContain("not recorded")
      }
  })

  test("preflight runs before the ids are recorded", async () => {
    const h = harness({
      sets: unrecorded,
      fetch: (_m, url) => (url.includes("per_page") ? json({ result: [] }) : json({}, 404)),
    })
    expect(await runOp(["preflight", "--env", "spike"], h.deps)).toBe(0)
  })

  test("create records the printed D1 and KV ids in scripts/v2/ids.json", async () => {
    const d1Id = "33333333-3333-4333-8333-333333333333"
    const kvId = "44444444444444444444444444444444"
    const h = harness({
      sets: { prod: SETS.prod, spike: { ...SETS.spike, ids: { d1: "", kv: "" } } },
      spawn: (req) => {
        if (isWrangler(req, "d1", "create"))
          return ok(
            `Created.\n{\n  "d1_databases": [\n    {\n      "binding": "brain_v2_spike",\n      "database_name": "brain-v2-spike",\n      "database_id": "${d1Id.toUpperCase()}"\n    }\n  ]\n}\n`,
          )
        if (isWrangler(req, "kv", "namespace", "create"))
          return ok(
            `{\n  "kv_namespaces": [\n    {\n      "binding": "brain_v2_spike_oauth",\n      "id": "${kvId}"\n    }\n  ]\n}\n`,
          )
        return isWranglerBin(req.cmd[0]) ? ok() : undefined
      },
    })
    expect(await runOp(["create", "--env", "spike"], h.deps)).toBe(0)
    const ids = parseIds(readFileSync(join(h.root, IDS_REL), "utf8"))
    expect(ids).toEqual({ spike: { d1: d1Id, kv: kvId }, prod: { d1: "", kv: "" } })
    expect(h.spawns.find((s) => isWrangler(s, "d1", "create"))?.capture).toBe(true)
  })

  test("create refuses when the env's ids are already recorded, and fails without a printed id", async () => {
    const h = harness()
    expect(await runOp(["create", "--env", "spike"], h.deps)).toBe(1)
    expect(h.spawns).toEqual([])

    const silent = harness({
      sets: { prod: SETS.prod, spike: { ...SETS.spike, ids: { d1: "", kv: "" } } },
      spawn: (req) => (isWranglerBin(req.cmd[0]) ? ok("done") : undefined),
    })
    expect(await runOp(["create", "--env", "spike"], silent.deps)).toBe(1)
    expect(silent.spawns).toHaveLength(1)
    expect(existsSync(join(silent.root, IDS_REL))).toBe(false)
  })

  test("parseCreatedId ignores account_id and reads TOML output", () => {
    expect(parseCreatedId("kv", `account_id = "${ACCOUNT_ID}"\n`)).toBeUndefined()
    expect(parseCreatedId("kv", `[[kv_namespaces]]\nid = "${"a".repeat(32)}"\n`)).toBe(
      "a".repeat(32),
    )
    expect(parseCreatedId("d1", `database_id = "${SETS.prod.ids.d1}"`)).toBe(SETS.prod.ids.d1)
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
    writeFileSync(join(dir, `loaded.${SETS.spike.ids.d1}.log`), "001-a.sql\n")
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
    expect(readFileSync(join(dir, `loaded.${SETS.spike.ids.d1}.log`), "utf8")).toBe("001-a.sql\n002-b.sql\n003-c.sql\n")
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
    expect(readFileSync(join(dir, `loaded.${SETS.spike.ids.d1}.log`), "utf8")).toBe("001-a.sql\n")
  })
})

describe("D1 load ops refuse when the guard fails", () => {
  const sqlDir = (root: string): string => {
    const dir = join(root, "sql")
    mkdirSync(dir)
    writeFileSync(join(dir, "manifest.txt"), "001-a.sql\n")
    writeFileSync(join(dir, "001-a.sql"), "INSERT INTO t VALUES (1);\n")
    writeFileSync(
      join(dir, "x.ndjson"),
      `${JSON.stringify({ sql: "INSERT INTO t VALUES (?)", params: [1] })}\n`,
    )
    return dir
  }

  test("d1-load-manifest, d1-run and d1-param-insert never run on a config for the other env", async () => {
    for (const [op, file] of [
      ["d1-load-manifest", ""],
      ["d1-run", "001-a.sql"],
      ["d1-param-insert", "x.ndjson"],
    ] as const) {
      const h = harness()
      h.write(BRAIN_CONFIG, configFor(SETS.prod))
      const dir = sqlDir(h.root)
      expect(await runOp([op, join(dir, file), "--env", "spike"], h.deps)).toBe(1)
      expect(h.spawns).toEqual([])
      expect(h.sent).toEqual([])
      expect(h.ledger()[0]).toMatchObject({ op, result: "refused" })
    }
  })

  test("d1-load-manifest, d1-run and d1-param-insert never run without a config", async () => {
    for (const [op, file] of [
      ["d1-load-manifest", ""],
      ["d1-run", "001-a.sql"],
      ["d1-param-insert", "x.ndjson"],
    ] as const) {
      const h = harness()
      const dir = sqlDir(h.root)
      expect(await runOp([op, join(dir, file), "--env", "spike"], h.deps)).toBe(1)
      expect(h.spawns).toEqual([])
      expect(h.sent).toEqual([])
    }
  })

  test("d1-run executes one existing .sql file against DB after the guard", async () => {
    const h = harness({ spawn: (req) => (isWrangler(req, "d1", "execute") ? ok() : undefined) })
    h.write(BRAIN_CONFIG, configFor(SETS.spike))
    const dir = sqlDir(h.root)
    expect(await runOp(["d1-run", join(dir, "001-a.sql"), "--env", "spike"], h.deps)).toBe(0)
    expect(h.spawns[0]?.cmd.slice(1)).toEqual([...d1ExecuteArgs, join(dir, "001-a.sql")])
    expect(await runOp(["d1-run", join(dir, "manifest.txt"), "--env", "spike"], h.deps)).toBe(2)
    expect(await runOp(["d1-run", join(dir, "nope.sql"), "--env", "spike"], h.deps)).toBe(2)
  })

  test("d1-param-insert posts each line to the env's own D1 and skips loaded lines", async () => {
    const h = harness({
      fetch: (_m, url) => (url.endsWith("/query") ? json({ success: true }) : undefined),
    })
    h.write(BRAIN_CONFIG, configFor(SETS.spike))
    const dir = sqlDir(h.root)
    const file = join(dir, "x.ndjson")
    writeFileSync(
      file,
      [
        JSON.stringify({ sql: "INSERT INTO t VALUES (?)", params: [1] }),
        "",
        '{"sql":"INSERT INTO t VALUES (?)","params":["brain-api"],"params":[2]}',
      ].join("\n"),
    )
    writeFileSync(`${file}.loaded.${SETS.spike.ids.d1}.log`, "1\n")
    expect(await runOp(["d1-param-insert", file, "--env", "spike"], h.deps)).toBe(0)
    expect(h.sent).toHaveLength(1)
    expect(h.sent[0]?.url).toBe(
      `https://api.cloudflare.com/client/v4${ACCT}/d1/database/${SETS.spike.ids.d1}/query`,
    )
    expect(h.sent[0]?.body).toBe('{"sql":"INSERT INTO t VALUES (?)","params":[2]}')
    expect(readFileSync(`${file}.loaded.${SETS.spike.ids.d1}.log`, "utf8")).toBe("1\n3\n")
  })

  test("d1-param-insert refuses a statement that is not one INSERT", async () => {
    const h = harness({ fetch: () => json({ success: true }) })
    h.write(BRAIN_CONFIG, configFor(SETS.spike))
    const file = join(h.root, "bad.ndjson")
    writeFileSync(file, `${JSON.stringify({ sql: "DELETE FROM t", params: [] })}\n`)
    expect(await runOp(["d1-param-insert", file, "--env", "spike"], h.deps)).toBe(1)
    expect(h.sent).toEqual([])
    expect(h.ledger()[0]).toMatchObject({ result: "refused" })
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

describe("child environment", () => {
  test("variables that redirect wrangler stop the runner", () => {
    for (const k of [
      "WRANGLER_CI_OVERRIDE_NAME",
      "CLOUDFLARE_API_TOKEN",
      "CLOUDFLARE_API_KEY",
      "CLOUDFLARE_API_BASE_URL",
      "CLOUDFLARE_ENV",
      "CLOUDFLARE_EMAIL",
      "CF_API_TOKEN",
    ]) {
      expect(() => assertCleanEnv({ PATH: "/usr/bin", [k]: "brain-api" })).toThrow(RefusedError)
    }
    expect(() => assertCleanEnv({ CLOUDFLARE_ACCOUNT_ID: "0f3f3900a5364a81d54172d4a384ac62" })).toThrow(
      RefusedError,
    )
    expect(() => assertCleanEnv({ PATH: "/usr/bin", CLOUDFLARE_ACCOUNT_ID: ACCOUNT_ID })).not.toThrow()
  })

  test("deploy refuses before building when WRANGLER_CI_OVERRIDE_NAME is set", async () => {
    const h = harness({ spawn: () => ok() })
    const deps = { ...h.deps, baseEnv: { PATH: "/usr/bin", WRANGLER_CI_OVERRIDE_NAME: "brain-api" } }
    expect(await runOp(["deploy", "--env", "prod"], deps)).toBe(1)
    expect(h.spawns).toHaveLength(0)
  })
})
