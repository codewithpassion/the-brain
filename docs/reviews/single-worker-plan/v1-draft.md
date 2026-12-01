# Plan: one Worker on hei.dev, API under /api

Status: draft v1 (2026-12-01), written for review.

## Goal

Run the Brain as one new Cloudflare Worker on a hei.dev subdomain. The dashboard serves `/`, the
API serves `/api/*`, and MCP sits at `/api/mcp`. The new deployment gets its own D1, R2, KV,
Vectorize, queues and Workflows, filled with a copy of today's data. The CLI and the Obsidian
plugin move to the new URL.

## Hard constraint: the old deployment is read-only

Nothing in this plan may write to, migrate, redeploy or delete any of these:

| Kind | Name / id |
|---|---|
| Worker | `brain-api`, `brain-dashboard`, `brain-api-staging` |
| D1 | `the-brain` (597cc1a7-bca6-4687-8b1a-f9bb1082b37d), `*-staging` |
| R2 | `the-brain-bodies` |
| KV | `OAUTH_KV` 3d8b770bd7424fca8f692667a756f416 |
| Vectorize | `brain-chunks`, `brain-entities` |
| Queues | `brain-backfill`, `brain-reembed`, `brain-vault-events`, `brain-notion-events` and their DLQs |
| Workflows | `batch-ingest`, `session-promote`, `entity-extraction`, `enumerator`, `dream` |

How we enforce it:

1. The new Worker has its own wrangler config (`apps/brain/wrangler.jsonc`) that names only new
   resources. A guard script (`scripts/guard-old-resources.ts`) fails if that file contains any
   name or id from the table above. The new deploy script runs the guard first.
2. `apps/api/wrangler.jsonc` and `apps/dashboard/wrangler.jsonc` stay byte-for-byte unchanged. We
   rename their `deploy` scripts to `deploy:legacy-do-not-run` so a habitual `bun run deploy` in those
   folders fails loudly.
3. All reads from old resources for migration go through read-only paths: SELECT-only D1 REST
   queries (the backup script refuses anything else), R2 GETs, and Vectorize `get_by_ids`.
4. Code changes in `apps/api` keep today's behaviour when the base path is `""`, so the legacy
   build still compiles and its tests still pass. We never deploy it.

## Step 0: backup (done)

`~/backups/the-brain/2026-12-01/` (read-only on disk), see its README:

- `d1-the-brain.sqlite`: all 38 tables, rowids preserved, row counts verified against remote,
  integrity ok. `wrangler d1 export` refuses DBs with FTS5, so `scripts/backup/d1-backup.ts` copies
  table by table through the D1 REST API.
- `r2-the-brain-bodies/`: all 2,806 objects, size-checked, with a manifest.
- `readable/`: every document body and wiki page as Markdown, plus all wiki revisions as JSON.
- D1 Time Travel bookmark `0000b360-00000000-00005134-f1a669c40d2538f6b94e5036e1e8894b`.

Vectorize (24,967 chunk vectors, 18,847 entity vectors, 1024-d cosine) and OAuth KV are not in
the backup. Step 4 covers vectors.

## Step 1: decisions to confirm before code

- Hostname: `brain.hei.dev`. The apex `hei.dev` is taken by Worker `hei-dev`. The zone is on the
  same account as the old deployment.
- Worker name `brain`, resources prefixed `brain-v2-` (D1 `brain-v2`, R2 `brain-v2-bodies`, KV
  `brain-v2-oauth`, Vectorize `brain-v2-chunks` / `brain-v2-entities`, queues `brain-v2-*`, Workflows
  `brain-v2-batch-ingest` etc.). Workflow, queue, Vectorize, R2 and D1 names are account-wide, so
  reusing the old names is impossible or dangerous. A queue can have only one consumer Worker.
- Clerk: keep the dev instance `electric-bonefish-70`. Tenant ids are `org_user_<clerkUserId>`, so a
  new Clerk instance would change every tenant id and turn the data copy into a rewrite. A Clerk
  production instance on hei.dev is a later, separate project.
- Secrets: new `DEVICE_FLOW_SECRET` (old `bdev_` CLI tokens stop working, so you log in again).
  Copy `CLERK_SECRET_KEY`. `NOTION_TOKEN_ENC_KEY` must be the same value as the old one, or the
  copied Notion tokens can't be decrypted. Otherwise, reconnect Notion. `HB_TOKEN` and the control-plane
  service binding: register the new Worker with the control plane or leave heartbeats out at first.
- No staging environment for the new Worker yet.

## Step 2: code

### 2.1 Package the API as a library

`apps/api` currently is the Worker. We make its pieces importable without changing behaviour:

