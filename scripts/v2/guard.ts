// Config guard (docs/single-worker-hei-dev-plan.md, 0.2 and rulings 10, 12, 28, 37, 41).
// Usage: bun scripts/v2/guard.ts <wrangler.jsonc | wrangler.json> --env spike|prod|test
//
// Reads JSONC (apps/brain/wrangler.jsonc, apps/api/wrangler.test.jsonc) or plain JSON (the
// built apps/brain/dist/server/wrangler.json) and checks it field by field against the selected
// set only. Exit 0 and "guard: ok" on pass; exit 1 with one line per failure otherwise.
//
// Top-level keys fall into three groups:
// - JUDGED: checked by a rule below (account, name, bindings, routes, triggers, vars, ...).
// - IGNORED_METADATA: build and tooling metadata that cannot bind a resource or route traffic.
//   @cloudflare/vite-plugin writes most of these into dist/server/wrangler.json.
// - anything else: must be empty (absent, null, false, "", [] or an object of empty values).
//   The built artifact lists every binding kind with an empty default (`services: []`,
//   `logfwdr: { bindings: [] }`, `unsafe_hello_world: []`, ...). An unknown or future binding
//   kind with content fails here, so the allowed-binding list is default-deny.
// Every string anywhere in the file, ignored keys included, is also compared against LEGACY and
// against the other environment's names, case-insensitively and with hex ids compared without
// dashes (resources.ts normName). Any nested `preview_*` key (preview_id, preview_database_id,
// preview_bucket_name) fails: those point `wrangler dev` at a second resource.

import { readFileSync } from "node:fs"
import { JSONC } from "bun"
import { isRec as isRecord } from "./json"
import {
  ACCOUNT_ID,
  AI_GATEWAY_ID,
  type EnvName,
  HOST,
  isLegacy,
  LEGACY_REFUSED,
  NEW,
  namesOf,
  normName,
  normSet,
  type ResourceSet,
  SPIKE,
  TEST,
} from "./resources"

export type GuardEnv = EnvName | "test"

export interface GuardSets {
  readonly prod: ResourceSet
  readonly spike: ResourceSet
}

/** Public origin of each deployable env; the test config has none. */
export const ENV_ORIGIN: Readonly<Partial<Record<string, string>>> = {
  prod: `https://${HOST}`,
  spike: "https://brain-v2-spike.dominik-fretz.workers.dev",
}

export const DEFAULT_SETS: GuardSets = { prod: NEW, spike: SPIKE }

/** Keys the guard does not judge (they still go through the string scan). */
export const IGNORED_METADATA: ReadonlySet<string> = new Set([
  "$schema",
  "configPath",
  "userConfigPath",
  "topLevelName",
  "definedEnvironments",
  "targetEnvironment",
  "legacy_env",
  "send_metrics",
  "dev",
  "compatibility_date",
  "compatibility_flags",
  "main",
  "rules",
  "no_bundle",
  "minify",
  "keep_names",
  "find_additional_modules",
  "preserve_file_names",
  "base_dir",
  "tsconfig",
  "jsx_factory",
  "jsx_fragment",
  "alias",
  "define",
  "upload_source_maps",
  "observability",
  "logpush",
  "limits",
  "placement",
  "python_modules",
  "keep_vars",
  "compliance_region",
])

const JUDGED: ReadonlySet<string> = new Set([
  "account_id",
  "name",
  "workers_dev",
  "triggers",
  "vars",
  "d1_databases",
  "kv_namespaces",
  "r2_buckets",
  "vectorize",
  "queues",
  "workflows",
  "durable_objects",
  "ai",
  "assets",
  "previews",
  "env",
  "routes",
  "route",
  "services",
  "tail_consumers",
  "streaming_tail_consumers",
  "dispatch_namespaces",
  "migrations",
  "preview_urls",
])

/** Ruling 29 and plan 5.2: config the merged Worker must not carry, in any environment. */
const REFUSED_VAR = /^(HB_|MEET_|NOTION_|OPENAI_)|^BRAIN_API_URL$/

/** Keys that must be empty in every environment, with a specific message. */
const FORBIDDEN: readonly string[] = [
  "routes",
  "route",
  "services",
  "tail_consumers",
  "streaming_tail_consumers",
  "dispatch_namespaces",
  "env",
]

