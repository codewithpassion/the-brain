# Review of `docs/single-worker-hei-dev-plan.md`

## Verdict

Needs revision before implementation. The overall single-Worker architecture (routing `/.well-known/*` and `/api/*` to `OAuthProvider` + Hono and everything else to TanStack Start, with all-new Cloudflare resources) is sound and verified against the installed packages. However, the plan misses several hard-coded `/api`-incompatible paths that will break MCP OAuth, WebDAV vault sync, and Notion OAuth; overlooks a 237 KB row in `entities` that exceeds Cloudflare D1's 100 KB SQL statement limit for `--file` imports; omits `nodejs_compat_populate_process_env` and `VITE_CLERK_PUBLISHABLE_KEY` required for Clerk in the dashboard; and leaves several gaps that risk writing to old resources or corrupting post-migration behavior (KV audit cursor, Vectorize entity metadata indexes, and legacy deploy/CLI footguns).

## Findings

### 1. Blocker: OAuth consent page JS hardcodes root-relative `/authorize/orgs` and `/callback`

- **Severity:** blocker
- **Evidence:** `apps/api/src/oauth/authorize.ts:126` (`fetch('/authorize/orgs', ...)`) and `apps/api/src/oauth/authorize.ts:164` (`fetch('/callback', ...)`).
- **Problem:** When the API is mounted under `basePath: "/api"`, `GET /api/authorize` serves an HTML page whose inline script POSTs to `/authorize/orgs` and `/callback` without the `/api` prefix. Those requests will route to TanStack Start and return 404, breaking the entire MCP OAuth login flow for claude.ai and Claude Code.
- **Fix:** Pass `basePath` into `mountOAuthHandlers(app, { ..., basePath })` and inject `${basePath}/authorize/orgs` and `${basePath}/callback` into the script via `JSON.stringify`. Ensure the auth middleware exemption in `apps/api/src/index.ts:285-288` also matches the prefixed `/api/authorize`, `/api/authorize/orgs`, and `/api/callback` paths.

### 2. Blocker: WebDAV `/dav` handler hardcodes `/dav/` path stripping and `<D:href>` output

- **Severity:** blocker
- **Evidence:** `apps/api/src/vault-dav/index.ts:263-264` (`const rawPath = c.req.path; const afterDav = rawPath.startsWith("/dav/") ? rawPath.slice("/dav/".length) : ""`), `apps/api/src/vault-dav/index.ts:274` (`const hrefRoot = mounted ? \`/dav/${MAGIC_ROOT}\` : "/dav"`), and `packages/db/src/vault/ops.ts:31,116` (`const DAV_ENDPOINT = "https://brain-api.dominik-fretz.workers.dev/dav"`). Also `apps/api/src/vault-dav/index.ts:451,476` hardcodes `bucket: "the-brain-bodies"` in enqueued `VaultEventMsg` payloads.
- **Problem:** In Hono, `c.req.path` always contains the full request pathname (`/api/dav/note.md`), even when mounted via `basePath("/api")` or `route("/api", inner)`. Because `rawPath.startsWith("/dav/")` is false for `/api/dav/...`, `afterDav` becomes `""` on every request: PUT and DELETE fail with 405, GET fails with 404, and PROPFIND emits `<D:href>/dav/...</D:href>` instead of `/api/dav/...`, breaking Remotely Save child URL resolution. Separately, `create_vault_credential` returns the old `workers.dev/dav` endpoint.
- **Fix:** Pass `basePath` into `mountVaultDav(app, { basePath })`. Strip `${basePath}/dav/` from `c.req.path`, and set `hrefRoot` to `${basePath}/dav/${MAGIC_ROOT}` or `${basePath}/dav`. Update `packages/db/src/vault/ops.ts:31,116` to build the endpoint from `ctx.env.API_URL` (`${ctx.env.API_URL}/dav`) with fallback to `DAV_ENDPOINT`. Parameterize the `bucket` string in `VaultEventMsg` (or pass the bucket name via config/env).

### 3. Blocker: D1 bulk load via `wrangler d1 execute --file` will fail on a 237 KB `entities` row