- `createOAuthWorker(options)` gets a `basePath` option (default `""`). It applies the prefix to:
  - Hono: `new Hono().basePath(basePath)` (or `app.route(basePath, inner)`), covering REST, tRPC
    (`endpoint: \`${basePath}/trpc\``), `/dav`, `/uploads`, device flow, `/authorize`, `/callback`,
    Notion routes and `/ingest/meet`. The auth middleware's path exemptions (`/dav`, `/health`,
    uploads, webhooks) must compare against prefixed paths.
  - OAuthProvider: `apiHandlers: { [\`${basePath}/mcp\`]: mcpApiHandler }`,
    `authorizeEndpoint: \`${basePath}/authorize\``, `tokenEndpoint: \`${basePath}/oauth/token\``,
    `clientRegistrationEndpoint: \`${basePath}/register\``.
  - MCP: `BrainMCP.serve(\`${basePath}/mcp/:slug\`)`, `createMcpHandler(..., { route: \`${basePath}/mcp\` })`,
    and the two `^/mcp/([^/]+)` slug regexes.
- Export `scheduled`, `queue`, the DO class and the five Workflow classes from a library entry
  (`apps/api/src/lib.ts`), so the new Worker can re-export them.
- Hard-coded names inside handlers must come from env or config: queue names in the `queue()`
  dispatcher (`batch.queue === "brain-notion-events"` etc.) and any Workflow name strings.

### 2.2 The merged Worker: `apps/brain`

Convert the dashboard instead of starting from scratch: move `apps/dashboard` to `apps/brain`, or
keep the folder and add a new wrangler config. Either way, one Vite build produces the Worker.

- `src/server.ts` is the Worker `main`. Its `fetch`:
  1. `/.well-known/oauth-authorization-server` and `/.well-known/oauth-protected-resource*` go to
     the OAuth Worker. The provider builds the metadata URL as
     `/.well-known/oauth-protected-resource${pathname}`, so `/api/mcp` resolves to
     `/.well-known/oauth-protected-resource/api/mcp`. workers-oauth-provider 0.8.1 handles both forms.
  2. `/api` and `/api/*` go to the OAuth Worker built with `basePath: "/api"`.
  3. Everything else goes to TanStack Start's handler (`@tanstack/react-start/server-entry`).
  It also exports `scheduled`, `queue`, `BrainMCP` and the Workflow classes.
- Clerk's `clerkMiddleware` runs only inside TanStack Start, so it never sees `/api/*`.
- Dashboard to API calls: replace `env.BRAIN_API.fetch(...)` (service binding) with an in-process
  call to the same handler (`apiWorker.fetch(request, env, ctx)`). We keep the HTTP-shaped call
  and its auth path (Clerk JWT bearer + `x-brain-tenant`) so authorization logic stays in one place.
  This needs an `ExecutionContext` in server functions. Use `waitUntil` from `cloudflare:workers`,
  or pass the real ctx through request context. Sites: `server/brain.ts`, `server/fns.ts` (two
  calls), `routes/wiki-media.$id.tsx`.
- Bundling: the API (Hono, agents/McpAgent, workers-oauth-provider, Workflows) is bundled by
  `@cloudflare/vite-plugin` instead of wrangler's esbuild. Check `cloudflare:workers` imports,
  `nodejs_compat`, and that DO and Workflow classes survive tree-shaking as named exports of `main`.
- Env/vars: `API_URL=https://brain.hei.dev/api` (upload URLs), `DASHBOARD_URL=https://brain.hei.dev`
  (device-flow verification URI `/cli/activate`, Notion return URLs), `BRAIN_API_URL` only for
  local dev.

### 2.3 MCP

- Endpoints: `https://brain.hei.dev/api/mcp` (stateless) and `https://brain.hei.dev/api/mcp/<tenant>`
  (DO-backed).
- Discovery: unauthenticated `/api/mcp` returns `WWW-Authenticate` with
  `resource_metadata=https://brain.hei.dev/.well-known/oauth-protected-resource/api/mcp`. That
  document names the auth server `https://brain.hei.dev`, whose metadata lists `/api/authorize`,
  `/api/oauth/token` and `/api/register`.
- Old dynamic client registrations live in the old KV and don't carry over. Clients register again
  on first connect. Re-add the connector in claude.ai and Claude Code with the new URL.
- Clerk dev instance: add `https://brain.hei.dev` to allowed origins and redirect URLs (the
  `/api/authorize` consent page signs in with Clerk).

### 2.4 CLI, Obsidian plugin, hooks

- CLI: `DEFAULT_API_URL = "https://brain.hei.dev/api"`. All CLI paths are relative to `apiUrl`
  (`/trpc`, `/device_authorization`, `/token`), so no other path changes. Existing profiles keep
  their old `apiUrl`, so `brain login` must target the new one. Add a one-line migration hint when a
  profile still points at `*.workers.dev`. Rebuild and reinstall the binary (`bun run install:local`).
- Obsidian plugin: default `apiBaseUrl` to `https://brain.hei.dev/api`. REST paths (`/think`,
  `/search`, `/graph/backlinks`) stay relative.
- Remotely Save (WebDAV): endpoint becomes `https://brain.hei.dev/api/dav`. Vault credentials are
  hashed rows in D1 and get copied, so existing usernames and passwords keep working.
- Claude Code hooks call the CLI, so they follow the CLI profile.

### 2.5 Tests

- Router table test for `src/server.ts`: each API path (with and without `/api`, plus
  `.well-known` variants) lands on the right handler. Dashboard routes `/documents`, `/sessions/x`,
  `/wiki/x` and `/graph` render the dashboard.
