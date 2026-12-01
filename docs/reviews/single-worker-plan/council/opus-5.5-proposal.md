# Council proposal: single Worker on brain.hei.dev (plan v2)

Author: Opus 5.5, 2026-12-01. Read-only work: I read the repo, node_modules, the Cloudflare docs
and the local backup (opened with `immutable=1`). The only network calls were docs searches,
`dig brain.hei.dev` (no record exists today) and two read-only
`wrangler vectorize list-metadata-index` calls.

Reviewer ids used below: O = opus-5.5.md, S = gpt-6.2-sol.md, G = gemini-4-neon.md. The number
is the finding number in that review. "cut" means the review's "what I would cut" list, and "ver"
means its "verified claims" list.

## Part A: decision log

Where my own evidence contradicts a reviewer, the reason column says so.

| # | Finding | Source | Decision | Reason and evidence |
|---|---|---|---|---|
| A1 | The config-file guard does not stop wrangler from writing to old resources named on the command line | O1, S1 | Accept, strengthened | wrangler resolves a D1 name that is not in the given config by looking it up account-wide (wrangler 4.105.0 `wrangler-dist/cli.js:230301-230336`, ending in `GET /accounts/<id>/d1/database/<name>`). Also, an explicit `--config` skips the `.wrangler/deploy/config.json` redirect (`cli.js:2941-2952`), so deploys must point at the generated config. v2 splits enforcement in two. Every read from old resources uses a read-only token, so writes fail by permission. Every write goes through `scripts/v2/cf.ts`, which checks targets against an allowlist. Section "Hard constraint" lists which resources are write-proof and which are only guarded. |
| A2 | `d1-backup.ts` regex `/^\s*select/i` lets `SELECT 1; DELETE ...` through | O1 | Accept, made moot | With a `D1 Read` token, `/query` rejects writes (D1 release notes 2025-02-04 and 2025-05-02). The regex stays as a second check. |
| A3 | Guard must scan the generated deploy config, match exact JSON values, and reject `remote` bindings, service targets and missing ids | O1, S1 | Accept | `@cloudflare/vite-plugin` writes `.wrangler/deploy/config.json` pointing at `dist/server/wrangler.json`, which `wrangler deploy` uses (S1, G6). The guard walks every string value in that JSON. Substring matching would flag `brain-v2-batch-ingest` for containing `batch-ingest`. |
| A4 | Staging resource ids are missing from the denylist | G12 | Accept | `apps/api/wrangler.jsonc:206-239` lists D1 `bea1a27f-8815-45ab-9c00-5e1ada124be3`, KV `fc04b1fd751b491bb7578a0d645e318f`, R2 `the-brain-bodies-staging`, Vectorize `brain-chunks-staging` and `brain-entities-staging`, service `control-plane-engine-staging`. All are in the denylist below. |
| A5 | `deploy:staging` was not renamed, and a bare `wrangler deploy` in `apps/api` still redeploys `brain-api` | G12, S1, draft rule 2 | Modify | Renaming scripts leaves `apps/api/wrangler.jsonc` as a live path to `brain-api` for any manual wrangler command run in that folder. v2 deletes the `deploy` and `deploy:staging` scripts and replaces the file with `apps/api/wrangler.test.jsonc`, which keeps the bindings the vitest pool needs but uses placeholder ids, no `account_id` and `brain-test-*` names. This departs from the draft's "byte-for-byte unchanged" rule on purpose. The old config stays in git history. |
| A6 | Old-deployment check via `rows_written_24h` cannot attribute writes | O15, S1 | Accept | Replaced by a read-only before and after snapshot: deployments, versions, D1 info and migrations ledger, queue consumers, Vectorize info and metadata indexes, R2 bucket info and notifications, KV namespaces, plus the account audit log filtered to the old ids. |
| A7 | Confirm `brain.hei.dev` has no DNS record and no wildcard route before attaching the domain | O15, S1 | Accept | `dig brain.hei.dev` returns nothing today. Step 3 still lists the zone's routes and Workers custom domains read-only before attaching. |
| A8 | Keep `apps/dashboard` in place with a second config, or create a fresh `apps/brain` copy | S cut, G6, O14 | Modify | `git mv apps/dashboard apps/brain`, then delete what git left behind. `apps/dashboard` holds untracked `.wrangler/` and `dist/` (checked with `ls -a`). Their redirect config would make a bare `wrangler deploy` in that folder redeploy `brain-dashboard`. A fresh copy (G6) would duplicate the dashboard source. The untracked `.env` (with `VITE_CLERK_PUBLISHABLE_KEY`) must be moved by hand. |
| A9 | `src/server.ts` collides with TanStack Start auto-discovery; rename to `src/worker.ts` | G6 | Reject, spike gate | Auto-discovery is the intended mechanism. `start-plugin-core/dist/esm/planning.js:77-90` makes `src/server.ts` the Start server entry, and `vite/planning.js:48` makes it the SSR build input. Cloudflare's TanStack guide documents exactly this file as `main`, importing `@tanstack/react-start/server-entry`. That import is a package path (`react-start/package.json:91-96`), not the virtual alias, so there is no cycle. Spike gate 2.0-A checks build output and `vite dev`. Fallback: `src/worker.ts`. |
| A10 | Thread `basePath` through Hono, the auth exemptions, tRPC and every mount, or use `route()` plus a strip in the auth middleware | Draft 2.1, G14, S3 | Reject | v2 strips `/api` once at the boundary: in the OAuthProvider `defaultHandler`, in the `apiHandlers` MCP handler and in `resolveExternalToken`. Hono, the exemption list (`apps/api/src/index.ts:283-300`), tRPC, device flow, DAV parsing, uploads, Notion and meet stay unchanged. The OAuthProvider itself is configured with prefixed endpoints because it checks audience and builds `resource_metadata` from the real URL (`oauth-provider.js:2038, 2066-2070`). |
| A11 | Strip `/api` once, in the provider's default handler | O6 | Accept, extended | I extend the strip to the MCP handler and `resolveExternalToken`, so `mcp/oauth-handler.ts:47-58` and `index.ts:922` keep their `/mcp` regexes and routes. This removes G14's `createMcpApiHandler(basePath)` factory. |
| A12 | Consent page fetches root-relative `/authorize/orgs` and `/callback` | O3, G1, S3 | Accept, Opus variant | Use relative URLs `fetch('authorize/orgs')` and `fetch('callback')` in `apps/api/src/oauth/authorize.ts:126,164`. They resolve under `/api/` on the new Worker and under `/` on the old code. G1's injected base path is not needed. |
| A13 | WebDAV strips `/dav/` from the real path and emits root hrefs | O4, G2, S3 | Accept, modified | The strip in A10 fixes parsing. Hrefs (`vault-dav/index.ts:274`) get a prefix taken from `new URL(env.API_URL).pathname` with the trailing slash removed. That is `/api` on the new Worker and `""` for the legacy value. No new variable. |
| A14 | `DAV_ENDPOINT` hard-codes the old URL | O2, G2 | Accept | `packages/db/src/vault/ops.ts:31` becomes `${env.API_URL}/dav`. |
| A15 | Vault queue messages hard-code `bucket: "the-brain-bodies"` | G2 | Reject | The consumer never reads `msg.bucket` (grep over `apps/api/src/vault-events` and `packages/db/src`). The field is informational. |
| A16 | `NOTION_REDIRECT_URI` hard-codes the old URL; shared Notion registration at risk | O5, G4, S2 | Accept, deferred use | Derive it from `${env.API_URL}/notion/callback` in `packages/db/src/notion/oauth.ts:19,128` and `apps/api/src/notion/routes.ts:85`. The new Worker gets no Notion secrets in this migration, so connect stays in its "not configured" state. The old Notion registration and webhook are not touched. |
| A17 | `TenantIndicator` copies the old MCP URL | O5, G9 | Accept | Build it in the browser from `window.location.origin` plus `/api/mcp/<tenant>`. |
| A18 | Obsidian manifest, README, settings placeholder, committed `main.js` and persisted `data.json` | O5, G15, S11 | Accept | Update source, rebuild, copy `main.js` into the vault, and edit `apiBaseUrl` in the vault's `data.json`, because saved settings override defaults (`apps/obsidian-plugin/src/main.ts:105`). |
| A19 | Add a check that fails on `workers.dev` left in code | O5 | Accept | `scripts/legacy-urls.test.ts` greps `apps/*/src`, `packages/*/src` and the CLI and plugin defaults. Tests and docs are excluded. |
| A20 | Copied `bk_` keys and vault credentials work on both deployments; any forgotten client keeps writing to the old one | O2, S11 | Accept, strengthened | Owner clients are quiesced before the final export. The CLI refuses any `apiUrl` on `*.workers.dev`, so Claude Code hooks stop writing to the old Worker once the new binary is installed. Step 6 has a checklist of every client. Nothing is revoked on the old side, since that would be a write. |
| A21 | `brain login` is the API-key login; device flow is `brain auth login`; a profile keeps its old `apiUrl` | G13 | Accept | `apps/cli/src/commands/auth.ts:136-170`. `applyGlobals` persists `--api` into the profile (`auth.ts:30-34, 87-88`). Commands in v2 use `brain auth login --api https://brain.hei.dev/api`. |
| A22 | Vector copy drops the namespace, and every query is namespaced | O7, S9 | Accept | `scoped/vectorize.ts:95,151-153`. On upsert, set `namespace = metadata.tenant_id`. If `get_by_ids` returns a namespace, assert it equals `tenant_id`. |
| A23 | "Verify vector counts" fails by design | O7, G10, S9 | Accept | Success means every id requested and returned by the old index is readable in the new index, and every gap is classified. Raw index counts include about 1,000 orphan entity vectors and cannot match. |
| A24 | Old `brain-entities` has no metadata indexes, yet code filters entity queries on `scope` | O7, G10 | Accept, deliberate behaviour change | I reran `wrangler vectorize list-metadata-index` read-only: `brain-entities` has none, `brain-chunks` has the four. `graph/dedup.ts:88-90`, `graph/entities.ts:74` and `dream/dedup.ts:241` send `scope` filters, and entity vectors carry `scope` metadata (`scoped/vectorize.ts:143-152`). Vectorize docs say filtering on a property needs a metadata index. Whether an unindexed filter returns zero matches or an error is unverified, but either way scoped entity lookups do not work on the old index today. Indexes only cover vectors written after they exist, so creating all four on both new indexes before the first upsert is the only cheap moment. Consequence: the first Dream runs on the new Worker may merge entities the old Worker never matched. The D1 re-check still decides what a caller sees. |
| A25 | Copy vectors only for live rows | G10, G cut | Modify | Copy every D1 row with `embedded_at IS NOT NULL`, including soft-deleted rows, and skip only vectors with no D1 row. Restoring a soft-deleted document then still finds its vectors. The extra cost is about 350 REST calls. |
| A26 | `returnValues` is not a `get_by_ids` flag; throttle under the API rate limit | G10 | Accept, spike gate | Spike 2.0-G measures the maximum ids per call (the binding allows 100, `scoped/vectorize.ts:130`) and whether `namespace` comes back. The copy script stays under 1,200 requests per 5 minutes. |
| A27 | The re-embed fallback does not work for healthy-stamped chunks or for entities | G10, S9 | Accept | Repair for a missing chunk vector is `UPDATE chunks SET embedded_at = NULL WHERE id IN (...)` on `brain-v2`. The sweep picks those rows up (`packages/db/src/backfill/reembed.ts:55-66`). A missing entity vector fails the step, since every copied id comes from the old index. |
| A28 | Wait for mutations before read-back; `describe` lags | O7, S9 | Accept | Poll `vectorize info` until the last processed mutation id equals the last upsert's mutation id. |
| A29 | R2 backup loses content types; use rclone | O8 | Reject the premise, keep a check | The manifest does carry `http_metadata`. `r2-backup.ts` stores the full listing object even though its type omits the field. In today's manifest 4 objects have a `contentType` (3 wiki images, 1 upload), 0 have custom metadata and 0 etags are multipart. Upload from the fresh backup, set the type from the manifest, compare etags, and fall back to an MD5 of the downloaded object for any new etag that is multipart (largest object today is 6.3 MB). rclone is not needed. |
| A30 | Restore content type from the manifest | G11, S10 | Accept | Writes use `Bun.S3Client` with an R2 token scoped to `brain-v2-bodies`, passing `type`. Pre-copy assertion: no custom metadata and no multipart etag in the fresh manifest. |
| A31 | A 237 KB `entities` row exceeds D1's 100 KB statement limit | O9, G3, S7 | Accept, own mechanism | Confirmed: `source_chunk_ids` is 236,937 bytes. D1's import path reports "Statement too long" (D1 import docs). v2 keeps a single load path, `wrangler d1 execute --file`. The generator measures each generated statement in bytes. A row whose INSERT would pass 90,000 bytes is inserted with oversized TEXT columns set to `''`, then filled by `UPDATE ... SET col = col || '<piece>' WHERE rowid = N` in pieces of at most 80,000 bytes. All of this sits in the same file, so the row is still atomic with its table. The generator stops if an oversized column is a BLOB. Fallback if the spike fails: D1 REST `/query` with bound params for those rows only. |
| A32 | Drop the 9 FTS triggers, load, `rebuild`, recreate the triggers | G3 | Reject | Keep the triggers firing during the load and run no `rebuild`. One `rebuild` over `chunks_fts` (47 MB of content) is a single statement that risks D1's 30 s query limit (O9). Recreating triggers by hand adds DDL that differs from the migrations. With explicit rowids the triggers build the same index. The oversized-row UPDATEs fire `entities_au` a few times, which keeps `entity_fts` correct. |
| A33 | `rebuild` after a trigger-filled load does the work twice | O9, S cut, G cut | Accept | Verification is `count(*)` of each `*_fts_docsize` against its base table plus identical `MATCH` results on the source SQLite and `brain-v2`. |
| A34 | FK-safe order, facts loaded with null supersession, sessions before messages | Draft 4.2, S8, G3 | Reject, guarded | Only two FKs exist (`packages/db/drizzle/0000_init.sql:349,369`), and `facts` and `session_turns` both have 0 rows. There is no `messages` table in the backup. Each file starts with `PRAGMA defer_foreign_keys = on`. The pre-copy assertion fails if either table is non-empty in the fresh export. |
| A35 | Restore AUTOINCREMENT high-water marks; the backup has duplicate `sqlite_sequence` rows | G3, S8 | Modify | Inserting explicit ids advances `sqlite_sequence` by itself. `max(page_revisions.id)` is 2020, equal to the sequence. The duplicate rows are an artifact of the local backup file, and v2 does not copy `sqlite_sequence`. A post-load check asserts the sequence equals `max(id)`. |
| A36 | Preserve rowids | Draft 4.2, O9, G cut | Keep, not required | Rowids only need to be consistent inside the new DB (`scoped/db.ts:695`, `graph/scoped-graph.ts:762`). Keeping them costs nothing and lets FTS rowids be compared one to one. `entity_fts` is also `content_rowid='rowid'`. |
| A37 | Each `--file` is one transaction; split by table group | O9 | Accept | One file per table, and per 20 MB inside large tables. |
| A38 | The fresh export is not a consistent snapshot | O9, S10 | Accept | Quiesce owner clients first, run away from 03:00 UTC, and label the result a best-effort copy. Post-load orphan checks: chunks without documents, mentions without entities or chunks, revisions without pages, and `documents.body_r2_key` without an R2 object. |
| A38b | Reconcile pending async work: copied rows in non-terminal states have no Workflow or queue message on the new side | S10 | Accept | The backup has 22 `pending` and 49 `processing` documents, 7 `queued` backfill runs and 1 `queued` dream run. Step 4.6 lists them. Documents that are not also stuck on the old side get `reprocess_document` after crons are on. Queued backfill and dream rows are left as they are, since the sweeps create new runs. |
| A39 | Rehearse the full restore on disposable resources, record batches, compare value hashes | S7 | Accept | Spike gate 2.0-F loads the full backup into `brain-v2-spike` D1. Per-table hash of all rows ordered by rowid, compared between source and target. |
| A40 | Keep the destination migration ledger, skip virtual and managed tables, list exclusions | S8 | Accept | `wrangler d1 migrations apply` fills `d1_migrations`. Excluded: FTS virtual and shadow tables, `sqlite_sequence`, `_cf_KV`, `d1_migrations`. |
| A41 | Skip `cli_auth_sessions` and `cli_refresh_tokens` because the new secret invalidates them | Draft 4.2, O13, G12 | Modify | The reason is wrong. Refresh tokens are `sha256Hex` (`packages/db/src/auth/device.ts:140`), and `DEVICE_FLOW_SECRET` only signs `bdev_` and `bupl_` tokens (`auth/tokens.ts:71-170`). v2 copies every base table, which removes a special case. |
| A42 | Base tables total about 120 MB, not 290 MB | O9 | Noted | Planning number only. |
| A43 | `tsc` hits the DOM vs workers-types collision once the Worker entry imports the API | O10, G7 | Accept | `apps/brain/tsconfig.worker.json` (no DOM lib, workers types) type-checks `src/server.ts`. The app tsconfig excludes that file. `apps/brain/package.json` `check` runs both. Fallback: G7's `Uint8Array<ArrayBuffer>` fix in `packages/db/src/auth/tokens.ts`. |
| A44 | Empty KV restarts the audit-export cursor and re-exports all audit rows | O11, G10, S ver | Accept, modified | Export keys are `audit/${window}/${exportedAt}.ndjson` and never rewritten (`packages/db/src/governance/ops.ts:207-220`), so a zero cursor would create duplicate files. Seed `audit-export-cursor:<tenant>` in the new KV from the old KV values, read with a read-only GET before the R2 export starts. A cursor older than the R2 listing only duplicates a few rows; a newer one would leave a gap. G10's `max(memory_audit.at)` could skip rows the old Worker had not exported yet. |
| A45 | In-process calls need `/api` in their URLs; use one helper | O12, G8 | Accept | One `apiFetch(path, init)` that builds `${origin}/api${path}` and calls the API worker. |
| A46 | `OAuthProvider` assigns `env.OAUTH_PROVIDER`; the `cloudflare:workers` env may reject it | O12, G8 | Accept the fix via request context | `src/server.ts` passes the real `env` and `ctx` into `handler.fetch(request, { context: { apiFetch } })`, which Start forwards to server functions (`start-server-core createStartHandler`, S5). G8's `{...env}` clone plus a hand-built `ExecutionContext` is kept only as the spike fallback, because it depends on the standalone `waitUntil` from `cloudflare:workers` behaving like `ctx.waitUntil` for tRPC (`apps/api/src/index.ts:373`). |
| A47 | Remove the production `BRAIN_API` binding and any fallback to the old API | S5 | Accept | `BRAIN_API` service and `BRAIN_API_URL` var are gone from the new config. The guard rejects any `services` entry. |
| A48 | Missing secrets, vars and compatibility flags, including `nodejs_compat_populate_process_env` and build-time `VITE_CLERK_PUBLISHABLE_KEY` | O13, G5, G12, S11 | Accept | Full list in Step 1.4. |
| A49 | `NOTION_TOKEN_ENC_KEY` must match | Draft 1, O13, S11 | Reject | `notion_connections` has 0 rows. Notion stays unconfigured on the new Worker. |
| A50 | Heartbeats: register with the control plane or leave out | Draft 1, O13, O cut, G cut, G14, S cut | Leave out | Without `HB_URL` and `HB_TOKEN`, `beat()` returns early (`apps/api/src/beat.ts:58`), so the hard-coded job ids `brain-sweep` and `brain-dream-nightly` (`index.ts:805,811`) never reach the control plane. No code change. |
| A51 | Clerk allowlist changes must be additive; tenant ids must resolve on the new host | S11, O ver | Accept | Same dev instance `electric-bonefish-70`, so tenant ids (`org_user_<clerkUserId>`) stay valid. Only add origins and redirect URLs. |
| A52 | Live query embeddings must match copied vectors | S11 | Accept | Same `AI` binding, `AI_PROVIDER=@cf`, `AI_GATEWAY_ID=default`, and the model constant in code. No `OPENAI_*` secrets. |
| A53 | Rotate `DEVICE_FLOW_SECRET`, verify uploads use the new URL | Draft 1, S11, O13 | Accept | New secret. Upload URLs come from `API_URL` (`packages/surface/src/catalog.ts:1024`). Old `bdev_` and `bupl_` tokens fail on the new Worker and new ones fail on the old one. |
| A54 | Hard-coded names: queue names in `queue()`; Workflow names | Draft 2.1, G14, O ver | Modify | No Workflow name strings exist in code. `queue()` (`apps/api/src/index.ts:844-852`) dispatches on `batch.queue.endsWith("-backfill")` and the other three suffixes, so `brain-*` and `brain-v2-*` both work without config. |
| A55 | Unknown queue names fall through silently | S10 | Accept | `queue()` throws on an unknown name, so the batch retries and lands in a DLQ. |
| A56 | `BrainMCP` needs `new_sqlite_classes` | G14 | Accept | As today (`apps/api/wrangler.jsonc:188`). |
| A57 | `/api/mcpx` matches the provider's `startsWith`; gate exact paths in the outer router; trailing-slash policy | S4 | Reject the gate, add tests | Same behaviour as today's `/mcp` prefix (`oauth-provider.js:1068-1070`). A lookalike path still needs a valid token and then misses both the slug regex and the exact `createMcpHandler` route. A test asserts `/api/mcpx` is not a 200. |
| A58 | Broad MCP test list (DO session across initialize, tool call and reconnect, invalid tenant, both discovery docs, refresh) | S4, G15 | Accept, trimmed | The prefixed integration test covers discovery, registration, stateless call, tenant slug call and invalid slug. A DO reconnect is checked live in Step 5. |
| A59 | Inspect the SSR build, select the config explicitly, keep API code out of client assets, check asset route precedence | S6 | Accept as spike gate 2.0-A | After the move, `apps/brain/wrangler.jsonc` is the only config in the folder, so `cloudflare()` picks it by default. The spike greps `dist/client` for `workers-oauth-provider` and `hono`. |
| A60 | Spike before code; measure bundle size and startup | Draft risks, O15 | Accept | Step 2.0. |
| A61 | Extra Step 5 checks | O15, G15, S3, S4 | Accept, merged | Step 5. |
| A62 | Both deployments run Dream, sweeps and polls on the same AI Gateway | O15 | Accept | Stated under Risks. Retiring the old crons is part of decommissioning, not this plan. |
| A63 | Test strategy: run the suite twice vs one focused prefix test | Draft 2.5, O6, G15 | Accept G15 | Existing tests hard-code root paths (`apps/api/test/mcp.oauth.test.ts:66-79`). v2 keeps the suite as is and adds `apps/api/test/api-prefix.test.ts` plus `apps/brain/test/router.test.ts`. |
| A64 | gdrive-watcher needs the right tenant and a matching ingest token | S2, O13, G12 | Accept | New `MEET_INGEST_TOKEN` value, same `MEET_INGEST_TENANT_ID`. Switched in Step 6. |
| A65 | R2 notifications and producer duplicates | S10 | Accept | DAV already produces through `VAULT_EVENTS_QUEUE` (`apps/api/wrangler.jsonc:120-122`). No R2 notification is created on `brain-v2-bodies`. |
| A66 | Hold crons and external traffic until the restore is verified | S10, draft 4 | Accept | First deploy has no `triggers`. The custom domain is attached but not given to any client until Step 6. |
| A67 | `CRONS_ENABLED` var vs omitting triggers | Draft 4, G cut | Accept G | No flag in code. |
| A68 | Keep dashboard verification and return URLs at the dashboard origin; test sign-in on both dashboard and consent page | S3 | Accept | `DASHBOARD_URL=https://brain.hei.dev`. Both flows are in Step 5. |
| A69 | Defer Notion webhook, Drive feed switch and control plane until the core passes | S cut, O cut | Accept | Notion deferred entirely. Drive feed switch is the last item of Step 6. |
| A70 | Pre-copy assertions for every cut | O cut | Accept | `scripts/v2/precopy-assert.ts`, Step 4.1. |
| A71 | Never add `remote: true` to the API test config | O14 | Accept | The guard also scans `apps/api/wrangler.test.jsonc`. |
| A72 | Verified claims needing no change (provider discovery paths, `agents` routing, vite-plugin named exports, Clerk middleware isolation, `API_URL` and `DASHBOARD_URL` usage, relative CLI and plugin paths, vector ids, DO namespaces per script, backup completeness) | O ver, S ver, G ver | Accept | Carried into the plan as stated. |

