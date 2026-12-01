// The only way to write to Cloudflare for the v2 move (docs/single-worker-hei-dev-plan.md, 0.2,
// rulings 11, 30, 31, 37, 38, 39).
// Usage: bun run scripts/v2/run.ts <op> --env spike|prod [args]
//
// Every op builds its own argv or URL from resources.ts; there is no passthrough. Before any
// spawn or request the runner refuses an argv element, URL path segment, query key or value, or
// JSON body string that equals (case-insensitively, hex ids without dashes) a LEGACY value or a
// name from the other env's set. Each op's REST client has its own allowlist of method, path
// template and body shape (policiesFor); anything else is refused, so a client can never deploy,
// set a secret, touch queues, the AI Gateway, custom domains or zones unless its op needs that
// exact call. Only the legacy read ops (snapshot, export-legacy, the read side of vectors-copy,
// check precopy-assert) may address LEGACY, and then only with GET, D1 /query carrying one
// SELECT, or Vectorize get_by_ids. migrate, deploy, secret and the D1 load ops run the guard
// first. Every op except preflight, create, snapshot and export-legacy refuses to run until the
// env's D1 and KV ids are recorded in ids.json. Every op appends to the ledger.
// The runner does not manage credentials: wrangler uses the existing login and REST calls use
// the bearer printed by `wrangler auth token`. Never run `wrangler logout`.

