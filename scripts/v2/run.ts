// The only way to write to Cloudflare for the v2 move (docs/single-worker-hei-dev-plan.md, 0.2,
// rulings 11, 30, 31, 37, 38, 39).
// Usage: bun run scripts/v2/run.ts <op> --env spike|prod [args]
//
// Every op builds its own argv or URL from resources.ts; there is no passthrough. Before any
// spawn or request the runner refuses an argv element, URL path segment or query value that
// equals a LEGACY value or a name from the other env's set. Only the legacy read ops (snapshot,
// export-legacy, the read side of vectors-copy, check precopy-assert) may address LEGACY, and
// then only with GET, D1 /query carrying one SELECT, or Vectorize get_by_ids. migrate, deploy,
// secret and the D1 load ops run the guard first. Every op appends to the ledger.
// The runner does not manage credentials: wrangler uses the existing login and REST calls use
// the bearer printed by `wrangler auth token`. Never run `wrangler logout`.

import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import { basename, dirname, join, resolve } from "node:path"
import { spawn as spawnProcess } from "bun"
import { DEFAULT_SETS, type GuardSets, guardFile } from "./guard"
import { takeLegacySnapshot } from "./legacy-snapshot"
import { listPages } from "./paging"
import {
  ACCOUNT_ID,
  type EnvName,
  HOST,
  LEGACY,
  LEGACY_REFUSED,
  METADATA_INDEXES,
  namesOf,
  type ResourceSet,
  SPIKE,
  ZONE,
} from "./resources"
import {
  type AuditCursorsRun,
  type CfRest,
  CHECK_NAMES,
  type CheckName,
  type CheckRun,
  type HttpMethod,
  type Ledger,
  type Log,
  type OpOutcome,
  type R2UploadRun,
  type RestBody,
  type RestResult,
  type Spawner,
  type SpawnResult,
  type VectorsCopyRun,
  type Wrangler,
} from "./types"

export const OPS = {
  preflight: 0,
  snapshot: 1,
  create: 0,
  migrate: 0,
  deploy: 0,
  secret: 1,
  "attach-domain": 0,
  "d1-load-manifest": 1,
  "d1-run": 1,
  "export-legacy": 1,
  readback: 1,
  "r2-upload": 1,
  "vectors-copy": 1,
  "audit-cursors": 1,
  check: 2,
  "delete-spike": 0,
} as const
export type Op = keyof typeof OPS

export const WRANGLER = "apps/brain/node_modules/.bin/wrangler"
export const BRAIN_CONFIG = "apps/brain/wrangler.jsonc"
export const ARTIFACT = "apps/brain/dist/server/wrangler.json"
export const DEFAULT_LEDGER = join(homedir(), "backups", "the-brain", "v2-ledger.ndjson")
const API = "https://api.cloudflare.com/client/v4"
const ACCT = `/accounts/${ACCOUNT_ID}`

/** A request, argv or config the safety rules reject. Logged as `refused` in the ledger. */
export class RefusedError extends Error {}
export class UsageError extends Error {}

export interface Deps {
  readonly repoRoot: string
  readonly spawn: Spawner
  readonly fetch: (url: string, init: RequestInit) => Promise<Response>
  readonly ledgerPath: string
  readonly sets: GuardSets
  readonly log: Log
  readonly now: () => Date
  /** The runner's environment; children get a copy plus CI, metrics off and the account. */
  readonly baseEnv: Readonly<Record<string, string | undefined>>
  readonly exists: (path: string) => boolean
  readonly importModule: (path: string) => Promise<unknown>
}

export interface Parsed {
  readonly op: Op
  readonly env: EnvName
  readonly args: readonly string[]
}

const isOp = (s: string): s is Op => Object.hasOwn(OPS, s)

export const parseArgs = (argv: readonly string[]): Parsed => {
  const [op, ...rest] = argv
  if (!(op && isOp(op)))
    throw new UsageError(`unknown op "${op ?? ""}"; ops: ${Object.keys(OPS).join(", ")}`)
  let env: string | undefined
  const args: string[] = []
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i] ?? ""
    if (a === "--env") env = rest[++i]
    else if (a.startsWith("--env=")) env = a.slice("--env=".length)
    else if (a.startsWith("-")) throw new UsageError(`unknown flag ${a}`)
    else args.push(a)
  }
  if (env !== "spike" && env !== "prod") throw new UsageError("--env spike|prod is required")
  if (args.length !== OPS[op])
    throw new UsageError(`${op} takes ${OPS[op]} argument(s), got ${args.length}`)
  return { op, env, args }
}

/** Names the runner refuses under `env`: the other environment's whole set. */
export const otherNames = (env: EnvName, sets: GuardSets): ReadonlySet<string> =>
  new Set(namesOf(env === "prod" ? sets.spike : sets.prod))