## Part B: plan v2

### Goal

Run the Brain as one new Cloudflare Worker, `brain`, on `brain.hei.dev`. The dashboard serves `/`,
the API serves `/api/*`, and MCP sits at `/api/mcp` and `/api/mcp/<tenant>`. The Worker gets its
own D1, R2, KV, Vectorize, queues and Workflows, filled with a copy of current data. The CLI and the
Obsidian plugin move to the new URL. Old clients may break.

### Hard constraint: the old deployment is read-only

Nothing in this plan may write to, migrate, redeploy or delete any of these. The ids below form the
denylist in `scripts/v2/resources.ts`.

| Kind | Name / id |
|---|---|
| Worker | `brain-api`, `brain-dashboard`, `brain-api-staging` |
| D1 | `the-brain` `597cc1a7-bca6-4687-8b1a-f9bb1082b37d`, `the-brain-staging` `bea1a27f-8815-45ab-9c00-5e1ada124be3` |
| R2 | `the-brain-bodies`, `the-brain-bodies-staging` |
| KV | `3d8b770bd7424fca8f692667a756f416`, `fc04b1fd751b491bb7578a0d645e318f` |
| Vectorize | `brain-chunks`, `brain-entities`, `brain-chunks-staging`, `brain-entities-staging` |
| Queues | `brain-backfill`, `brain-reembed`, `brain-vault-events`, `brain-notion-events`, each `-dlq` |
| Workflows | `batch-ingest`, `session-promote`, `entity-extraction`, `enumerator`, `dream` |
| Services | `control-plane-engine-production`, `control-plane-engine-staging` |

