# Review: single Worker on hei.dev (docs/single-worker-hei-dev-plan.md, draft v1)

Reviewer: Opus 5.5, 2026-12-01. Read-only review. The only Cloudflare calls I made were two
`wrangler vectorize list-metadata-index` reads. Everything else came from the repo, node_modules
and the local backup.

## Verdict

The overall shape works: one Vite build, a custom `src/server.ts` entry that routes `/api/*` and
`/.well-known/*` to the OAuth-wrapped Hono app and everything else to TanStack Start, all new
resources, and a copy from the backup. Cloudflare documents this entry pattern for TanStack Start,
including Durable Objects, Workflows, queues and crons. The plan is not ready to execute yet,
for three reasons:

1. The read-only guarantee for the old deployment has holes. The config-file guard does not cover
   wrangler command arguments. A hard-coded DAV endpoint and still-valid copied credentials give
   clients an easy path to keep writing into the old deployment.
2. The `/api` prefix work misses several places where the API emits root-relative paths or parses
   its own path: the OAuth consent page, the WebDAV handler and its PROPFIND hrefs, and three
   hard-coded old URLs.
3. The data copy steps carry wrong assumptions. Vector counts can never match the old indexes, the
   namespace is not copied, R2 content types are lost, and one D1 row is too large for a literal
   INSERT.

All of these are fixable without changing the architecture. I also recommend a simpler way to do
the prefix (item 6).

## Findings

### 1. Blocker: the guard does not stop wrangler from writing to old resources by name

Evidence: `node_modules/.bun/wrangler@4.105.0+.../wrangler-dist/cli.js:230301-230330`
(`getDatabaseByNameOrBinding`). If the name passed on the command line is not a binding or
database in the given config, wrangler looks the database up by name across the whole account.
So `wrangler d1 execute the-brain --remote --file x.sql --config apps/brain/wrangler.jsonc`
runs against the old production DB. A guard that only scans `apps/brain/wrangler.jsonc` never sees
the argument. R2 (`wrangler r2 object put the-brain-bodies/...`), Vectorize
(`wrangler vectorize insert brain-chunks`), KV (`--namespace-id`), queues and
`wrangler secret put --name brain-api` work the same way. They take the target from argv.

Fix: send every write in Steps 3 and 4 through one script (`scripts/v2/run.ts`) that holds an
allowlist of the new resource names and UUIDs and refuses anything else. An allowlist is safer
than a denylist. Address D1 by binding (`DB`) or UUID, never by name. Do all reads from old
resources with a separate Cloudflare API token that only has read permissions (D1 Read, Vectorize
Read, R2 read). R2 tokens can be scoped to the single bucket `the-brain-bodies` with Object Read.
Then the export scripts physically cannot write, which is stronger than the
`/^\s*select/i` regex in `scripts/backup/d1-backup.ts:16`. D1's `/query` endpoint accepts several
statements, so a string that starts with SELECT and contains `; DELETE ...` would pass that regex.
The guard should also scan the generated deploy config (`dist/server/wrangler.json`, which the
vite plugin emits and `wrangler deploy` actually uses), not only the source jsonc. It should match
exact JSON values: `brain-v2-batch-ingest` contains the old Workflow name `batch-ingest` as a
substring, so a substring check gives false positives.

### 2. Blocker: the Remotely Save endpoint still points at the old Worker, and the copied credentials work there

Evidence: `packages/db/src/vault/ops.ts:31`
`const DAV_ENDPOINT = "https://brain-api.dominik-fretz.workers.dev/dav"`. This is the endpoint that
`create_vault_credential` shows the user. `vault_credentials` rows store `SHA-256(password)`
(`packages/db/src/vault/store.ts:5`), and the plan copies them, so one username and password is
valid on both deployments.

Consequence: a credential created on the new dashboard tells you to configure the old URL, and it
works there. Every Obsidian sync then writes into the old R2 bucket and D1 through the old vault
queue. That is a write to the old deployment caused by the migration.

