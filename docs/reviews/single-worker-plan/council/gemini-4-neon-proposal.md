# Council Proposal (v2): Single Worker on brain.hei.dev

Author: Gemini 4 Neon (planning council member), 2026-12-01.

---

## Part A: Decision Log

| # | Finding | Source reviewer(s) | Decision | Reason (with evidence) |
|---|---|---|---|---|
| 1 | Wrangler argv bypasses config-file guard; Vite emits `.wrangler/deploy/config.json` -> `dist/server/wrangler.json`; staging IDs and `deploy:staging` missing from guard; `d1-backup.ts` regex vulnerable to multi-statement SQL | Opus #1, GPT #1, Gemini #12 | **Accept** | `wrangler` resolves names across the whole account (`cli.js:230301-230376`), Vite emits `dist/server/wrangler.json` (`@cloudflare/vite-plugin/dist/index.mjs:44244`), and `apps/api/package.json:10` + `apps/api/wrangler.jsonc:207-238` define staging targets; enforce via allowlist wrapper `scripts/v2/run.ts`, exact-value JSON guard on source and built configs, separate read-only CF API token for exports, and renaming both legacy deploy scripts. |
| 2 | Where `apps/brain` lives: `git mv apps/dashboard apps/brain` vs fresh copy vs keeping `apps/dashboard` with second wrangler config | Opus #14, GPT (Cut), Gemini #6 | **Modify** | Adopt `git mv apps/dashboard apps/brain` with a brand-new `wrangler.jsonc`: keeping `apps/dashboard` in place risks `.wrangler/deploy/config.json` overwriting `brain-dashboard` (`apps/dashboard/vite.config.ts:21`), while copying duplicates 30+ UI files forever; nothing in the monorepo imports `@brain/dashboard`, and `brain-dashboard` stays untouched on Cloudflare and in git history. |
| 3 | Naming the Worker entry `src/server.ts` vs `src/worker.ts` in TanStack Start + `@cloudflare/vite-plugin` | Opus (Verdict), GPT #6, Gemini #6 | **Reject (keep `src/server.ts`)** | Verified in `@tanstack/react-start/package.json:91-96` and `@tanstack/start-plugin-core/src/planning.ts:123-138`: `@tanstack/react-start/server-entry` resolves to concrete `./dist/default-entry/esm/server.js` (not `virtual:tanstack-start-server-entry`), so importing it from `src/server.ts` has zero recursion, `@cloudflare/vite-plugin` owns the SSR build entry (`index.mjs:52041-52060,54067-54070`), and TanStack's dev middleware steps aside (`dev-server-plugin/plugin.ts:147-153`). |
| 4 | Strip `/api` once in `OAuthProvider`'s `defaultHandler.fetch` vs threading `basePath` through Hono routes and middleware | Opus #6, GPT #3/#4, Gemini #14 | **Accept Opus #6 (with GPT #4 guard)** | `OAuthProvider` needs the real `/api/*` URL for discovery and audience (`oauth-provider.js:966,1148,2038,2066-2070`), while `parseAuthRequest` reads only `url.searchParams` (`oauth-provider.js:2946-2971`); stripping `/api` once in `defaultHandler.fetch` leaves Hono routes, auth exemptions (`apps/api/src/index.ts:283-308`), tRPC, device flow, uploads, Notion, Meet, and DAV path parsing untouched; add a 2-line boundary check blocking `/api/mcpx` from `startsWith("/api/mcp")` (`oauth-provider.js:1070`). |
| 5 | OAuth consent page HTML fetches root-relative `/authorize/orgs` and `/callback` | Opus #3, GPT #3, Gemini #1 | **Accept (inject `${basePath}`)** | `apps/api/src/oauth/authorize.ts:126,164` hardcode root paths that 404 on TanStack Start under `/api`; inject `${basePath}/authorize/orgs` and `${basePath}/callback` via `JSON.stringify` (safer than bare relative URLs if `/api/authorize/` ever has a trailing slash). |
| 6 | WebDAV `/dav` path parsing, `<D:href>` output, hardcoded `DAV_ENDPOINT`, and hardcoded `bucket: "the-brain-bodies"` in `VaultEventMsg` | Opus #2/#4, GPT #3, Gemini #2 | **Accept** | Stripping `/api` in `defaultHandler.fetch` keeps `apps/api/src/vault-dav/index.ts:263-264` working unchanged; pass `basePath` and `bucketName` into `mountVaultDav` for `hrefRoot` (`index.ts:274`) and `VaultEventMsg.bucket` (`index.ts:451,476`); derive `create_vault_credential`'s endpoint from `ctx.env.API_URL` (`packages/db/src/vault/ops.ts:31,116`). |
| 7 | Hardcoded `NOTION_REDIRECT_URI` and Notion portal/key migration | Opus #5/#13, GPT #2, Gemini #4 | **Accept code fix; defer portal switch** | Derive redirect URI from `env.API_URL` in `packages/db/src/notion/oauth.ts:19,128` and `apps/api/src/notion/routes.ts:85`; backup `d1-the-brain.sqlite` confirms `notion_connections` has 0 rows, so generate a fresh `NOTION_TOKEN_ENC_KEY` (or omit Notion secrets initially), leave the old Notion portal untouched, and add a pre-copy assertion failing if `notion_connections` becomes non-empty. |
| 8 | Hardcoded `MCP_BASE` in `TenantIndicator.tsx` and Obsidian plugin defaults/placeholder/bundle | Opus #5, GPT #11, Gemini #9/#15 | **Accept** | `apps/dashboard/src/components/TenantIndicator.tsx:10` hardcodes old `workers.dev/mcp` (change to `${window.location.origin}/api/mcp/${tenant}`); update `apps/obsidian-plugin/src/settings.ts:16,40` and `manifest.json:8`, rebuild committed `main.js`, update vault `data.json` (`apps/obsidian-plugin/src/main.ts:105`), and add a `workers.dev` grep check in Step 2.5. |
| 9 | Dashboard-to-API in-process calls: `/api` prefixing, `OAuthProvider` mutating `env`, and `ExecutionContext` propagation | Opus #12, GPT #5, Gemini #8 | **Modify (call `honoApp.fetch` directly via request-scoped `apiFetch`)** | All four dashboard call sites (`/trpc`, `/documents`, `/activate`, `/wiki/media/:id` in `server/brain.ts:96`, `server/fns.ts:455,731`, `routes/wiki-media.$id.tsx:29`) are non-OAuth Hono routes; invoking `honoApp.fetch` directly with real `{ env, ctx }` passed via `startEntry.fetch(req, { context })` (`createStartHandler.ts:515,530,656`) and an `AsyncLocalStorage`-backed `apiFetch` helper avoids `env.OAUTH_PROVIDER` mutation (`oauth-provider.js:887`), preserves `c.executionCtx.waitUntil` (`apps/api/src/index.ts:377,654`), and removes `BRAIN_API` / `BRAIN_API_URL`. |
| 10 | Missing `nodejs_compat_populate_process_env` flag and build-time `VITE_CLERK_PUBLISHABLE_KEY` | Opus #13, GPT #6/#11, Gemini #5 | **Accept** | `apps/dashboard/src/start.ts:19-21` reads Clerk keys from `process.env` at module init (requires `nodejs_compat_populate_process_env`, `apps/dashboard/wrangler.jsonc:6`); `apps/dashboard/src/env.ts:15-30` throws if build-time `VITE_CLERK_PUBLISHABLE_KEY` is missing (`apps/dashboard/.env` moves with `git mv`). |
| 11 | TypeScript 6 `DOM` vs `@cloudflare/workers-types` collision when `apps/brain` imports `@brain/api` | Opus #10, Gemini #7 | **Accept (fix `tokens.ts`, verify in spike)** | `apps/dashboard/src/server/brain.ts:8-15` documents the `BufferSource` clash at `packages/db/src/auth/tokens.ts:22`; change `fromBase64Url` return type to `Uint8Array<ArrayBuffer>` first, and only split `apps/brain/tsconfig.worker.json` if additional DOM/Workers global clashes appear in the spike. |
| 12 | API library details: `createMcpApiHandler(basePath)`, `createQueueHandler(names)` failing on unknown queue, `new_sqlite_classes`, drop nonexistent workflow-name parameterization, keep `boundary-lint` clean | Opus (Verified), GPT #10, Gemini #14 | **Accept** | `apps/api/src/mcp/oauth-handler.ts:31-65` must become a factory; `apps/api/src/index.ts:840-853` must parameterize the 4 queue names and throw on unknown `batch.queue`; no workflow names are hardcoded; `BrainMCP` requires `new_sqlite_classes` (`apps/api/wrangler.jsonc:188`); `scripts/boundary-lint.ts` scans `apps/` and `packages/`, so put migration scripts in `scripts/`. |
| 13 | Incomplete secrets/vars inventory, inaccurate `DEVICE_FLOW_SECRET` rationale, and heartbeat omission | Opus #13, GPT #11, Gemini #12 | **Accept** | Inventory all vars/secrets from `packages/db/src/env.ts:9-93` and `apps/api/wrangler.jsonc:56-70`; note `DEVICE_FLOW_SECRET` signs stateless `bdev_`/`bupl_` tokens (`packages/db/src/auth/tokens.ts:71-170`) while `bk_`/`rt_` are D1 SHA-256 hashes (`packages/db/src/auth/device.ts:134-147`); omit `HB_URL`/`HB_TOKEN`/`HB_SERVICE` (`apps/api/src/beat.ts:58`) until the old Worker is retired. |
| 14 | CLI command is `brain auth login` (not `brain login`) and existing profiles write to old Worker if `--api` omitted | Opus #2, GPT #11, Gemini #13 | **Accept** | `apps/cli/src/commands/auth.ts:50,83-89,143-172` retains the saved profile's `apiUrl`; refuse `*.workers.dev` unless an explicit `--allow-legacy` flag is passed, check `$BRAIN_API`, and run `brain auth login --api https://brain.hei.dev/api` in Step 5. |
| 15 | D1 bulk load: 237 KB `entities` row exceeds D1's 100 KB SQL statement cap | Opus #9, GPT #7, Gemini #3 | **Modify (hybrid `--file` + REST `/query`)** | Verified in `d1-the-brain.sqlite`: `entities` rowid 2323 (`Dominik Fretz`, `77741e89-a291-4c70-a83d-589f1e3c5d70`) is 237,312 bytes and rowid 2282 (`Claude`) is 89,688 bytes; D1 enforces 100 KB per statement even in `--file`, while pure REST `/query` for 344,998 rows would take ~45k requests (~3 hours). Use ~5-10 MB `--file` chunks (statements < 80 KB) plus parameterized REST `/query` only for rows >= 80 KB (1-2 rows). |
| 16 | D1 FTS5 triggers vs `VALUES('rebuild')`, FK ordering, rowids, and duplicate `sqlite_sequence` entries | Opus #9, GPT #8, Gemini #3 | **Modify (keep triggers, drop rebuild, restore deduped sequence)** | Measured `chunks` FTS text at 43.2 MB (`chunks_fts_data` 33.9 MB): a single `VALUES('rebuild')` risks D1's per-statement timeout and recreating 9 triggers (`0001_fts5_and_expression_indexes.sql:21-56`) adds drift risk. Keep triggers active across ~5 MB chunks, validate with `integrity-check` (or `*_fts_docsize` counts) + `MATCH` queries, emit explicit `rowid`s, deduplicate `sqlite_sequence` (`d1-backup.ts:102` produced duplicate `page_revisions = 2020` rows), and assert empty `facts`/`sessions`/`session_turns` (with two-pass fallback if non-empty). |
| 17 | R2 copy content types (`rclone` vs local backup `manifest.json`) and ETag/MD5 check | Opus #8, GPT #10, Gemini #11 | **Modify (upload from local backup using `manifest.json`)** | Inspected `~/backups/the-brain/2026-12-01/r2-the-brain-bodies/manifest.json`: `r2-backup.ts:24,56` already saves full `http_metadata` (all 4 objects, including all 3 `wiki/media/*` images) and `custom_metadata` (0 objects), with 0 multipart ETags. Upload from the fresh local backup applying `http_metadata`/`custom_metadata` from `manifest.json` and verify by count, size, and MD5 (no `rclone` or S3 keys needed). |
| 18 | R2 bucket event notifications vs DAV queue producer binding | GPT #10 | **Accept (do not install R2 notifications)** | Verified read-only via `wrangler r2 bucket notification list the-brain-bodies` (`code: 11015`, none configured): WebDAV enqueues directly via `VAULT_EVENTS_QUEUE` (`apps/api/src/vault-dav/index.ts:444-458`, `apps/api/wrangler.jsonc:120-122`). |
| 19 | Vectorize: preserve namespaces, add `brain-v2-entities` metadata indexes, query live embedded IDs only, drop fake `returnValues`, fix count check and re-embed fallback | Opus #7, GPT #9, Gemini #10 | **Accept all** | `packages/db/src/scoped/vectorize.ts:95,143-153` writes/queries `namespace = tenantId` + `metadata.tenant_id`; `graph/dedup.ts:90`, `graph/entities.ts:74`, `dream/dedup.ts:241` pass `foldPartitionFilter` on `ENTITY_INDEX` (read-only `wrangler vectorize list-metadata-index` showed old `brain-entities` lacked indexes, masked only because all 17,902 rows have `scope IS NULL`). Create the 4 metadata indexes on BOTH new indexes before upsert, copy only live embedded IDs (24,187 chunks + 17,814 entities), throttle below 1,200 req/5min, wait for mutation completion, run namespaced read-back queries, and document targeted repair. |
| 20 | KV `audit-export-cursor` unseeded in new `brain-v2-oauth` causes ~70 duplicate audit exports | Opus #11, GPT (Verified), Gemini #10 | **Accept** | Verified in `manifest.json` (`<tenant>/audit/YYYY-MM/<ISO>.ndjson`, 1,401 files) and `d1-the-brain.sqlite` (83,450 `memory_audit` rows across 5 tenants); seed `audit-export-cursor:${tenantId}` in `brain-v2-oauth` from `SELECT tenant_id, MAX(at) FROM memory_audit GROUP BY tenant_id` on `brain-v2` before enabling crons. |
| 21 | Cron gating: omit `triggers` vs `CRONS_ENABLED` var | Gemini (Cut) | **Accept** | Omit `"triggers"` from `apps/brain/wrangler.jsonc` until Step 4.6, then add the two crons and redeploy; no dead env flag in `scheduled()`. |
| 22 | Step 2.5 test strategy: don't run existing `apps/api` suite twice on `"/api"` | Gemini #15 | **Accept** | Existing `apps/api/test/*.test.ts` hardcode root paths (`/mcp`, `/authorize`, `/dav/...`); keep them on `basePath: ""` and add one focused `basePath: "/api"` integration canary covering every mounted surface plus `apps/brain/src/server.ts` routing tests. |
| 23 | Ordering and verification gaps: spike first, bundle/startup check, `hei.dev` DNS check, deterministic old-deployment proof, expanded Step 5 checklist, double AI spend note | Opus #15, GPT #1/#6/#10, Gemini #15 | **Accept** | Run spike first (Step 2.0) including gzip size check (`apps/dashboard/dist/server` is 14 MB uncompressed), check `hei.dev` DNS/routes read-only before attaching domain, snapshot old Worker deployment IDs + migration list + queue bindings before/after instead of `rows_written_24h`, add all missing Step 5 functional and orphan checks, and note temporary double AI Gateway spend. |