- Run the existing `apps/api` vitest-pool-workers suite twice, with `basePath ""` and `"/api"`
  (MCP OAuth, device flow, isolation canaries).
- `bun check` green across the monorepo.

## Step 3: provision (all new resources)

`apps/brain/wrangler.jsonc` with D1 `brain-v2`, R2 `brain-v2-bodies`, KV `brain-v2-oauth`,
Vectorize `brain-v2-chunks` and `brain-v2-entities` (1024 dims, cosine, metadata indexes
`scope`, `team_id`, `visibility`, `embedding_model` on chunks, matching the old one), queues
`brain-v2-{backfill,reembed,vault-events,notion-events}` with DLQs, Workflows `brain-v2-*`, the
`BrainMCP` DO (migration tag v1), crons `*/5 * * * *` and `0 3 * * *`, and custom domain
`brain.hei.dev`. Set secrets with `wrangler secret put --config apps/brain/wrangler.jsonc`.

Apply the Drizzle migrations to `brain-v2` (creates tables, FTS5 tables and triggers).

## Step 4: copy the data

Do this with the new Worker deployed but crons disabled. The cron handler checks a `CRONS_ENABLED`
var, or we deploy without `triggers` first. That keeps Dream and the backfill from running against
a half-filled DB.

1. Fresh export: rerun `scripts/backup/d1-backup.ts` and `r2-backup.ts` into a new dated folder
   right before the copy, so the copy includes anything written since 2026-12-01.
2. D1: generate INSERT batches from the local SQLite file for every base table, in FK-safe order,
   with explicit `rowid` for tables that are not `INTEGER PRIMARY KEY`. `chunks_fts` uses
   `content_rowid='rowid'`, so chunk rowids must match. Skip FTS shadow tables, `_cf_KV`,
   `d1_migrations` (Step 3 fills it) and `cli_auth_sessions`/`cli_refresh_tokens` (invalid under
   the new secret). Load with `wrangler d1 execute brain-v2 --remote --file` in chunks under the
   D1 statement and file limits. The insert triggers fill FTS. Afterwards run
   `INSERT INTO x(x) VALUES('rebuild')` for the three FTS tables, then compare row counts per table
   with the source and run a few FTS queries on both.
3. R2: upload every object from the fresh backup to `brain-v2-bodies` with the same key (tenant
   prefix included), and compare against the manifest by count, size and etag.
4. Vectorize: copy, don't re-embed. Read vectors from the old indexes with the REST
   `get_by_ids` endpoint (ids = chunk ids and entity ids from D1, batches of 20, `returnValues`
   and metadata). Then upsert them into the new indexes as NDJSON. That keeps exact parity, costs
   no Workers AI and keeps `embedding_model` metadata honest. Verify vector counts. Fallback if ids
   don't line up: enqueue a full reembed through `brain-v2-reembed`.
5. KV: not copied.
6. Enable crons.

## Step 5: verify on brain.hei.dev

- Dashboard: sign in, documents list and detail, wiki pages and images (`/wiki-media/...`), search
  and think with citations, graph, facts, memory, sessions, dreams, stats.
- MCP: add `https://brain.hei.dev/api/mcp` in claude.ai (full OAuth flow) and in Claude Code. Run
  `search`, `think`, `wiki_get_page`, `memory_set` then `memory_get`.
- CLI: `brain login` (device flow via `/cli/activate`), `brain search`, `brain context --snapshot`,
  hooks capture.
- Obsidian: plugin think and search, and a Remotely Save sync of one changed note through `/api/dav`.
- Upload path: `request_upload`, then curl, then `complete_ingest`.
- Cron: one 5-minute tick and one Dream run complete, and the queues drain without DLQ entries.
- Isolation canary: a second Clerk user can't see the first user's data.
- Old deployment: compare D1 `rows_written_24h` before and after the migration day. It should only
  show the old Worker's own cron writes. No resource in the old list has changed.

## Step 6: switch over

Point your MCP connectors, CLI profile, Obsidian plugin and Remotely Save at brain.hei.dev. Notion:
set the redirect URI to `https://brain.hei.dev/api/notion/callback` and the webhook URL in the
Notion developer portal (manual step). Update the gdrive-watcher dispatch target if it should feed
the new Worker. Leave the old Worker running and untouched until you decide to decommission it.
That decision is separate and not part of this plan.

## Risks and open questions

- Vite bundling of the API side (agents SDK, DO, Workflows) inside TanStack Start is new to this
  repo. Spike it first: deploy a hello-world `apps/brain` with one DO, one Workflow and one queue
  consumer before moving code.
- `ExecutionContext` access inside TanStack server functions for the in-process API call.
- D1 import limits for a ~290 MB copy (statement size, file size, total time). It may need a
  small import Worker or many `--file` chunks.
- Vectorize `get_by_ids` throughput for about 44k vectors over REST.
- Writes to the old system between the final export and switch-over get lost unless you stop using
  it first. Acceptable here, since only your own clients use it.
- Old CLI hooks still point at the old Worker until the profile changes. Captured turns would land
  in the old DB.