Enforcement has two layers. They are stated honestly, because Cloudflare cannot scope most write
permissions to a single resource.

Write-proof by permission:

1. All reads from old resources (D1 export, R2 export, Vectorize `get_by_ids`, KV cursor reads,
   the before and after snapshots, zone route listing) use `CF_READ_TOKEN`, an account token with
   only read permissions: D1 Read, Vectorize Read, Workers R2 Storage Read, Workers KV Storage
   Read, Workers Scripts Read, Queues Read, Account Analytics Read, Account Settings Read (audit
   log), and Zone Read plus Workers Routes Read on `hei.dev`. D1 `/query` rejects writes for a
   read token (D1 release notes 2025-02-04 and 2025-05-02). Spike gate 2.0-I proves it on the spike
   database.
2. R2 writes use an R2 S3 token with Object Read and Write on `brain-v2-bodies` only. It cannot
   touch `the-brain-bodies`.

Guarded by code (D1, KV, Vectorize, queues and Worker edit permissions are account-wide):

3. Every other Cloudflare write runs through `bun scripts/v2/cf.ts <wrangler args>`, which sets
   `CLOUDFLARE_API_TOKEN` to `CF_WRITE_TOKEN` and refuses to run when:
   - any argv token equals a denylist value;
   - a resource-name positional or `--name`, `--namespace-id`, `--queue` or index argument is not
     in the allowlist (`brain`, `brain-v2*`, the new ids recorded in `scripts/v2/resources.ts`);
   - `d1 execute` or `d1 migrations apply` names anything other than the binding `DB`, or lacks
     `--config apps/brain/wrangler.jsonc` and `--remote` (wrangler would otherwise resolve a name
     account-wide or run locally);
   - `deploy` or `secret put` lacks `--config apps/brain/dist/server/wrangler.json`. An explicit
     `--config` skips wrangler's `.wrangler/deploy/config.json` redirect, so it must name the
     Vite output, not the source config;
   - the subcommand is not on a short list: `deploy`, `secret put`, `d1 create|execute|migrations
     apply|info`, `vectorize create|create-metadata-index|info|get-vectors`, `queues create`,
     `kv namespace create`, `kv key put|get` (with `--remote`), `r2 bucket create`,
     `deployments list`, plus `delete` forms only for names starting `brain-v2-spike`.
   `d1 create`, `queues create` and the other create commands take a new name and need no config.
   Scripts that call the REST API directly (`vectors-copy.ts`, `kv-seed.ts`, `d1-fix.ts`) import
   the same `assertNewTarget()` check.