---

## Part B: Plan v2

# Plan: one Worker on hei.dev, API under /api

Status: v2 (2026-12-01), merged from council review.

## Goal

Run The Brain as one new Cloudflare Worker (`brain`) on `brain.hei.dev`. The dashboard serves `/`, the API serves `/api/*`, and MCP sits at `/api/mcp` (stateless) and `/api/mcp/<tenant>` (Durable Object). The new deployment gets its own D1, R2, KV, Vectorize, queues, and Workflows, populated with a copy of current data. The CLI (`apps/cli`), Obsidian plugin (`apps/obsidian-plugin`), Remotely Save, and MCP connectors move to `brain.hei.dev`.

## Hard constraint: the old deployment is read-only

Nothing in this plan may write to, migrate, redeploy, or delete any of these production or staging resources:

| Kind | Name / id |
|---|---|
| Workers | `brain-api`, `brain-dashboard`, `brain-api-staging` |
| D1 | `the-brain` (`597cc1a7-bca6-4687-8b1a-f9bb1082b37d`), `the-brain-staging` (`bea1a27f-8815-45ab-9c00-5e1ada124be3`) |
| R2 | `the-brain-bodies`, `the-brain-bodies-staging` |
| KV | `3d8b770bd7424fca8f692667a756f416` (`OAUTH_KV` prod), `fc04b1fd751b491bb7578a0d645e318f` (`OAUTH_KV` staging) |
| Vectorize | `brain-chunks`, `brain-entities`, `brain-chunks-staging`, `brain-entities-staging` |
| Queues | `brain-backfill`, `brain-backfill-dlq`, `brain-reembed`, `brain-reembed-dlq`, `brain-vault-events`, `brain-vault-events-dlq`, `brain-notion-events`, `brain-notion-events-dlq` |
| Workflows | `batch-ingest`, `session-promote`, `entity-extraction`, `enumerator`, `dream` |
| Services | `brain-api` (binding `BRAIN_API`), `control-plane-engine-production`, `control-plane-engine-staging` |