Fix: read the endpoint from config (`${API_URL}/dav`). Add `vault/ops.ts:31` to Step 2. Treat the
same risk for `bk_` API keys: `api_keys` stores `sha256Hex(token)` (`packages/db/src/auth/mint.ts:79`),
so after the copy every API key, including the Obsidian plugin's, works on both deployments. That
is convenient, because the plugin only needs a URL change. It also means any client you forget to
repoint keeps writing to the old DB. Step 6 needs a checklist of every client config: CLI profile
in `~/.config/brain/config.json`, the `$BRAIN_API` environment override (`apps/cli/src/config.ts:17`),
Claude Code MCP entries, claude.ai connectors, the Obsidian plugin, Remotely Save and gdrive-watcher.
Optional extra: revoke nothing on the old side (that is a write), but you could mint fresh keys on
the new side and stop using the old ones.

### 3. Blocker for MCP OAuth: the consent page posts to root paths

Evidence: `apps/api/src/oauth/authorize.ts:126` `fetch('/authorize/orgs', ...)` and
`apps/api/src/oauth/authorize.ts:164` `fetch('/callback', ...)`, inside the HTML that `/authorize`
returns. Under `/api` these requests go to TanStack Start and return 404. Every claude.ai and
Claude Code connector setup then fails after Clerk sign-in.

Fix: use relative URLs (`fetch('authorize/orgs')` and `fetch('callback')`). They resolve to
`/authorize/orgs` when the page is at `/authorize` and to `/api/authorize/orgs` when it is at
`/api/authorize`, so legacy behaviour is unchanged. No base-path variable is needed.

### 4. Major: WebDAV parses its own path and emits root hrefs

Evidence: `apps/api/src/vault-dav/index.ts:263-274` does
`rawPath.startsWith("/dav/") ? rawPath.slice("/dav/".length) : ""` on `c.req.path` and builds
`hrefRoot = "/dav"`. I checked the installed hono: with both `new Hono().basePath("/api")` and
`app.route("/api", inner)`, `c.req.path` for `/api/dav/x.md` is `/api/dav/x.md`. Under the plan's
approach every DAV request therefore maps to the vault root. PUTs with an empty relpath, and
PROPFIND hrefs like `/dav/...`, then make Remotely Save resolve paths outside `/api`.

