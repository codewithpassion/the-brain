// Every Cloudflare name the v2 tooling may touch (docs/single-worker-hei-dev-plan.md, 0.2).
// NEW and SPIKE are exact name sets. Compare names by set membership, never by prefix: every
// SPIKE name also starts with `brain-v2-`.
//
// Ids live in ids.json next to this file. `run.ts create --env <env>` writes them there; commit
// the file afterwards. The guard fails while an id is empty, and every op except preflight,
// create, snapshot and export-legacy refuses to run until the env's ids are recorded.
//
// Refusal compares normalised values (normName): case-insensitive, and hex ids without dashes.
// Allowing compares exact strings, so normalising never widens what is allowed.

import { readFileSync } from "node:fs"
import { join } from "node:path"

export const ACCOUNT_ID = "a12823016aa16d0a8dd2678b258bd751"
/** Prefix of every account-scoped REST path. */
export const ACCT = `/accounts/${ACCOUNT_ID}`
export const ZONE = "hei.dev"
export const HOST = "brain.hei.dev"

/** The shared AI Gateway (ruling 41). Read-only use; never created, changed or deleted. */
export const AI_GATEWAY_ID = "default"

export const QUEUE_KINDS = ["backfill", "reembed", "vault-events", "notion-events"] as const
export const WORKFLOW_KINDS = [
  "batch-ingest",
  "session-promote",
  "entity-extraction",
  "enumerator",
  "dream",
] as const
export const METADATA_INDEXES = ["scope", "team_id", "visibility", "embedding_model"] as const

export type EnvName = "spike" | "prod"

export interface ResourceSet {
  readonly env: EnvName
  readonly worker: string
  readonly d1: string
  readonly r2: string
  /** KV namespace title passed to `wrangler kv namespace create`. */
  readonly kv: string
  readonly vectorize: { readonly chunks: string; readonly entities: string }
  /** The four queues, in QUEUE_KINDS order. */
  readonly queues: readonly string[]
  /** The four dead-letter queues, `<queue>-dlq`, in QUEUE_KINDS order. */
  readonly dlqs: readonly string[]
  readonly workflows: readonly string[]
  /** Custom-domain hostname; only production has one. */
  readonly host: string | null
  readonly ids: { readonly d1: string; readonly kv: string }
}

const layout = (
  env: EnvName,
  prefix: string,
  host: string | null,
  ids: ResourceSet["ids"],
): ResourceSet => {
  const queues = QUEUE_KINDS.map((k) => `${prefix}-${k}`)
  return {
    env,
    worker: prefix,
    d1: prefix,
    r2: `${prefix}-bodies`,
    kv: `${prefix}-oauth`,
    vectorize: { chunks: `${prefix}-chunks`, entities: `${prefix}-entities` },
    queues,
    dlqs: queues.map((q) => `${q}-dlq`),
    workflows: WORKFLOW_KINDS.map((k) => `${prefix}-${k}`),
    host,
    ids,
  }
}

export type RecordedIds = Record<EnvName, ResourceSet["ids"]>

export const IDS_FILE = join(import.meta.dir, "ids.json")
const D1_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const KV_ID = /^[0-9a-f]{32}$/

/** Parses ids.json. Each id is "" (not created yet) or a lower-case D1 uuid / 32-hex KV id. */
export const parseIds = (text: string): RecordedIds => {
  const raw: unknown = JSON.parse(text)
  const pick = (env: EnvName): ResourceSet["ids"] => {
    const e: unknown = typeof raw === "object" && raw !== null ? Reflect.get(raw, env) : undefined
    const d1: unknown = typeof e === "object" && e !== null ? Reflect.get(e, "d1") : undefined
    const kv: unknown = typeof e === "object" && e !== null ? Reflect.get(e, "kv") : undefined
    if (!(typeof d1 === "string" && (d1 === "" || D1_ID.test(d1))))
      throw new Error(`ids.json: ${env}.d1 must be "" or a lower-case uuid`)
    if (!(typeof kv === "string" && (kv === "" || KV_ID.test(kv))))
      throw new Error(`ids.json: ${env}.kv must be "" or 32 lower-case hex digits`)
    return { d1, kv }
  }
  return { spike: pick("spike"), prod: pick("prod") }
}