How we enforce it:

1. **Allowlist write wrapper (`scripts/v2/run.ts`).** Because `wrangler` resolves resource names passed on the command line across the whole account even when `--config` points elsewhere (`wrangler-dist/cli.js:230301-230376`), every Step 3 and Step 4 write (wrangler CLI or Cloudflare REST) goes through `scripts/v2/run.ts`. The wrapper pins `CLOUDFLARE_ACCOUNT_ID=a12823016aa16d0a8dd2678b258bd751`, holds an explicit allowlist of the new `brain` / `brain-v2-*` names and UUIDs (recorded once created in Step 3), addresses D1 by binding (`DB`) or UUID rather than bare name, and fails closed on any target outside the allowlist.
2. **Source and built config guard (`scripts/guard-old-resources.ts`).** The guard parses JSON values (exact string match, never substring match, so `brain-v2-batch-ingest` does not false-positive against `batch-ingest`) in BOTH `apps/brain/wrangler.jsonc` AND the Vite-emitted `apps/brain/dist/server/wrangler.json` (which `apps/brain/.wrangler/deploy/config.json` points `wrangler deploy` at). It fails if any legacy resource name or ID from the table above appears, if `remote: true` is present, or if the worker name is not `brain`. `apps/brain/package.json`'s `deploy` script runs `vite build && bun run ../../scripts/guard-old-resources.ts && wrangler deploy`.
3. **Remove legacy deploy paths.** Rename `apps/dashboard` to `apps/brain` via `git mv` with a fresh `apps/brain/wrangler.jsonc`, so no `brain-dashboard` deploy config exists in the working tree (the deployed `brain-dashboard` Worker stays live and untouched, and its source remains in git history). Keep `apps/api/wrangler.jsonc` byte-for-byte unchanged for local `vitest-pool-workers` emulation (never add `remote: true`), and rename both `deploy` and `deploy:staging` in `apps/api/package.json` to `deploy:legacy-do-not-run` and `deploy:staging-legacy-do-not-run`.
4. **Separate read-only Cloudflare API token for exports.** All reads from old resources in Step 4 (fresh D1 backup, fresh R2 backup, Vectorize `get_by_ids`) use a dedicated read-only API token (`CF_READ_TOKEN`) scoped strictly to D1 Read, Vectorize Read, and R2 Object Read on `the-brain-bodies` only. Also harden `scripts/backup/d1-backup.ts:16` to reject semicolons (`;`) in SQL so multi-statement injection cannot pass the `SELECT` check.
5. **Prevent copied credentials from writing back to old Workers.** Because `vault_credentials` (`packages/db/src/vault/store.ts:5`) and `api_keys` (`packages/db/src/auth/mint.ts:79`) store SHA-256 hashes, copied WebDAV credentials and `bk_` keys remain valid on both deployments. Remove all hardcoded `workers.dev` URLs from code (Step 2) and repoint every local client and hook before running write tests (Steps 5 and 6).
6. **Code compatibility.** Changes in `apps/api` preserve today's behavior when `basePath` is `""`, so `apps/api`'s test suite stays green. We never deploy `apps/api`.

## Step 0: backup (done)

Verified read-only backup at `~/backups/the-brain/2026-12-01/` (see its `README.md`):

- `d1-the-brain.sqlite`: all 38 tables (344,998 base rows), rowids preserved, row counts verified against remote, `PRAGMA integrity_check` is `ok`. `wrangler d1 export` refuses databases with FTS5, so `scripts/backup/d1-backup.ts` copies table by table through the D1 REST `/query` API.
- `r2-the-brain-bodies/`: all 2,806 objects, size-checked, with `manifest.json` containing `key`, `size`, `etag`, `http_metadata` (4 objects including all 3 `wiki/media/*` images), and `custom_metadata` (0 objects). Zero multipart ETags.
- `readable/`: every document body and wiki page as Markdown, plus all wiki revisions as JSON.
- D1 Time Travel bookmark `0000b360-00000000-00005134-f1a669c40d2538f6b94e5036e1e8894b`.

Key facts confirmed from the backup (used to simplify Steps 2 through 4, guarded by pre-copy assertions in Step 4):

- `notion_connections`: 0 rows.
- `facts`, `sessions`, `session_turns`: 0 rows each.
- `cli_refresh_tokens`: 0 rows; `cli_auth_sessions`: 3 rows.
- `memory_audit`: 83,450 rows across 5 tenants (1,401 timestamp-named `.ndjson` exports already in R2).
- `entities`: 17,902 rows (17,814 live embedded, 0 with non-null `scope`); rowid 2323 (`Dominik Fretz`, `id = 77741e89-a291-4c70-a83d-589f1e3c5d70`) is 237,312 bytes and rowid 2282 (`Claude`) is 89,688 bytes.
- `chunks`: 31,155 rows (24,187 live embedded, 0 with non-null `scope`), 43.2 MB of FTS text (`chunks_fts_data` = 33.9 MB).
- `page_revisions`: 2,015 rows, `MAX(id) = 2020`; `sqlite_sequence` has duplicate `page_revisions = 2020` entries from `d1-backup.ts:102`.

Vectorize (24,967 chunk vectors, 18,847 entity vectors, 1024-d cosine; ~1,000 orphaned entity vectors) and OAuth KV are not in the backup. Step 4 covers vectors and KV cursors.

## Step 1: decisions to confirm before code

- **Hostname and routing check.** `brain.hei.dev` on the same Cloudflare account (`a12823016aa16d0a8dd2678b258bd751`). Apex `hei.dev` is taken by Worker `hei-dev`. Before Step 3, verify read-only via the Cloudflare dashboard or API that no DNS record exists for `brain.hei.dev` and that `hei-dev` has no conflicting `*.hei.dev/*` wildcard route.
- **Worker and resource names.** Worker `brain`, resources prefixed `brain-v2-`: D1 `brain-v2`, R2 `brain-v2-bodies`, KV `brain-v2-oauth`, Vectorize `brain-v2-chunks` and `brain-v2-entities`, queues `brain-v2-{backfill,reembed,vault-events,notion-events}` plus `-dlq` pairs, Workflows `brain-v2-{batch-ingest,session-promote,entity-extraction,enumerator,dream}`, Durable Object `BrainMCP` (per-script namespace, migration tag `v1` using `new_sqlite_classes`).
- **Clerk.** Keep the existing dev instance `electric-bonefish-70`. Tenant IDs in `orgs` are `org_user_<clerkUserId>`, so switching Clerk instances would rewrite every tenant ID. Add `https://brain.hei.dev` additively to Clerk's allowed origins and redirect URLs (do not remove the old `workers.dev` entries). Confirm that the existing Clerk dev instance signs in cleanly on `brain.hei.dev` during the spike or Step 5.
- **Vars and secrets inventory** (complete list from `packages/db/src/env.ts` and `apps/dashboard/src/start.ts`):
  - Plain vars in `apps/brain/wrangler.jsonc`:
    - `CLERK_FRONTEND_API = "electric-bonefish-70.clerk.accounts.dev"`
    - `CLERK_PUBLISHABLE_KEY = "pk_test_ZWxlY3RyaWMtYm9uZWZpc2gtNzAuY2xlcmsuYWNjb3VudHMuZGV2JA"`
    - `AI_GATEWAY_ID = "default"`
    - `AI_PROVIDER = "@cf"`
    - `API_URL = "https://brain.hei.dev/api"`
    - `DASHBOARD_URL = "https://brain.hei.dev"`
    - `BODIES_BUCKET_NAME = "brain-v2-bodies"`
  - Build-time Vite env (`apps/brain/.env`, non-secret):
    - `VITE_CLERK_PUBLISHABLE_KEY = "pk_test_ZWxlY3RyaWMtYm9uZWZpc2gtNzAuY2xlcmsuYWNjb3VudHMuZGV2JA"`
  - Required secrets (`wrangler secret put` via `scripts/v2/run.ts`):
    - `CLERK_SECRET_KEY`: copy the existing Clerk dev secret key.
    - `DEVICE_FLOW_SECRET`: generate a fresh 32-byte random secret. Note: `DEVICE_FLOW_SECRET` signs stateless `bdev_` machine tokens and 15-minute `bupl_` upload URLs (`packages/db/src/auth/tokens.ts:71-170`); `bk_` API keys and `rt_` refresh tokens are SHA-256 hashed in D1 (`packages/db/src/auth/device.ts:134-147`). Rotating `DEVICE_FLOW_SECRET` ensures `bdev_` and `bupl_` tokens minted on `brain` are rejected by `brain-api`.
  - Conditional/deferred secrets:
    - `MEET_INGEST_TOKEN` and `MEET_INGEST_TENANT_ID`: set when wiring `gdrive-watcher` in Step 6 (unset returns 503 on `/api/ingest/meet`, `apps/api/src/meet/routes.ts:114-116`).
    - `NOTION_CLIENT_ID`, `NOTION_CLIENT_SECRET`, `NOTION_TOKEN_ENC_KEY`, `NOTION_WEBHOOK_TOKEN`: deferred until Notion is actually connected on `brain.hei.dev` (`notion_connections` has 0 rows today, so no ciphertext needs decrypting; do not touch the old Notion developer portal entry).
    - Optional `OPENAI_BASE_URL`, `OPENAI_API_KEY`, `OPENAI_*_MODEL`: only if switching `AI_PROVIDER` to `openai-compatible`.
    - `HB_URL`, `HB_TOKEN`, `HB_SERVICE`: intentionally omitted (`apps/api/src/beat.ts:58` skips heartbeats cleanly when absent) so `brain` does not mask or collide with `brain-api`'s `brain-sweep` and `brain-dream-nightly` beats on the control plane until the old Worker is retired.