Fix: the auth-middleware exemptions in Step 2.1 are not enough. The DAV handler needs the prefix
when it parses the path and when it writes hrefs. Item 6 removes the parsing half. The hrefs
still need a `publicBase` value (for example from `API_URL`'s pathname).

### 5. Major: three more hard-coded old URLs

- `packages/db/src/notion/oauth.ts:19` `NOTION_REDIRECT_URI = "https://brain-api.dominik-fretz.workers.dev/notion/callback"`,
  used in the authorize URL and the code exchange (`apps/api/src/notion/routes.ts:85`). Notion
  would send the browser to the old Worker. That Worker finds no nonce in its KV and redirects to
  `expired`, with no write (`packages/db/src/notion/oauth.ts:39-41`), but the flow is broken.
- `apps/dashboard/src/components/TenantIndicator.tsx:10` `MCP_BASE = ".../mcp"`. The dashboard would
  show you the old MCP URL to paste into connectors, which leads back to item 2.
- `apps/obsidian-plugin/manifest.json:8` and `apps/obsidian-plugin/README.md` (cosmetic).

Fix: derive these from `API_URL` and `DASHBOARD_URL`. Add a Step 2.5 check that greps for
`workers.dev` across `apps/` and `packages/` (excluding docs and tests) and fails if anything is
left.

### 6. Major (simplification): strip `/api` once, in the OAuth provider's default handler, instead of threading `basePath` through Hono

The plan threads `basePath` through Hono routes, the auth middleware's exemption list, tRPC's
`endpoint`, device flow, uploads, Notion and meet. Items 3 and 4 show that this approach misses
handlers that read `c.req.path` themselves, and it changes about a dozen call sites.

Simpler option. Keep the OAuthProvider configured with the prefixed paths, because it must see the
real URL. Its audience check compares the token's audience with
`${protocol}//${host}${pathname}` of the incoming request (`workers-oauth-provider dist/oauth-provider.js:2066-2070`),
and the `resource_metadata` value in `WWW-Authenticate` is built from `url.pathname`
(line 2038). Then, inside `defaultHandler.fetch` only, rewrite `/api/x` to `/x` before calling
`honoApp.fetch`. With that change the Hono app, its middleware exemptions, tRPC, device flow,
uploads, Notion, meet and the DAV parsing stay byte-for-byte the same. What is left to change:

- OAuthProvider: `apiHandlers: { "/api/mcp": ... }`, `authorizeEndpoint: "/api/authorize"`,
  `tokenEndpoint: "/api/oauth/token"`, `clientRegistrationEndpoint: "/api/register"`.
- `mcpApiHandler` (`apps/api/src/mcp/oauth-handler.ts:44,48,58`): the slug regex,
  `BrainMCP.serve("/api/mcp/:slug")` (agents matches it with `URLPattern`,
  `agents dist/mcp/index.js:25-31`) and `createMcpHandler(..., { route: "/api/mcp" })`, which uses an
  exact pathname match (`dist/mcp/index.js:1231`).
- The `resolveExternalToken` slug regex (`apps/api/src/index.ts:922`).
- The DAV hrefs (item 4) and the consent page (item 3, relative URLs).

This needs one `basePath` option on `createOAuthWorker` and leaves `createApp` alone. Tests can
still run the suite with and without the prefix.

### 7. Major: the Vectorize copy drops the namespace, and the count check fails by design

Evidence: every vector is upserted with `namespace: this.p.tenantId` (`packages/db/src/scoped/vectorize.ts:151-153`),
and every query passes `namespace: this.p.tenantId` (line 95). Step 4.4 copies values and metadata
but does not mention namespace. If the namespace is lost, every search returns nothing and nothing
reports an error. I have not confirmed whether the REST `get_by_ids` response includes
`namespace`. The fix does not depend on it: `metadata.tenant_id` is stamped on every vector
(line 145), so set `namespace = metadata.tenant_id` on upsert. Then run one namespaced query per
tenant against both indexes and compare the top ids.

Counts: the backup has 31,155 chunk rows (24,187 live and embedded, 6,968 soft-deleted) against
24,967 chunk vectors, and 17,902 entity rows against 18,847 entity vectors (about 1,000 orphan
vectors from merged or deleted entities). Looking up vectors by D1 id can never reproduce the old
index counts. Read literally, "verify vector counts" fails and triggers the re-embed fallback for
no reason. Define success as "vectors upserted == vectors returned by `get_by_ids`", and check
that every live embedded chunk and entity id has a vector in the new index. Note that
`describe`'s `vectorCount` lags behind upserts.

Also: the old `brain-entities` index has no metadata indexes (I checked with
`wrangler vectorize list-metadata-index`), and `brain-chunks` has exactly `scope`, `team_id`,
`visibility` and `embedding_model`. The plan has this right. Create the chunk metadata indexes
before the first upsert, because Vectorize does not index vectors that were written before an
index existed.

### 8. Major: the R2 backup drops content types

Evidence: `scripts/backup/r2-backup.ts` saves the bytes plus key, size and etag only. Wiki media is
served with `obj.httpMetadata?.contentType ?? "application/octet-stream"` (`apps/api/src/index.ts:642`).
The DAV GET does the same (`vault-dav/index.ts:400`), and `complete_ingest` reads the staged
object's content type (`packages/surface/src/catalog.ts:1057`). Uploading from the backup would
serve every wiki image as `application/octet-stream`. SVGs would stop rendering.

Fix, preferred: copy bucket to bucket with rclone over the S3 API, reading with a read-only token
scoped to `the-brain-bodies` and writing with a token scoped to `brain-v2-bodies`. rclone keeps
Content-Type and custom metadata, and the read side cannot write (see item 1). Fallback: set the
content type from the extension when uploading. Wiki media ids are `<uuid>.<ext>` by construction.
Compare by size and MD5 rather than etag. Multipart-uploaded originals (large audio) have
non-MD5 etags that will not match a single-part re-upload.

### 9. Major: D1 import details

- One `entities` row is 237 KB. That is the largest row in the backup, measured over all columns
  (likely `source_chunk_ids`). D1 caps a SQL statement at 100 KB, so a literal INSERT for this row
  probably fails. I have not confirmed that the import path enforces the cap, so check it in the
  spike. Fix: insert oversized rows with bound parameters through the D1 REST `/query` endpoint
  (`params`), or generate the INSERTs so that any row over about 90 KB goes through that path.
  The next largest rows are `memory_audit` (77 KB), `pages` and `page_revisions` (68 KB). They fit,
  but only one row per statement.
- FK ordering is a non-issue. The schema has only two foreign keys, `facts.superseded_by` to
  `facts` and one `session_id` to `sessions` (`packages/db/drizzle/0000_init.sql:349,369`). `facts`
  and `sessions` are empty in the backup. Drop the "FK-safe order" work, and if a fresh export
  has rows there, add `PRAGMA defer_foreign_keys = on`, because a self-reference cannot be put in
  order.
- Rowids: FTS joins back by the live rowid (`packages/db/src/scoped/db.ts:695`,
  `graph/scoped-graph.ts:762`). The FTS tables are filled by insert triggers in the new DB, so
  rowids only need to be consistent within the new DB, not equal to the old ones. Keeping them is
  harmless. The plan names only `chunks_fts`, but `entity_fts` is also `content_rowid='rowid'`.
- `INSERT INTO x(x) VALUES('rebuild')` after a trigger-populated load does the same work twice. On
  `chunks_fts` (47 MB of content) a single rebuild statement could hit D1's per-statement time
  limit (check in the spike). Use `VALUES('integrity-check')`, or compare `count(*)` of
  `chunks_fts_docsize` with `chunks`, and run the same FTS queries on both databases, which the
  plan already does.
- `wrangler d1 execute --remote --file` goes through the D1 import API, and each file runs as one
  atomic transaction (`cli.js:230806-230839`; wrangler strips one BEGIN/COMMIT and rejects more).
  Split by table group so that a failure retries a small file, not 120 MB.
- The fresh export is not a consistent snapshot. `d1-backup.ts` copies table by table over several
  minutes while the old crons keep writing. Run it away from 03:00 UTC (Dream), and after the load
  run orphan checks: `chunks` without `documents`, `entity_mentions` without `entities` or
  `chunks`, and `page_revisions` without `pages`.
- Base tables total about 120 MB. The 275 MB file is mostly FTS shadow tables and indexes. The
  import is smaller than the plan's 290 MB estimate.

### 10. Major: type-checking the merged entry will likely hit the documented DOM collision

Evidence: `apps/dashboard/src/server/brain.ts:8-15` records that importing `@brain/db` types into the
dashboard's tsc program conflicts with the DOM lib (`BufferSource` variance in
`@brain/db/src/auth/tokens.ts`). `src/server.ts` must import `createOAuthWorker`, the DO and the
Workflow classes from `apps/api`, which pulls all of `@brain/db` into the same program. Vite will
bundle it, but `bun check` (`tsc --noEmit`) will probably go red. This is not verified, so check it
in the spike.