const PROD_CRONS = ["*/5 * * * *", "0 3 * * *"]
const SPIKE_CRONS = ["*/5 * * * *"]

type Rec = Record<string, unknown>

/** Empty means absent for every rule: undefined, null, false, "", [] or an object of empties. */
export const isEmpty = (v: unknown): boolean => {
  if (v === undefined || v === null || v === false || v === "") return true
  if (Array.isArray(v)) return v.length === 0
  if (isRecord(v)) return Object.values(v).every(isEmpty)
  return false
}

const asArray = (v: unknown): unknown[] => (Array.isArray(v) ? v : isEmpty(v) ? [] : [v])

const strField = (v: unknown, key: string): string | undefined => {
  if (!isRecord(v)) return undefined
  const f = v[key]
  return typeof f === "string" ? f : undefined
}

/** Walks every value; calls `onString` for each string and `onKey` for each object key. */
const walk = (
  v: unknown,
  path: string,
  onString: (s: string, path: string) => void,
  onKey: (key: string, value: unknown, path: string) => void,
): void => {
  if (typeof v === "string") onString(v, path)
  else if (Array.isArray(v))
    for (const [i, x] of v.entries()) walk(x, `${path}[${i}]`, onString, onKey)
  else if (isRecord(v))
    for (const [k, x] of Object.entries(v)) {
      const p = path ? `${path}.${k}` : k
      onKey(k, x, p)
      walk(x, p, onString, onKey)
    }
}

const compareSet = (
  errors: string[],
  label: string,
  actual: readonly (string | undefined)[],
  expected: readonly string[],
): void => {
  const missingName = actual.filter((a) => a === undefined).length
  if (missingName) errors.push(`${label}: ${missingName} entr(y/ies) without a name`)
  const names = actual.filter((a): a is string => a !== undefined)
  const dupes = names.filter((n, i) => names.indexOf(n) !== i)
  if (dupes.length) errors.push(`${label}: duplicate ${dupes.join(", ")}`)
  const extra = names.filter((n) => !expected.includes(n))
  if (extra.length) errors.push(`${label}: not in this env's set: ${extra.join(", ")}`)
  const missing = expected.filter((e) => !names.includes(e))
  if (missing.length) errors.push(`${label}: missing ${missing.join(", ")}`)
}

/** Names refused under `env`: the other env's whole set (both for "test"), in normName form. */
export const otherNames = (env: GuardEnv, sets: GuardSets): ReadonlySet<string> => {
  if (env === "prod") return normSet(namesOf(sets.spike))
  if (env === "spike") return normSet(namesOf(sets.prod))
  return normSet([...namesOf(sets.prod), ...namesOf(sets.spike)])
}

/** Durable Object migrations: only `{ tag, new_sqlite_classes: ["BrainMCP"] }` entries. */
const checkMigrations = (migrations: unknown, errors: string[]): void => {
  if (isEmpty(migrations)) return
  if (!Array.isArray(migrations)) {
    errors.push("migrations: must be a list")
    return
  }
  for (const [i, m] of migrations.entries()) {
    const shapeOk =
      isRecord(m) &&
      typeof m.tag === "string" &&
      Array.isArray(m.new_sqlite_classes) &&
      m.new_sqlite_classes.length === 1 &&
      m.new_sqlite_classes[0] === "BrainMCP" &&
      Object.keys(m).every((k) => k === "tag" || k === "new_sqlite_classes")
    if (!shapeOk)
      errors.push(
        `migrations[${i}]: only { tag, new_sqlite_classes: ["BrainMCP"] } is allowed (no transferred, renamed or deleted classes)`,
      )
  }
}