const RECORDED = parseIds(readFileSync(IDS_FILE, "utf8"))

export const NEW: ResourceSet = layout("prod", "brain-v2", HOST, RECORDED.prod)
export const SPIKE: ResourceSet = layout("spike", "brain-v2-spike", null, RECORDED.spike)

/** Comparison form for refusals: lower case, and a hex id (uuid or 32 hex) without dashes. */
export const normName = (s: string): string => {
  const lower = s.toLowerCase()
  const bare = lower.replaceAll("-", "")
  return /^[0-9a-f]{32}$/.test(bare) ? bare : lower
}

export const normSet = (values: Iterable<string>): ReadonlySet<string> =>
  new Set([...values].map(normName))

/** Every resource name in a set (the strings a guard or runner compares against). */
export const namesOf = (set: ResourceSet): string[] => {
  const names = [
    set.worker,
    set.d1,
    set.r2,
    set.kv,
    set.vectorize.chunks,
    set.vectorize.entities,
    ...set.queues,
    ...set.dlqs,
    ...set.workflows,
    ...(set.ids.d1 ? [set.ids.d1] : []),
    ...(set.ids.kv ? [set.ids.kv] : []),
  ]
  if (set.host) names.push(set.host)
  return names
}

/**
 * The production part of LEGACY: what export-legacy, vectors-copy and precopy-assert read.
 * These names are in LEGACY too, so they stay refused everywhere else.
 */
export const LEGACY_PROD = {
  d1: { name: "the-brain", id: "597cc1a7-bca6-4687-8b1a-f9bb1082b37d" },
  r2: "the-brain-bodies",
  vectorize: { chunks: "brain-chunks", entities: "brain-entities" },
} as const

/** Protected resources (plan, "Hard constraint"). Nothing may write to these. */
export const LEGACY = {
  account: ACCOUNT_ID,
  workers: ["brain-api", "brain-dashboard", "brain-api-staging", "hei-dev"],
  d1: [LEGACY_PROD.d1, { name: "the-brain-staging", id: "bea1a27f-8815-45ab-9c00-5e1ada124be3" }],
  r2: [LEGACY_PROD.r2, "the-brain-bodies-staging"],
  kvIds: ["3d8b770bd7424fca8f692667a756f416", "fc04b1fd751b491bb7578a0d645e318f"],
  vectorize: [
    LEGACY_PROD.vectorize.chunks,
    LEGACY_PROD.vectorize.entities,
    "brain-chunks-staging",
    "brain-entities-staging",
  ],
  queues: QUEUE_KINDS.flatMap((k) => [`brain-${k}`, `brain-${k}-dlq`]),
  workflows: [...WORKFLOW_KINDS],
  services: ["control-plane-engine-production", "control-plane-engine-staging"],
  aiGateway: AI_GATEWAY_ID,
  zone: ZONE,
} as const

/**
 * LEGACY values that must never appear in an argv element, a URL path segment or a config
 * string. Three LEGACY entries are deliberately left out, because a valid target must name them:
 * the shared account id (every REST path and `account_id`), the shared AI Gateway `default`
 * (`vars.AI_GATEWAY_ID`, ruling 41) and the zone `hei.dev` (attach-domain). Those three are
 * protected by the runner only ever building read calls or new-name writes against them.
 */
export const LEGACY_REFUSED: ReadonlySet<string> = new Set([
  ...LEGACY.workers,
  ...LEGACY.d1.flatMap((d) => [d.name, d.id]),
  ...LEGACY.r2,
  ...LEGACY.kvIds,
  ...LEGACY.vectorize,
  ...LEGACY.queues,
  ...LEGACY.workflows,
  ...LEGACY.services,
])

/** LEGACY_REFUSED in normName form; test membership with `LEGACY_NORM.has(normName(v))`. */
export const LEGACY_NORM: ReadonlySet<string> = normSet(LEGACY_REFUSED)
export const isLegacy = (v: string): boolean => LEGACY_NORM.has(normName(v))

/** Rules for apps/api/wrangler.test.jsonc (ruling 10): test-only, never deployed. */
export const TEST = {
  namePrefix: "brain-test",
  /** Placeholder ids are made only of zeros (dashes allowed for the D1 uuid form). */
  placeholderId: /^[0-]*0[0-]*$/,
} as const