- **No staging environment** for `brain` yet.
- **Record old-deployment baseline snapshot (read-only)** before touching Cloudflare:
  ```bash
  CLOUDFLARE_ACCOUNT_ID=a12823016aa16d0a8dd2678b258bd751 bunx wrangler deployments list --name brain-api > /tmp/baseline-brain-api-deployments.txt
  CLOUDFLARE_ACCOUNT_ID=a12823016aa16d0a8dd2678b258bd751 bunx wrangler deployments list --name brain-dashboard > /tmp/baseline-brain-dashboard-deployments.txt
  CLOUDFLARE_ACCOUNT_ID=a12823016aa16d0a8dd2678b258bd751 bunx wrangler d1 migrations list the-brain --remote --config apps/api/wrangler.jsonc > /tmp/baseline-d1-migrations.txt
  ```

## Step 2: code

### 2.0 Spike (run before refactoring)

Before changing production code in `apps/api`, run two fast, disposable spikes to eliminate every remaining unknown:

1. **Bundling, entry, and typecheck spike (local + optional disposable Worker).**
   - Confirm `apps/brain/src/server.ts` importing `@tanstack/react-start/server-entry` plus `BrainMCP`, the 5 Workflow classes, and `{ fetch, scheduled, queue }` builds cleanly with `vite build` under `@cloudflare/vite-plugin` (`vite.config.ts` `ssr` environment).
   - Inspect `apps/brain/dist/server/index.js` and `apps/brain/dist/server/wrangler.json` to confirm:
     - Named exports `BrainMCP`, `BatchIngestWorkflow`, `SessionPromoteWorkflow`, `EntityExtractionWorkflow`, `EnumeratorWorkflow`, `DreamWorkflow`, and default `{ fetch, scheduled, queue }` survive bundling.
     - Zero `@brain/api` / `@brain/db` / `cloudflare:workers` code leaks into `apps/brain/dist/client/`.
     - Gzipped `dist/server` bundle size stays safely under the Workers 10 MB compressed limit (the dashboard alone is currently ~14 MB uncompressed / ~2.7 MB gzipped), and cold startup stays well under the 400 ms startup CPU limit.
   - Verify `bun check` (`tsc --noEmit` + `biome` + `scripts/boundary-lint.ts`) passes after fixing `packages/db/src/auth/tokens.ts:22` (`fromBase64Url(): Uint8Array<ArrayBuffer>`). If any other `DOM` vs `@cloudflare/workers-types` collision appears, split `apps/brain/tsconfig.worker.json` (no DOM lib) from the UI `tsconfig.json`.
   - Verify TanStack Start's `startEntry.fetch(request, { context: { env, ctx } })` delivers the real `env` and `ctx` (with working `ctx.waitUntil`) into both a `createServerFn` handler and a route `server.handlers.GET` handler under `vite dev` / local miniflare.
2. **D1 hybrid import spike (disposable D1 database `brain-v2-spike`, deleted right after).**
   - Apply Drizzle migrations to `brain-v2-spike`.
   - Test importing a small batch of `chunks` and `entities` via `wrangler d1 execute --remote --file` with the FTS triggers active, plus inserting `entities` rowid 2323 (237,312 bytes) via parameterized D1 REST `/query`, then running `INSERT INTO chunks_fts(chunks_fts) VALUES('integrity-check')` and `entity_fts` `MATCH 'Dominik'`. Confirm statement timing and delete `brain-v2-spike`.

### 2.1 Package the API as a library

Keep `apps/api` working identically when `basePath` is `""`, and expose clean library exports from `apps/api/src/lib.ts`:

- **Strip `basePath` once inside `OAuthProvider`'s `defaultHandler.fetch`** (`apps/api/src/index.ts:880-935`).
  - `createOAuthWorker(options)` accepts `basePath?: string` (default `""`, normalized to no trailing slash, e.g. `"/api"`), `bucketName?: string` (default `"the-brain-bodies"`).
  - Configure `OAuthProvider` with the public prefixed paths so RFC 9728 `resource_metadata`, issuer origin, and token audience validation (`oauth-provider.js:966,1148,2038,2066-2070`) see the real URL:
    - `apiHandlers: { [`${basePath}/mcp`]: createMcpApiHandler(basePath) }`
    - `authorizeEndpoint: `${basePath}/authorize``
    - `tokenEndpoint: `${basePath}/oauth/token``
    - `clientRegistrationEndpoint: `${basePath}/register``
  - Add a 2-line boundary guard before `OAuthProvider.fetch` so lookalike paths such as `/api/mcpx` return 404 instead of matching `apiHandlers["/api/mcp"]`'s `startsWith` check (`oauth-provider.js:1070`): if `pathname.startsWith(`${basePath}/mcp`) && pathname !== `${basePath}/mcp` && !pathname.startsWith(`${basePath}/mcp/`)`, return `new Response("Not Found", { status: 404 })`.
  - Inside `defaultHandler.fetch(req, env, ctx)`: when `basePath` is non-empty and `url.pathname === basePath || url.pathname.startsWith(`${basePath}/`)`, strip `basePath` from `url.pathname` (defaulting empty to `"/"`) and pass `new Request(url.toString(), req)` to `honoApp.fetch(rewrittenReq, env, ctx)`.
  - Because `parseAuthRequest` only reads `url.searchParams` (`oauth-provider.js:2946-2971`), Hono routes, auth middleware path exemptions (`apps/api/src/index.ts:283-308`), tRPC (`endpoint: "/trpc"`), device flow, uploads, Notion, Meet, and DAV path parsing (`apps/api/src/vault-dav/index.ts:263-264`) stay byte-for-byte unchanged.