Fix: give the Worker entry its own tsconfig (no DOM lib, workers-types only) and exclude it from the
UI program. Alternatively, have `apps/api/src/lib.ts` export a narrow, explicitly typed facade
(`fetch`, `scheduled`, `queue` and the classes typed as `unknown` constructors), so tsc does not
walk `@brain/db` from the UI side.

### 11. Major: KV is not copied, but it holds more than OAuth grants

Evidence: `packages/db/src/sessions/idle.ts:75-81` stores the audit-export cursor in `OAUTH_KV` as
`audit-export-cursor:${tenantId}`. With a fresh KV the cursor starts at 0, and the first 5-minute
sweep re-exports all 83,450 `memory_audit` rows to R2 ndjson next to the copied export files. I
did not read the export's key scheme, so it is open whether this creates duplicates or overwrites
files. Either way the new bucket's audit trail no longer matches the old one.

Fix: before enabling crons, seed `audit-export-cursor:<tenant>` in the new KV with
`max(memory_audit.at)` per tenant from the copied D1, or copy the five values with a read-only
`kv key get` against the old namespace. The other KV keys (OAuth state, device-flow rate limit,
Notion nonces, Notion webhook token) are short-lived or re-created, so "not copied" is right for
them.

### 12. Major: the dashboard needs `/api` in its in-process URLs, and the `env` mutation needs a spike test

- The plan says `BRAIN_API_URL` is "only for local dev". The in-process call still needs a URL
  whose path starts with `/api`, because the merged router and the OAuthProvider dispatch on the
  path. The four call sites build `${apiBase}/trpc`, `/documents`, `/activate` and `/wiki/media/:id`
  (`server/brain.ts:96`, `server/fns.ts:441-455,730-731`, `routes/wiki-media.$id.tsx:17-29`).
  Put one `apiFetch(path, init)` helper in `server/` that builds `https://internal/api${path}` and
  calls the API worker with the env and ctx, and use it at all four sites. That removes the
  repeated `apiBase` code.
