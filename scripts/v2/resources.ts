// Every Cloudflare name the v2 tooling may touch (docs/single-worker-hei-dev-plan.md, 0.2).
// NEW and SPIKE are exact name sets. Compare names by set membership, never by prefix: every
// SPIKE name also starts with `brain-v2-`.
//
// Ids: fill `ids.d1` and `ids.kv` after `run.ts create --env <env>` prints them, and commit.
// The guard fails while an id is empty, so nothing deploys against an unrecorded resource.

export const ACCOUNT_ID = "a12823016aa16d0a8dd2678b258bd751"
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

export const NEW: ResourceSet = layout("prod", "brain-v2", HOST, { d1: "", kv: "" })
export const SPIKE: ResourceSet = layout("spike", "brain-v2-spike", null, { d1: "", kv: "" })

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

/** Protected resources (plan, "Hard constraint"). Nothing may write to these. */
export const LEGACY = {
  account: ACCOUNT_ID,
  workers: ["brain-api", "brain-dashboard", "brain-api-staging", "hei-dev"],
  d1: [
    { name: "the-brain", id: "597cc1a7-bca6-4687-8b1a-f9bb1082b37d" },
    { name: "the-brain-staging", id: "bea1a27f-8815-45ab-9c00-5e1ada124be3" },
  ],
  r2: ["the-brain-bodies", "the-brain-bodies-staging"],
  kvIds: ["3d8b770bd7424fca8f692667a756f416", "fc04b1fd751b491bb7578a0d645e318f"],
  vectorize: ["brain-chunks", "brain-entities", "brain-chunks-staging", "brain-entities-staging"],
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

/** Rules for apps/api/wrangler.test.jsonc (ruling 10): test-only, never deployed. */
export const TEST = {
  namePrefix: "brain-test",
  /** Placeholder ids are made only of zeros (dashes allowed for the D1 uuid form). */
  placeholderId: /^[0-]*0[0-]*$/,
} as const

export const setFor = (env: EnvName): ResourceSet => (env === "prod" ? NEW : SPIKE)
export const otherSetFor = (env: EnvName): ResourceSet => (env === "prod" ? SPIKE : NEW)