/** Throws unless every argv element (and the value after any `=`) is clear of refused names. */
export const checkArgv = (
  argv: readonly string[],
  refusedOther: ReadonlySet<string>,
  legacyAllowed: boolean,
): void => {
  for (const a of argv) {
    const eq = a.indexOf("=")
    for (const v of eq >= 0 ? [a, a.slice(eq + 1)] : [a]) {
      if (refusedOther.has(v))
        throw new RefusedError(`argv "${v}" belongs to the other environment`)
      if (!legacyAllowed && LEGACY_REFUSED.has(v)) throw new RefusedError(`argv "${v}" is LEGACY`)
    }
  }
}

export interface RequestPolicy {
  /** Legacy read op: LEGACY may appear, in read shapes only. */
  readonly legacyRead: boolean
  /** Every request must be a read shape, whatever it addresses. */
  readonly readOnly: boolean
  /** delete-spike only: DELETE is allowed on objects of this bucket. */
  readonly deleteBucket?: string
}

/** One statement, starting with SELECT, with no `;` before an optional trailing one. */
export const isSingleSelect = (sql: string): boolean => {
  const s = sql.trim().replace(/;\s*$/, "")
  return /^select\s/i.test(s) && !s.includes(";")
}

const d1QueryIsSelect = (body: RestBody | undefined): boolean => {
  if (typeof body !== "string") return false
  try {
    const parsed: unknown = JSON.parse(body)
    return (
      typeof parsed === "object" &&
      parsed !== null &&
      "sql" in parsed &&
      typeof parsed.sql === "string" &&
      isSingleSelect(parsed.sql)
    )
  } catch {
    return false
  }
}

const isReadShape = (
  method: HttpMethod,
  seg: readonly string[],
  body: RestBody | undefined,
): boolean => {
  if (method === "GET") return true
  if (method !== "POST" || seg[0] !== "accounts") return false
  if (seg.length === 6 && seg[2] === "d1" && seg[3] === "database" && seg[5] === "query")
    return d1QueryIsSelect(body)
  return (
    seg.length === 7 &&
    seg[2] === "vectorize" &&
    seg[3] === "v2" &&
    seg[4] === "indexes" &&
    seg[6] === "get_by_ids"
  )
}

/** Throws RefusedError unless the request is allowed under `policy`. Sends nothing. */
export const checkRequest = (
  method: HttpMethod,
  path: string,
  body: RestBody | undefined,
  policy: RequestPolicy,
  refusedOther: ReadonlySet<string>,
): void => {
  const rawSegments = (path.split("?")[0] ?? "").split("/")
  const dotSegment = rawSegments.some((s) => {
    const d = s.toLowerCase().replaceAll("%2e", ".")
    return d === "." || d === ".."
  })
  if (!path.startsWith("/") || dotSegment) throw new RefusedError(`malformed path ${path}`)
  const url = new URL(API + path)
  const seg = url.pathname
    .slice("/client/v4/".length)
    .split("/")
    .map((s) => decodeURIComponent(s))
  const values = [...seg, ...url.searchParams.values()]
  if (seg[0] === "accounts") {
    if (seg[1] !== ACCOUNT_ID) throw new RefusedError(`account ${seg[1]} is not ${ACCOUNT_ID}`)
  } else if (seg[0] === "zones") {
    if (method !== "GET") throw new RefusedError(`${method} on /zones is not allowed`)
  } else throw new RefusedError(`path ${path} is outside /accounts/${ACCOUNT_ID} and /zones`)

  for (const v of values)
    if (refusedOther.has(v))
      throw new RefusedError(`"${v}" belongs to the other environment (${path})`)
  const legacy = values.filter((v) => LEGACY_REFUSED.has(v))
  if (legacy.length && !policy.legacyRead)
    throw new RefusedError(`LEGACY "${legacy.join(", ")}" in ${method} ${path}`)

  if (method === "DELETE") {
    const ok =
      policy.deleteBucket !== undefined &&
      !legacy.length &&
      seg.length > 6 &&
      seg[2] === "r2" &&
      seg[3] === "buckets" &&
      seg[4] === policy.deleteBucket &&
      seg[5] === "objects"
    if (!ok) throw new RefusedError(`DELETE ${path} is not allowed`)
    return
  }
  if ((policy.readOnly || legacy.length) && !isReadShape(method, seg, body))
    throw new RefusedError(
      `${method} ${path}: only GET, D1 /query with one SELECT and Vectorize get_by_ids are allowed here`,
    )
}

interface TokenSource {
  get(): Promise<string>
  invalidate(): void
  current(): string | undefined
}

