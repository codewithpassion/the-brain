// Shared fixtures for guard.test.ts and run.test.ts. Ids are fake; nothing here touches Cloudflare.

import type { GuardSets } from "./guard"
import { ACCOUNT_ID, NEW, type ResourceSet, SPIKE } from "./resources"

export const IDS = {
  spike: { d1: "11111111-1111-4111-8111-111111111111", kv: "11111111111111111111111111111111" },
  prod: { d1: "22222222-2222-4222-8222-222222222222", kv: "22222222222222222222222222222222" },
} as const

export const SETS: GuardSets = {
  prod: { ...NEW, ids: IDS.prod },
  spike: { ...SPIKE, ids: IDS.spike },
}

export type Config = Record<string, unknown>

const consumer = (queue: string, concurrency: number): Config => ({
  queue,
  max_batch_size: 10,
  max_batch_timeout: 30,
  max_retries: 5,
  max_concurrency: concurrency,
  retry_delay: 30,
  dead_letter_queue: `${queue}-dlq`,
})

const classes = [
  ["BATCH_INGEST", "BatchIngestWorkflow"],
  ["SESSION_PROMOTE", "SessionPromoteWorkflow"],
  ["ENTITY_EXTRACTION", "EntityExtractionWorkflow"],
  ["ENUMERATOR", "EnumeratorWorkflow"],
  ["DREAM", "DreamWorkflow"],
] as const
const producerBindings = [
  "BACKFILL_QUEUE",
  "REEMBED_QUEUE",
  "VAULT_EVENTS_QUEUE",
  "NOTION_EVENTS_QUEUE",
]

/** A source config (apps/brain/wrangler.jsonc shape, plan 5.2) for one resource set. */
export const configFor = (set: ResourceSet): Config => {
  const origin = set.host
    ? `https://${set.host}`
    : `https://${set.worker}.dominik-fretz.workers.dev`
  return {
    $schema: "node_modules/wrangler/config-schema.json",
    name: set.worker,
    main: "src/server.ts",
    account_id: ACCOUNT_ID,
    compatibility_date: "2026-06-01",
    compatibility_flags: ["nodejs_compat", "nodejs_compat_populate_process_env"],
    observability: { enabled: true },
    workers_dev: set.env === "spike",
    ...(set.env === "prod" ? { preview_urls: false } : {}),
    d1_databases: [
      {
        binding: "DB",
        database_name: set.d1,
        database_id: set.ids.d1,
        migrations_dir: "../../packages/db/drizzle",
      },
    ],
    r2_buckets: [{ binding: "BODIES", bucket_name: set.r2 }],
    kv_namespaces: [{ binding: "OAUTH_KV", id: set.ids.kv }],
    ai: { binding: "AI" },
    vectorize: [
      { binding: "CHUNK_INDEX", index_name: set.vectorize.chunks },
      { binding: "ENTITY_INDEX", index_name: set.vectorize.entities },
    ],
    queues: {
      producers: set.queues.map((queue, i) => ({ binding: producerBindings[i], queue })),
      consumers: set.queues.map((q, i) => consumer(q, i === 3 ? 1 : 10)),
    },
    workflows: set.workflows.map((name, i) => ({
      name,
      binding: classes[i]?.[0],
      class_name: classes[i]?.[1],
    })),
    durable_objects: { bindings: [{ name: "BRAIN_MCP", class_name: "BrainMCP" }] },
    migrations: [{ tag: "v1", new_sqlite_classes: ["BrainMCP"] }],
    triggers: { crons: [] },
    vars: {
      CLERK_FRONTEND_API: "electric-bonefish-70.clerk.accounts.dev",
      CLERK_PUBLISHABLE_KEY: "pk_test_ZWxlY3RyaWMtYm9uZWZpc2gtNzAuY2xlcmsuYWNjb3VudHMuZGV2JA",
      AI_GATEWAY_ID: "default",
      AI_PROVIDER: "@cf",
      DASHBOARD_URL: origin,
      API_URL: `${origin}/api`,
    },
  }
}

/**
 * The built dist/server/wrangler.json shape: the source config plus the metadata and empty
 * binding defaults @cloudflare/vite-plugin writes (key list taken from a real artifact built by
 * the same plugin in a sibling project).
 */
export const artifactFor = (set: ResourceSet): Config => {
  const { $schema: _schema, ...rest } = configFor(set)
  return {
    configPath: "/repo/apps/brain/wrangler.jsonc",
    userConfigPath: "/repo/apps/brain/wrangler.jsonc",
    topLevelName: set.worker,
    definedEnvironments: [],
    legacy_env: true,
    jsx_factory: "React.createElement",
    jsx_fragment: "React.Fragment",
    rules: [{ type: "ESModule", globs: ["**/*.js", "**/*.mjs"] }],
    ...rest,
    main: "index.js",
    triggers: { crons: [] },
    assets: { directory: "../client" },
    limits: {},
    exports: {},
    cloudchamber: {},
    send_email: [],
    connect: [],
    ai_search_namespaces: [],
    ai_search: [],
    agent_memory: [],
    hyperdrive: [],
    services: [],
    analytics_engine_datasets: [],
    dispatch_namespaces: [],
    mtls_certificates: [],
    pipelines: [],
    k2: [],
    secrets_store_secrets: [],
    artifacts: [],
    unsafe_hello_world: [],
    flagship: [],
    worker_loaders: [],
    ratelimits: [],
    vpc_services: [],
    vpc_networks: [],
    logfwdr: { bindings: [] },
    upload_source_maps: true,
    python_modules: { exclude: ["**/*.pyc"] },
    dev: {
      ip: "localhost",
      local_protocol: "http",
      upstream_protocol: "http",
      enable_containers: true,
    },
    no_bundle: true,
  }
}

export const clone = <T>(v: T): T => structuredClone(v)