- **Parameterize the few handlers that inspect MCP paths or emit public URLs:**
  - `apps/api/src/mcp/oauth-handler.ts:31-65`: replace the singleton `mcpApiHandler` with `createMcpApiHandler(basePath = "")` updating the slug regex (`^${escapeRegex(basePath)}/mcp/([^/]+)/?$`), `BrainMCP.serve(`${basePath}/mcp/:slug`, { binding: "BRAIN_MCP" })`, and `createMcpHandler(server, { route: `${basePath}/mcp`, enableJsonResponse: true })`.
  - `apps/api/src/index.ts:922`: update `resolveExternalToken`'s slug regex to use `basePath`.
  - `apps/api/src/oauth/authorize.ts:59,126,164`: accept `basePath?: string` (default `""`) in `MountOAuthOptions` and emit `fetch(${JSON.stringify(`${basePath}/authorize/orgs`)}, ...)` and `fetch(${JSON.stringify(`${basePath}/callback`)}, ...)` in the consent HTML.
  - `apps/api/src/vault-dav/index.ts:199,274,451,476`: accept `{ basePath?: string; bucketName?: string }` in `mountVaultDav`. Set `hrefRoot = mounted ? `${basePath}/dav/${MAGIC_ROOT}` : `${basePath}/dav``, and set `bucket: env.BODIES_BUCKET_NAME ?? options.bucketName ?? "the-brain-bodies"` in both PUT and DELETE `VaultEventMsg` payloads.
  - `packages/db/src/vault/ops.ts:31,116`: build `create_vault_credential`'s returned endpoint as `ctx.env.API_URL ? `${ctx.env.API_URL.replace(/\/$/, "")}/dav` : DAV_ENDPOINT`.
  - `packages/db/src/notion/oauth.ts:19,123-132`, `packages/db/src/notion/ops.ts:140`, and `apps/api/src/notion/routes.ts:85`: derive the redirect URI from `env.API_URL` (`env.API_URL ? `${env.API_URL.replace(/\/$/, "")}/notion/callback` : NOTION_REDIRECT_URI`) in both authorize URL generation and code exchange.
- **Parameterize queue dispatch and export library entry (`apps/api/src/lib.ts`):**
  - Replace the hardcoded `queue()` dispatcher (`apps/api/src/index.ts:840-853`) with `createQueueHandler(queueNames?: QueueNames)` (defaulting to the legacy `brain-*` names for `apps/api/src/index.ts`). Throw an `Error` on any unrecognized `batch.queue` instead of silently falling through and acking.
  - Export `createApp`, `createOAuthWorker`, `createQueueHandler`, `scheduled`, `BrainMCP`, `BatchIngestWorkflow`, `SessionPromoteWorkflow`, `EntityExtractionWorkflow`, `EnumeratorWorkflow`, `DreamWorkflow`, and `WorkerBindings` from `apps/api/src/lib.ts`. (No workflow names are hardcoded in code; all five are invoked through bindings.)
- **TypeScript 6 fix:** in `packages/db/src/auth/tokens.ts:22`, tighten `fromBase64Url`'s return type from `Uint8Array` to `Uint8Array<ArrayBuffer>` so importing `@brain/api` into `apps/brain` does not trigger a `BufferSource` variance error under DOM lib.

### 2.2 The merged Worker: `apps/brain`

Move the dashboard workspace to `apps/brain`:

```bash
git mv apps/dashboard apps/brain
```

Update `apps/brain/package.json`: rename package to `"@brain/brain"`, add `"@brain/api": "workspace:*"`, and set `"deploy": "vite build && bun run ../../scripts/guard-old-resources.ts && wrangler deploy"`. Replace `apps/brain/wrangler.jsonc` with a clean config targeting ONLY `brain` and `brain-v2-*` resources (details in Step 3), with `"main": "src/server.ts"` and `"compatibility_flags": ["nodejs_compat", "nodejs_compat_populate_process_env"]`. Keep `apps/brain/.env` with `VITE_CLERK_PUBLISHABLE_KEY`.

- **Worker entry (`apps/brain/src/server.ts`):**
  - Build two module-level singletons once:
    - `const honoApp = createApp({ basePath: "/api", bucketName: "brain-v2-bodies" })` (for internal dashboard-to-API calls)
    - `const apiWorker = createOAuthWorker({ basePath: "/api", bucketName: "brain-v2-bodies" })` (or share the same `honoApp` inside `createOAuthWorker` so routes are built only once)
    - `const queue = createQueueHandler({ backfill: "brain-v2-backfill", reembed: "brain-v2-reembed", vaultEvents: "brain-v2-vault-events", notionEvents: "brain-v2-notion-events" })`
  - `fetch(request, env, ctx)`:
    1. If `pathname === "/.well-known/oauth-authorization-server"` or `pathname === "/.well-known/oauth-protected-resource"` or `pathname.startsWith("/.well-known/oauth-protected-resource/")`, forward the original `request` to `apiWorker.fetch(request, env, ctx)`.
    2. If `pathname === "/api"` or `pathname.startsWith("/api/")`, forward the original `request` to `apiWorker.fetch(request, env, ctx)`.
    3. Otherwise, run `startEntry.fetch(request, { context: { env, ctx, apiFetch } })` wrapped in a request-scoped `AsyncLocalStorage` (in `apps/brain/src/server/internal-api.ts`) holding `{ env, ctx, honoApp }`.
  - Export `default { fetch, scheduled, queue }` and re-export `BrainMCP`, `BatchIngestWorkflow`, `SessionPromoteWorkflow`, `EntityExtractionWorkflow`, `EnumeratorWorkflow`, and `DreamWorkflow` as named exports from `apps/brain/src/server.ts`.