const makeTokenSource = (wrangler: Wrangler): TokenSource => {
  let cached: string | undefined
  return {
    async get() {
      if (cached) return cached
      const r = await wrangler.run(["auth", "token", "--json"], { capture: true })
      if (r.code !== 0)
        throw new Error(
          "`wrangler auth token` failed; is the login valid? (never run wrangler logout)",
        )
      const json = r.stdout.slice(r.stdout.indexOf("{"), r.stdout.lastIndexOf("}") + 1)
      let token: unknown
      try {
        const parsed: unknown = JSON.parse(json)
        token =
          typeof parsed === "object" && parsed !== null && "token" in parsed
            ? parsed.token
            : undefined
      } catch {
        token = undefined
      }
      if (typeof token !== "string" || !token)
        throw new Error("`wrangler auth token --json` gave no token")
      cached = token
      return token
    },
    invalidate() {
      cached = undefined
    },
    current: () => cached,
  }
}

/** CfRest with a policy check on every call, plus DELETE for delete-spike's bucket emptying. */
class PolicedRest implements CfRest {
  constructor(
    private readonly deps: Deps,
    private readonly token: TokenSource,
    private readonly policy: RequestPolicy,
    private readonly refusedOther: ReadonlySet<string>,
  ) {}

  get(path: string): Promise<RestResult> {
    return this.send("GET", path, undefined, undefined)
  }
  post(path: string, body: RestBody, contentType = "application/json"): Promise<RestResult> {
    return this.send("POST", path, body, contentType)
  }
  put(path: string, body: RestBody, contentType?: string): Promise<RestResult> {
    return this.send("PUT", path, body, contentType)
  }
  del(path: string): Promise<RestResult> {
    return this.send("DELETE", path, undefined, undefined)
  }

  private async send(
    method: HttpMethod,
    path: string,
    body: RestBody | undefined,
    contentType: string | undefined,
  ): Promise<RestResult> {
    checkRequest(method, path, body, this.policy, this.refusedOther)
    for (let attempt = 0; ; attempt++) {
      const headers: Record<string, string> = { Authorization: `Bearer ${await this.token.get()}` }
      if (contentType) headers["Content-Type"] = contentType
      const init: RequestInit = { method, headers }
      if (body !== undefined) init.body = body
      const res = await this.deps.fetch(API + path, init)
      if (res.status === 401 && attempt === 0) {
        this.token.invalidate()
        continue
      }
      const text = await res.text()
      let parsed: unknown = text
      if ((res.headers.get("content-type") ?? "").includes("json"))
        try {
          parsed = JSON.parse(text)
        } catch {
          parsed = text
        }
      return { status: res.status, ok: res.ok, body: parsed }
    }
  }
}

interface SpawnOpts {
  readonly capture?: boolean
  readonly stdin?: "inherit"
  readonly legacyArgv?: boolean
  readonly extraEnv?: Readonly<Record<string, string>>
}

interface Ctx {
  readonly env: EnvName
  readonly set: ResourceSet
  readonly deps: Deps
  readonly refusedOther: ReadonlySet<string>
  readonly token: TokenSource
  readonly wrangler: { run(args: readonly string[], opts?: SpawnOpts): Promise<SpawnResult> }
  spawn(cmd: readonly string[], opts?: SpawnOpts): Promise<SpawnResult>
  rest(policy: RequestPolicy): PolicedRest
  /** Runs the guard on a repo-relative config; throws RefusedError on any failure. */
  guard(rel: string): void
  log: Log
}

const childEnv = (
  base: Deps["baseEnv"],
  extra: Readonly<Record<string, string>> | undefined,
): Record<string, string> => {
  const env: Record<string, string> = {}
  for (const [k, v] of Object.entries(base)) if (v !== undefined) env[k] = v
  // A named wrangler environment would bypass the guard's top-level checks.
  delete env.CLOUDFLARE_ENV
  env.CI = "1"
  env.WRANGLER_SEND_METRICS = "false"
  env.CLOUDFLARE_ACCOUNT_ID = ACCOUNT_ID
  return { ...env, ...extra }
}

const makeCtx = (env: EnvName, deps: Deps): Ctx => {
  const refusedOther = otherNames(env, deps.sets)
  const spawn = (cmd: readonly string[], opts: SpawnOpts = {}): Promise<SpawnResult> => {
    checkArgv(cmd, refusedOther, opts.legacyArgv === true)
    return deps.spawn({
      cmd,
      cwd: deps.repoRoot,
      env: childEnv(deps.baseEnv, opts.extraEnv),
      stdin: opts.stdin ?? "ignore",
      capture: opts.capture === true,
    })
  }
  const wrangler = {
    run: (args: readonly string[], opts?: SpawnOpts) =>
      spawn([resolve(deps.repoRoot, WRANGLER), ...args], opts),
  }
  const token = makeTokenSource(wrangler)
  return {
    env,
    set: env === "prod" ? deps.sets.prod : deps.sets.spike,
    deps,
    refusedOther,
    token,
    wrangler,
    spawn,
    rest: (policy) => new PolicedRest(deps, token, policy, refusedOther),
    guard(rel) {
      const errors = guardFile(resolve(deps.repoRoot, rel), env, deps.sets)
      for (const e of errors) deps.log(`guard: ${e}`)
      if (errors.length)
        throw new RefusedError(`guard failed on ${rel} (${errors.length} problem(s))`)
      deps.log(`guard: ok (${rel}, ${env})`)
    },
    log: deps.log,
  }
}