- **Severity:** blocker
- **Evidence:** Read-only inspection of `~/backups/the-brain/2026-12-01/d1-the-brain.sqlite` shows `entities` `rowid = 2323` (`id = 1d5d0ebf-1a37-4701-8eb4-b47c7d80d194`, `canonical_name = "Claude Code"`) has a `source_chunk_ids` column of 236,937 bytes (~237.5 KB total row). Several other rows are 55 to 90 KB (`entities` rowid 2282 at 89.9 KB, `memory_audit` rowid 36048 at 77.4 KB, `pages` rowid 49 at 68.4 KB, `page_revisions` id 114 at 68.3 KB). Plan Step 4.2 (`docs/single-worker-hei-dev-plan.md:171-178`) relies on SQL `INSERT` files loaded via `wrangler d1 execute brain-v2 --remote --file` while FTS5 triggers are active.
- **Problem:** Cloudflare D1 enforces a 100 KB maximum SQL statement length. A single-row literal `INSERT` for `entities` rowid 2323 exceeds 237 KB and will fail. Additionally, loading ~340,000 rows (~133 MB of row data) with the 9 FTS5 triggers active (`packages/db/drizzle/0001_fts5_and_expression_indexes.sql:21-56`) writes the entire `chunks_fts` and `entity_fts` indexes row by row only to discard and rebuild them immediately afterward with `VALUES('rebuild')`.
- **Fix:** Load `brain-v2` with parameterized queries (`INSERT INTO ... VALUES (?, ?, ...)`) via either the D1 REST `/query` endpoint (batched within D1's bound-parameter limit) or a temporary one-shot import Worker calling `env.DB.batch(...)`, where the SQL string is tiny and bound values stay under D1's 1 MB row/value cap. Before loading, run `DROP TRIGGER` for all 9 FTS triggers (`chunks_ai/ad/au`, `entities_ai/ad/au`, `facts_ai/ad/au`), load the base tables, run `INSERT INTO x(x) VALUES('rebuild')` on `chunks_fts`, `entity_fts`, and `facts_fts`, set `sqlite_sequence` for `page_revisions` (`seq = 2020`), and recreate the 9 triggers from `0001_fts5_and_expression_indexes.sql`. Note that `PRAGMA foreign_key_list` shows only `facts` (0 rows) and `session_turns` (0 rows) declare SQLite foreign keys, so FK ordering is simple (`orgs`, `documents`, `pages`, `chunks`, `entities`, then remaining tables).

### 4. Blocker: `NOTION_REDIRECT_URI` is hardcoded to the old `brain-api` Workers domain

- **Severity:** blocker
- **Evidence:** `packages/db/src/notion/oauth.ts:19` (`export const NOTION_REDIRECT_URI = "https://brain-api.dominik-fretz.workers.dev/notion/callback"`), `packages/db/src/notion/oauth.ts:128` (`buildNotionAuthorizeUrl`), `packages/db/src/notion/ops.ts:140`, and `apps/api/src/notion/routes.ts:15,85` (`exchangeNotionCode`). Plan Step 6 (`docs/single-worker-hei-dev-plan.md:206-208`) only lists updating the Notion developer portal.
- **Problem:** Changing the redirect URI in the Notion developer portal without changing code leaves both `connect_notion` and `/api/notion/callback` sending the old `workers.dev` URL as `redirect_uri`. Notion OAuth will fail with a redirect mismatch, or if the old URI stays registered, callbacks will hit the old `brain-api` Worker and write to old resources.
- **Fix:** Derive the Notion redirect URI from `env.API_URL` (`${env.API_URL}/notion/callback`, falling back to `NOTION_REDIRECT_URI` only when `API_URL` is unset) in both `buildNotionAuthorizeUrl` (`packages/db/src/notion/oauth.ts:123-132`, called from `packages/db/src/notion/ops.ts:140`) and `apps/api/src/notion/routes.ts:85`. Also note `notion_connections` currently has 0 rows in production D1 (`~/backups/the-brain/2026-12-01/d1-the-brain.sqlite.counts.json:148-151`), so copying `NOTION_TOKEN_ENC_KEY` only matters if Notion is connected before cutover.

### 5. Blocker: Missing `nodejs_compat_populate_process_env` flag and build-time `VITE_CLERK_PUBLISHABLE_KEY`

- **Severity:** blocker
- **Evidence:** `apps/dashboard/wrangler.jsonc:6` sets `"compatibility_flags": ["nodejs_compat", "nodejs_compat_populate_process_env"]`. `apps/dashboard/src/start.ts:19-21` reads `process.env["CLERK_PUBLISHABLE_KEY"]` and `process.env["CLERK_SECRET_KEY"]` at module init. `apps/dashboard/src/routes/__root.tsx:166` and `apps/dashboard/src/env.ts:15-30` require build-time `import.meta.env.VITE_CLERK_PUBLISHABLE_KEY` and throw if missing. Plan Step 2.2 (`docs/single-worker-hei-dev-plan.md:113`) only names `nodejs_compat`.
- **Problem:** Without `nodejs_compat_populate_process_env`, `process.env["CLERK_SECRET_KEY"]` is `undefined` inside `clerkMiddleware()`, breaking all authenticated dashboard server functions. Without `VITE_CLERK_PUBLISHABLE_KEY` provided at Vite build time in `apps/brain`, every SSR and client render throws `Missing required env var VITE_CLERK_PUBLISHABLE_KEY`.
- **Fix:** Require `"compatibility_flags": ["nodejs_compat", "nodejs_compat_populate_process_env"]` in `apps/brain/wrangler.jsonc`, and configure `VITE_CLERK_PUBLISHABLE_KEY` in `apps/brain/.env` (or `vite.config.ts` `define`) using the public publishable key.

### 6. Blocker: In-place `apps/dashboard` option risks deploying over `brain-dashboard`, and `src/server.ts` collides with TanStack Start auto-discovery

- **Severity:** blocker
- **Evidence:**
  - Plan Step 2.2 (`docs/single-worker-hei-dev-plan.md:93-94`) allows keeping `apps/dashboard` and adding a second wrangler config. `apps/dashboard/vite.config.ts:21` calls `cloudflare({ viteEnvironment: { name: "ssr" } })` with no `configPath`, which defaults to `apps/dashboard/wrangler.jsonc` (`name: "brain-dashboard"`), and `@cloudflare/vite-plugin` writes `apps/dashboard/.wrangler/deploy/config.json` (`{"configPath":"../../dist/server/wrangler.json"}`) which `wrangler deploy` follows automatically.
  - Plan Step 2.2 (`docs/single-worker-hei-dev-plan.md:96-103`) names the Worker entry `src/server.ts`. In `node_modules/.bun/@tanstack+start-plugin-core@1.171.18+d7fa66c31e869c9f/node_modules/@tanstack/start-plugin-core/dist/esm/planning.js:77-83`, TanStack Start auto-discovers `src/server.ts` as its own server entry (`virtual:tanstack-start-server-entry`), replacing the default Start server entry.
- **Problem:** Sharing the `apps/dashboard` directory with the legacy `wrangler.jsonc` creates a direct path to accidentally deploying over `brain-dashboard`, violating the hard read-only constraint. Naming the custom Worker wrapper `src/server.ts` causes TanStack Start's plugin to treat the Worker wrapper itself as the Start SSR entry instead of letting it delegate cleanly to `@tanstack/react-start/server-entry`.
- **Fix:** Create a separate `apps/brain` workspace (leaving `apps/dashboard` untouched, with its `deploy` script renamed to `deploy:legacy-do-not-run`). Name the Worker entry `src/worker.ts` (not `src/server.ts`), set `"main": "src/worker.ts"` in `apps/brain/wrangler.jsonc`, and import TanStack Start's handler from `@tanstack/react-start/server-entry` (`apps/dashboard/node_modules/@tanstack/react-start/package.json:91-96`).

### 7. Major: TypeScript 6 `DOM` vs `@cloudflare/workers-types` collision when `apps/brain` imports `@brain/api`

- **Severity:** major
- **Evidence:** `apps/dashboard/src/server/brain.ts:8-15` documents that even a type-only import of `@brain/surface` pulls `@brain/db` into the dashboard's `tsc` program (`apps/dashboard/tsconfig.json:4`, `"lib": ["ES2022", "DOM", "DOM.Iterable"]`), which fails under TypeScript 6.0.3 (`package.json:21`) due to `BufferSource` / `Uint8Array` variance in `packages/db/src/auth/tokens.ts:22,100,153`.
- **Problem:** Once `apps/brain` directly imports `@brain/api` (and transitively `@brain/db`), `bun check` (`tsc --noEmit`) in `apps/brain` will fail unless this type collision is resolved.
- **Fix:** Update `fromBase64Url` in `packages/db/src/auth/tokens.ts:22` to return `Uint8Array<ArrayBuffer>` (and any similar `Uint8Array` sites in `packages/db`), or split `apps/brain` into separate client/SSR and worker tsconfigs so DOM and Workers globals do not clash.

### 8. Major: In-process dashboard-to-API calls need `/api` path prefixing and should avoid mutating `cloudflare:workers` `env`

- **Severity:** major
- **Evidence:** `apps/dashboard/src/server/brain.ts:33,96` (`${apiUrl()}/trpc`), `apps/dashboard/src/server/fns.ts:441,455` (`${apiBase}/documents${qs}`), `apps/dashboard/src/server/fns.ts:730,731` (`${apiBase}/activate`), and `apps/dashboard/src/routes/wiki-media.$id.tsx:17,30` (`${apiBase()}/wiki/media/...`) all construct unprefixed paths. Separately, `apps/api/node_modules/@cloudflare/workers-oauth-provider/dist/oauth-provider.js:887` mutates the passed `env` (`if (!env.OAUTH_PROVIDER) env.OAUTH_PROVIDER = ...`).
- **Problem:** If the in-process API worker is built with `basePath: "/api"`, sending `/trpc`, `/documents`, `/activate`, or `/wiki/media/:id` without `/api` will 404. Also, passing the imported `env` from `cloudflare:workers` (`apps/dashboard/src/server/brain.ts:24`) straight into `OAuthProvider.fetch` risks a runtime error if that module namespace object is non-extensible.
- **Fix:** For dashboard-to-API internal calls (none of which are OAuth/MCP endpoints), invoke the underlying `honoApp.fetch` directly (or pass a shallow clone `{ ...env }` if calling `oauthWorker.fetch`), use a fixed internal base URL `https://brain.internal/api` so paths match `basePath: "/api"`, and pass a minimal `ExecutionContext` backed by `import { waitUntil } from "cloudflare:workers"` (`apps/dashboard/worker-configuration.d.ts:13158`): `{ waitUntil, passThroughOnException() {}, props: {} } as ExecutionContext`.

### 9. Major: Hardcoded `MCP_BASE` in `TenantIndicator.tsx` points to the old `workers.dev` URL

- **Severity:** major
- **Evidence:** `apps/dashboard/src/components/TenantIndicator.tsx:10` (`const MCP_BASE = "https://brain-api.dominik-fretz.workers.dev/mcp"`).
- **Problem:** The "Copy MCP URL" button in the dashboard sidebar will still copy the old `workers.dev/mcp/<tenant>` URL. Pasting it into an MCP client silently directs traffic and writes back to the old deployment.
- **Fix:** Derive the MCP URL from `window.location.origin` (`${window.location.origin}/api/mcp/${tenant}`) in `TenantIndicator.tsx`.

### 10. Major: Unseeded KV `audit-export-cursor`, missing `brain-v2-entities` metadata indexes, and broken Vectorize re-embed fallback

- **Severity:** major
- **Evidence:**
  - `packages/db/src/sessions/idle.ts:74-81`, `apps/api/src/sessions/cron.ts:105-120`, and `packages/db/src/governance/store.ts:396`: every 5-minute cron reads `audit-export-cursor:${tenantId}` from `OAUTH_KV` (defaulting to `0` if missing) and exports up to 1,000 `memory_audit` rows per tick to R2. Backup D1 has 83,450 `memory_audit` rows (69,516 in the main tenant). Plan Step 4.5 (`docs/single-worker-hei-dev-plan.md:186`) says "KV: not copied."
  - `packages/db/src/graph/dedup.ts:90`, `packages/db/src/graph/entities.ts:74`, and `packages/db/src/dream/dedup.ts:241` query `ENTITY_INDEX` with `foldPartitionFilter` (`scope` metadata filter). Plan Step 3 (`docs/single-worker-hei-dev-plan.md:155-156`) only creates metadata indexes "on chunks", omitting `brain-v2-entities`.
  - `apps/api/src/backfill/reembed.ts:54-125` and `packages/db/src/backfill/reembed.ts:55-97`: `brain-v2-reembed` only re-embeds `chunks` (never `entities`), and `getCandidate()` no-ops on chunks whose `embedding_model == '@cf/baai/bge-m3'`, `embedding_dims == 1024`, and `embedded_at >= updated_at`. Plan Step 4.4 (`docs/single-worker-hei-dev-plan.md:184-185`) names `brain-v2-reembed` as the full re-embed fallback.
  - Read-only inspection of `d1-the-brain.sqlite` shows 24,186 live embedded chunks (plus 2,474 embedded chunks on soft-deleted docs) vs 24,967 vectors in `brain-chunks`, and 17,814 live embedded entities (plus 31 merged/deleted) vs 18,847 vectors in `brain-entities`.
- **Fix:**
  1. In Step 4.5, seed `audit-export-cursor:${tenantId}` in `brain-v2-oauth` for each org using `SELECT tenant_id, MAX(at) FROM memory_audit GROUP BY tenant_id` from `brain-v2`. This prevents ~70 cron ticks of duplicate `.ndjson` audit exports without touching old KV.
  2. In Step 3, create metadata indexes (`scope`, `team_id`, `visibility`, `embedding_model`) on BOTH `brain-v2-chunks` and `brain-v2-entities` BEFORE upserting vectors in Step 4.4 (Vectorize V2 does not retroactively index metadata added before an index exists).
  3. In Step 4.4, query only live embedded IDs (`chunks WHERE deleted_at IS NULL AND embedded_at IS NOT NULL` and `entities WHERE deleted_at IS NULL AND merged_into IS NULL AND embedded_at IS NOT NULL`), remove the non-existent `returnValues` flag from the REST `get_by_ids` note (Vectorize V2 REST `get_by_ids` always returns values, namespace, and metadata), throttle below Cloudflare's 1,200 req / 5 min API limit (~10 to 15 min for ~2,100 batches of 20), and verify counts against the queried D1 IDs rather than the raw old index totals (which include ~1,000 orphaned entity vectors). Document that a true re-embed fallback requires resetting `embedded_at = NULL` on `brain-v2` chunks AND running a separate entity-embedding script for `brain-v2-entities`.

### 11. Major: R2 upload must restore `http_metadata.contentType` from the backup manifest

- **Severity:** major
- **Evidence:** `scripts/backup/r2-backup.ts:40-44` writes raw object bytes to disk; `~/backups/the-brain/2026-12-01/r2-the-brain-bodies/manifest.json` records `http_metadata: { contentType }` for 4 objects, including all 3 `wiki/media/*` images (`image/png`, `image/jpeg`). `apps/api/src/index.ts:642` serves `/wiki/media/:id` with `obj.httpMetadata?.contentType ?? "application/octet-stream"`.
- **Problem:** Uploading the local files to `brain-v2-bodies` without setting `Content-Type` from `manifest.json` causes `/wiki-media/<id>` to serve images as `application/octet-stream`.
- **Fix:** Update Step 4.3 so the R2 uploader sets `Content-Type` (and any other `http_metadata` / `custom_metadata` entries) from `manifest.json` on each PUT to `brain-v2-bodies`.

### 12. Major: Incomplete secrets inventory, incomplete old-resource guard table, and unrenamed `deploy:staging` script

- **Severity:** major
- **Evidence:**
  - `packages/db/src/env.ts:58-92` and `apps/api/src/bindings.ts:52-62` define additional secrets/vars omitted from Step 1 (`docs/single-worker-hei-dev-plan.md:64-67`): `MEET_INGEST_TOKEN` and `MEET_INGEST_TENANT_ID` (required by `apps/api/src/meet/routes.ts:114-116` for Step 6's gdrive-watcher switchover, otherwise 503), `NOTION_CLIENT_ID`, `NOTION_CLIENT_SECRET`, `NOTION_WEBHOOK_TOKEN`, and optional `OPENAI_*` BYO provider secrets.
  - `apps/api/wrangler.jsonc:207-238` defines staging resources whose concrete IDs/names are omitted from the guard table (`docs/single-worker-hei-dev-plan.md:16-24`): D1 `the-brain-staging` (`bea1a27f-8815-45ab-9c00-5e1ada124be3`), KV `fc04b1fd751b491bb7578a0d645e318f`, R2 `the-brain-bodies-staging`, Vectorize `brain-chunks-staging` and `brain-entities-staging`.
  - `apps/api/package.json:10` has `"deploy:staging": "wrangler deploy --env staging"`, which Hard Constraint #2 (`docs/single-worker-hei-dev-plan.md:31-33`) forgets to rename alongside `deploy`.
  - Step 1 (`line 64`) and Step 4.2 (`line 174`) state that rotating `DEVICE_FLOW_SECRET` invalidates `cli_auth_sessions` / `cli_refresh_tokens` ("old `bdev_` CLI tokens stop working"). In reality, `packages/db/src/auth/device.ts:134-147,230-277` mints D1-backed `bk_` API keys and SHA-256-hashed `rt_` refresh tokens; `DEVICE_FLOW_SECRET` only signs stateless `bdev_` machine tokens and 15-minute `bupl_` upload URLs (`packages/db/src/auth/tokens.ts:71-170`).
- **Fix:** Add all staging resource names and UUIDs to the guard table and `scripts/guard-old-resources.ts`. Rename `deploy:staging` to `deploy:staging-legacy-do-not-run` in `apps/api/package.json`. Add `MEET_INGEST_TOKEN`, `MEET_INGEST_TENANT_ID`, `NOTION_CLIENT_ID`, `NOTION_CLIENT_SECRET`, and `NOTION_WEBHOOK_TOKEN` to Step 1 and Step 3. Correct the `DEVICE_FLOW_SECRET` explanation.

### 13. Major: CLI device-flow command name and existing-profile behavior risk writing to the old Worker

- **Severity:** major
- **Evidence:** `apps/cli/src/commands/auth.ts:143-173` defines `brain login` as API-key login (`--token <bk_…>`) and `brain auth login` as device flow. `apps/cli/src/commands/auth.ts:50,88-89` retains the existing profile's `apiUrl` unless `--api` is passed. Plan Step 2.4 (`line 135`) and Step 5 (`line 195`) say "`brain login` (device flow via `/cli/activate`)".
- **Problem:** Running `brain auth login` without `--api https://brain.hei.dev/api` on an existing profile pointing at `brain-api.dominik-fretz.workers.dev` sends `POST /device_authorization` to the old Worker, writing a new row into the old `cli_auth_sessions` D1 table and violating the hard read-only constraint.
- **Fix:** Update Step 2.4 so `brain auth login` (and `brain login`) either updates an existing `*.workers.dev` profile to `DEFAULT_API_URL` when `--api` is omitted, or refuses to talk to `*.workers.dev` without an explicit flag. Correct Step 5 to run `brain auth login --api https://brain.hei.dev/api`.

### 14. Minor: API refactoring and wrangler config details to make explicit in Steps 2.1 and 3

- **Severity:** minor
- **Evidence:**
  - `apps/api/src/mcp/oauth-handler.ts:31-65`: `mcpApiHandler` is a module-level singleton constant; it must become a factory `createMcpApiHandler(basePath)` so `createOAuthWorker({ basePath })` can parameterize `BrainMCP.serve`, `createMcpHandler`, and the slug regex.
  - `apps/api/src/index.ts:276` and `apps/api/node_modules/hono/dist/types/hono-base.d.ts:109`: `new Hono<AppEnv>().basePath(basePath)` narrows Hono's `BasePath` type parameter, breaking calls to `mountOAuthHandlers`, `mountDeviceFlow`, `mountMcp`, `mountVaultDav`, `mountUploads`, `mountMeet`, and `mountNotion` (all typed as `Hono<AppEnv>`). Mounting an inner `Hono<AppEnv>()` via `root.route(basePath, inner)` avoids the type mismatch, and stripping `basePath` once at the top of the auth middleware avoids changing the 6 `is*Path` helper signatures.
  - Plan Step 2.1 (`line 89`) mentions parameterizing "any Workflow name strings", but `apps/api/src/` has no hardcoded Workflow name strings (all 5 Workflows are invoked via bindings: `env.BATCH_INGEST`, `env.SESSION_PROMOTE`, `env.ENTITY_EXTRACTION`, `env.ENUMERATOR`, `env.DREAM`). Only `queue()` (`apps/api/src/index.ts:844-852`) hardcodes queue names (`brain-backfill`, `brain-reembed`, `brain-vault-events`, `brain-notion-events`), and `scheduled()` (`apps/api/src/index.ts:805,811`) hardcodes `withBeat` system IDs (`brain-dream-nightly`, `brain-sweep`).
  - `apps/api/wrangler.jsonc:188`: the `BrainMCP` Durable Object migration must use `new_sqlite_classes: ["BrainMCP"]` (not `new_classes`), because `McpAgent` requires SQLite-backed DOs.
- **Fix:** Specify `createMcpApiHandler(basePath)`, `root.route(basePath, inner)` + single basePath strip in auth middleware, queue-name parameterization (dropping the non-existent workflow-name item), and `new_sqlite_classes: ["BrainMCP"]` in Step 2.1 and Step 3.

### 15. Minor: Obsidian plugin rebuild/settings step, Step 2.5 test strategy, and missing Step 5 verification checks

- **Severity:** minor
- **Evidence:**
  - `apps/obsidian-plugin/main.js:197` is a committed bundle containing the old URL (`apps/obsidian-plugin/package.json:7`), and Obsidian's live `<vault>/.obsidian/plugins/.../data.json` overrides `DEFAULT_SETTINGS`.
  - `apps/api/test/mcp.oauth.test.ts:66-79` and sibling tests hardcode root paths (`/mcp`, `/authorize`, `/dav/...`), so Step 2.5 (`line 148-149`, "Run the existing `apps/api` vitest-pool-workers suite twice, with `basePath ""` and `"/api"`") will not work without rewriting existing tests.
  - Step 5 (`docs/single-worker-hei-dev-plan.md:189-202`) omits verification of: (1) tenant-slugged DO-backed MCP (`/api/mcp/<tenant>`), (2) `POST /api/documents` (dashboard upload), (3) `POST /api/ingest/meet` (before switching gdrive-watcher), (4) `GET /api/health` and both `/.well-known/*` discovery JSON payloads, (5) `OrgSwitcher` + "Copy MCP URL" chip, (6) scoped Vectorize queries on both chunks and entities (confirming metadata indexes work), and (7) saving a wiki edit to confirm `page_revisions` `sqlite_sequence` advances cleanly past 2020.
- **Fix:** Add `bun run build` in `apps/obsidian-plugin`, copying `main.js` to the vault, and updating the saved plugin `apiBaseUrl` setting in Step 2.4/6. Replace "run the whole suite twice" in Step 2.5 with keeping the existing suite on `basePath: ""` plus one dedicated `basePath: "/api"` integration canary covering OAuth, MCP (stateless + DO slug), device flow, WebDAV, uploads, tRPC, Notion, and Meet. Add the 7 missing checks to Step 5.

## Plan Claims Verified as Correct

- **`@cloudflare/workers-oauth-provider` 0.8.1 path-prefixed routing and RFC 9728 discovery:** Verified in `apps/api/node_modules/@cloudflare/workers-oauth-provider/dist/oauth-provider.js:863-886,965-981,1067-1150,2038`. Configuring `apiHandlers: { "/api/mcp": ... }`, `authorizeEndpoint: "/api/authorize"`, `tokenEndpoint: "/api/oauth/token"`, and `clientRegistrationEndpoint: "/api/register"` serves `/.well-known/oauth-authorization-server` with `issuer: "https://brain.hei.dev"` and `/api/*` endpoints, serves `/.well-known/oauth-protected-resource/api/mcp` with `resource: "https://brain.hei.dev/api/mcp"`, and emits `WWW-Authenticate` with `resource_metadata="https://brain.hei.dev/.well-known/oauth-protected-resource/api/mcp"`.
- **`agents` 0.7.0 MCP routing:** Verified in `apps/api/node_modules/agents/dist/mcp/index.js:25-28,1227-1231`. `BrainMCP.serve("/api/mcp/:slug")` (`URLPattern`) and `createMcpHandler(server, { route: "/api/mcp" })` both support `/api`-prefixed paths.
- **`@cloudflare/vite-plugin` 1.42.3 preserves DO/Workflow named exports:** Verified in `apps/dashboard/node_modules/@cloudflare/vite-plugin/dist/index.mjs:52055-52060`. The virtual worker entry runs `export * from "virtual:cloudflare/user-entry"` and `export default mod.default ?? {}`, so `BrainMCP`, the 5 Workflow classes, and `{ fetch, scheduled, queue }` are preserved.
- **`waitUntil` from `cloudflare:workers`:** Verified in `apps/dashboard/worker-configuration.d.ts:13158` (`export function waitUntil(promise: Promise<unknown>): void`).
- **Clerk middleware isolation:** Verified in `apps/dashboard/src/start.ts:23-31`. `clerkMiddleware` runs only inside TanStack Start, so dispatching `/api/*` and `/.well-known/*` before TanStack Start keeps Clerk out of API/OAuth/MCP requests.
- **`API_URL` and `DASHBOARD_URL` behavior for uploads, device flow, and deep links:** Verified in `packages/surface/src/catalog.ts:1024,1672`, `packages/db/src/auth/device.ts:83-84`, and `apps/api/src/notion/routes.ts:37-55`.
- **CLI and Obsidian plugin relative paths:** Verified in `apps/cli/src/client.ts:78`, `apps/cli/src/auth/device.ts:77,94`, and `apps/obsidian-plugin/src/client.ts:123,174,188,204`. All paths append cleanly to `https://brain.hei.dev/api`.
- **Vectorize ID format and namespace:** Verified in `packages/db/src/ingest.ts:66,165`, `apps/api/src/entity-extraction.ts:292`, `packages/db/src/graph/dedup.ts:131,154`, and `packages/db/src/scoped/vectorize.ts:151-153`. Chunk vector IDs equal `chunks.id` (`${documentId}:${chunkIndex}`), entity vector IDs equal `entities.id`, and both use `namespace = tenantId`.
- **Clerk dev instance preservation and D1-backed credentials:** Verified in `d1-the-brain.sqlite` (`orgs` uses `org_user_<clerkUserId>`; `vault_credentials` has 7 rows, 3 active; `api_keys` has 16 rows, 5 active) and `apps/dashboard/src/server/brain.ts:18`. Keeping `electric-bonefish-70` avoids rewriting tenant IDs, and WebDAV + `bk_` keys carry over with D1.
- **Backup completeness (Step 0):** Verified against `~/backups/the-brain/2026-12-01/d1-the-brain.sqlite.counts.json` (38 tables, integrity `ok`) and `r2-the-brain-bodies/manifest.json` (2,806 objects).

## What to Cut or Simplify

- **Cut the `CRONS_ENABLED` var option:** Simply omit `triggers` from `apps/brain/wrangler.jsonc` until Step 4.6, then add `"triggers": { "crons": ["*/5 * * * *", "0 3 * * *"] }` and redeploy. No dead flag needed in `scheduled()`.
- **Cut the "keep `apps/dashboard` in place with a second wrangler config" option:** Always create a fresh `apps/brain` directory so `.wrangler/deploy/config.json` and `apps/dashboard/wrangler.jsonc` can never accidentally target `brain-dashboard`.
- **Cut `HB_TOKEN` / `HB_URL` / `HB_SERVICE` from the initial `apps/brain` deploy:** Leaving them unset keeps the new Worker from colliding with `brain-api`'s `"brain-sweep"` and `"brain-dream-nightly"` heartbeats in the control plane until cutover.
- **Cut explicit `rowid` preservation as a hard requirement during D1 copy:** A codebase-wide search confirms nothing external stores `chunks.rowid` or `entities.rowid` (only `chunks_fts` and `entity_fts` join on `rowid`, in `packages/db/src/scoped/db.ts:695` and `packages/db/src/graph/scoped-graph.ts:762`). Rebuilding FTS5 after loading the base tables indexes whatever rowids D1 assigns. Preserving `rowid` is harmless if the parameterized loader includes it, but it is not a hard constraint (only `page_revisions.id` and `facts.id` must be preserved as primary keys).
- **Cut copying vectors for soft-deleted chunks and merged/deleted entities:** Querying only live embedded rows (24,186 chunks + 17,814 entities) instead of all rows (31,155 + 17,902) avoids ~350 unnecessary REST calls and avoids carrying ~1,000 orphaned vectors into the new indexes.
- **Cut running the entire existing `apps/api` test suite twice with `basePath` `""` and `"/api"`:** Keep the existing suite on `""` and add one focused `/api`-prefixed integration test covering every mounted route family.