- OAuthProvider assigns `env.OAUTH_PROVIDER = ...` on every default-handler call
  (`oauth-provider.js:885`). If dashboard server functions pass the `env` imported from
  `cloudflare:workers`, check in the spike that this object accepts the assignment. Otherwise pass
  the real `env` and `ctx` from `server.ts` through TanStack's request context
  (`handler.fetch(request, { context: { env, ctx } })`; `start-server-core createStartHandler.js:274-282`
  forwards `requestOpts.context`). That is also the cleaner way to get a real `ExecutionContext`.
  `waitUntil` from `cloudflare:workers` exists in the installed workers-types (`index.d.ts:14675`),
  so the plan's other option works too.

### 13. Minor: secrets and vars list is incomplete, and one requirement is moot

- `NOTION_TOKEN_ENC_KEY` "must be the same value": the backup has 0 rows in `notion_connections`.
  Nothing needs decrypting, so a new key is fine. Notion has no live data to preserve, so the
  Notion redirect and webhook switch in Step 6 can be done later or skipped.
- Missing from Step 1: `NOTION_CLIENT_ID`, `NOTION_CLIENT_SECRET`, `NOTION_WEBHOOK_TOKEN` (only if
  Notion is wired), `MEET_INGEST_TOKEN` and `MEET_INGEST_TENANT_ID` (for gdrive-watcher), the
  optional `OPENAI_*` set, and vars `CLERK_FRONTEND_API`, `CLERK_PUBLISHABLE_KEY`, `AI_GATEWAY_ID`,
  `AI_PROVIDER`. The merged Worker also needs both compatibility flags (`nodejs_compat` and
  `nodejs_compat_populate_process_env`); `apps/dashboard/src/start.ts:18-21` reads Clerk keys from
  `process.env` at module init.
- Heartbeats: leave out both `HB_TOKEN` and the `HB_SERVICE` binding. `withBeat` skips when
  `HB_URL` or `HB_TOKEN` is missing (`apps/api/src/beat.ts:58`). If the new Worker beats under
  the same job names (`brain-sweep`, `brain-dream-nightly`), it masks failures of the old
  Worker's crons on the control plane.
- The reason to skip `cli_refresh_tokens` is wrong but harmless. Refresh tokens are stored as
  `sha256Hex` (`packages/db/src/auth/device.ts:140`) and do not depend on `DEVICE_FLOW_SECRET`.
  The table is empty anyway. Keeping a new `DEVICE_FLOW_SECRET` is still right: then `bdev_`
  tokens and upload URLs from the new Worker are rejected by the old one.

### 14. Minor: where the new app lives

Keeping `apps/dashboard` with a second wrangler config in the same folder is the riskier of the
two options. A habitual `vite build && wrangler deploy` there picks the default `wrangler.jsonc`
and redeploys `brain-dashboard` with the merged code. Prefer `git mv apps/dashboard apps/brain`
with a fresh config. The old dashboard keeps running as deployed and stays in git history. Leaving
`apps/api/wrangler.jsonc` unchanged is fine. It is only used by the local vitest-pool-workers
harness (`apps/api/vitest.config.ts`), which emulates D1, KV and R2 locally. Never add
`remote: true` to it.

### 15. Minor: ordering and verification gaps

- Step 5's old-deployment check (`rows_written_24h`) cannot separate cron writes from client
  writes or from a mistake. Use checks you can compare instead. Before and after the migration
  day, record `wrangler deployments list --name brain-api` and `--name brain-dashboard`; the last
  deployment id must be unchanged. Also record `wrangler d1 migrations list` read-only against the
  old DB, the queue and consumer settings, and the account audit log filtered to the old resource
  ids.
- Add these to Step 5: a Remotely Save PROPFIND that shows `/api/dav/...` hrefs, the full
  claude.ai connector flow including the org picker, `create_vault_credential` showing the new
  endpoint, TenantIndicator showing the new MCP URL, one wiki image returned with the right
  content type, and one stale-chunk re-embed going through `brain-v2-reembed`.