4. `scripts/v2/guard.ts` runs before every deploy and in `bun check`. For
   `apps/brain/wrangler.jsonc` and the generated `apps/brain/dist/server/wrangler.json` it walks
   every string value and fails on any exact denylist match, any `services` entry, any
   `remote: true`, any D1 or KV binding without an id, or a Worker name other than `brain` or
   `brain-v2-spike`. For `apps/api/wrangler.test.jsonc` it applies test rules: no `account_id`, no
   `services`, no `remote`, every name starts with `brain-test`, every id is the all-zero
   placeholder.
5. From the first commit of this work (Step 1.3), no repo file can deploy the old Workers.
   `apps/api` loses its `deploy` and `deploy:staging` scripts, and `apps/api/wrangler.jsonc` is
   replaced by `apps/api/wrangler.test.jsonc` (placeholder ids, no `account_id`, `brain-test-*`
   names, no `services`, used only by vitest and `cf-typegen`; vitest already stubs `HB_SERVICE`
   through miniflare `serviceBindings`, `apps/api/vitest.config.ts:41`). `apps/dashboard`
   disappears with its untracked `dist/` and `.wrangler/`. The moved dashboard config is replaced
   in the same commit. The old configs live in git history.
6. For the migration window, run `wrangler logout` so the ambient full-rights OAuth login cannot
   be used by accident. Only the two tokens above are in the environment.