/** Refused var keys; LEGACY names inside values; workers.dev values under prod. */
const checkVars = (vars: unknown, label: string, env: GuardEnv, errors: string[]): void => {
  if (!isRecord(vars)) return
  for (const [k, v] of Object.entries(vars)) {
    if (REFUSED_VAR.test(k))
      errors.push(
        `${label}.${k}: HB_*, MEET_*, NOTION_*, OPENAI_* and BRAIN_API_URL are not allowed`,
      )
    walk(
      v,
      `${label}.${k}`,
      (str, path) => {
        const lower = str.toLowerCase()
        const hit = [...LEGACY_REFUSED].find((n) => lower.includes(n.toLowerCase()))
        if (hit) errors.push(`${path}: contains LEGACY name "${hit}"`)
        if (env === "prod" && lower.includes("workers.dev"))
          errors.push(`${path}: a workers.dev URL is not allowed under prod`)
      },
      () => {},
    )
  }
}

const checkCommon = (cfg: Rec, env: GuardEnv, sets: GuardSets, errors: string[]): void => {
  const refusedOther = otherNames(env, sets)
  walk(
    cfg,
    "",
    (s, path) => {
      // Binding and class names are code identifiers (DREAM, ENUMERATOR), not resource names,
      // so they are compared exactly; every other string is compared in normName form.
      const identifier = /\.(binding|class_name)$/.test(path)
      if (identifier ? LEGACY_REFUSED.has(s) : isLegacy(s))
        errors.push(`${path}: LEGACY value "${s}"`)
      if (refusedOther.has(normName(s)))
        errors.push(`${path}: "${s}" belongs to another environment`)
    },
    (key, value, path) => {
      if (key === "remote" && value === true) errors.push(`${path}: remote: true is not allowed`)
      if (key === "script_name") errors.push(`${path}: script_name is not allowed`)
      if (key.startsWith("preview_") && path !== key)
        errors.push(`${path}: preview_* fields are not allowed`)
    },
  )
  checkMigrations(cfg.migrations, errors)
  checkVars(cfg.vars, "vars", env, errors)
  if (isRecord(cfg.previews)) checkVars(cfg.previews.vars, "previews.vars", env, errors)
  // Absent is not enough: wrangler then leaves the account's previews setting as it is.
  if (env === "prod" && cfg.preview_urls !== false)
    errors.push("preview_urls: must be false under prod")

  for (const key of Object.keys(cfg)) {
    if (JUDGED.has(key) || IGNORED_METADATA.has(key)) continue
    if (!isEmpty(cfg[key])) errors.push(`${key}: binding kind or key not on the allowed list`)
  }
  for (const key of FORBIDDEN) {
    if (!isEmpty(cfg[key])) errors.push(`${key}: must be absent or empty`)
  }

  const vars = cfg.vars
  if (!isRecord(vars) || vars.AI_GATEWAY_ID !== AI_GATEWAY_ID)
    errors.push(`vars.AI_GATEWAY_ID: must be "${AI_GATEWAY_ID}"`)
  // DAV hrefs and upload URLs are built from API_URL, so it must be this env's origin plus /api.
  const origin = ENV_ORIGIN[env]
  if (origin !== undefined && isRecord(vars)) {
    if (vars.API_URL !== `${origin}/api`) errors.push(`vars.API_URL: must be "${origin}/api"`)
    if (vars.DASHBOARD_URL !== origin) errors.push(`vars.DASHBOARD_URL: must be "${origin}"`)
  }

  const assets = cfg.assets
  if (isRecord(assets) && !isEmpty(assets.binding))
    errors.push("assets.binding: an assets binding is not on the allowed list")

  const previews = cfg.previews
  if (isRecord(previews))
    for (const [k, v] of Object.entries(previews))
      if (k !== "vars" && !isEmpty(v)) errors.push(`previews.${k}: only previews.vars is allowed`)

  const ai = cfg.ai
  if (!isEmpty(ai)) {
    if (!isRecord(ai)) errors.push("ai: must be an object")
    else
      for (const k of Object.keys(ai))
        if (k !== "binding" && !isEmpty(ai[k])) errors.push(`ai.${k}: not allowed`)
  }

  const durable = cfg.durable_objects
  if (!isEmpty(durable)) {
    const bindings = isRecord(durable) ? asArray(durable.bindings) : []
    const onlyMcp =
      bindings.length === 1 &&
      strField(bindings[0], "name") === "BRAIN_MCP" &&
      strField(bindings[0], "class_name") === "BrainMCP" &&
      isRecord(bindings[0]) &&
      Object.keys(bindings[0]).every((k) => k === "name" || k === "class_name")
    if (!onlyMcp) errors.push("durable_objects: only { name: BRAIN_MCP, class_name: BrainMCP }")
    if (isRecord(durable))
      for (const k of Object.keys(durable))
        if (k !== "bindings" && !isEmpty(durable[k]))
          errors.push(`durable_objects.${k}: not allowed`)
  }

  const queues = cfg.queues
  if (isRecord(queues))
    for (const k of Object.keys(queues))
      if (k !== "producers" && k !== "consumers" && !isEmpty(queues[k]))
        errors.push(`queues.${k}: not allowed`)
}