- **Clerk isolation:** `clerkMiddleware()` stays inside `apps/brain/src/start.ts`, so `/api/*` and `/.well-known/*` never invoke Clerk middleware.
- **Dashboard-to-API in-process calls:**
  - Create one server-only helper `apiFetch(path: string, init?: RequestInit): Promise<Response>` in `apps/brain/src/server/internal-api.ts`. It reads `{ env, ctx, honoApp }` from the per-request `AsyncLocalStorage` (established in `src/server.ts`) and calls `honoApp.fetch(new Request(`https://brain.internal${path}`, init), env, ctx)`.
  - Calling `honoApp.fetch` directly (rather than `apiWorker.fetch`) keeps internal paths unprefixed (`/trpc`, `/documents`, `/activate`, `/wiki/media/:id`), avoids `OAuthProvider`'s `env.OAUTH_PROVIDER = ...` mutation (`oauth-provider.js:887`), preserves the real `ExecutionContext` for `c.executionCtx.waitUntil` (`apps/api/src/index.ts:377,654`), and preserves the HTTP auth boundary (Clerk JWT bearer + server-pinned `x-brain-tenant` header).
  - Replace all four `env.BRAIN_API.fetch(...)` sites with `apiFetch(...)`:
    - `apps/brain/src/server/brain.ts:56,96` (`apiFetch` as `httpBatchLink`'s custom `fetch`, URL `https://brain.internal/trpc`)
    - `apps/brain/src/server/fns.ts:441-455` (`apiFetch(`/documents${qs}`, ...)`)
    - `apps/brain/src/server/fns.ts:730-731` (`apiFetch("/activate", ...)`)
    - `apps/brain/src/routes/wiki-media.$id.tsx:16-30` (`apiFetch(`/wiki/media/${encodeURIComponent(params.id)}`, ...)`)
  - Remove `BRAIN_API` service binding and `BRAIN_API_URL` from `apps/brain/wrangler.jsonc` and code.
- **Dashboard MCP URL chip:** in `apps/brain/src/components/TenantIndicator.tsx:10,30`, replace the hardcoded `MCP_BASE` with `${window.location.origin}/api/mcp/${tenant}` (falling back to `https://brain.hei.dev/api/mcp/${tenant}` only if `window` is undefined).
- **Boundary lint check:** `apps/brain` passes `env` opaquely to `@brain/api` and never names raw `DB`/`BODIES`/`OAUTH_KV`/`CHUNK_INDEX`/`ENTITY_INDEX`/`AI` bindings, keeping `scripts/boundary-lint.ts` green.

### 2.3 MCP

- Endpoints: `https://brain.hei.dev/api/mcp` (stateless Streamable HTTP) and `https://brain.hei.dev/api/mcp/<tenant>` (DO-backed `BrainMCP`).
- Discovery flow (verified against `@cloudflare/workers-oauth-provider` 0.8.1):
  - Unauthenticated `POST /api/mcp` returns 401 with `WWW-Authenticate: Bearer resource_metadata="https://brain.hei.dev/.well-known/oauth-protected-resource/api/mcp"`.
  - `GET /.well-known/oauth-protected-resource/api/mcp` returns `resource: "https://brain.hei.dev/api/mcp"` and `authorization_servers: ["https://brain.hei.dev"]`.
  - `GET /.well-known/oauth-authorization-server` returns `issuer: "https://brain.hei.dev"`, `authorization_endpoint: "https://brain.hei.dev/api/authorize"`, `token_endpoint: "https://brain.hei.dev/api/oauth/token"`, and `registration_endpoint: "https://brain.hei.dev/api/register"`.
  - `GET /api/authorize` serves the Clerk consent HTML, which POSTs to `/api/authorize/orgs` and `/api/callback` before redirecting back to the MCP client.
- Old dynamic client registrations live in the old KV and are not copied. MCP clients register fresh on first connect.
- Add `https://brain.hei.dev` additively to Clerk dev instance `electric-bonefish-70` allowed origins and redirect URLs before testing.

### 2.4 CLI, Obsidian plugin, hooks

- **CLI (`apps/cli`):**
  - Update `DEFAULT_API_URL = "https://brain.hei.dev/api"` in `apps/cli/src/config.ts:18`. All CLI paths (`/trpc`, `/device_authorization`, `/token`) are already relative to `apiUrl`.
  - Protect against accidental writes to the old Worker: in `apps/cli/src/commands/auth.ts:50,88-89` (and any command resolving a profile), if the resolved `apiUrl` (from profile or `$BRAIN_API`) matches `*.workers.dev`, print a clear migration error and exit non-zero unless `--allow-legacy` is explicitly passed. This prevents a stale profile or `$BRAIN_API` env var from sending `POST /device_authorization` or hook captures to `brain-api`.
  - Rebuild and reinstall the binary (`bun run install:local` in `apps/cli`).
- **Obsidian plugin (`apps/obsidian-plugin`):**
  - Update `DEFAULT_SETTINGS.apiBaseUrl` to `"https://brain.hei.dev/api"` (`apps/obsidian-plugin/src/settings.ts:16`), update the settings placeholder (`settings.ts:40`), and update `manifest.json:8` and `README.md`.
  - Run `bun run build` in `apps/obsidian-plugin` to regenerate the committed `main.js` bundle.
  - Note: Obsidian persists settings in `<vault>/.obsidian/plugins/brain-obsidian/data.json`, which overrides `DEFAULT_SETTINGS` (`apps/obsidian-plugin/src/main.ts:105-106`). Step 6 copies the rebuilt `main.js` and updates the saved `apiBaseUrl` in Obsidian settings.
- **Remotely Save (WebDAV):** endpoint becomes `https://brain.hei.dev/api/dav`. Vault credentials are SHA-256 hashes in D1 and carry over, so existing usernames and passwords continue working.
- **Claude Code hooks:** invoke the `brain` CLI, so they follow the CLI profile once switched (and fail loudly rather than writing to the old Worker if the profile still points at `workers.dev`).

### 2.5 Tests

- **Router table test (`apps/brain/test/server.test.ts`):** verify `/.well-known/oauth-authorization-server`, `/.well-known/oauth-protected-resource`, `/.well-known/oauth-protected-resource/api/mcp`, `/api/health`, `/api/trpc/...`, `/api/mcp`, `/api/mcp/<slug>`, `/api/dav/...`, `/api/authorize`, `/api/authorize/orgs`, `/api/callback`, `/api/oauth/token`, `/api/register`, `/api/uploads/...`, `/api/ingest/meet`, and `/api/notion/callback` route to the API worker; `/api/mcpx` returns 404; `/`, `/documents`, `/sessions/x`, `/wiki/x`, `/graph`, and `/cli/activate` route to TanStack Start.
- **Existing `apps/api` vitest-pool-workers suite:** keep running against `basePath: ""` (verifies legacy compatibility with zero test rewrites).
- **Dedicated `/api` integration canary (`apps/api/test/basepath.canary.test.ts`):** exercise `createOAuthWorker({ basePath: "/api", bucketName: "brain-v2-bodies" })` end-to-end across:
  - `/.well-known/oauth-authorization-server` and `/.well-known/oauth-protected-resource/api/mcp` payloads
  - `/api/authorize` HTML containing `/api/authorize/orgs` and `/api/callback`, plus org picker and callback flow
  - Stateless `/api/mcp` and DO-slugged `/api/mcp/<tenant>` (including bearer challenge, OAuth token, and legacy bearer via `resolveExternalToken`) plus 404 on `/api/mcpx`
  - Device flow (`/api/device_authorization`, `/api/activate`, `/api/token`)
  - WebDAV (`OPTIONS` CORS headers, `PROPFIND` verifying `<D:href>/api/dav/...</D:href>`, `PUT`, `GET`, `DELETE`, `VaultEventMsg.bucket === "brain-v2-bodies"`)
  - `create_vault_credential` returning `https://brain.hei.dev/api/dav`, signed upload URL returning `https://brain.hei.dev/api/uploads/...`, and Notion authorize URL using `https://brain.hei.dev/api/notion/callback`
  - tRPC `/api/trpc/...` and `/api/ingest/meet`
  - `createQueueHandler` dispatching `brain-v2-*` queues and throwing on unknown queue names
- **Legacy URL grep check:** add a script/check confirming zero `workers.dev` references remain in `apps/brain`, `apps/cli`, `apps/obsidian-plugin`, and `packages/` (excluding docs, tests, and the two fallback constants `DAV_ENDPOINT` / `NOTION_REDIRECT_URI` used only when `API_URL` is unset).
- **Full monorepo check:** `bun check` green across all workspaces (including `scripts/boundary-lint.ts`).

## Step 3: provision (all new resources)

Write `scripts/v2/run.ts` (allowlist wrapper) and `scripts/guard-old-resources.ts` before running any Cloudflare write command. All provisioning commands below run through `scripts/v2/run.ts` with `CLOUDFLARE_ACCOUNT_ID=a12823016aa16d0a8dd2678b258bd751`:

1. **Create D1:** `wrangler d1 create brain-v2` -> record new `database_id` in `apps/brain/wrangler.jsonc` and in `scripts/v2/run.ts`'s allowlist.
2. **Create R2:** `wrangler r2 bucket create brain-v2-bodies`. Do NOT create any R2 event notification on `brain-v2-bodies` (WebDAV produces directly onto `VAULT_EVENTS_QUEUE`).
3. **Create KV:** `wrangler kv namespace create brain-v2-oauth` -> record new `id` in `apps/brain/wrangler.jsonc` and allowlist.
4. **Create Vectorize indexes AND metadata indexes (must happen BEFORE any upsert):**
   ```bash
   wrangler vectorize create brain-v2-chunks --dimensions=1024 --metric=cosine
   wrangler vectorize create brain-v2-entities --dimensions=1024 --metric=cosine
   for idx in brain-v2-chunks brain-v2-entities; do
     for prop in scope team_id visibility embedding_model; do
       wrangler vectorize create-metadata-index "$idx" --property-name="$prop" --type=string
     done
   done
   ```
   (Old `brain-entities` lacked metadata indexes, masked only because `scope` is currently null on all entities; creating them now ensures scoped entity search and dedup work from day 1.)
5. **Create queues and DLQs:**
   ```bash
   for q in brain-v2-backfill brain-v2-backfill-dlq \
            brain-v2-reembed brain-v2-reembed-dlq \
            brain-v2-vault-events brain-v2-vault-events-dlq \
            brain-v2-notion-events brain-v2-notion-events-dlq; do
     wrangler queues create "$q"
   done
   ```
6. **Finalize `apps/brain/wrangler.jsonc` (WITHOUT `"triggers"` yet):**
   - `name: "brain"`, `main: "src/server.ts"`, `account_id: "a12823016aa16d0a8dd2678b258bd751"`, `compatibility_date: "2026-06-01"`, `compatibility_flags: ["nodejs_compat", "nodejs_compat_populate_process_env"]`.
   - Custom domain: `"routes": [{ "pattern": "brain.hei.dev", "custom_domain": true }]`.
   - Bindings: D1 `DB` -> `brain-v2` (`migrations_dir: "../../packages/db/drizzle"`), R2 `BODIES` -> `brain-v2-bodies`, KV `OAUTH_KV` -> `brain-v2-oauth`, AI `AI`, Vectorize `CHUNK_INDEX` -> `brain-v2-chunks`, `ENTITY_INDEX` -> `brain-v2-entities`.
   - Producers and consumers matching `apps/api/wrangler.jsonc:116-177` (keeping `max_concurrency: 1` on `brain-v2-notion-events`), all pointing to `brain-v2-*` queues and DLQs.
   - Workflows: `brain-v2-{batch-ingest,session-promote,entity-extraction,enumerator,dream}` bound to `BATCH_INGEST`, `SESSION_PROMOTE`, `ENTITY_EXTRACTION`, `ENUMERATOR`, `DREAM` with the five class names.
   - Durable Object: `BRAIN_MCP` -> `BrainMCP` with `"migrations": [{ "tag": "v1", "new_sqlite_classes": ["BrainMCP"] }]`.
   - Plain vars from Step 1; no `BRAIN_API` service binding; no `HB_*` vars or `HB_SERVICE`; no `"triggers"` block yet.
7. **Apply Drizzle migrations to `brain-v2`:**
   ```bash
   bun run scripts/v2/run.ts d1 migrations apply DB --remote --config apps/brain/wrangler.jsonc
   ```
   Verify all 15 migrations (`0000_init.sql` through `0014_entities_deleted_at.sql`) applied cleanly.
8. **Deploy `brain` (crons off) and set secrets:**
   ```bash
   (cd apps/brain && bun run deploy)
   bun run scripts/v2/run.ts secret put CLERK_SECRET_KEY --config apps/brain/wrangler.jsonc
   bun run scripts/v2/run.ts secret put DEVICE_FLOW_SECRET --config apps/brain/wrangler.jsonc
   ```
   Verify `GET https://brain.hei.dev/api/health` returns `200 {"status":"ok"}`.

## Step 4: copy the data

All copy scripts live under `scripts/v2/` (outside `apps/` and `packages/`, so `boundary-lint.ts` stays clean). Crons remain absent from `apps/brain/wrangler.jsonc` until Step 4.6 so Dream, audit export, and re-embed never run against a half-loaded database.

1. **Fresh read-only export (best-effort point-in-time snapshot).**
   - Avoid 03:00 UTC (when the old Worker's nightly Dream runs) and pause your own clients (Obsidian/Remotely Save, CLI, Claude hooks) during the export.
   - Using `CF_READ_TOKEN` (read-only token), run `scripts/backup/d1-backup.ts` and `scripts/backup/r2-backup.ts` into a fresh dated directory `~/backups/the-brain/<YYYY-MM-DD>/`.
   - Run a pre-copy assertion script (`scripts/v2/preflight-backup.ts`) against the fresh local SQLite file:
     - Verifies `PRAGMA integrity_check = ok` and `PRAGMA foreign_key_check` returns 0 rows.
     - Asserts `notion_connections` is still empty (if non-empty, stop and decide whether to carry `NOTION_TOKEN_ENC_KEY`).
     - Checks whether `facts`, `sessions`, or `session_turns` became non-empty (if so, the loader enables the two-pass `facts.superseded_by` handling and loads `sessions` before `session_turns`).
     - Prints the exact list of tables to copy vs intentionally skipped tables (`d1_migrations`, `sqlite_sequence`, `_cf_*`, `*_fts`, `*_fts_*`, `cli_auth_sessions`, `cli_refresh_tokens`) and fails if any unexpected table exists.
2. **D1 load (`scripts/v2/load-d1.ts`, hybrid `--file` + parameterized REST `/query`).**
   - Keep the 9 Drizzle FTS5 triggers active (do NOT drop/recreate them and do NOT run `VALUES('rebuild')` afterward).
   - Iterate base tables (ordered `orgs`, `memberships`, `teams`, `scopes`, `documents`, `pages`, `page_revisions`, `chunks`, `entities`, `sessions`, `session_turns`, `facts`, then all remaining base tables; skip `d1_migrations`, `sqlite_sequence`, `_cf_*`, FTS virtual/shadow tables, `cli_auth_sessions`, and `cli_refresh_tokens`).
   - Emit explicit `rowid` for tables without an `INTEGER PRIMARY KEY` (`chunks`, `entities`, etc.) so rowids match 1:1.
   - For every row whose literal `INSERT INTO ... VALUES (...);` statement is under 80 KB (99.999% of the ~345k rows, ~120 MB total): write into per-table ~5 MB SQL chunk files (one row per statement for large rows > 20 KB, batched cleanly within statement size limits) and load each file through `scripts/v2/run.ts d1 execute DB --remote --file <chunk.sql> --config apps/brain/wrangler.jsonc`. Track completed chunk files in a local checkpoint JSON so retries are idempotent and resume cleanly.
   - For any row whose literal `INSERT` exceeds 80 KB (currently `entities` rowid 2323 at 237 KB and rowid 2282 at 90 KB): insert via a single parameterized `POST /accounts/{id}/d1/database/{brainV2Uuid}/query` with bound `params` (SQL string ~200 bytes, value well under D1's row limit).
   - If `facts` is non-empty, insert with `superseded_by = NULL` first, then run a second pass `UPDATE facts SET superseded_by = ? WHERE id = ?`.
   - Restore deduplicated `sqlite_sequence` high-water marks for every imported `AUTOINCREMENT` table except `d1_migrations` using `MAX(seq)` from the source `sqlite_sequence` (currently `page_revisions = 2020`: `UPDATE sqlite_sequence SET seq = MAX(seq, 2020) WHERE name = 'page_revisions'`, or `INSERT` if absent).
   - Verify D1 copy:
     - Row count parity per base table between local backup SQLite and `brain-v2` (including explicit check of skipped tables).
     - Content hash spot-checks on large rows (including `entities` rowid 2323) and `page_revisions` `MAX(id)`.
     - Orphan checks (catches any mid-export drift from old crons): `chunks` without `documents`, `entity_mentions` without `entities` or `chunks`, `page_revisions` without `pages`.
     - FTS validation: run `INSERT INTO chunks_fts(chunks_fts) VALUES('integrity-check')` and `entity_fts` / `facts_fts` `integrity-check` (if `chunks_fts` integrity-check hits statement timeout, verify `COUNT(*)` of `chunks_fts_docsize` == `COUNT(*)` of `chunks` and `entity_fts_docsize` == `COUNT(*)` of `entities`), then run 5 real `MATCH` queries against both `brain-v2` and the local backup and compare top IDs.
3. **R2 load (`scripts/v2/load-r2.ts`).**
   - Read `~/backups/the-brain/<YYYY-MM-DD>/r2-the-brain-bodies/manifest.json` and upload every object to `brain-v2-bodies` with the exact same key via the Cloudflare R2 REST API (through `scripts/v2/run.ts`'s allowlist), applying `Content-Type` (and any other `http_metadata` or `custom_metadata` entries present in `manifest.json`) on each PUT.
   - Verify object count (2,806+), total bytes, per-object size and MD5 match (not raw ETag, in case any object in the fresh backup was multipart), and spot-check `HEAD` on all `wiki/media/*` keys to confirm `Content-Type` (`image/png`, `image/jpeg`).
4. **Vectorize copy (`scripts/v2/copy-vectors.ts`).**
   - Query `brain-v2` (or local fresh SQLite) for live embedded IDs only:
     - Chunks: `SELECT id, tenant_id FROM chunks WHERE deleted_at IS NULL AND embedded_at IS NOT NULL` (~24,187 IDs).
     - Entities: `SELECT id, tenant_id FROM entities WHERE deleted_at IS NULL AND merged_into IS NULL AND embedded_at IS NOT NULL` (~17,814 IDs).
   - Read vectors from `brain-chunks` and `brain-entities` using `CF_READ_TOKEN` via Vectorize V2 REST `POST /indexes/{name}/get_by_ids` in batches of 20 (do not send a `returnValues` flag; Vectorize V2 REST returns `id`, `values`, `namespace`, and `metadata` by default). Throttle requests below Cloudflare's 1,200 req / 5 min API limit (~3.5 req/s, ~10 to 12 minutes total for ~2,100 batches).
   - Build NDJSON upsert batches preserving `id`, `values`, `metadata`, and `namespace: v.namespace ?? v.metadata?.tenant_id ?? row.tenant_id` (fail closed if namespace is missing). Upsert into `brain-v2-chunks` and `brain-v2-entities` in batches of 500 via `POST /indexes/{name}/upsert` (allowlisted to `brain-v2-*` only).
   - Wait for Vectorize mutation processing to settle (`GET /indexes/{name}/info` mutation ID / `processedUpToMutation`), then verify:
     - Classify any IDs missing from old Vectorize vs returned == upserted (do NOT compare against raw old index totals, which include ~1,000 orphaned entity vectors).
     - Run `get_by_ids` spot checks on `brain-v2-chunks` and `brain-v2-entities`.
     - Run one tenant-scoped namespaced query per tenant on BOTH `brain-v2-chunks` and `brain-v2-entities` (including a metadata-filtered query) and confirm top IDs match the old indexes.
   - Targeted repair fallback (if any live embedded IDs were missing from old Vectorize): note that `brain-v2-reembed` only re-embeds stale chunks (`apps/api/src/backfill/reembed.ts:54-125`) and never entities. For missing chunks, clear `embedded_at = NULL` on those specific `brain-v2` rows and let `brain-v2-reembed` process them; for missing entities, run a targeted `scripts/v2/reembed-entities.ts` script against `brain-v2`.
5. **KV cursor seeding (`scripts/v2/seed-kv.ts`).**
   - Do not copy old OAuth grants or client registrations.
   - Query `SELECT tenant_id, MAX(at) AS max_at FROM memory_audit GROUP BY tenant_id` on `brain-v2` and write `audit-export-cursor:${tenant_id}` = `String(max_at)` into `brain-v2-oauth` for each tenant. This prevents ~70 cron ticks of duplicate `.ndjson` exports into `brain-v2-bodies`.
6. **Enable crons.**
   - Add `"triggers": { "crons": ["*/5 * * * *", "0 3 * * *"] }` to `apps/brain/wrangler.jsonc` and redeploy: `(cd apps/brain && bun run deploy)`.

## Step 5: verify on brain.hei.dev

Run every check below against `https://brain.hei.dev` before switching permanent client configs:

- **Health and discovery:**
  - `GET https://brain.hei.dev/api/health` -> `200 {"status":"ok"}`.
  - `GET https://brain.hei.dev/.well-known/oauth-authorization-server` -> `issuer: "https://brain.hei.dev"`, endpoints under `/api/*`.
  - `GET https://brain.hei.dev/.well-known/oauth-protected-resource/api/mcp` -> `resource: "https://brain.hei.dev/api/mcp"`.
  - `GET https://brain.hei.dev/api/mcpx` -> `404`.
- **Dashboard:** sign in via Clerk on `https://brain.hei.dev`; test `OrgSwitcher`, confirm `TenantIndicator` "Copy MCP URL" copies `https://brain.hei.dev/api/mcp/<tenant>`, inspect documents list and detail, wiki pages and images (`/wiki-media/...` returning `image/png` / `image/jpeg`, not `application/octet-stream`), save a small wiki edit (verifies `page_revisions` `sqlite_sequence` advances cleanly past 2020), upload a test document (`POST /api/documents`), run `search` and `think` with citations (and confirm recall trace / token spend rows land via `ctx.waitUntil`), check graph (entities + relations), facts, memory, sessions, dreams, and stats.
- **MCP (both transports):**
  - Add `https://brain.hei.dev/api/mcp` in claude.ai and complete the full OAuth consent flow (including Clerk sign-in and org picker -> `/api/authorize/orgs` -> `/api/callback`). Run `search`, `think`, `wiki_get_page`, `memory_set`, `memory_get`.
  - Test the DO-backed tenant endpoint `https://brain.hei.dev/api/mcp/<tenant>` (initialize, tool call, reconnect) in Claude Code.
- **CLI:** run `brain auth login --api https://brain.hei.dev/api` (device flow via `https://brain.hei.dev/cli/activate`), then `brain search`, `brain context --snapshot`, and one hook capture. Confirm a profile pointing at `*.workers.dev` is refused without `--allow-legacy`.
- **Obsidian and WebDAV:**
  - Verify `create_vault_credential` returns `endpoint: "https://brain.hei.dev/api/dav"`.
  - Run a `PROPFIND` (Depth 1) against `https://brain.hei.dev/api/dav/` and confirm `<D:href>` values start with `/api/dav/`.
  - Sync one test note via Remotely Save (or curl `PUT` + `DELETE` to `/api/dav/`) and confirm `brain-v2-vault-events` ingests it with zero DLQ messages.
  - Test Obsidian plugin `think` and `search` against `https://brain.hei.dev/api`.
- **Signed upload path:** call `request_upload` (confirm URL starts with `https://brain.hei.dev/api/uploads/`), `curl -X PUT` bytes to it, then `complete_ingest`.
- **Meet ingest (if configured):** test `POST https://brain.hei.dev/api/ingest/meet` with `MEET_INGEST_TOKEN` before switching `gdrive-watcher`.
- **Crons and queues:** observe at least one 5-minute tick (confirm zero duplicate audit `.ndjson` exports, confirm one stale-chunk re-embed drains through `brain-v2-reembed`) and one Dream run (`0 3 * * *`) with zero DLQ entries across all four DLQs.
- **Isolation canary:** sign in with a second Clerk user and confirm zero visibility into the first user's documents, wiki pages, entities, or media.
- **Old deployment untouched (deterministic proof):** re-run the three read-only commands from Step 1 and diff against `/tmp/baseline-*.txt`:
  - Latest deployment IDs for `brain-api` and `brain-dashboard` are identical.
  - `d1 migrations list the-brain --remote` is identical.
  - Cloudflare account audit log shows zero write/deploy events targeting any legacy resource ID from the Hard Constraint table.

## Step 6: switch over

Work through every client explicitly so no copied `bk_` key or WebDAV credential continues writing to the old deployment:

1. **CLI profile and shell env:** update `~/.config/brain/config.json` (active profile `apiUrl` = `"https://brain.hei.dev/api"`) and remove/update any `$BRAIN_API` export in shell profiles (`~/.bashrc`, `~/.zshrc`). Re-run `brain auth login --api https://brain.hei.dev/api` and confirm `brain whoami` shows `brain.hei.dev/api`.
2. **Claude Code hooks:** verify hooks invoke the newly installed `brain` binary and write to `brain.hei.dev`.
3. **MCP connectors:** point claude.ai and Claude Code MCP entries to `https://brain.hei.dev/api/mcp` (or `https://brain.hei.dev/api/mcp/<tenant>`) and remove old `brain-api.dominik-fretz.workers.dev` entries.
4. **Obsidian plugin:** copy rebuilt `apps/obsidian-plugin/main.js` into `<vault>/.obsidian/plugins/brain-obsidian/` and change `API base URL` in Obsidian plugin settings (`data.json`) to `https://brain.hei.dev/api`.
5. **Remotely Save (WebDAV):** change the server address to `https://brain.hei.dev/api/dav` (existing credentials continue working, or mint a fresh credential on `brain.hei.dev` so you can verify zero traffic to the old URL).
6. **External integrations (deferred / independent of core cutover):**
   - `gdrive-watcher`: set `MEET_INGEST_TOKEN` and `MEET_INGEST_TENANT_ID` on `brain`, then repoint `gdrive-watcher`'s target URL to `https://brain.hei.dev/api/ingest/meet`.
   - Notion: leave the old Notion developer portal untouched for now (0 live connections). When connecting Notion on `brain.hei.dev`, register a separate Notion integration (or add `https://brain.hei.dev/api/notion/callback` and a new webhook subscription) and set the `NOTION_*` secrets on `brain`.
   - Control-plane heartbeats: leave unconfigured on `brain` until the old Worker is retired.

Leave the old deployment (`brain-api`, `brain-dashboard`, and all old resources) running and untouched until you separately decide to decommission it.

## Risks and open questions

- **Vite bundling of the API graph (`agents`, DO, Workflows) inside TanStack Start** is new to this repo, and `apps/dashboard/dist/server` is already 14 MB uncompressed (~2.7 MB gzipped). Step 2.0 tests this first and measures final compressed bundle size and startup time before refactoring.
- **TypeScript 6 DOM vs Workers globals:** fixing `fromBase64Url` in `packages/db/src/auth/tokens.ts:22` resolves the known `BufferSource` error; Step 2.0 verifies whether any secondary global collisions require a separate `apps/brain/tsconfig.worker.json`.
- **D1 hybrid import timing and FTS triggers:** ~345k rows (~120 MB) across ~5 MB chunks with FTS triggers active is safer than a single 43 MB `VALUES('rebuild')`, but Step 2.0 validates per-chunk latency and the 237 KB parameterized insert against a disposable D1 database before Step 4.
- **Best-effort export consistency:** `d1-backup.ts` pages through tables sequentially while old crons run, and R2 backup runs separately. Pausing owner-controlled clients, running away from 03:00 UTC, and running orphan checks in Step 4.2 bounds drift to near zero.
- **Vectorize `get_by_ids` duration:** ~2,100 batches of 20 throttled below Cloudflare's 1,200 req / 5 min API limit takes ~10 to 12 minutes; `scripts/v2/copy-vectors.ts` should checkpoint progress so transient errors resume cleanly.
- **Temporary double AI Gateway spend:** while both `brain` and the legacy `brain-api` run their 5-minute and nightly 03:00 UTC crons against the same `default` AI Gateway, Workers AI spend roughly doubles until the old deployment is retired.
- **Writes between fresh export and switch-over:** any writes sent to the old deployment after Step 4.1 will not appear in `brain-v2`. Acceptable because only the owner uses it and Step 4.1 pauses local clients.