### Step 0: backup (done) and legacy snapshot

`~/backups/the-brain/2026-12-01/` (read-only on disk, see its README) holds the D1 copy with
rowids, all 2,806 R2 objects with a manifest that includes `http_metadata`, readable Markdown and
the D1 Time Travel bookmark `0000b360-00000000-00005134-f1a669c40d2538f6b94e5036e1e8894b`.

New in v2: `scripts/v2/legacy-snapshot.ts` writes `~/backups/the-brain/<date>/legacy-snapshot.json`
using only `CF_READ_TOKEN`. It records:

- `wrangler deployments list --name` and version ids for `brain-api`, `brain-dashboard`,
  `brain-api-staging`;
- D1 info for both old databases and `SELECT * FROM d1_migrations`;
- queue list with consumers and settings;
- Vectorize info and metadata indexes for all four old indexes;
- R2 bucket info and notification rules for both old buckets;
- KV namespace list.

Run it now, and again after Step 6. Any difference outside D1 and R2 content counts is a failure to
investigate. Content counts may grow, because the old Worker's crons keep running.

### Step 1: decisions and safety tooling

#### 1.1 Names

- Hostname `brain.hei.dev`. The apex `hei.dev` belongs to Worker `hei-dev` on the same account.
- Worker `brain`. Resources: D1 `brain-v2`, R2 `brain-v2-bodies`, KV `brain-v2-oauth`, Vectorize
  `brain-v2-chunks` and `brain-v2-entities`, queues `brain-v2-backfill`, `brain-v2-reembed`,
  `brain-v2-vault-events`, `brain-v2-notion-events` with `-dlq` each, Workflows
  `brain-v2-batch-ingest`, `brain-v2-session-promote`, `brain-v2-entity-extraction`,
  `brain-v2-enumerator`, `brain-v2-dream`. Queue, Workflow, D1, R2 and Vectorize names are
  account-wide, so the prefix is required. Durable Object namespaces are per script.
- Spike resources: Worker `brain-v2-spike`, D1 `brain-v2-spike`, Vectorize `brain-v2-spike`, queue
  `brain-v2-spike-backfill`. All deleted at the end of Step 2.0.

#### 1.2 Identity

Keep the Clerk dev instance `electric-bonefish-70`. Tenant ids embed Clerk user ids, so a new
instance would turn the copy into a rewrite. Clerk changes are additive only.

#### 1.3 Folder layout

One commit, before anything touches Cloudflare:

1. `git mv apps/dashboard apps/brain`, rename the package to `@brain/app`, `mv apps/dashboard/.env
   apps/brain/.env`, then `rm -rf apps/dashboard` (removes the untracked `dist/` and the
   `.wrangler/deploy/config.json` that points at the old `brain-dashboard` build). Update any turbo
   filter that names `@brain/dashboard`.
2. Replace `apps/brain/wrangler.jsonc` (still the `brain-dashboard` config after the move, with
   the `BRAIN_API` service binding) with the spike config: `name: "brain-v2-spike"`,
   `main: "src/server.ts"`, spike bindings only, no `routes`, no `triggers`. It becomes the real
   `brain` config in Step 3. Because it is the only config in the folder, `cloudflare()` in
   `vite.config.ts` picks it without a `configPath`.
3. Replace `apps/brain/package.json` `deploy` with `bun ../../scripts/v2/deploy.ts`, which runs
   `vite build`, `guard.ts`, then `cf.ts deploy --config apps/brain/dist/server/wrangler.json`.
4. Replace `apps/api/wrangler.jsonc` with `apps/api/wrangler.test.jsonc`, point
   `apps/api/vitest.config.ts` (`configPath`) and the `cf-typegen` script
   (`wrangler types -c wrangler.test.jsonc`) at it, and delete the `deploy` and `deploy:staging`
   scripts. Run `bun run test` in `apps/api` to confirm the harness still boots.

`apps/api` stays a package that `apps/brain` imports.

#### 1.4 Secrets, vars and flags for `brain`

- `compatibility_flags`: `nodejs_compat`, `nodejs_compat_populate_process_env` (Clerk reads keys
  from `process.env` at module init, `apps/brain/src/start.ts:18-21`).
- Vars: `CLERK_FRONTEND_API=electric-bonefish-70.clerk.accounts.dev`, `CLERK_PUBLISHABLE_KEY`
  (same `pk_test_...`), `AI_GATEWAY_ID=default`, `AI_PROVIDER=@cf`,
  `DASHBOARD_URL=https://brain.hei.dev`, `API_URL=https://brain.hei.dev/api`,
  `MEET_INGEST_TENANT_ID` (same value as the old Worker).
- Build time: `VITE_CLERK_PUBLISHABLE_KEY` in `apps/brain/.env`.
- Secrets: `CLERK_SECRET_KEY` (same value; Worker secrets cannot be read back, so take it from
  the Clerk dashboard or `~/.local/bin/clerk` for instance `electric-bonefish-70`),
  `DEVICE_FLOW_SECRET` (new random), `MEET_INGEST_TOKEN` (new random). `MEET_INGEST_TENANT_ID` is
  the org id the gdrive-watcher feed should land in, taken from the watcher's config or the
  owner's `orgs` row.
- Not set: `HB_URL`, `HB_TOKEN`, `HB_SERVICE` (heartbeats off), all `NOTION_*` (Notion off),
  `OPENAI_*`, `BRAIN_API`, `BRAIN_API_URL`.

#### 1.5 Tokens and tooling

Create `CF_READ_TOKEN`, `CF_WRITE_TOKEN` (Workers Scripts Edit, D1 Edit, Vectorize Edit, Queues
Edit, Workers KV Storage Edit, Workflows Edit, Zone Workers Routes Edit on `hei.dev`) and the R2 S3
token for `brain-v2-bodies`. Keep them in `~/.config/brain-v2/.env` (outside the repo). Write
`scripts/v2/resources.ts`, `guard.ts` and `cf.ts` with unit tests: every denylist value is refused,
`brain-v2-batch-ingest` is allowed, a `d1 execute the-brain` call is refused, a `d1 execute DB`
call without `--config apps/brain/wrangler.jsonc --remote` is refused.

### Step 2: spike, then code

#### 2.0 Spike (gates with pass criteria and fallbacks)