const crons = (cfg: Rec, errors: string[]): string[] => {
  const t = cfg.triggers
  if (isEmpty(t)) return []
  if (!isRecord(t)) {
    errors.push("triggers: must be an object")
    return []
  }
  for (const k of Object.keys(t))
    if (k !== "crons" && !isEmpty(t[k])) errors.push(`triggers.${k}: not allowed`)
  const list = asArray(t.crons)
  if (!list.every((c) => typeof c === "string")) errors.push("triggers.crons: must be strings")
  return list.filter((c): c is string => typeof c === "string")
}

const sameList = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((x, i) => x === b[i])

const checkTarget = (cfg: Rec, own: ResourceSet, errors: string[]): void => {
  if (cfg.account_id !== ACCOUNT_ID) errors.push(`account_id: must be ${ACCOUNT_ID}`)
  if (cfg.name !== own.worker) errors.push(`name: must be "${own.worker}"`)

  const d1 = asArray(cfg.d1_databases)
  if (d1.length !== 1) errors.push(`d1_databases: exactly one entry (DB → ${own.d1})`)
  for (const db of d1) {
    if (strField(db, "binding") !== "DB") errors.push("d1_databases: binding must be DB")
    if (strField(db, "database_name") !== own.d1)
      errors.push(`d1_databases: database_name must be "${own.d1}"`)
    if (!own.ids.d1)
      errors.push(`d1_databases: D1 id for ${own.env} is not recorded in resources.ts`)
    else if (strField(db, "database_id") !== own.ids.d1)
      errors.push(`d1_databases: database_id must be ${own.ids.d1}`)
  }

  const kv = asArray(cfg.kv_namespaces)
  if (kv.length !== 1) errors.push("kv_namespaces: exactly one entry (OAUTH_KV)")
  for (const ns of kv) {
    if (!own.ids.kv)
      errors.push(`kv_namespaces: KV id for ${own.env} is not recorded in resources.ts`)
    else if (strField(ns, "id") !== own.ids.kv)
      errors.push(`kv_namespaces: id must be ${own.ids.kv}`)
  }

  const r2 = asArray(cfg.r2_buckets)
  compareSet(
    errors,
    "r2_buckets",
    r2.map((b) => strField(b, "bucket_name")),
    [own.r2],
  )
  compareSet(
    errors,
    "vectorize",
    asArray(cfg.vectorize).map((v) => strField(v, "index_name")),
    [own.vectorize.chunks, own.vectorize.entities],
  )

  const queues = isRecord(cfg.queues) ? cfg.queues : {}
  compareSet(
    errors,
    "queues.producers",
    asArray(queues.producers).map((p) => strField(p, "queue")),
    own.queues,
  )
  const consumers = asArray(queues.consumers)
  compareSet(
    errors,
    "queues.consumers",
    consumers.map((c) => strField(c, "queue")),
    own.queues,
  )
  for (const c of consumers) {
    const q = strField(c, "queue")
    const dlq = strField(c, "dead_letter_queue")
    if (q && dlq !== `${q}-dlq`)
      errors.push(`queues.consumers[${q}]: dead_letter_queue must be ${q}-dlq`)
  }

  compareSet(
    errors,
    "workflows",
    asArray(cfg.workflows).map((w) => strField(w, "name")),
    own.workflows,
  )

  const workersDev = own.env === "spike"
  if (cfg.workers_dev !== workersDev)
    errors.push(`workers_dev: must be ${workersDev} for ${own.env}`)

  // An absent `triggers` key leaves the Worker's current schedule in place (seen on the spike,
  // 2026-12-01), so pausing the crons needs an explicit empty list.
  if (!isRecord(cfg.triggers) || !Array.isArray(cfg.triggers.crons))
    errors.push('triggers: must be present, e.g. { "crons": [] } to clear the schedule')
  const list = crons(cfg, errors)
  const allowed = own.env === "prod" ? PROD_CRONS : SPIKE_CRONS
  if (list.length && !sameList(list, allowed))
    errors.push(`triggers.crons: absent or exactly ${JSON.stringify(allowed)} for ${own.env}`)
}