- Run the spike (hello-world Worker with one DO, one Workflow and one queue consumer) before any
  of Step 2.1, as the plan says. Also measure the merged bundle: the dashboard's server bundle
  alone is 2.7 MB gzipped today (`apps/dashboard/dist/server`), and both apps run global-scope
  setup (`createOAuthWorker()` at `apps/api/src/index.ts:938`, Clerk at `start.ts`). Check gzip
  size and startup time against the Workers limits.
- Before creating the custom domain, confirm no DNS record exists for `brain.hei.dev` and that the
  `hei-dev` Worker has no wildcard route on `*.hei.dev` (I could not check precedence read-only).
- Both deployments will run Dream, the re-embed sweep and the Notion poll on the same AI Gateway
  (`default`), so AI spend roughly doubles until the old crons are retired. That is acceptable but
  should be stated.

## Plan claims I verified as correct

- `/.well-known/oauth-protected-resource/api/mcp` works: the provider matches the root and
  suffixed forms (`oauth-provider.js:966`), derives the resource from the suffix (line 974), and
  builds `resource_metadata` from `url.pathname` (line 2038). The issuer is the token endpoint's
  origin (line 1148), so the auth-server metadata stays at the root
  `/.well-known/oauth-authorization-server`, which `server.ts` must route to the OAuth Worker.
- `apiHandlers` match by prefix (`startsWith`, line 1070), so `/api/mcp` also covers
  `/api/mcp/<slug>`. The audience check accepts subpaths of the audience (line 2609).
- Tenant ids embed Clerk user ids: `orgs` holds `org_user_3FOG...` style ids and memberships hold
  `user_...` ids, plus one UUID org and `org_thebrain_measure`. Keeping the Clerk dev instance is
  right.
- Queue names are the only hard-coded resource names in handler code
  (`apps/api/src/index.ts:844-851`). Workflow names never appear in code; `step.do` labels are
  local.
- Upload URLs are `${API_URL}/uploads/<token>` (`packages/surface/src/catalog.ts:1024`), so
  `API_URL=https://brain.hei.dev/api` is enough.
- The device-flow verification URI is `${DASHBOARD_URL}/cli/activate` (`packages/db/src/auth/device.ts:83-84`).
- CLI paths are all relative to `apiUrl` (`apps/cli/src/client.ts:78`, `auth/device.ts:77,94`),
  and the Obsidian plugin uses only `apiBaseUrl`.
- Vector ids equal chunk ids and entity ids (`packages/db/src/ingest.ts:164`,
  `apps/api/src/entity-extraction.ts:291`), so copying by D1 id works apart from items 7's caveats.
- Durable Object namespaces are per script, so `BrainMCP` with migration tag `v1` in the new
  Worker cannot collide with the old one. Queues, Workflows, D1, R2 and Vectorize names are
  account-wide, so the `brain-v2-` prefix is necessary.
- `clerkMiddleware` is registered only in TanStack's `createStart` (`apps/dashboard/src/start.ts`),
  so routing `/api/*` before TanStack keeps Clerk out of the API path.
- The custom entry with `export default { fetch, scheduled, queue }` and named DO and Workflow
  class exports is the documented Cloudflare pattern for TanStack Start, so the bundling question
  is mostly settled. The spike is still worth running for `agents` and the MCP SDK.
- Old `brain-entities` has no metadata indexes. `brain-chunks` has the four the plan lists.
- CORS: the OAuth provider reflects the request origin on its own endpoints, and the DAV facade
  sends `*`. Nothing is tied to the old hostname.

## What I would cut

- The Hono `basePath` threading through every route and exemption (replace with item 6).
- "FK-safe order" for the D1 load (two FKs, both on empty tables; use `defer_foreign_keys` if needed).
- The `rebuild` of the three FTS tables after a trigger-populated load (replace with
  `integrity-check` or count comparisons).
- Carrying over `NOTION_TOKEN_ENC_KEY` and switching the Notion webhook and redirect on day one
  (0 connections). Do it when Notion is actually connected on the new Worker.
- The "move it or keep the folder" choice. Pick `git mv` to `apps/brain`.
- Heartbeat registration. Leave heartbeats out until you retire the old Worker.

Since the fresh export may differ from today's backup, keep a pre-copy assertion for these cuts.
It fails the copy if `notion_connections`, `facts`, `sessions` or `session_turns` are no longer
empty, so the cut handling can be revisited.