The spike tests the real imports, so it is built on a first cut of the code, not a hello world.
The slice it needs: `apps/api/src/lib.ts` exports, `createOAuthWorker({ basePath })` with
`stripBase` (2.1), the suffix-based `queue()` dispatch (2.1), `src/server.ts` with the router and
`apiFetch` (2.2), and one `apiFetch` call site (`routes/wiki-media.$id.tsx`). Everything else in
2.1 to 2.5 comes after the spike passes. Create the spike resources (`d1 create brain-v2-spike`,
`vectorize create brain-v2-spike`, `queues create brain-v2-spike-backfill`,
`r2 bucket create brain-v2-spike`) through `cf.ts`, deploy with `bun run deploy` in `apps/brain` (workers.dev, no custom
domain), and record results in `docs/reviews/single-worker-plan/spike.md`.

- A. Entry and build. `src/server.ts` as `main`. TanStack Start also treats `src/server.ts` as
  its server entry, which is the documented custom-entry pattern. Pass: `vite build` succeeds;
  `dist/server/wrangler.json` has `main` pointing at the built entry; the built entry exports
  `BrainMCP`, the five Workflow classes and a default with `fetch`, `scheduled`, `queue`;
  `dist/client` contains no `workers-oauth-provider` or `hono` code; `vite dev` serves `/` and
  `/api/health`. Fallback: rename the file to `src/worker.ts` and set `main` to it, so Start falls
  back to its default server entry.
- B. Request context. Pass: a server function and the `wiki-media` route read `apiFetch` from
  the context passed to `handler.fetch(request, { context })`, and a tRPC call that uses
  `waitUntil` completes its deferred write. Fallback: build `apiFetch` inside the dashboard
  server code from a shallow copy of `env` (`{ ...env }`, so the provider's `env.OAUTH_PROVIDER`
  assignment cannot fail) and an `ExecutionContext` whose `waitUntil` is the one exported by
  `cloudflare:workers`.
- C. Types. Pass: `bun run check` in `apps/brain` with the split tsconfig (`tsconfig.worker.json`
  for `src/server.ts`, no DOM lib). Fallback: change `fromBase64Url` and the other `Uint8Array`
  returns in `packages/db/src/auth/tokens.ts` to `Uint8Array<ArrayBuffer>`, which removes the
  `BufferSource` conflict with the DOM lib.
- D. Size and startup. Pass: `wrangler deploy` succeeds with no startup-time error and the gzip
  size is under the plan limit. Record both numbers.
- E. Runtime. Pass: one Workflow instance completes; one message on `brain-v2-spike-backfill`
  reaches `handleBackfillQueue` through the suffix dispatch; the full MCP OAuth flow works against
  the spike's workers.dev URL; an MCP session on `/api/mcp/<tenant>` initializes, calls a tool and
  reconnects. Fallback if the strip breaks the DO transport: drop the strip for the MCP handler
  only and prefix its three sites instead (`BrainMCP.serve("/api/mcp/:slug")`,
  `createMcpHandler(..., { route: "/api/mcp" })` and the two `^/api/mcp/([^/]+)` regexes).
- F. D1 load rehearsal. Run the Step 4.2 generator on the backup and load it into
  `brain-v2-spike` D1 after `migrations apply`. Pass: no "Statement too long"; per-table row counts
  and row hashes equal the source (hash method in 4.6); the 237 KB entity row is byte-equal;
  `*_fts_docsize` counts equal base counts; record total time. Fallback for oversized rows: insert
  only those rows through D1 REST `/query` with bound parameters (`params`), keeping the SQL string
  under 100 KB.
- G. Vectorize. Pass: `get_by_ids` with the read token on `brain-chunks` returns values and
  metadata (record whether `namespace` comes back, the maximum ids per call and the maximum NDJSON
  upsert body); an NDJSON upsert with `namespace` into the spike index, then a namespaced query
  with a `scope` filter, returns the vector.
- H. R2. Pass: a `Bun.S3Client` write with `type: "image/png"` shows that content type on HEAD,
  using a token scoped to a spike bucket created and deleted for this gate.
- I. Read token. Pass: `CREATE TABLE x(a)` via `/query` with `CF_READ_TOKEN` on the spike D1 fails
  with an authorization error.

Then delete the spike Worker and resources through `cf.ts`.

#### 2.1 API package changes (`apps/api`)

- `createOAuthWorker({ basePath = "" })` in `apps/api/src/index.ts`:
  - OAuthProvider endpoints become `${basePath}/authorize`, `${basePath}/oauth/token`,
    `${basePath}/register`, and `apiHandlers: { [`${basePath}/mcp`]: ... }`.
  - One helper `stripBase(request, basePath)` returns a new Request with the prefix removed from
    the pathname. It wraps `defaultHandler.fetch`, the MCP api handler and the request seen by
    `resolveExternalToken`. Hono, middleware, tRPC, device flow, DAV parsing, uploads, Notion and
    meet routes stay unchanged.
- `apps/api/src/lib.ts` exports `createOAuthWorker`, `scheduled`, `queue`, `BrainMCP` and the five
  Workflow classes. `src/index.ts` keeps its default export for tests.
- `queue()` dispatches on name suffix (`-backfill`, `-reembed`, `-vault-events`, `-notion-events`)
  and throws on anything else.
- `oauth/authorize.ts:126,164`: relative `fetch('authorize/orgs')` and `fetch('callback')`.
- `vault-dav/index.ts:274`: href root prefixed with the pathname of `env.API_URL`.
- `packages/db/src/vault/ops.ts:31`: endpoint `${env.API_URL}/dav`.
- `packages/db/src/notion/oauth.ts:19,128` and `apps/api/src/notion/routes.ts:85`: redirect URI
  `${env.API_URL}/notion/callback`.

#### 2.2 The merged Worker (`apps/brain`)

- `src/server.ts` is `main` and TanStack's server entry. Its `fetch(request, env, ctx)`:
  1. `/.well-known/oauth-authorization-server` and `/.well-known/oauth-protected-resource*` go to
     the API worker unchanged. The issuer is the origin, and `/api/mcp` resolves to
     `/.well-known/oauth-protected-resource/api/mcp`.
  2. `/api` and `/api/*` go to `apiWorker.fetch(request, env, ctx)`, built once at module scope
     with `createOAuthWorker({ basePath: "/api" })`.
  3. Everything else goes to `handler.fetch(request, { context: { apiFetch } })`, where
     `apiFetch(path, init)` calls `apiWorker.fetch(new Request(`${origin}/api${path}`, init), env,
     ctx)` with the real `env` and `ctx`.
  It also exports `scheduled`, `queue`, `BrainMCP` and the Workflow classes from `@brain/api/lib`.
- Clerk's middleware stays inside Start, so it never sees `/api/*` or `/.well-known/*`.
- Replace the four `env.BRAIN_API.fetch` sites with `apiFetch`: `src/server/brain.ts:56,96`
  (tRPC link URL becomes the path `/trpc`), `src/server/fns.ts:455,731`,
  `src/routes/wiki-media.$id.tsx:29`. Clerk JWT bearer and `x-brain-tenant` headers stay as they
  are. Delete `apiUrl()` and the three `BRAIN_API_URL` reads.