import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs"
import { homedir } from "node:os"
import { basename, dirname, join, resolve } from "node:path"
import { spawn as spawnProcess } from "bun"
import { backupD1 } from "../backup/d1-backup"
import { backupR2 } from "../backup/r2-backup"
import { DEFAULT_SETS, type GuardSets, guardFile } from "./guard"
import { takeLegacySnapshot } from "./legacy-snapshot"
import { listPages } from "./paging"
import {
  ACCOUNT_ID,
  type EnvName,
  HOST,
  isLegacy,
  LEGACY,
  METADATA_INDEXES,
  namesOf,
  normName,
  normSet,
  parseIds,
  type RecordedIds,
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
  type RestBytes,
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
  "d1-param-insert": 1,
  "export-legacy": 1,
  readback: 1,
  "d1-select": 1,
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

/** Names the runner refuses under `env`: the other environment's whole set, in normName form. */
export const otherNames = (env: EnvName, sets: GuardSets): ReadonlySet<string> =>
  normSet(namesOf(env === "prod" ? sets.spike : sets.prod))

/** Throws unless every argv element (and the value after any `=`) is clear of refused names. */
export const checkArgv = (
  argv: readonly string[],
  refusedOther: ReadonlySet<string>,
  legacyAllowed: boolean,
): void => {
  for (const a of argv) {
    const eq = a.indexOf("=")
    for (const v of eq >= 0 ? [a, a.slice(eq + 1)] : [a]) {
      if (refusedOther.has(normName(v)))
        throw new RefusedError(`argv "${v}" belongs to the other environment`)
      if (!legacyAllowed && isLegacy(v)) throw new RefusedError(`argv "${v}" is LEGACY`)
    }
  }
}

/**
 * What a rule accepts as the request body.
 * - none: no body (GET, DELETE).
 * - json: control-plane JSON. Parsed, every key and string checked like a path segment, and the
 *   re-serialised object is what gets sent.
 * - data: payload bytes (R2 object, Vectorize NDJSON, KV value). Not scanned: copied content
 *   legitimately mentions legacy names.
 * - d1-select: `{sql}` or `{sql, params}`, one SELECT statement; re-serialised before sending.
 * - d1-insert: `{sql, params}`, one INSERT statement; re-serialised before sending.
 * - exact: the body must equal this string.
 */
export type BodyKind =
  | "none"
  | "json"
  | "data"
  | "d1-select"
  | "d1-insert"
  | { readonly exact: string }

/** One allowed request shape. */
export interface Rule {
  readonly method: HttpMethod
  /** Decoded segments after /client/v4/. "*" matches one non-empty segment; a final "**" one or more. */
  readonly path: readonly string[]
  /** Exact query string without "?". Absent: any query for GET, none for other methods. */
  readonly query?: string
  readonly body: BodyKind
}

/** Per-op allowlist. Anything that matches no rule is refused. */
export interface RequestPolicy {
  /** Legacy read op: LEGACY values may appear, but only in GETs, D1 SELECTs and get_by_ids. */
  readonly legacyRead: boolean
  /** Any GET under the account or /zones is allowed (still name-checked). */
  readonly anyGet: boolean
  readonly rules: readonly Rule[]
}

const rule = (method: HttpMethod, path: string, body: BodyKind, query?: string): Rule => ({
  method,
  path: ["accounts", ACCOUNT_ID, ...path.split("/")],
  body,
  ...(query === undefined ? {} : { query }),
})

/** True if no segment of the rule's path is empty, i.e. every id it names is recorded. */
const complete = (r: Rule): boolean => r.path.every((s) => s !== "")

const d1Select = (id: string): Rule => rule("POST", `d1/database/${id}/query`, "d1-select")
const getByIds = (idx: string): Rule =>
  rule("POST", `vectorize/v2/indexes/${idx}/get_by_ids`, "json")
const ownIndexes = (set: ResourceSet): string[] => [set.vectorize.chunks, set.vectorize.entities]
const LEGACY_PROD_INDEXES = LEGACY.vectorize.filter((n) => !n.endsWith("-staging"))
const LEGACY_PROD_BUCKET = "the-brain-bodies"

export const legacyD1 = (): { readonly name: string; readonly id: string } => {
  const db = LEGACY.d1.find((d) => d.name === "the-brain")
  if (!db) throw new Error("LEGACY has no the-brain D1")
  return db
}

/** attach-domain's two writes, byte for byte. */
export const attachBodies = (): { readonly changeset: string; readonly records: string } => {
  const origins = [{ hostname: HOST, zone_name: ZONE }]
  return {
    changeset: JSON.stringify(origins),
    records: JSON.stringify({
      override_scope: true,
      override_existing_origin: false,
      override_existing_dns_record: false,
      origins,
    }),
  }
}

const policy = (legacyRead: boolean, anyGet: boolean, rules: readonly Rule[]): RequestPolicy => ({
  legacyRead,
  anyGet,
  rules: rules.filter(complete),
})

/** The allowlist of each op's client, built from the env's own set. */
export const policiesFor = (set: ResourceSet) => {
  const own = ownIndexes(set)
  const theBrain = legacyD1().id
  const legacyIndexReads = LEGACY_PROD_INDEXES.flatMap((idx) => [
    rule("GET", `vectorize/v2/indexes/${idx}`, "none"),
    rule("GET", `vectorize/v2/indexes/${idx}/**`, "none"),
    getByIds(idx),
  ])
  const attach = attachBodies()
  const script = `workers/scripts/${set.worker}/domains`
  return {
    /** preflight: reads only. */
    read: policy(false, true, []),
    snapshot: policy(
      true,
      true,
      LEGACY.d1.map((d) => d1Select(d.id)),
    ),
    exportLegacy: policy(true, false, [
      d1Select(theBrain),
      rule("GET", `r2/buckets/${LEGACY_PROD_BUCKET}/objects`, "none"),
      rule("GET", `r2/buckets/${LEGACY_PROD_BUCKET}/objects/**`, "none"),
    ]),
    readback: policy(false, false, [d1Select(set.ids.d1)]),
    attachDomain: policy(
      false,
      true,
      set.env === "prod" && set.host === HOST
        ? [
            rule("POST", `${script}/changeset`, { exact: attach.changeset }, "replace_state=true"),
            rule("PUT", `${script}/records`, { exact: attach.records }),
          ]
        : [],
    ),
    d1ParamInsert: policy(false, false, [
      rule("POST", `d1/database/${set.ids.d1}/query`, "d1-insert"),
    ]),
    r2Upload: policy(false, true, [rule("PUT", `r2/buckets/${set.r2}/objects/**`, "data")]),
    vectorsRead: policy(true, false, legacyIndexReads),
    vectorsWrite: policy(false, true, [
      ...own.map((idx) => rule("POST", `vectorize/v2/indexes/${idx}/upsert`, "data")),
      ...own.map(getByIds),
    ]),
    auditCursors: policy(false, true, [
      rule("PUT", `r2/buckets/${set.r2}/objects/**`, "data"),
      rule("PUT", `storage/kv/namespaces/${set.ids.kv}/values/*`, "data"),
    ]),
    check: (name: CheckName): RequestPolicy =>
      policy(name === "precopy-assert", true, [
        d1Select(set.ids.d1),
        ...own.map(getByIds),
        ...(name === "precopy-assert"
          ? [d1Select(theBrain), ...LEGACY_PROD_INDEXES.map(getByIds)]
          : []),
      ]),
    deleteSpike: policy(
      false,
      true,
      set.env === "spike" ? [rule("DELETE", `r2/buckets/${set.r2}/objects/**`, "none")] : [],
    ),
  }
}

/**
 * SQL with comments blanked if it is one statement: no `;` outside '...', "...", `...` and
 * [...] literals. Null for more than one statement or an unterminated literal or comment.
 */
const oneStatement = (sql: string): string | null => {
  let out = ""
  let i = 0
  while (i < sql.length) {
    const c = sql[i]
    const next = sql[i + 1]
    if (c === "-" && next === "-") {
      const end = sql.indexOf("\n", i)
      if (end < 0) break
      out += " "
      i = end
    } else if (c === "/" && next === "*") {
      const end = sql.indexOf("*/", i + 2)
      if (end < 0) return null
      out += " "
      i = end + 2
    } else if (c === "'" || c === '"' || c === "`") {
      let j = i + 1
      for (;;) {
        const k = sql.indexOf(c, j)
        if (k < 0) return null
        if (sql[k + 1] === c) j = k + 2
        else {
          out += sql.slice(i, k + 1)
          i = k + 1
          break
        }
      }
    } else if (c === "[") {
      const k = sql.indexOf("]", i)
      if (k < 0) return null
      out += sql.slice(i, k + 1)
      i = k + 1
    } else if (c === ";") return null
    else {
      out += c
      i++
    }
  }
  return out
}

/** One statement starting with SELECT; no `;` anywhere outside literals and comments. */
export const isSingleSelect = (sql: string): boolean =>
  /^\s*select\b/i.test(oneStatement(sql) ?? "")

/** One statement starting with INSERT; no `;` anywhere outside literals and comments. */
export const isSingleInsert = (sql: string): boolean =>
  /^\s*insert\b/i.test(oneStatement(sql) ?? "")

const isRec = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v)