const checkTest = (cfg: Rec, errors: string[]): void => {
  const prefixed = (label: string, name: string | undefined): void => {
    if (!name?.startsWith(TEST.namePrefix))
      errors.push(`${label}: "${name}" must start with ${TEST.namePrefix}`)
  }
  const placeholder = (label: string, id: string | undefined): void => {
    if (!(id && TEST.placeholderId.test(id)))
      errors.push(`${label}: id must be an all-zero placeholder`)
  }
  if (cfg.account_id !== undefined) errors.push("account_id: must be absent in the test config")
  prefixed("name", typeof cfg.name === "string" ? cfg.name : undefined)
  for (const db of asArray(cfg.d1_databases)) {
    prefixed("d1_databases", strField(db, "database_name"))
    placeholder("d1_databases", strField(db, "database_id"))
  }
  for (const ns of asArray(cfg.kv_namespaces)) placeholder("kv_namespaces", strField(ns, "id"))
  for (const b of asArray(cfg.r2_buckets)) prefixed("r2_buckets", strField(b, "bucket_name"))
  for (const v of asArray(cfg.vectorize)) prefixed("vectorize", strField(v, "index_name"))
  const queues = isRecord(cfg.queues) ? cfg.queues : {}
  for (const p of asArray(queues.producers)) prefixed("queues.producers", strField(p, "queue"))
  for (const c of asArray(queues.consumers)) {
    prefixed("queues.consumers", strField(c, "queue"))
    const dlq = strField(c, "dead_letter_queue")
    if (dlq !== undefined) prefixed("queues.consumers.dead_letter_queue", dlq)
  }
  for (const w of asArray(cfg.workflows)) prefixed("workflows", strField(w, "name"))
  if (crons(cfg, errors).length) errors.push("triggers: the test config has no crons")
}

/** Returns one message per failure; an empty list means the config passes. */
export const checkConfig = (
  config: unknown,
  env: GuardEnv,
  sets: GuardSets = DEFAULT_SETS,
): string[] => {
  if (!isRecord(config)) return ["config: not a JSON object"]
  const errors: string[] = []
  checkCommon(config, env, sets, errors)
  if (env === "test") checkTest(config, errors)
  else checkTarget(config, env === "prod" ? sets.prod : sets.spike, errors)
  return errors
}

/** Parses JSONC or JSON (comments and trailing commas allowed). */
export const parseConfig = (text: string): unknown => JSONC.parse(text)

export const guardFile = (
  path: string,
  env: GuardEnv,
  sets: GuardSets = DEFAULT_SETS,
): string[] => {
  let parsed: unknown
  try {
    parsed = parseConfig(readFileSync(path, "utf8"))
  } catch (e) {
    return [`${path}: cannot read or parse (${String(e)})`]
  }
  return checkConfig(parsed, env, sets)
}

export const parseGuardEnv = (v: string | undefined): GuardEnv | null =>
  v === "spike" || v === "prod" || v === "test" ? v : null

if (import.meta.main) {
  const args = process.argv.slice(2)
  const i = args.indexOf("--env")
  const env = parseGuardEnv(i >= 0 ? args[i + 1] : undefined)
  const file = args.find((a, j) => !a.startsWith("--") && j !== i + 1)
  if (!(env && file)) {
    console.error("usage: bun scripts/v2/guard.ts <wrangler-json> --env spike|prod|test")
    process.exit(2)
  }
  const errors = guardFile(file, env)
  for (const e of errors) console.error(`guard: ${e}`)
  if (errors.length) process.exit(1)
  console.log(`guard: ok (${file}, ${env})`)
}