- `src/components/TenantIndicator.tsx:10`: build the MCP URL from `window.location.origin`.
- `tsconfig.json` excludes `src/server.ts`; `tsconfig.worker.json` covers it without DOM, and the
  `check` script runs `tsc` for both.

#### 2.3 MCP

- Endpoints `https://brain.hei.dev/api/mcp` (stateless) and `https://brain.hei.dev/api/mcp/<tenant>`
  (DO-backed).
- Unauthenticated `/api/mcp` answers with `resource_metadata` pointing at
  `https://brain.hei.dev/.well-known/oauth-protected-resource/api/mcp`, which names the auth server
  `https://brain.hei.dev`, whose metadata lists `/api/authorize`, `/api/oauth/token` and
  `/api/register`.
- Clients register again on first connect, since OAuth grants live in the new KV.

#### 2.4 CLI, Obsidian plugin, hooks

- CLI: `DEFAULT_API_URL = "https://brain.hei.dev/api"` (`apps/cli/src/config.ts:18`). The request
  path refuses any resolved `apiUrl` (profile or `$BRAIN_API`) whose host ends in `.workers.dev`,
  with the hint `brain auth login --api https://brain.hei.dev/api`. Rebuild and reinstall with
  `bun run install:local`. Hooks use the CLI, so they stop writing to the old Worker the moment the
  new binary is installed.
- Obsidian plugin: default `apiBaseUrl` and the settings placeholder
  (`apps/obsidian-plugin/src/settings.ts:16,40`), `manifest.json`, README; `bun run build`; copy
  `main.js` into the vault and edit `apiBaseUrl` in the vault's `data.json`.
- Remotely Save: endpoint `https://brain.hei.dev/api/dav`. Vault credentials are copied rows, so
  the existing username and password work.

#### 2.5 Tests

- `apps/api/test/api-prefix.test.ts` builds `createOAuthWorker({ basePath: "/api" })` and checks:
  both discovery documents, `/api/register`, the consent page HTML containing relative fetches,
  `/api/authorize/orgs`, `/api/callback`, a stateless MCP call, a `/api/mcp/<tenant>` call, an
  invalid tenant slug, `/api/mcpx` not returning 200, `/api/device_authorization` and `/api/token`,
  `/api/trpc`, a DAV PROPFIND whose hrefs start with `/api/dav/`, a DAV PUT and DELETE, an OPTIONS
  preflight, `/api/uploads/<token>`, `/api/ingest/meet` 503 without config, `/api/health`.
- `apps/brain/test/router.test.ts`: each prefix lands on the right handler; `/documents`,
  `/sessions/x`, `/wiki/x`, `/graph` reach Start.
- `scripts/legacy-urls.test.ts` fails if `workers.dev` appears in `apps/*/src`, `packages/*/src`,
  the CLI default or the plugin defaults (tests and docs excluded). Plus the `scripts/v2` unit
  tests.
- Existing `apps/api` suite unchanged. `bun check` green across the monorepo.

### Step 3: provision (all new resources)

All commands go through `bun scripts/v2/cf.ts`.

1. Read-only preflight with `CF_READ_TOKEN`: list routes and Worker custom domains on zone
   `hei.dev`; stop if anything matches `brain.hei.dev` or `*.hei.dev`.
2. `d1 create brain-v2`; `r2 bucket create brain-v2-bodies`; `kv namespace create brain-v2-oauth`;
   `vectorize create brain-v2-chunks --dimensions 1024 --metric cosine` and the same for
   `brain-v2-entities`; on both indexes `create-metadata-index` for `scope`, `team_id`,
   `visibility`, `embedding_model` (string); `queues create` for the four queues and four DLQs.
   Record every new id in `scripts/v2/resources.ts`.
3. Rewrite the spike config `apps/brain/wrangler.jsonc` as the real one: `name: "brain"`,
   `main: "src/server.ts"`, the flags and vars
   from 1.4, bindings `DB`, `BODIES`, `OAUTH_KV`, `CHUNK_INDEX`, `ENTITY_INDEX`, `AI`, the four
   producers and four consumers (same settings as today), the five Workflows, `BRAIN_MCP` with
   migration `{ tag: "v1", new_sqlite_classes: ["BrainMCP"] }`, `routes: [{ pattern:
   "brain.hei.dev", custom_domain: true }]`, and no `triggers`.
4. `d1 migrations apply DB --remote --config apps/brain/wrangler.jsonc`.
5. `bun run deploy` in `apps/brain` (build, guard, deploy from `dist/server/wrangler.json`), then
   `secret put` the three secrets with `--config apps/brain/dist/server/wrangler.json`.
6. Smoke: `curl https://brain.hei.dev/api/health` and load `/` in a browser.

### Step 4: copy the data

#### 4.0 Quiesce

Pick a window away from 03:00 UTC. Install the new CLI (old-URL refusal stops hook writes),
disable the old MCP connectors in claude.ai and Claude Code, pause Remotely Save, and close the
Obsidian plugin. The old Worker's own crons and the gdrive-watcher keep writing to the old
deployment, which is its normal behaviour.

#### 4.1 Fresh export and assertions

With `CF_READ_TOKEN`, into `~/backups/the-brain/<date>-final/`, in this order:

1. `bun scripts/v2/kv-read-cursors.ts` reads `audit-export-cursor:<tenant>` for every org id
   (from the 2026-12-01 backup's `orgs`) from the old KV with REST GET and writes
   `kv-cursors.json`. It runs first, so the R2 export below can only be newer than the cursors.
2. `bun scripts/backup/d1-backup.ts <account> 597cc1a7-bca6-4687-8b1a-f9bb1082b37d d1.sqlite`
3. `bun scripts/backup/r2-backup.ts <account> the-brain-bodies r2`

Then `bun scripts/v2/precopy-assert.ts <dir>` fails unless: `notion_connections`, `facts` and
`session_turns` are empty; no generated statement needs a BLOB split; no manifest object has
custom metadata or a multipart etag; `sqlite_sequence.seq` equals `max(id)` for each
AUTOINCREMENT table; every base table in the export exists in the migrated `brain-v2` schema with
the same columns.

#### 4.2 D1

`bun scripts/v2/d1-gen.ts <dir>/d1.sqlite <dir>/sql/` writes one file per table (split at 20 MB),
each starting with `PRAGMA defer_foreign_keys = on;`. It covers every base table except FTS
virtual and shadow tables, `sqlite_sequence`, `_cf_KV` and `d1_migrations`. Rules:

- One INSERT per row with an explicit column list, including `rowid` for rowid tables.
- The generator measures each generated statement in UTF-8 bytes. D1 rejects statements over
  100 KB ("Statement too long"). If a row's INSERT would exceed 90,000 bytes, the generator writes
  the INSERT with each oversized TEXT column set to `''`, followed by `UPDATE <table> SET <col> =
  <col> || '<piece>' WHERE rowid = <n>;` statements with pieces of at most 80,000 bytes, cut on
  UTF-8 character boundaries. These stay in the same file, so the row is atomic with its table.
  Today this applies to one `entities` row (`source_chunk_ids`, 236,937 bytes). The generator
  stops if an oversized column is a BLOB.
- The FTS insert and update triggers stay in place and fill `chunks_fts`, `entity_fts` and
  `facts_fts` as rows arrive. No `rebuild` runs afterwards, because one `rebuild` over 47 MB of
  chunk content is a single statement that risks D1's 30 s query limit. Load each file with
`bun scripts/v2/cf.ts d1 execute DB --remote --config apps/brain/wrangler.jsonc --file <f>` and
log each file's result to `<dir>/sql/loaded.log`, so a failed file can be retried alone.

#### 4.3 R2

`bun scripts/v2/r2-upload.ts <dir>/r2` uploads every object to `brain-v2-bodies` with the same key
and the manifest's `contentType`, using the bucket-scoped token. It then lists the new bucket and
compares key, size and etag against the manifest. Where the new etag is multipart (contains `-`),
it downloads the object and compares its MD5 with the local file instead.

#### 4.4 Vectorize

`bun scripts/v2/vectors-copy.ts` takes ids from the new D1 (`SELECT id FROM chunks WHERE
embedded_at IS NOT NULL`, same for `entities`), reads them from the old indexes with `get_by_ids`
using `CF_READ_TOKEN`, sets `namespace = metadata.tenant_id` (asserting equality when the response
has a namespace), and upserts NDJSON batches of 500 vectors (about 10 MB of 1,024 floats each;
adjust to the limit measured in spike gate G) through the REST upsert endpoint with
`CF_WRITE_TOKEN`. It stays under 1,200 requests per 5 minutes, then polls
`vectorize info` until the last mutation is processed. Output: requested, returned, upserted, and
the list of ids the old index did not return.

#### 4.5 KV

`bun scripts/v2/kv-seed.ts <dir>/kv-cursors.json` puts each `audit-export-cursor:<tenant>` into
`brain-v2-oauth`. Nothing else is copied. OAuth grants, nonces and rate-limit keys are short-lived
or recreated.

#### 4.6 Post-load checks

D1 has no hash function, so the check first reads `brain-v2` back into
`<dir>/brain-v2.sqlite` with `scripts/backup/d1-backup.ts` (read token, new database id) and
compares the two SQLite files locally. `bun scripts/v2/postload-check.ts <dir>` then checks:

- per-table row count, and a SHA-256 over all rows of each table ordered by rowid (or primary key),
  equal between `d1.sqlite` and `brain-v2.sqlite`;
- `sqlite_sequence.seq` equals `max(id)` for each AUTOINCREMENT table (`page_revisions` is 2020
  in today's backup);
- `count(*)` of `chunks_fts_docsize`, `entity_fts_docsize`, `facts_fts_docsize` in `brain-v2`
  equals the base table counts, and ten fixed `MATCH` queries per FTS table return the same rowids
  in the source file and in `brain-v2`;
- orphans: chunks without a document, `entity_mentions` without an entity or chunk,
  `page_revisions` without a page, and any `documents.body_r2_key` with no object
  `<tenant_id>/<body_r2_key>` in `brain-v2-bodies`;
- non-terminal rows: `documents` in `pending` or `processing` (71 in today's backup),
  `backfill_runs` in `queued` (7), `dream_runs` in `queued` (1). Nothing on the new side will
  drive them. After crons are on, run `reprocess_document` for documents that are not also stuck
  on the old side. Queued backfill and dream rows stay as they are;
- vectors: returned equals upserted; a sample of 200 ids per index is readable from the new index;
  one namespaced query per tenant with a fixed vector returns the same top 5 ids from old and new,
  after dropping ids that have no D1 row (the old index still holds orphans).

Gaps: for chunk ids the old index did not return, run `UPDATE chunks SET embedded_at = NULL WHERE
id IN (...)` on `brain-v2` through `cf.ts`. The re-embed sweep selects live chunks with a null
`embedded_at` (`packages/db/src/backfill/reembed.ts:55-66`) and fills them in. A missing entity
vector stops the copy for investigation, because every requested entity id came from a D1 row
that claims a vector.

#### 4.7 Enable crons

Add `"triggers": { "crons": ["*/5 * * * *", "0 3 * * *"] }` to `apps/brain/wrangler.jsonc` and run
`bun run deploy`.

### Step 5: verify on brain.hei.dev

- Dashboard: sign in; documents list and detail; upload a document (`POST /api/documents`); wiki
  pages and an image under `/wiki-media/...` with the correct content type; save a wiki edit (new
  revision id above 2020); search and think with citations; graph; facts; memory; sessions; dreams;
  stats; org switcher; "Copy MCP URL" shows `https://brain.hei.dev/api/mcp/<tenant>`.
- MCP: add `https://brain.hei.dev/api/mcp` in claude.ai (full OAuth with org picker) and in Claude
  Code. Run `search`, `think`, `wiki_get_page`, `memory_set` then `memory_get`,
  `create_vault_credential` (shows `https://brain.hei.dev/api/dav`). Connect to
  `/api/mcp/<tenant>`, call a tool, reconnect, call again.
- CLI: `brain auth login --api https://brain.hei.dev/api` (device flow via `/cli/activate`),
  `brain search`, `brain context --snapshot`, one hook capture. A profile still on the old URL
  must fail with the hint.
- Obsidian: plugin think and search; Remotely Save sync of one changed note; PROPFIND hrefs start
  with `/api/dav/`.
- Upload path: `request_upload`, `curl` the returned command, `complete_ingest`.
- Meet: `POST /api/ingest/meet` with the new token and a small payload creates a document.
- Cron and queues: one 5-minute tick completes, no new duplicate audit files appear in R2, one
  stale chunk re-embeds through `brain-v2-reembed`, one Dream run completes at 03:00 UTC, all DLQs
  are empty.
- Isolation canary: a second Clerk user sees none of the first user's data.
- Old deployment: rerun `legacy-snapshot.ts` and diff against Step 0. Deployment and version ids,
  D1 migrations ledger, queue consumers, Vectorize metadata indexes, R2 notifications and KV
  namespaces must be identical. Check the account audit log for any write event on an old id.

### Step 6: switch over

Repoint, in this order, and tick each off:

1. CLI profile in `~/.config/brain/config.json` and any `$BRAIN_API` override in shell profiles.
2. Claude Code MCP entries and claude.ai connectors (remove the old ones).
3. Obsidian plugin `data.json` and Remotely Save endpoint.
4. gdrive-watcher dispatch target and its bearer token (`MEET_INGEST_TOKEN` value from 1.4).

Notion stays off on the new Worker. Connecting it later needs its own registration and secrets.
The old Workers keep running untouched until a separate decommission decision.

### Risks and open questions

- The spike gates in 2.0 are the main unknowns: request-context plumbing, `agents` bundling under
  the vite plugin, bundle size, the D1 oversized-row path and Vectorize namespace handling. Each
  has a named fallback.
- D1, KV, Vectorize, queue and Worker writes to old resources are prevented by code, not by
  permission. The read token and the bucket-scoped R2 token are the only hard guarantees.
- The export is a best-effort copy. Writes that reach the old deployment after the final export
  (old crons, gdrive-watcher before Step 6) are not carried over.
- Copied `bk_` keys and vault credentials stay valid on the old Worker. A client that is not
  repointed keeps writing there. The checklist and the CLI refusal reduce this.
- Both deployments run Dream, the re-embed sweep and polls on the same AI Gateway until the old
  crons are retired, so AI spend roughly doubles.
- Scoped entity lookups start returning matches on the new Worker, because `brain-v2-entities`
  gets a `scope` metadata index that `brain-entities` never had. That is the designed behaviour,
  but it differs from the old Worker, and the first Dream runs may merge entities the old Worker
  never matched.