const resultList = (r: RestResult): unknown[] => {
  const result =
    typeof r.body === "object" && r.body !== null && "result" in r.body ? r.body.result : undefined
  return Array.isArray(result) ? result : []
}

const field = (v: unknown, key: string): unknown =>
  typeof v === "object" && v !== null && key in v ? (v as Record<string, unknown>)[key] : undefined

const escapeRe = (s: string): string => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&")

/** True if a Workers route pattern (e.g. `*.hei.dev/*`) would match requests to `host`. */
export const routeMatchesHost = (pattern: string, host: string): boolean => {
  const hostPart = pattern.replace(/^https?:\/\//, "").split("/")[0] ?? ""
  return new RegExp(`^${hostPart.split("*").map(escapeRe).join(".*")}$`, "i").test(host)
}

/** DNS, custom-domain and route checks for HOST. Pushes one line per problem. */
const hostChecks = async (ctx: Ctx, rest: CfRest, problems: string[]): Promise<void> => {
  for (const type of ["A", "AAAA", "CNAME"]) {
    const r = await ctx.spawn(["dig", "+short", HOST, type], { capture: true })
    if (r.code !== 0) problems.push(`dig ${HOST} ${type} failed`)
    else if (r.stdout.trim()) problems.push(`${HOST} ${type} resolves: ${r.stdout.trim()}`)
  }
  const zone = await rest.get(`/zones?name=${ZONE}`)
  const zoneId = field(resultList(zone)[0], "id")
  if (!zone.ok || typeof zoneId !== "string")
    problems.push(`zone ${ZONE}: lookup failed (${zone.status})`)

  const domains = await rest.get(`${ACCT}/workers/domains?zone_name=${ZONE}`)
  if (!domains.ok) problems.push(`custom domains: read failed (${domains.status})`)
  for (const d of resultList(domains))
    if (field(d, "hostname") === HOST)
      problems.push(`${HOST} already has a custom domain (service ${String(field(d, "service"))})`)

  if (typeof zoneId === "string") {
    const routes = await rest.get(`/zones/${zoneId}/workers/routes`)
    if (!routes.ok) problems.push(`routes: read failed (${routes.status})`)
    for (const r of resultList(routes)) {
      const pattern = field(r, "pattern")
      if (typeof pattern === "string" && routeMatchesHost(pattern, HOST))
        problems.push(`route ${pattern} matches ${HOST}`)
    }
  }
}

/** Lists every page of an account listing and returns `key` of each item. */
const listAll = async (rest: CfRest, path: string, key: string): Promise<string[] | null> => {
  const r = await listPages(rest, path)
  if (!r.ok) return null
  return r.items.map((it) => field(it, key)).filter((v): v is string => typeof v === "string")
}

const preflight = async (ctx: Ctx): Promise<OpOutcome> => {
  const rest = ctx.rest({ legacyRead: false, readOnly: true })
  const problems: string[] = []
  if (ctx.set.host) await hostChecks(ctx, rest, problems)
  const { set } = ctx
  const probe = async (label: string, path: string): Promise<void> => {
    const r = await rest.get(path)
    if (r.status === 404) return
    problems.push(r.ok ? `${label} already exists` : `${label}: read failed (${r.status})`)
  }
  await probe(`Worker ${set.worker}`, `${ACCT}/workers/services/${set.worker}`)
  await probe(`R2 ${set.r2}`, `${ACCT}/r2/buckets/${set.r2}`)
  for (const idx of [set.vectorize.chunks, set.vectorize.entities])
    await probe(`Vectorize ${idx}`, `${ACCT}/vectorize/v2/indexes/${idx}`)
  for (const wf of set.workflows) await probe(`Workflow ${wf}`, `${ACCT}/workflows/${wf}`)
  const listed: [string, string, string, readonly string[]][] = [
    ["D1", `${ACCT}/d1/database`, "name", [set.d1]],
    ["KV", `${ACCT}/storage/kv/namespaces`, "title", [set.kv]],
    ["queue", `${ACCT}/queues`, "queue_name", [...set.queues, ...set.dlqs]],
  ]
  for (const [label, path, key, wanted] of listed) {
    const names = await listAll(rest, path, key)
    if (!names) problems.push(`${label} list: read failed`)
    else
      for (const w of wanted) if (names.includes(w)) problems.push(`${label} ${w} already exists`)
  }
  for (const p of problems) ctx.log(`preflight: ${p}`)
  return problems.length
    ? { ok: false, summary: `${problems.length} problem(s): ${problems.join("; ")}` }
    : { ok: true, summary: `no ${ctx.env} name exists${set.host ? `; ${HOST} is free` : ""}` }
}

const wranglerSteps = async (
  ctx: Ctx,
  steps: readonly (readonly string[])[],
): Promise<OpOutcome> => {
  for (const args of steps) {
    ctx.log(`> wrangler ${args.join(" ")}`)
    const r = await ctx.wrangler.run(args)
    if (r.code !== 0) return { ok: false, summary: `wrangler ${args.join(" ")} exited ${r.code}` }
  }
  return { ok: true, summary: `${steps.length} wrangler step(s)` }
}

const create = async (ctx: Ctx): Promise<OpOutcome> => {
  const { set } = ctx
  const steps: string[][] = [
    ["d1", "create", set.d1],
    ["r2", "bucket", "create", set.r2],
    ["kv", "namespace", "create", set.kv],
  ]
  for (const idx of [set.vectorize.chunks, set.vectorize.entities]) {
    steps.push(["vectorize", "create", idx, "--dimensions=1024", "--metric=cosine"])
    for (const p of METADATA_INDEXES)
      steps.push([
        "vectorize",
        "create-metadata-index",
        idx,
        `--propertyName=${p}`,
        "--type=string",
      ])
  }
  for (const q of [...set.dlqs, ...set.queues]) steps.push(["queues", "create", q])
  const out = await wranglerSteps(ctx, steps)
  if (out.ok)
    ctx.log(
      `create: record the D1 and KV ids printed above in scripts/v2/resources.ts (${ctx.env}.ids) and apps/brain/wrangler.jsonc`,
    )
  return out
}

const migrate = (ctx: Ctx): Promise<OpOutcome> => {
  ctx.guard(BRAIN_CONFIG)
  return wranglerSteps(ctx, [
    ["d1", "migrations", "apply", "DB", "--remote", "--config", BRAIN_CONFIG],
  ])
}

const deploy = async (ctx: Ctx): Promise<OpOutcome> => {
  const build = await ctx.spawn(["bun", "run", "--cwd", "apps/brain", "build"])
  if (build.code !== 0) return { ok: false, summary: `build exited ${build.code}` }
  ctx.guard(ARTIFACT)
  return wranglerSteps(ctx, [["deploy", "--config", ARTIFACT]])
}

const secret = async (ctx: Ctx, name: string): Promise<OpOutcome> => {
  if (!/^[A-Z][A-Z0-9_]*$/.test(name))
    throw new UsageError(`secret name ${name} must be UPPER_SNAKE`)
  ctx.guard(ARTIFACT)
  ctx.log(`> wrangler secret put ${name} --config ${ARTIFACT} (value from stdin)`)
  const r = await ctx.wrangler.run(["secret", "put", name, "--config", ARTIFACT], {
    stdin: "inherit",
  })
  return r.code === 0
    ? { ok: true, summary: `secret ${name} set` }
    : { ok: false, summary: `secret put ${name} exited ${r.code}` }
}

const attachDomain = async (ctx: Ctx): Promise<OpOutcome> => {
  const { set } = ctx
  if (ctx.env !== "prod" || set.host !== HOST) throw new RefusedError("attach-domain is prod only")
  const rest = ctx.rest({ legacyRead: false, readOnly: false })
  const problems: string[] = []
  await hostChecks(ctx, rest, problems)
  if (problems.length)
    return { ok: false, summary: `preflight host checks: ${problems.join("; ")}` }

  const script = `${ACCT}/workers/scripts/${set.worker}`
  const origins = [{ hostname: HOST, zone_name: ZONE }]
  const cs = await rest.post(
    `${script}/domains/changeset?replace_state=true`,
    JSON.stringify(origins),
  )
  const result = field(cs.body, "result")
  const updated = field(result, "updated")
  const conflicting = field(result, "conflicting")
  if (!(cs.ok && Array.isArray(updated) && Array.isArray(conflicting)))
    return { ok: false, summary: `changeset failed (${cs.status})` }
  if (updated.some((d) => field(d, "modified") === true))
    return { ok: false, summary: "changeset: an existing custom domain would be modified" }
  if (conflicting.length) return { ok: false, summary: "changeset: conflicting DNS records" }

  const put = await rest.put(
    `${script}/domains/records`,
    JSON.stringify({
      override_scope: true,
      override_existing_origin: false,
      override_existing_dns_record: false,
      origins,
    }),
    "application/json",
  )
  if (!put.ok) return { ok: false, summary: `attach failed (${put.status})` }

  const check = await rest.get(`${ACCT}/workers/domains?hostname=${HOST}`)
  const attached = resultList(check).some(
    (d) => field(d, "hostname") === HOST && field(d, "service") === set.worker,
  )
  return attached
    ? { ok: true, summary: `${HOST} → ${set.worker}` }
    : { ok: false, summary: `${HOST} is not attached to ${set.worker} after the PUT` }
}

const d1Execute = (file: string): string[] => [
  "d1",
  "execute",
  "DB",
  "--remote",
  "--config",
  BRAIN_CONFIG,
  "--file",
  file,
]

/** Ruling 39: manifest entries are plain forward files in <dir>; reset and undo files never. */
export const validateManifest = (lines: readonly string[]): string[] => {
  const files = lines.map((l) => l.trim()).filter((l) => l && !l.startsWith("#"))
  for (const f of files) {
    if (f !== basename(f) || f.includes(".."))
      throw new RefusedError(`manifest entry ${f} is not a plain file name`)
    if (!f.endsWith(".sql")) throw new RefusedError(`manifest entry ${f} is not a .sql file`)
    if (/reset/i.test(f) || f.endsWith(".undo.sql"))
      throw new RefusedError(`manifest entry ${f} is a reset or undo file; run it with d1-run`)
  }
  return files
}

const d1LoadManifest = async (ctx: Ctx, dirArg: string): Promise<OpOutcome> => {
  const dir = resolve(dirArg)
  const files = validateManifest(readFileSync(join(dir, "manifest.txt"), "utf8").split("\n"))
  ctx.guard(BRAIN_CONFIG)
  const logPath = join(dir, "loaded.log")
  const loaded = new Set(
    existsSync(logPath) ? readFileSync(logPath, "utf8").split("\n").filter(Boolean) : [],
  )
  let done = 0
  for (const f of files) {
    if (loaded.has(f)) {
      ctx.log(`d1-load-manifest: skip ${f} (in loaded.log)`)
      continue
    }
    ctx.log(`> wrangler d1 execute DB --remote --file ${f}`)
    const r = await ctx.wrangler.run(d1Execute(join(dir, f)))
    if (r.code !== 0)
      return { ok: false, summary: `${f} failed (exit ${r.code}); ${done} loaded this run` }
    appendFileSync(logPath, `${f}\n`)
    done++
  }
  return { ok: true, summary: `${done} file(s) loaded, ${files.length - done} skipped` }
}

const d1Run = async (ctx: Ctx, fileArg: string): Promise<OpOutcome> => {
  const file = resolve(fileArg)
  if (!(file.endsWith(".sql") && ctx.deps.exists(file)))
    throw new UsageError(`${file} is not an existing .sql file`)
  ctx.guard(BRAIN_CONFIG)
  return wranglerSteps(ctx, [d1Execute(file)])
}

const emptyOrNew = (dir: string): boolean => !existsSync(dir) || readdirSync(dir).length === 0

const backupScript = async (
  ctx: Ctx,
  script: "d1-backup.ts" | "r2-backup.ts",
  target: string,
  out: string,
  legacy: boolean,
): Promise<SpawnResult> => {
  const token = await ctx.token.get()
  ctx.log(`> bun scripts/backup/${script} ${ACCOUNT_ID} ${target} ${out}`)
  return ctx.spawn(["bun", `scripts/backup/${script}`, ACCOUNT_ID, target, out], {
    legacyArgv: legacy,
    extraEnv: { CF_TOKEN: token },
  })
}

const legacyD1 = (): { readonly name: string; readonly id: string } => {
  const db = LEGACY.d1.find((d) => d.name === "the-brain")
  if (!db) throw new Error("LEGACY has no the-brain D1")
  return db
}

const exportLegacy = async (ctx: Ctx, dirArg: string): Promise<OpOutcome> => {
  const dir = resolve(dirArg)
  if (!emptyOrNew(dir)) return { ok: false, summary: `${dir} is not empty` }
  mkdirSync(dir, { recursive: true })
  const d1 = await backupScript(
    ctx,
    "d1-backup.ts",
    legacyD1().id,
    join(dir, "d1-the-brain.sqlite"),
    true,
  )
  if (d1.code !== 0) return { ok: false, summary: `d1-backup exited ${d1.code}` }
  const r2 = await backupScript(ctx, "r2-backup.ts", "the-brain-bodies", join(dir, "r2"), true)
  if (r2.code !== 0) return { ok: false, summary: `r2-backup exited ${r2.code}` }
  return { ok: true, summary: `exported the-brain and the-brain-bodies to ${dir}` }
}

const readback = async (ctx: Ctx, outArg: string): Promise<OpOutcome> => {
  const out = resolve(outArg)
  if (existsSync(out)) return { ok: false, summary: `${out} already exists` }
  if (!ctx.set.ids.d1)
    throw new RefusedError(`D1 id for ${ctx.env} is not recorded in resources.ts`)
  const r = await backupScript(ctx, "d1-backup.ts", ctx.set.ids.d1, out, false)
  return r.code === 0
    ? { ok: true, summary: `read back ${ctx.set.d1} to ${out}` }
    : { ok: false, summary: `d1-backup exited ${r.code}` }
}

const loadRun = async <T>(ctx: Ctx, file: string): Promise<T> => {
  const path = resolve(ctx.deps.repoRoot, "scripts", "v2", file)
  if (!ctx.deps.exists(path)) throw new Error(`${file}: not implemented yet`)
  const mod = await ctx.deps.importModule(path)
  const run = field(mod, "run")
  if (typeof run !== "function") throw new Error(`${file} does not export run`)
  return run as T
}

const writeRest = (ctx: Ctx): PolicedRest => ctx.rest({ legacyRead: false, readOnly: false })

const r2Upload = async (ctx: Ctx, dir: string): Promise<OpOutcome> =>
  (await loadRun<R2UploadRun>(ctx, "r2-upload.ts"))({
    set: ctx.set,
    rest: writeRest(ctx),
    dir: resolve(dir),
    log: ctx.log,
  })

const vectorsCopy = async (ctx: Ctx, dir: string): Promise<OpOutcome> =>
  (await loadRun<VectorsCopyRun>(ctx, "vectors-copy.ts"))({
    set: ctx.set,
    legacyRead: ctx.rest({ legacyRead: true, readOnly: true }),
    rest: writeRest(ctx),
    dir: resolve(dir),
    log: ctx.log,
  })

const auditCursors = async (ctx: Ctx, dir: string): Promise<OpOutcome> =>
  (await loadRun<AuditCursorsRun>(ctx, "audit-cursors.ts"))({
    set: ctx.set,
    rest: writeRest(ctx),
    dir: resolve(dir),
    log: ctx.log,
  })

const isCheckName = (s: string): s is CheckName => (CHECK_NAMES as readonly string[]).includes(s)

const check = async (ctx: Ctx, name: string, dir: string): Promise<OpOutcome> => {
  if (!isCheckName(name))
    throw new UsageError(`check name must be one of ${CHECK_NAMES.join(", ")}`)
  return (await loadRun<CheckRun>(ctx, "check.ts"))({
    name,
    set: ctx.set,
    rest: ctx.rest({ legacyRead: name === "precopy-assert", readOnly: true }),
    dir: resolve(dir),
    log: ctx.log,
  })
}

/** Every spike name in the set, refused unless it is a canonical SPIKE name and not a NEW one. */
export const assertSpikeOnly = (set: ResourceSet, prod: ResourceSet): void => {
  const canonical = new Set(namesOf({ ...SPIKE, ids: { d1: "", kv: "" } }))
  const prodNames = new Set(namesOf(prod))
  const names = [
    set.worker,
    set.d1,
    set.r2,
    set.vectorize.chunks,
    set.vectorize.entities,
    ...set.queues,
    ...set.dlqs,
    ...set.workflows,
  ]
  for (const n of names)
    if (!canonical.has(n) || prodNames.has(n))
      throw new RefusedError(`delete-spike: "${n}" is not a SPIKE name`)
  if (!set.ids.kv || prodNames.has(set.ids.kv) || LEGACY_REFUSED.has(set.ids.kv))
    throw new RefusedError("delete-spike: spike KV id missing or not a spike id")
}

const deleteSpike = async (ctx: Ctx): Promise<OpOutcome> => {
  const { set } = ctx
  if (ctx.env !== "spike") throw new RefusedError("delete-spike runs only with --env spike")
  assertSpikeOnly(set, ctx.deps.sets.prod)

  const first = await wranglerSteps(ctx, [
    ["delete", "--name", set.worker, "--force"],
    ...set.workflows.map((w) => ["workflows", "delete", w]),
    ...[...set.queues, ...set.dlqs].map((q) => ["queues", "delete", q]),
    ["d1", "delete", set.d1, "-y"],
  ])
  if (!first.ok) return first

  const rest = ctx.rest({ legacyRead: false, readOnly: false, deleteBucket: set.r2 })
  const objects = `${ACCT}/r2/buckets/${set.r2}/objects`
  let removed = 0
  for (let cursor: string | undefined, pages = 0; pages < 10_000; pages++) {
    const list = await rest.get(
      `${objects}?per_page=1000${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`,
    )
    if (!list.ok) return { ok: false, summary: `list ${set.r2} failed (${list.status})` }
    for (const o of resultList(list)) {
      const key = field(o, "key")
      if (typeof key !== "string") continue
      const del = await rest.del(`${objects}/${key.split("/").map(encodeURIComponent).join("/")}`)
      if (!del.ok) return { ok: false, summary: `delete ${set.r2}/${key} failed (${del.status})` }
      removed++
    }
    const info = field(list.body, "result_info")
    cursor = field(info, "is_truncated") === true ? String(field(info, "cursor")) : undefined
    if (!cursor) break
  }
  ctx.log(`delete-spike: removed ${removed} object(s) from ${set.r2}`)

  return wranglerSteps(ctx, [
    ["r2", "bucket", "delete", set.r2],
    ["kv", "namespace", "delete", "--namespace-id", set.ids.kv, "-y"],
    ["vectorize", "delete", set.vectorize.chunks, "-y"],
    ["vectorize", "delete", set.vectorize.entities, "-y"],
  ])
}

const IMPL: Record<Op, (ctx: Ctx, args: readonly string[]) => Promise<OpOutcome>> = {
  preflight: (ctx) => preflight(ctx),
  snapshot: (ctx, [dir]) =>
    takeLegacySnapshot(
      ctx.rest({ legacyRead: true, readOnly: true }),
      resolve(dir ?? ""),
      ctx.log,
      ctx.deps.now,
    ),
  create: (ctx) => create(ctx),
  migrate: (ctx) => migrate(ctx),
  deploy: (ctx) => deploy(ctx),
  secret: (ctx, [name]) => secret(ctx, name ?? ""),
  "attach-domain": (ctx) => attachDomain(ctx),
  "d1-load-manifest": (ctx, [dir]) => d1LoadManifest(ctx, dir ?? ""),
  "d1-run": (ctx, [file]) => d1Run(ctx, file ?? ""),
  "export-legacy": (ctx, [dir]) => exportLegacy(ctx, dir ?? ""),
  readback: (ctx, [out]) => readback(ctx, out ?? ""),
  "r2-upload": (ctx, [dir]) => r2Upload(ctx, dir ?? ""),
  "vectors-copy": (ctx, [dir]) => vectorsCopy(ctx, dir ?? ""),
  "audit-cursors": (ctx, [dir]) => auditCursors(ctx, dir ?? ""),
  check: (ctx, [name, dir]) => check(ctx, name ?? "", dir ?? ""),
  "delete-spike": (ctx) => deleteSpike(ctx),
}

export const fileLedger = (path: string, now: () => Date): Ledger => ({
  append(entry) {
    mkdirSync(dirname(path), { recursive: true })
    appendFileSync(path, `${JSON.stringify({ ...entry, time: now().toISOString() })}\n`)
  },
})

/** Runs one op. Returns the process exit code: 0 ok, 1 failed or refused, 2 usage. */
export const runOp = async (argv: readonly string[], deps: Deps): Promise<number> => {
  let parsed: Parsed
  try {
    parsed = parseArgs(argv)
  } catch (e) {
    deps.log(`run: ${e instanceof Error ? e.message : String(e)}`)
    deps.log("usage: bun run scripts/v2/run.ts <op> --env spike|prod [args]")
    return 2
  }
  const { op, env, args } = parsed
  const ctx = makeCtx(env, deps)
  const ledger = fileLedger(deps.ledgerPath, deps.now)
  const target = [ctx.set.worker, ...args].join(" ")
  const redact = (s: string): string => {
    const t = ctx.token.current()
    return t ? s.replaceAll(t, "<redacted>") : s
  }
  try {
    const out = await IMPL[op](ctx, args)
    ledger.append({ op, env, target, result: out.ok ? "ok" : "fail", detail: redact(out.summary) })
    deps.log(`${op}: ${out.ok ? "ok" : "FAILED"}: ${redact(out.summary)}`)
    return out.ok ? 0 : 1
  } catch (e) {
    const message = redact(e instanceof Error ? e.message : String(e))
    const result = e instanceof RefusedError ? "refused" : "fail"
    ledger.append({ op, env, target, result, detail: message })
    deps.log(`${op}: ${result.toUpperCase()}: ${message}`)
    return e instanceof UsageError ? 2 : 1
  }
}

export const bunSpawn: Spawner = async (req) => {
  const env = { ...req.env }
  if (req.capture) {
    const proc = spawnProcess([...req.cmd], {
      cwd: req.cwd,
      env,
      stdin: req.stdin,
      stdout: "pipe",
      stderr: "pipe",
    })
    const [stdout, stderr] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ])
    return { code: await proc.exited, stdout, stderr }
  }
  const proc = spawnProcess([...req.cmd], {
    cwd: req.cwd,
    env,
    stdin: req.stdin,
    stdout: "inherit",
    stderr: "inherit",
  })
  return { code: await proc.exited, stdout: "", stderr: "" }
}

if (import.meta.main) {
  const code = await runOp(process.argv.slice(2), {
    repoRoot: resolve(import.meta.dir, "..", ".."),
    spawn: bunSpawn,
    fetch: (url, init) => fetch(url, init),
    ledgerPath: DEFAULT_LEDGER,
    sets: DEFAULT_SETS,
    log: (line) => console.log(line),
    now: () => new Date(),
    baseEnv: process.env,
    exists: existsSync,
    importModule: (path) => import(path),
  })
  process.exit(code)
}