const parseJson = (body: RestBody | undefined, what: string): unknown => {
  if (typeof body !== "string") throw new RefusedError(`${what}: body must be JSON text`)
  try {
    return JSON.parse(body)
  } catch {
    throw new RefusedError(`${what}: body is not JSON`)
  }
}

/** Checks a D1 /query body; returns the re-serialised object, which is what gets sent. */
const checkD1Body = (kind: "d1-select" | "d1-insert", body: RestBody | undefined): string => {
  const parsed = parseJson(body, kind)
  const keys = isRec(parsed) ? Object.keys(parsed).sort() : []
  const shapeOk =
    kind === "d1-select"
      ? keys.join(",") === "sql" || keys.join(",") === "params,sql"
      : keys.join(",") === "params,sql"
  if (!(isRec(parsed) && shapeOk))
    throw new RefusedError(`${kind}: body keys must be exactly {sql} or {sql, params}`)
  const { sql, params } = parsed
  if (typeof sql !== "string") throw new RefusedError(`${kind}: sql must be a string`)
  const scalar = (p: unknown): boolean =>
    p === null || typeof p === "string" || typeof p === "number" || typeof p === "boolean"
  if (params !== undefined && !(Array.isArray(params) && params.every(scalar)))
    throw new RefusedError(`${kind}: params must be a list of scalars`)
  const ok = kind === "d1-select" ? isSingleSelect(sql) : isSingleInsert(sql)
  if (!ok)
    throw new RefusedError(
      `${kind}: only one ${kind === "d1-select" ? "SELECT" : "INSERT"} statement is allowed`,
    )
  return JSON.stringify(parsed)
}

/** Walks a JSON value and throws on any key or string that is refused. */
const scanJson = (v: unknown, refuse: (s: string) => string | undefined): void => {
  if (typeof v === "string") {
    const why = refuse(v)
    if (why) throw new RefusedError(`body: ${why}`)
  } else if (Array.isArray(v)) for (const x of v) scanJson(x, refuse)
  else if (isRec(v))
    for (const [k, x] of Object.entries(v)) {
      scanJson(k, refuse)
      scanJson(x, refuse)
    }
}

const matchPath = (template: readonly string[], seg: readonly string[]): boolean => {
  const last = template.length - 1
  if (template[last] === "**") {
    if (seg.length <= last) return false
  } else if (seg.length !== template.length) return false
  return template.every(
    (t, i) => (t === "**" && i === last) || (t === "*" ? seg[i] !== "" : t === seg[i]),
  )
}

const isWildcard = (template: readonly string[], i: number): boolean =>
  template[i] === "*" || (template.at(-1) === "**" && i >= template.length - 1)

const ruleMatches = (r: Rule, method: string, seg: readonly string[], query: string): boolean =>
  r.method === method &&
  matchPath(r.path, seg) &&
  (r.query !== undefined ? query === r.query : method === "GET" || query === "")

const isLegacyReadShape = (method: string, r: Rule | undefined): boolean =>
  method === "GET" || r?.body === "d1-select" || r?.path.at(-1) === "get_by_ids"

export interface Checked {
  /** The URL to send (API + the checked path). */
  readonly url: string
  /** The body to send: the re-serialised object for json and D1 bodies, otherwise as given. */
  readonly body: RestBody | undefined
}

/** Throws RefusedError unless the request is allowed under `policy`. Sends nothing. */
export const checkRequest = (
  method: HttpMethod,
  path: string,
  body: RestBody | undefined,
  policy: RequestPolicy,
  refusedOther: ReadonlySet<string>,
): Checked => {
  const [rawPath = "", ...rest] = path.split("?")
  const rawQuery = rest.join("?")
  if (!rawPath.startsWith("/") || /[#\\]/.test(path))
    throw new RefusedError(`malformed path ${path}`)
  const decode = (s: string): string => {
    try {
      return decodeURIComponent(s)
    } catch {
      throw new RefusedError(`malformed path ${path}`)
    }
  }
  const seg = rawPath.slice(1).split("/").map(decode)
  if (seg.some((s) => s === "." || s === ".." || s.includes("/") || s.includes("\\")))
    throw new RefusedError(`malformed path ${path}`)
  const url = new URL(API + path)
  if (url.pathname !== `/client/v4${rawPath}`)
    throw new RefusedError(`malformed path ${path} (not in canonical encoding)`)

  if (seg[0] === "accounts") {
    if (seg[1] !== ACCOUNT_ID) throw new RefusedError(`account ${seg[1]} is not ${ACCOUNT_ID}`)
  } else if (seg[0] === "zones") {
    if (method !== "GET") throw new RefusedError(`${method} on /zones is not allowed`)
  } else throw new RefusedError(`path ${path} is outside /accounts/${ACCOUNT_ID} and /zones`)

  const matched = policy.rules.find((r) => ruleMatches(r, method, seg, rawQuery))
  // Segments a rule's wildcard matched are object or KV keys (data); the rule's literal segments
  // already pin the bucket or namespace. Every other segment, and the query, is name-checked.
  const named = matched ? seg.filter((_, i) => !isWildcard(matched.path, i)) : seg
  const values = [...named, ...url.searchParams.keys(), ...url.searchParams.values()]
  for (const v of values)
    if (refusedOther.has(normName(v)))
      throw new RefusedError(`"${v}" belongs to the other environment (${path})`)
  const legacy = values.filter(isLegacy)
  if (legacy.length && !policy.legacyRead)
    throw new RefusedError(`LEGACY "${legacy.join(", ")}" in ${method} ${path}`)

  if (!(matched || (method === "GET" && policy.anyGet)))
    throw new RefusedError(`${method} ${path} is not on this op's allowlist`)
  if (legacy.length && !isLegacyReadShape(method, matched))
    throw new RefusedError(
      `${method} ${path}: only GET, D1 /query with one SELECT and Vectorize get_by_ids may address LEGACY`,
    )

  const kind: BodyKind = matched?.body ?? "none"
  const send = (b: RestBody | undefined): Checked => ({ url: url.href, body: b })
  if (kind === "none") {
    if (body !== undefined) throw new RefusedError(`${method} ${path}: no body allowed`)
    return send(undefined)
  }
  if (kind === "data") {
    if (body === undefined) throw new RefusedError(`${method} ${path}: body required`)
    return send(body)
  }
  if (kind === "d1-select" || kind === "d1-insert") return send(checkD1Body(kind, body))
  if (kind === "json") {
    const parsed = parseJson(body, `${method} ${path}`)
    scanJson(parsed, (s) => {
      if (refusedOther.has(normName(s))) return `"${s}" belongs to the other environment`
      if (!policy.legacyRead && isLegacy(s)) return `LEGACY "${s}"`
      return undefined
    })
    return send(JSON.stringify(parsed))
  }
  if (body !== kind.exact) throw new RefusedError(`${method} ${path}: body is not the fixed one`)
  return send(body)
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

/** CfRest with an allowlist check on every call, plus DELETE for delete-spike's bucket emptying. */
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

  async getBytes(path: string): Promise<RestBytes> {
    const res = await this.request("GET", path, undefined, undefined)
    const bytes = new Uint8Array(await res.arrayBuffer())
    return { status: res.status, ok: res.ok, bytes }
  }

  /** Checks, then sends exactly the checked URL and body. Refetches the bearer once on 401. */
  private async request(
    method: HttpMethod,
    path: string,
    body: RestBody | undefined,
    contentType: string | undefined,
  ): Promise<Response> {
    const checked = checkRequest(method, path, body, this.policy, this.refusedOther)
    for (let attempt = 0; ; attempt++) {
      const headers: Record<string, string> = { Authorization: `Bearer ${await this.token.get()}` }
      if (contentType) headers["Content-Type"] = contentType
      const init: RequestInit = { method, headers }
      if (checked.body !== undefined) init.body = checked.body
      const res = await this.deps.fetch(checked.url, init)
      if (res.status === 401 && attempt === 0) {
        this.token.invalidate()
        continue
      }
      return res
    }
  }

  private async send(
    method: HttpMethod,
    path: string,
    body: RestBody | undefined,
    contentType: string | undefined,
  ): Promise<RestResult> {
    const res = await this.request(method, path, body, contentType)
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

interface SpawnOpts {
  readonly capture?: boolean
  readonly stdin?: "inherit"
}

interface Ctx {
  readonly env: EnvName
  readonly set: ResourceSet
  readonly deps: Deps
  readonly refusedOther: ReadonlySet<string>
  readonly token: TokenSource
  readonly policies: ReturnType<typeof policiesFor>
  readonly wrangler: { run(args: readonly string[], opts?: SpawnOpts): Promise<SpawnResult> }
  spawn(cmd: readonly string[], opts?: SpawnOpts): Promise<SpawnResult>
  rest(policy: RequestPolicy): PolicedRest
  /** Runs the guard on a repo-relative config; throws RefusedError on any failure. */
  guard(rel: string): void
  log: Log
}

/**
 * Environment variables a child may inherit. Everything else is dropped, because wrangler reads
 * several variables that redirect a deploy or a request: WRANGLER_CI_OVERRIDE_NAME renames the
 * deployed Worker after the guard has passed, CLOUDFLARE_API_BASE_URL sends the bearer elsewhere,
 * and CLOUDFLARE_API_TOKEN switches the principal.
 */
export const CHILD_ENV_ALLOW: ReadonlySet<string> = new Set([
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "LANG",
  "LC_ALL",
  "TERM",
  "TMPDIR",
  "XDG_CONFIG_HOME",
  "XDG_CACHE_HOME",
  "XDG_DATA_HOME",
  "XDG_RUNTIME_DIR",
  "BUN_INSTALL",
])

/** Variables whose mere presence stops the runner: they change what wrangler targets or who it is. */
export const FORBIDDEN_ENV = /^(WRANGLER_|CLOUDFLARE_|CF_API_|CF_ACCOUNT)/

export const assertCleanEnv = (base: Deps["baseEnv"]): void => {
  const bad = Object.keys(base).filter(
    (k) => FORBIDDEN_ENV.test(k) && base[k] !== undefined && k !== "CLOUDFLARE_ACCOUNT_ID",
  )
  if (base.CLOUDFLARE_ACCOUNT_ID !== undefined && base.CLOUDFLARE_ACCOUNT_ID !== ACCOUNT_ID)
    bad.push("CLOUDFLARE_ACCOUNT_ID")
  if (bad.length > 0)
    throw new RefusedError(`unset these environment variables before running: ${bad.join(", ")}`)
}

const childEnv = (base: Deps["baseEnv"]): Record<string, string> => {
  const env: Record<string, string> = {}
  for (const [k, v] of Object.entries(base)) if (v !== undefined && CHILD_ENV_ALLOW.has(k)) env[k] = v
  env.CI = "1"
  env.WRANGLER_SEND_METRICS = "false"
  env.CLOUDFLARE_ACCOUNT_ID = ACCOUNT_ID
  return env
}

/**
 * Wrangler loads .env files from its cwd (the repo root) into process.env before it reads
 * WRANGLER_* overrides. Every wrangler child gets this empty file instead.
 */
export const EMPTY_ENV_FILE = "scripts/v2/empty.env"

const makeCtx = (env: EnvName, deps: Deps): Ctx => {
  assertCleanEnv(deps.baseEnv)
  const refusedOther = otherNames(env, deps.sets)
  const spawn = (cmd: readonly string[], opts: SpawnOpts = {}): Promise<SpawnResult> => {
    checkArgv(cmd, refusedOther, false)
    return deps.spawn({
      cmd,
      cwd: deps.repoRoot,
      env: childEnv(deps.baseEnv),
      stdin: opts.stdin ?? "ignore",
      capture: opts.capture === true,
    })
  }
  const wrangler = {
    run: (args: readonly string[], opts?: SpawnOpts) =>
      spawn(
        // Global flags before the subcommand break wrangler's parser, so this one goes last.
        [resolve(deps.repoRoot, WRANGLER), ...args, `--env-file=${resolve(deps.repoRoot, EMPTY_ENV_FILE)}`],
        opts,
      ),
  }
  const token = makeTokenSource(wrangler)
  const set = env === "prod" ? deps.sets.prod : deps.sets.spike
  return {
    env,
    set,
    deps,
    refusedOther,
    token,
    policies: policiesFor(set),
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
  const rest = ctx.rest(ctx.policies.read)
  const problems: string[] = []
  if (ctx.set.host) await hostChecks(ctx, rest, problems)
  const { set } = ctx
  const probe = async (label: string, path: string): Promise<void> => {
    const r = await rest.get(path)
    // 410: a deleted Vectorize index answers "gone"; both mean the name is free.
    if (r.status === 404 || r.status === 410) return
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

export const IDS_REL = "scripts/v2/ids.json"

/** Pulls the new id out of `wrangler d1 create` / `kv namespace create` output (JSON or TOML). */
export const parseCreatedId = (kind: "d1" | "kv", stdout: string): string | undefined => {
  const re =
    kind === "d1"
      ? /"?database_id"?\s*[:=]\s*"([0-9a-fA-F-]{36})"/
      : /"?\bid"?\s*[:=]\s*"([0-9a-fA-F]{32})"/
  return re.exec(stdout)?.[1]?.toLowerCase()
}

/** Writes one id into <repoRoot>/scripts/v2/ids.json, keeping the others. */
const recordId = (ctx: Ctx, kind: "d1" | "kv", id: string): void => {
  const path = resolve(ctx.deps.repoRoot, IDS_REL)
  const ids: RecordedIds = existsSync(path)
    ? parseIds(readFileSync(path, "utf8"))
    : { spike: { d1: "", kv: "" }, prod: { d1: "", kv: "" } }
  const next: RecordedIds = { ...ids, [ctx.env]: { ...ids[ctx.env], [kind]: id } }
  parseIds(JSON.stringify(next))
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, `${JSON.stringify(next, null, 2)}\n`)
  ctx.log(`create: recorded ${ctx.env}.${kind} = ${id} in ${IDS_REL}; commit it`)
}

/** Runs a create step with captured output, echoes it, and records the id it printed. */
const createAndRecord = async (
  ctx: Ctx,
  kind: "d1" | "kv",
  args: readonly string[],
): Promise<OpOutcome | undefined> => {
  ctx.log(`> wrangler ${args.join(" ")}`)
  const r = await ctx.wrangler.run(args, { capture: true })
  for (const line of `${r.stdout}${r.stderr}`.split("\n")) if (line.trim()) ctx.log(line)
  if (r.code !== 0) return { ok: false, summary: `wrangler ${args.join(" ")} exited ${r.code}` }
  const id = parseCreatedId(kind, `${r.stdout}\n${r.stderr}`)
  if (!id) return { ok: false, summary: `no ${kind} id found in the output of ${args.join(" ")}` }
  if (ctx.refusedOther.has(normName(id)) || isLegacy(id))
    throw new RefusedError(`created ${kind} id ${id} is a protected or other-env id`)
  recordId(ctx, kind, id)
  return undefined
}

const create = async (ctx: Ctx): Promise<OpOutcome> => {
  const { set } = ctx
  if (set.ids.d1 || set.ids.kv)
    throw new RefusedError(`${ctx.env} ids are already recorded in ${IDS_REL}; create ran before`)
  const d1 = await createAndRecord(ctx, "d1", ["d1", "create", set.d1])
  if (d1) return d1
  const kv = await createAndRecord(ctx, "kv", ["kv", "namespace", "create", set.kv])
  if (kv) return kv
  const steps: string[][] = [["r2", "bucket", "create", set.r2]]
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
      `create: commit ${IDS_REL} and put the same ids in apps/brain/wrangler.jsonc for ${ctx.env}`,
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
  const rest = ctx.rest(ctx.policies.attachDomain)
  const problems: string[] = []
  await hostChecks(ctx, rest, problems)
  if (problems.length)
    return { ok: false, summary: `preflight host checks: ${problems.join("; ")}` }

  const script = `${ACCT}/workers/scripts/${set.worker}`
  const bodies = attachBodies()
  const cs = await rest.post(`${script}/domains/changeset?replace_state=true`, bodies.changeset)
  const result = field(cs.body, "result")
  const updated = field(result, "updated")
  const conflicting = field(result, "conflicting")
  if (!(cs.ok && Array.isArray(updated) && Array.isArray(conflicting)))
    return { ok: false, summary: `changeset failed (${cs.status})` }
  if (updated.some((d) => field(d, "modified") === true))
    return { ok: false, summary: "changeset: an existing custom domain would be modified" }
  if (conflicting.length) return { ok: false, summary: "changeset: conflicting DNS records" }

  const put = await rest.put(`${script}/domains/records`, bodies.records, "application/json")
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
  // Keyed by the target D1 id, so a spike load of the same directory never marks prod files done.
  const logPath = join(dir, `loaded.${ctx.set.ids.d1}.log`)
  const loaded = new Set(
    existsSync(logPath) ? readFileSync(logPath, "utf8").split("\n").filter(Boolean) : [],
  )
  let done = 0
  for (const f of files) {
    if (loaded.has(f)) {
      ctx.log(`d1-load-manifest: skip ${f} (in ${logPath})`)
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

/**
 * `d1-param-insert <file>`: the S6 fallback for rows too long for a SQL file. Each non-empty line
 * of <file> is one D1ParamStatement (types.ts), sent to the env's own D1 through REST /query with
 * bound params. Line numbers that succeed go to <file>.loaded.log and are skipped on a rerun.
 */
const d1ParamInsert = async (ctx: Ctx, fileArg: string): Promise<OpOutcome> => {
  const file = resolve(fileArg)
  if (!ctx.deps.exists(file)) throw new UsageError(`${file} does not exist`)
  ctx.guard(BRAIN_CONFIG)
  const rest = ctx.rest(ctx.policies.d1ParamInsert)
  const path = `${ACCT}/d1/database/${ctx.set.ids.d1}/query`
  const logPath = `${file}.loaded.${ctx.set.ids.d1}.log`
  const loaded = new Set(
    existsSync(logPath) ? readFileSync(logPath, "utf8").split("\n").filter(Boolean) : [],
  )
  const lines = readFileSync(file, "utf8").split("\n")
  let done = 0
  for (const [i, line] of lines.entries()) {
    const n = String(i + 1)
    if (!line.trim() || loaded.has(n)) continue
    const r = await rest.post(path, line)
    if (!(r.ok && field(r.body, "success") === true))
      return { ok: false, summary: `line ${n} failed (${r.status}); ${done} inserted this run` }
    appendFileSync(logPath, `${n}\n`)
    done++
  }
  return { ok: true, summary: `${done} statement(s) inserted into ${ctx.set.d1}` }
}

const emptyOrNew = (dir: string): boolean => !existsSync(dir) || readdirSync(dir).length === 0

/** export-legacy: d1-backup and r2-backup run in-process on a legacy-read client. */
const exportLegacy = async (ctx: Ctx, dirArg: string): Promise<OpOutcome> => {
  const dir = resolve(dirArg)
  if (!emptyOrNew(dir)) return { ok: false, summary: `${dir} is not empty` }
  mkdirSync(dir, { recursive: true })
  const rest = ctx.rest(ctx.policies.exportLegacy)
  const db = legacyD1()
  ctx.log(`export-legacy: D1 ${db.name} (${db.id})`)
  if (!(await backupD1(rest, ACCOUNT_ID, db.id, join(dir, "d1-the-brain.sqlite"), ctx.log)))
    return { ok: false, summary: "d1 backup: row counts differ" }
  ctx.log(`export-legacy: R2 ${LEGACY_PROD_BUCKET}`)
  if (!(await backupR2(rest, ACCOUNT_ID, LEGACY_PROD_BUCKET, join(dir, "r2"), ctx.log)))
    return { ok: false, summary: "r2 backup: some objects failed" }
  return { ok: true, summary: `exported the-brain and ${LEGACY_PROD_BUCKET} to ${dir}` }
}

/** readback: d1-backup in-process on a client that may only SELECT from the env's own D1. */
const readback = async (ctx: Ctx, outArg: string): Promise<OpOutcome> => {
  const out = resolve(outArg)
  if (existsSync(out)) return { ok: false, summary: `${out} already exists` }
  const ok = await backupD1(
    ctx.rest(ctx.policies.readback),
    ACCOUNT_ID,
    ctx.set.ids.d1,
    out,
    ctx.log,
  )
  return ok
    ? { ok: true, summary: `read back ${ctx.set.d1} to ${out}` }
    : { ok: false, summary: "readback: row counts differ" }
}

/**
 * `d1-select <sql>`: one SELECT against the env's own D1 through REST, rows printed as JSON lines.
 * Uses the readback policy, so the statement must be a single SELECT on this env's database.
 */
const d1SelectOp = async (ctx: Ctx, sql: string): Promise<OpOutcome> => {
  if (!sql.trim()) throw new UsageError("d1-select needs a SELECT statement")
  const rest = ctx.rest(ctx.policies.readback)
  const r = await rest.post(`${ACCT}/d1/database/${ctx.set.ids.d1}/query`, JSON.stringify({ sql }))
  const first = Array.isArray(field(r.body, "result")) ? (field(r.body, "result") as unknown[])[0] : undefined
  const rows = field(first, "results")
  if (!(r.ok && Array.isArray(rows))) return { ok: false, summary: `query failed (${r.status})` }
  for (const row of rows) ctx.log(JSON.stringify(row))
  return { ok: true, summary: `${rows.length} row(s)` }
}

const loadRun = async <T>(ctx: Ctx, file: string): Promise<T> => {
  const path = resolve(ctx.deps.repoRoot, "scripts", "v2", file)
  if (!ctx.deps.exists(path)) throw new Error(`${file}: not implemented yet`)
  const mod = await ctx.deps.importModule(path)
  const run = field(mod, "run")
  if (typeof run !== "function") throw new Error(`${file} does not export run`)
  return run as T
}

const r2Upload = async (ctx: Ctx, dir: string): Promise<OpOutcome> =>
  (await loadRun<R2UploadRun>(ctx, "r2-upload.ts"))({
    set: ctx.set,
    rest: ctx.rest(ctx.policies.r2Upload),
    dir: resolve(dir),
    log: ctx.log,
  })

const vectorsCopy = async (ctx: Ctx, dir: string): Promise<OpOutcome> =>
  (await loadRun<VectorsCopyRun>(ctx, "vectors-copy.ts"))({
    set: ctx.set,
    legacyRead: ctx.rest(ctx.policies.vectorsRead),
    rest: ctx.rest(ctx.policies.vectorsWrite),
    dir: resolve(dir),
    log: ctx.log,
  })

const auditCursors = async (ctx: Ctx, dir: string): Promise<OpOutcome> =>
  (await loadRun<AuditCursorsRun>(ctx, "audit-cursors.ts"))({
    set: ctx.set,
    rest: ctx.rest(ctx.policies.auditCursors),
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
    rest: ctx.rest(ctx.policies.check(name)),
    dir: resolve(dir),
    log: ctx.log,
  })
}

/** Every spike name in the set, refused unless it is a canonical SPIKE name and not a NEW one. */
export const assertSpikeOnly = (set: ResourceSet, prod: ResourceSet): void => {
  const canonical = new Set(namesOf({ ...SPIKE, ids: { d1: "", kv: "" } }))
  const prodNames = normSet(namesOf(prod))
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
    if (!canonical.has(n) || prodNames.has(normName(n)) || isLegacy(n))
      throw new RefusedError(`delete-spike: "${n}" is not a SPIKE name`)
  if (!set.ids.kv || prodNames.has(normName(set.ids.kv)) || isLegacy(set.ids.kv))
    throw new RefusedError("delete-spike: spike KV id missing or not a spike id")
}

const deleteSpike = async (ctx: Ctx): Promise<OpOutcome> => {
  const { set } = ctx
  if (ctx.env !== "spike") throw new RefusedError("delete-spike runs only with --env spike")
  assertSpikeOnly(set, ctx.deps.sets.prod)

  const first = await wranglerSteps(ctx, [
    // Cloudflare refuses to delete a Worker that is still a queue consumer (code 10064).
    ...set.queues.map((q) => ["queues", "consumer", "remove", q, set.worker]),
    ["delete", "--name", set.worker, "--force"],
    ...set.workflows.map((w) => ["workflows", "delete", w]),
    ...[...set.queues, ...set.dlqs].map((q) => ["queues", "delete", q]),
    ["d1", "delete", set.d1, "-y"],
  ])
  if (!first.ok) return first

  const rest = ctx.rest(ctx.policies.deleteSpike)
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
    takeLegacySnapshot(ctx.rest(ctx.policies.snapshot), resolve(dir ?? ""), ctx.log, ctx.deps.now),
  create: (ctx) => create(ctx),
  migrate: (ctx) => migrate(ctx),
  deploy: (ctx) => deploy(ctx),
  secret: (ctx, [name]) => secret(ctx, name ?? ""),
  "attach-domain": (ctx) => attachDomain(ctx),
  "d1-load-manifest": (ctx, [dir]) => d1LoadManifest(ctx, dir ?? ""),
  "d1-run": (ctx, [file]) => d1Run(ctx, file ?? ""),
  "d1-param-insert": (ctx, [file]) => d1ParamInsert(ctx, file ?? ""),
  "export-legacy": (ctx, [dir]) => exportLegacy(ctx, dir ?? ""),
  readback: (ctx, [out]) => readback(ctx, out ?? ""),
  "d1-select": (ctx, [sql]) => d1SelectOp(ctx, sql ?? ""),
  "r2-upload": (ctx, [dir]) => r2Upload(ctx, dir ?? ""),
  "vectors-copy": (ctx, [dir]) => vectorsCopy(ctx, dir ?? ""),
  "audit-cursors": (ctx, [dir]) => auditCursors(ctx, dir ?? ""),
  check: (ctx, [name, dir]) => check(ctx, name ?? "", dir ?? ""),
  "delete-spike": (ctx) => deleteSpike(ctx),
}

/** Ops that may run before the env's ids are recorded. */
const NO_IDS_NEEDED: ReadonlySet<Op> = new Set(["preflight", "create", "snapshot", "export-legacy"])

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
  try {
    assertCleanEnv(deps.baseEnv)
  } catch (e) {
    deps.log(`${op}: REFUSED: ${e instanceof Error ? e.message : String(e)}`)
    return 1
  }
  const ctx = makeCtx(env, deps)
  const ledger = fileLedger(deps.ledgerPath, deps.now)
  const target = [ctx.set.worker, ...args].join(" ")
  const redact = (s: string): string => {
    const t = ctx.token.current()
    return t ? s.replaceAll(t, "<redacted>") : s
  }
  try {
    if (!(NO_IDS_NEEDED.has(op) || (ctx.set.ids.d1 && ctx.set.ids.kv)))
      throw new RefusedError(
        `${env} D1 and KV ids are not recorded in ${IDS_REL}; run create first`,
      )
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
