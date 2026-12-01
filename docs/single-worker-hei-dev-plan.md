# Plan: one Worker on brain.hei.dev

Final plan, 2026-12-01. Chair: Claude Opus 5.5.

## Revision history

1. v1 draft (`docs/reviews/single-worker-plan/v1-draft.md`).
2. Three reviews of the draft: Opus 5.5, GPT-6.2 Sol, Gemini 4 Neon (same folder).
3. Three council proposals (`council/*-proposal.md`).
4. Chair merge (`council/final-plan.md`).
5. Owner ruling on stuck work: stuck background work is a bug. The new code fixes the ingest failure and adds a sweeper that recovers copied stuck documents (`stuck-work-findings.md`).
6. Two final cross-checks, both "approve with changes" (`council/crosscheck-gpt-6.2-sol.md`, `council/crosscheck-gemini-4-neon.md`).
7. This final plan. It resolves all 23 cross-check objections: 14 accepted as written, 9 accepted with changes, 0 rejected outright. Sub-clauses I did not adopt are listed with evidence in `docs/reviews/single-worker-plan/council/crosscheck-resolutions.md`.
8. Owner decisions applied (2026-12-01): same account with the existing wrangler login and no scoped tokens, never `wrangler logout`, Worker `brain-v2`, Clerk dev instance kept, no copy quiesce, default AI limits, Meet ingest disabled in the new Worker, old deployment untouched.
9. Owner change during implementation (2026-12-01): MCP is served at `/mcp` and `/mcp/<tenant>` at the root, not under `/api`. Everything else stays under `/api`. The router sends `/mcp` and `/mcp/*` to the API Worker unchanged, so the MCP handler sees no prefix strip. The spike R2 bucket is `brain-v2-spike-bodies`, matching the "same layout" rule. Hardening added during implementation: wrangler children get an allowlisted environment and an empty `--env-file`, the runner refuses to start if any `WRANGLER_*` or `CLOUDFLARE_*` override is set, per-op REST allowlists replace the blocklist, and D1 load logs are keyed by the target D1 id.

How evidence was gathered: I read the code, `node_modules` (wrangler 4.105.0 at `apps/dashboard/node_modules/wrangler/wrangler-dist/cli.js`, `@cloudflare/workers-types` 4.20260625.1), the Cloudflare docs, and the 2026-12-01 backup (`~/backups/the-brain/2026-12-01/d1-the-brain.sqlite`, opened with `immutable=1`; its WAL file is 0 bytes). Nothing was written to Cloudflare. "Checked" in the evidence column means I opened that file and line. "Per X" means the claim comes from document X and I did not re-verify it.

## Part A: rulings

| # | Issue | Ruling | Evidence |
|---|---|---|---|
| 1 | Worker entry file | Keep `apps/brain/src/server.ts` as `main`. Gate S1 checks the build. Fallback: `src/worker.ts`. | Start auto-discovers `src/server.ts` (`@tanstack/start-plugin-core` 1.171.18 `dist/esm/planning.js:77-82`, checked). `@tanstack/react-start/server-entry` resolves to a plain `createStartHandler` call, so there is no import loop (react-start 1.168.26 `package.json:64-68`, checked). |
| 2 | Where `/api` is handled | The OAuthProvider gets prefixed endpoints and sees the real URL. One `stripBase()` helper removes `/api` before `defaultHandler`. Hono routes, auth exemptions, tRPC, device flow, DAV, uploads and Notion stay as they are. The merged Worker does not mount the Meet route (ruling 29). | Provider dispatch order `oauth-provider.js:855-890`; exemptions `apps/api/src/index.ts:283-303`, checked. |
| 3 | MCP handler and `resolveExternalToken` | Strip there too, with the same helper. The MCP handler gets a stripped Request and the original `ctx` (which carries `props`). Gate S5 tests the DO transport. Fallback: prefix the four sites. | `apps/api/src/mcp/oauth-handler.ts:47,52,62`, `apps/api/src/index.ts:922`, checked. Gemini confirmed the default streamable-http transport uses the `mcp-session-id` header, not an endpoint path (`agents/dist/mcp/index.js:1518-1538`, per Gemini). |
| 4 | Consent page fetches | Relative URLs: `fetch('authorize/orgs')` and `fetch('callback')`. A prefix test asserts `/api/authorize/` (trailing slash) is a 404. | `apps/api/src/oauth/authorize.ts:72,126,164`, checked. |
| 5 | WebDAV hrefs | Prefix `hrefRoot` with `new URL(env.API_URL).pathname`, trailing slash removed, `""` when `API_URL` is unset. | `apps/api/src/vault-dav/index.ts:263-274`, checked. No MOVE or COPY handler. |
| 6 | DAV queue field `bucket: "the-brain-bodies"` | Leave it. Nothing reads it. | `vault-dav/index.ts:451,476` write it; `vault-events/consume.ts:46` only types it, checked. |
| 7 | Hard-coded old URLs | `packages/db/src/vault/ops.ts:31` becomes `${apiBase(env)}/dav`. Notion's redirect URI becomes `notionRedirectUri(env)` = `${apiBase(env)}/notion/callback`, replacing the `NOTION_REDIRECT_URI` constant and its re-export. `apiBase(env)` is `(env.API_URL ?? "").replace(/\/$/, "")`. `TenantIndicator.tsx:10` uses `window.location.origin`. New defaults in `apps/cli/src/config.ts:18` and `apps/obsidian-plugin/src/settings.ts:16,40`. `apps/brain/public/brain-features-report.html:94,401-402` gets the new host. | `vault/ops.ts:31`, `notion/oauth.ts:19`, `notion/index.ts:21`, `apps/api/src/notion/routes.ts:15,85`, `env.ts:58` (`API_URL?` optional), `public/brain-features-report.html:94,401-402`, checked. |
| 8 | Queue dispatch | Suffix match on `-backfill`, `-reembed`, `-vault-events`, `-notion-events`; throw on anything else. | `apps/api/src/index.ts:844-851` uses `===` today, checked. |
| 9 | Folder | `git mv apps/dashboard apps/brain`, then delete the moved `dist/`, `.wrangler/`, `.turbo/` and `node_modules/`, keep `.env`. Update `biome.json:88` to `apps/brain/src/components/ui/**`. | `git mv` moves untracked files (reproduced in a scratch repo, per chair merge). `.wrangler/deploy/config.json` redirects to a `brain-dashboard` config, checked. `biome.json:88`, checked. |
| 10 | `apps/api/wrangler.jsonc` | Replace with `apps/api/wrangler.test.jsonc` (placeholder ids, no `account_id`, `brain-test-*` names, no `services`, no `triggers`). Delete the `deploy` and `deploy:staging` scripts. | `apps/api/package.json:9-10`, `vitest.config.ts` `configPath`, checked. Three other worktrees still hold legacy configs, so the guard and runner (ruling 11) are required. |
| 11 | Safety model | Same account, with the owner's existing wrangler login. No scoped API tokens. Every Cloudflare write goes through `scripts/v2/run.ts`, which builds each command from `resources.ts`, pins account, environment and the exact resource set, refuses any `LEGACY` value in argv or URL paths (except on the read-only legacy ops in 0.2), runs the guard before `migrate`, `deploy` and `secret`, and appends to the ledger. It does not manage credentials. Protection comes from the guard and the runner, not from permissions. | Owner decision (2026-12-01). Wrangler's OAuth login carries the default scopes in `cli.js:121550-121578` (checked); none of them names AI Gateway or DNS records, so `preflight`, `create` and gates S7 and S8 prove what the login can reach. |
| 12 | Deploy artifact | Always `wrangler deploy --config apps/brain/dist/server/wrangler.json` after `vite build` and the guard. Neither environment's config has `routes`; the custom domain is attached by a separate op (ruling 37). | Explicit `--config` skips the redirect (`cli.js:2942-2952`, per chair merge). |
| 13 | Clerk build env | `nodejs_compat` plus `nodejs_compat_populate_process_env`. `VITE_CLERK_PUBLISHABLE_KEY` in `apps/brain/.env` at build time. `CLERK_PUBLISHABLE_KEY` and `CLERK_FRONTEND_API` as vars, `CLERK_SECRET_KEY` as a secret. | `apps/dashboard/wrangler.jsonc:6`, `src/start.ts:19-21`, `src/env.ts:29`; `.env` holds only `VITE_CLERK_PUBLISHABLE_KEY`, checked. |
| 14 | Dashboard-to-API calls | `src/server.ts` wraps `startHandler.fetch` in a request-scoped `AsyncLocalStorage` holding `apiFetch(path, init)`, which calls `apiWorker.fetch(new Request(origin + "/api" + path, init), env, ctx)` with the real `env` and `ctx`. `brainCall`, `fns.ts:455,731` and `wiki-media.$id.tsx:29` read it from `src/server/api-fetch.ts`. Gate S2 checks it. Fallback: thread Start's request context through `brainCall`'s callers. | `brainCall` (`apps/dashboard/src/server/brain.ts:93`) takes no context and appears 62 times in `fns.ts`, checked. `@tanstack/react-start/server` does not export `getStartContext` (per Gemini). |
| 15 | DOM vs workers-types | Fix `Uint8Array<ArrayBuffer>` returns in `packages/db/src/auth/tokens.ts` first. Add `apps/brain/tsconfig.worker.json` only if gate S3 needs it. | `apps/dashboard/src/server/brain.ts:8-15` (per Gemini). |
| 16 | D1 load path | One path, `wrangler d1 execute --file`. Rows whose escaped INSERT passes 90,000 bytes are inserted with large TEXT columns empty, then filled by `UPDATE ... SET c = c \|\| '<piece>' WHERE rowid = N` in pieces of at most 80,000 bytes. Gate S6 proves it. Fallback: bound-parameter REST `/query` for those rows only. | Largest raw column: `entities` rowid 2323, 237,523 bytes; no BLOBs (per chair merge; Gemini re-confirmed). D1 caps a statement at 100 KB. |
| 17 | FTS triggers | Keep all nine, run no `rebuild`. Verify on D1 `brain-v2` itself through REST (`*_fts_docsize` counts and MATCH results). | `packages/db/drizzle/0001_fts5_and_expression_indexes.sql:21-56`, checked. |
| 18 | FK order | `PRAGMA defer_foreign_keys = on` at the top of each file, plus a pre-copy assertion that `facts`, `sessions` and `session_turns` are empty. | Two FKs only (`0000_init.sql:349,369`), checked. |
| 19 | `sqlite_sequence` | Do not copy. Assert `seq = max(id)` after the load. | Backup has `page_revisions` 2020 twice from `d1-backup.ts:101-102`, checked. |
| 20 | Tables copied | Every base table, including `cli_auth_sessions` and `cli_refresh_tokens`. Skip `d1_migrations`, `sqlite_sequence`, `_cf_*`, FTS virtual and shadow tables. | Row counts checked. |
| 21 | Audit export cursor | Verify archive coverage by `memory_audit.id` per tenant, not by maximum timestamp. Write any uncovered rows once as a backfill archive in the new bucket. Change the exporter to a tie-safe compound cursor `"<at>:<id>"` ordered by `(at, id)`; a plain decimal value (the old format) reads as `(at, +infinity)`, which matches today's `at > cursor`. | Exporter pages 1,000 rows with strict `at > cursor` (`governance/store.ts:396-413`, `governance/ops.ts:215-223`), checked. Backup: 99 tenant/timestamp groups with more than one row; all 83,450 D1 ids appear exactly once in the 1,401 archive files, checked. So the backup is fully covered, but a page boundary inside a tie can skip rows. |
| 22 | Vector copy scope | Live rows only: chunks with `deleted_at IS NULL AND embedded_at IS NOT NULL` (24,187), entities also not merged (17,814). | Counts checked. `syncBackingDoc`'s supersede can revive a soft-deleted backing doc (`pages/backing-doc.ts:132-148`, checked), but it hard-deletes and rebuilds that doc's chunks and vectors first, so old vectors for it are never needed. |
| 23 | Vector namespace | From the returned `namespace`, else `metadata.tenant_id`; assert it equals the D1 `tenant_id`. | `scoped/vectorize.ts:143-155`, checked. |
| 24 | Metadata indexes | Create `scope`, `team_id`, `visibility`, `embedding_model` on both new indexes before the first upsert. | Every chunk and entity has `scope` NULL (per chair merge). |
| 25 | Vector verification | Pass means every requested id was returned, upserted and read back by id; gaps are listed. | |
| 26 | Vector gaps | Chunks: set `embedded_at = NULL`; the re-embed sweep fills them. Entities: list and accept. | `backfill/reembed.ts:55-66`, checked. |
| 27 | Stuck work | Owner ruling: a bug. Fix in new code: stepped ingest Workflow with batched upserts, failure recorded on the document, and a sweeper with single ownership (ruling 40). The sweeper recovers the 58 live copied documents; the 13 soft-deleted ones are left alone. | 50 errored `batch-ingest` instances; the inspected one showed `VECTOR_UPSERT_ERROR (code = 40041)` on every attempt (`stuck-work-findings.md:23-26`). Backup: pending 20 live and 2 deleted, processing 38 live and 11 deleted, checked. |
| 28 | Crons | `"triggers": { "crons": [] }` until the data passes verification. Never omit the key: an absent `triggers` leaves the deployed schedule unchanged. | Spike, 2026-12-01: removing `triggers` and redeploying kept `*/5 * * * *`; an explicit empty list cleared it. |
| 29 | Heartbeats, Notion, Meet | Heartbeats off: no `HB_*` vars, so `beat()` returns early. Notion off (code fix only). Meet ingest off: the merged Worker builds the API with `meet: false` (Step 2.1), so `/api/ingest/meet` is not routed, and no `MEET_*` config exists in any environment, the spike included. Deleting the Meet code is a later cleanup. | `apps/api/src/beat.ts:58`; `notion_connections` 0 rows; `mountMeet` at `apps/api/src/index.ts:337` and its auth exemption at `:300`, checked. Owner: Meet ingest was never used. |
| 30 | `wrangler d1 migrations list` | Banned on the old database (it creates `d1_migrations` first). Use `SELECT * FROM d1_migrations` through REST, a read-only call with the wrangler login bearer. | `cli.js:232970-232996,233406` (per chair merge). |
| 31 | R2 copy | Cloudflare REST object API: `PUT /accounts/<acct>/r2/buckets/<bucket>/objects/<key>` with the bearer from `wrangler auth token`, `Content-Type` set from the manifest's `http_metadata.contentType`. No S3 keys, no control bucket, and no request to a legacy bucket except the export's GETs. | `scripts/backup/r2-backup.ts:11` already reads objects through the same REST path, checked. Manifest: 2,806 objects, 4 with a content type, 0 custom metadata, 0 multipart etags (per chair merge). |
| 32 | Spike | Local gates, then a remote spike on `brain-v2-spike*` resources. The spike stays up through Step 4 so the final code gets a load gate (S12) before teardown. | |
| 33 | CLI legacy refusal | Hard refusal of `*.workers.dev` API URLs, checked after flag, `$BRAIN_API` and profile precedence, never inside `getProfile` or `redactProfile`. | `apps/cli/src/session.ts:71` resolves precedence; `commands/auth.ts:50,61,77,89` call `getProfile`, checked. |
| 34 | `/api/mcpx` | Test only: must not return 200. | `agents/dist/mcp/index.js:1231` (per GPT). |
| 35 | Tests | Keep the `apps/api` suite unchanged and add focused tests (Step 4). | |
| 36 | Target D1 empty at load | Assert 0 rows in every base table of D1 `brain-v2` before the load. A sign-in auto-provisions `orgs` and `memberships`. Reset with a generated `DELETE FROM` file kept outside the load manifest. | `auth/principal.ts:160-185`, checked by chair. |
| 37 | Custom domain | No `routes` in any deploy config, so `wrangler deploy` never touches custom domains. Production sets `workers_dev: false`; the guard asserts both. A separate op, `attach-domain`, rechecks DNS, routes and custom domains, then attaches `brain.hei.dev` with every override flag false and fails on any conflict. | Without a TTY wrangler sets `override_existing_origin` and `override_existing_dns_record` to true (`cli.js:144906-144932`, checked). `triggersDeploy` calls `publishCustomDomains` only when the config lists custom-domain routes (`cli.js:145380-145505`, checked). With no routes, `workers_dev` defaults to true (`cli.js:145623-145625`, checked). |
| 38 | Credentials | Withdrawn by owner decision. Wrangler commands use the existing login as they are. REST calls use the bearer printed by `wrangler auth token`, which the runner fetches before each op and again after a 401. Never run `wrangler logout`. | `authTokenCommand` returns the OAuth token from local state when no API token is set in the environment (`cli.js:346211-346250`, checked). |
| 39 | Load order of SQL files | The generator writes `manifest.txt` listing forward files in order. `d1-load-manifest` loads only those. Reset and undo files live in `$D/recovery/` and are run only by name. | The old glob `"$D"/sql/*.sql` matched `000-reset.sql` and `*.undo.sql`. |
| 40 | Ingest and recovery design | New migration `0015_ingest_recovery.sql` adds four columns to `documents`. Each Workflow instance claims the document as owner (last writer wins) and fences every write on that owner. The sweeper dispatches only when the recorded owner is provably not live. Details in Step 4.3. | `documents` has no error column (`schema/content.ts:16-46`, checked). Status writes have no predicate (`scoped/db.ts:917-935`, checked). Workflow `create` throws on a duplicate id; `status()` returns `queued`, `running`, `paused`, `errored`, `terminated`, `complete`, `waiting`, `waitingForPause` or `unknown` (`workers-types index.d.ts:16175-16241`, checked). |
| 41 | AI spend | Both the spike and production use the existing `default` AI Gateway, as the old Worker does. The wrangler login cannot create or read gateways (a REST list returned an authentication error on 2026-12-01), only `default` is auto-created, and the owner accepted the default limits. Recovery is capped in the Worker instead: 3 sweeper jobs in flight, re-embed paused while any run. | Old Worker uses `AI_GATEWAY_ID: "default"` (`apps/api/wrangler.jsonc:62`, checked). AI Gateway docs, "Default gateway". |
| 42 | Ingest load test | Gate S12 runs on the spike after Step 4. It posts five large markdown transcripts at the same time to `POST /api/documents` with a bearer for the test tenant. Step 7 repeats a concurrency check on production through the upload path. | `POST /ingest` caps a body at 256 KiB (`INGEST_WEBHOOK_MAX_BYTES`, `packages/shared/src/constants.ts:67`), too small for 300 KB. `POST /documents` accepts up to 8 MiB and dispatches `BATCH_INGEST` for `text/markdown` (`apps/api/src/index.ts:475,615-621`), checked. |
| 43 | Re-embed ledger rows in `queued` | Leave them. They are monthly ledger rows, not stuck work, and the status CHECK has no closed value; `success` would misstate them. | `stuck-work-findings.md` table ("No"); `schema/ops.ts:41-44` CHECK, checked; 7 such rows in the backup, checked. |
| 44 | Stale Dream runs | The sweeper sets `queued` or `running` Dream rows older than 6 hours to `failure` with error `lost dispatch`, only after `DREAM.get(id)` shows the instance missing or terminal, with a conditional update on unchanged status and `updated_at`. | Instance id is `workflowInstanceId(`${runId}-${kind}`)` (`dream/dispatch.ts:72`, checked). `failure` stays claimable for the same run id (`dream/runs.ts:65-69`, checked), which is the right retry behaviour. One `queued` row in the backup. |
| 45 | Audit log check | Withdrawn by owner decision. With no scoped tokens there are no token ids to filter on. The legacy snapshot diff and the ledger (Step 7) remain. | |

## Part B: the plan

### Goal

Run the Brain as one new Worker, `brain-v2`, on `brain.hei.dev`. The dashboard is at `/`, the API under `/api`, MCP at `/mcp` (stateless) and `/mcp/<tenant>` (Durable Object). The Worker has its own D1, R2, KV, Vectorize, queues, Workflows and AI Gateway, filled with a copy of current data. The CLI, the Obsidian plugin and Remotely Save move to the new URL. Old clients may break. The old deployment and its data stay untouched.

### Hard constraint: protected resources

Nothing below may write to, migrate, redeploy or delete these. They form `LEGACY` in `scripts/v2/resources.ts`.

| Kind | Name or id |
|---|---|
| Account | `a12823016aa16d0a8dd2678b258bd751` (shared; only new names may be written) |
| Workers | `brain-api`, `brain-dashboard`, `brain-api-staging`, `hei-dev` |
| D1 | `the-brain` `597cc1a7-bca6-4687-8b1a-f9bb1082b37d`, `the-brain-staging` `bea1a27f-8815-45ab-9c00-5e1ada124be3` |
| R2 | `the-brain-bodies`, `the-brain-bodies-staging` |
| KV | `3d8b770bd7424fca8f692667a756f416`, `fc04b1fd751b491bb7578a0d645e318f` |
| Vectorize | `brain-chunks`, `brain-entities`, `brain-chunks-staging`, `brain-entities-staging` |
| Queues | `brain-backfill`, `brain-reembed`, `brain-vault-events`, `brain-notion-events`, each with its `-dlq` |
| Workflows | `batch-ingest`, `session-promote`, `entity-extraction`, `enumerator`, `dream` |
| Services | `control-plane-engine-production`, `control-plane-engine-staging` |
| AI Gateway | `default` |
| Zone `hei.dev` | every existing DNS record, route and custom domain |

`NEW` (production): Worker `brain-v2`; D1 `brain-v2`; R2 `brain-v2-bodies`; KV `brain-v2-oauth`; Vectorize `brain-v2-chunks`, `brain-v2-entities`; queues `brain-v2-{backfill,reembed,vault-events,notion-events}` and each `-dlq`; Workflows `brain-v2-{batch-ingest,session-promote,entity-extraction,enumerator,dream}`; hostname `brain.hei.dev`. The AI Gateway is the shared `default` (ruling 41).

`SPIKE`: the same layout with prefix `brain-v2-spike` and Worker `brain-v2-spike`. No hostname.

`NEW` and `SPIKE` are exact name sets. The guard and the runner compare names by set membership, never by prefix, because every spike name also starts with `brain-v2-`. A spike name never passes as a production name, and a production name never passes as a spike name.

### Step 0: safety tooling (before anything touches Cloudflare)

Never run `wrangler logout`; the existing login stays.

#### 0.1 Login

All Cloudflare access uses the owner's existing wrangler OAuth login for account `a12823016aa16d0a8dd2678b258bd751`. Wrangler commands run as they are. REST calls send `Authorization: Bearer <token>` with the token printed by `wrangler auth token`; the runner fetches it before each op and again after a 401. There are no scoped API tokens, no R2 S3 keys and no credentials file.

Checked on 2026-12-01: the login gets 403 on `hei.dev` DNS records and cannot reach the AI Gateway API, but it can list Workers custom domains. So `preflight` checks DNS with a public lookup (`dig +short brain.hei.dev`, empty on 2026-12-01) plus the custom-domain and route listings, the AI Gateway stays `default`, and `attach-domain`'s changeset conflict check is the final guard. Gates S7 and S8 prove Vectorize and R2 object access. If any of them fails for lack of permission, stop; the owner decides.

#### 0.2 Runner and guard

Commit the currently untracked `scripts/backup/` scripts first; the runner spawns them. New files go under `scripts/v2/` (outside `apps/` and `packages/`, so `scripts/boundary-lint.ts` is unaffected).

`resources.ts` holds `ACCOUNT_ID`, `ZONE = "hei.dev"`, `HOST = "brain.hei.dev"`, `LEGACY`, `NEW` and `SPIKE`. Ids are filled in as resources are created and committed.

`guard.ts <wrangler-json> --env spike|prod|test` checks the artifact field by field against the selected set only:

- `account_id` equals `ACCOUNT_ID` (test: absent). Worker `name` equals the env's Worker name.
- D1 and KV bindings: id present and equal to the env's id. R2 bucket, both Vectorize indexes, every queue producer, consumer and `dead_letter_queue`, and every Workflow `name` equal the env's names, with no extras.
- No `services`, no `routes`, no `remote: true`, no `script_name` on any Workflow or Durable Object binding, no `tail_consumers`, no `dispatch_namespaces`, and no binding kind outside the allowed list (D1, R2, KV, AI, Vectorize, queues, Workflows, the `BRAIN_MCP` DO).
- `workers_dev`: `true` for spike, `false` for prod.
- `triggers`: present (an absent key keeps the deployed schedule); crons empty, or for prod exactly `["*/5 * * * *", "0 3 * * *"]`, or for spike exactly `["*/5 * * * *"]` (gate S12b only).
- `vars.AI_GATEWAY_ID` equals `"default"` (ruling 41).
- Any string equal to a `LEGACY` value fails, and so does any string equal to a name from the other env's set.

Test rules for `apps/api/wrangler.test.jsonc`: no `account_id`, no `services`, no `remote`, names start with `brain-test`, ids are all-zero placeholders.

`run.ts <op> --env spike|prod [args]` is the only way to write to Cloudflare. `--env` is required on every op. It does not manage credentials. Wrangler children use the existing login, and REST calls use the 0.1 bearer. Wrangler children run with cwd at the repo root and the runner's environment plus `CI=1`, `WRANGLER_SEND_METRICS=false` and `CLOUDFLARE_ACCOUNT_ID`. Each op builds its own argv or URL from `resources.ts`; there is no passthrough. Before spawning or sending, it checks that no argv element or URL path segment equals a `LEGACY` value or a name from the other env's set. The only exceptions are the legacy read ops: `snapshot`, `export-legacy`, the read side of `vectors-copy` and `check precopy-assert`. They may address `LEGACY` names, but only with GET requests, D1 `/query` calls carrying generated `SELECT` statements, and Vectorize `get_by_ids`. The runner refuses any other method, endpoint or statement for them. D1 is always addressed through the guarded config's `DB` binding, never by name, except in `create` and `delete-spike`. Every op appends op, env, target, time and result (no secrets) to `~/backups/the-brain/v2-ledger.ndjson`. Copy and check scripts are modules the runner imports; each receives only the clients it needs as arguments.

| Op | What it runs |
|---|---|
| `preflight` | `dig +short brain.hei.dev` (A, AAAA, CNAME), GET Workers custom domains and routes for `hei.dev`, and GET each env name. Fails if any `NEW` or `SPIKE` name already exists before `create`, if `brain.hei.dev` resolves or has a route or custom domain, if a route pattern could match `brain.hei.dev` (for example `*.hei.dev/*`), or if any read fails. |
| `snapshot <dir>` | `legacy-snapshot.ts` (0.3). |
| `create` | `wrangler d1 create`, `r2 bucket create`, `kv namespace create`, `vectorize create --dimensions=1024 --metric=cosine` for both indexes, `vectorize create-metadata-index` for `scope`, `team_id`, `visibility`, `embedding_model` on both, and `queues create` for the eight queues. No gateway is created (ruling 41). Prints ids to record. |
| `migrate` | `guard.ts apps/brain/wrangler.jsonc --env <env>`, then `wrangler d1 migrations apply DB --remote --config apps/brain/wrangler.jsonc`. |
| `deploy` | `bun run --cwd apps/brain build`, `guard.ts apps/brain/dist/server/wrangler.json --env <env>`, `wrangler deploy --config apps/brain/dist/server/wrangler.json`. |
| `secret <NAME>` | `guard.ts` on the built artifact, then `wrangler secret put <NAME> --config apps/brain/dist/server/wrangler.json`, value on stdin. |
| `attach-domain` | Prod only. Reruns the `preflight` hostname checks. POSTs `/workers/scripts/brain-v2/domains/changeset?replace_state=true` with `brain.hei.dev`; fails if any entry in `updated` has `modified: true` or `conflicting` is not empty (the two checks wrangler makes before asking). Then PUTs `/workers/scripts/brain-v2/domains/records` with `override_scope: true`, `override_existing_origin: false`, `override_existing_dns_record: false`. Then GETs the custom domain and asserts service `brain-v2`. |
| `d1-load-manifest <dir>` | Loads each file in `<dir>/manifest.txt` in order with `wrangler d1 execute DB --remote --config apps/brain/wrangler.jsonc --file <f>`. Records each success in `<dir>/loaded.log`, skips files already listed there, stops at the first failure. |
| `d1-run <file>` | One named file from `<dir>/recovery/` or a repair file, same command. |
| `export-legacy <dir>` | Runs the `scripts/backup/d1-backup.ts` and `r2-backup.ts` logic in-process on `the-brain` and `the-brain-bodies`, with the runner's policed legacy-read client (GET and single `SELECT` only). Writes `<dir>/d1-the-brain.sqlite` and `<dir>/r2-the-brain-bodies/`. Fails if `<dir>` is not empty. |
| `readback <out>` | Runs the `d1-backup.ts` logic on the env's D1 into `<out>` the same way. Fails if `<out>` exists. |
| `r2-upload <dir>` | `r2-upload.ts`: REST object `PUT` to the env's bucket (ruling 31). |
| `vectors-copy <dir>` | `vectors-copy.ts`: reads old indexes with `get_by_ids`, upserts to the env's indexes. |
| `audit-cursors <dir>` | `audit-cursors.ts`: REST object `PUT` for backfill archives, REST KV writes for the cursors. |
| `check <name> <dir>` | One of `precopy-assert`, `postload-d1`, `postload-r2`, `postload-vectors`. |
| `delete-spike` | `wrangler delete` for Worker `brain-v2-spike` with `--force`; `wrangler workflows delete` for the five spike Workflows; `wrangler queues delete` for the eight spike queues; `wrangler d1 delete brain-v2-spike -y`; empty bucket `brain-v2-spike-bodies` through REST, then `wrangler r2 bucket delete brain-v2-spike-bodies`; `wrangler kv namespace delete --namespace-id <spike-kv-id> -y`; `wrangler vectorize delete <idx> -y` for both. Refuses any name that is not in the `SPIKE` set. |

Unit tests (`scripts/v2/run.test.ts`, `guard.test.ts`): every `LEGACY` value is refused in argv and in a config; `brain-v2-batch-ingest` passes under prod; every `SPIKE` name is refused under `--env prod` and every `NEW` name under `--env spike`, in argv and in a config (for example `brain-v2-spike-chunks` under prod and `brain-v2-chunks` under spike); `delete-spike` refuses a `NEW` name; a legacy read op refuses a non-GET request, a non-`SELECT` statement and any Vectorize call other than `get_by_ids`; wrong account fails; a spike artifact under `--env prod` fails and the reverse; an arbitrary `routes` entry fails; a Workflow or DO binding with `script_name` fails; a `services` entry fails; an extra or misspelled queue fails; `workers_dev: true` under prod fails; unknown op fails; missing `--env` fails; `deploy` and `secret` never run without the guard.

#### 0.3 Legacy snapshot

`scripts/v2/legacy-snapshot.ts <dir>` writes `<dir>/legacy-snapshot.json` using only read calls (GET, D1 `/query` with `SELECT`) with the 0.1 bearer: deployment and version ids for the four protected Workers; D1 info for both old databases and `SELECT * FROM d1_migrations` through REST; queue list with consumers and settings; Vectorize info and metadata indexes for the four old indexes; R2 bucket info and event notification rules for both old buckets; KV namespace list; AI Gateway list with settings; and every DNS record, route and custom domain in `hei.dev`.

```bash
bun run scripts/v2/run.ts snapshot ~/backups/the-brain/2026-12-01-pre --env prod
```

No AI baseline script is needed: the owner accepted the default limits (ruling 41), and Step 6.8 watches the gateway during recovery.

### Step 1: repository moves (no Cloudflare)

One commit:

1. `git mv apps/dashboard apps/brain`. Then `rm -rf apps/brain/dist apps/brain/.wrangler apps/brain/.turbo apps/brain/node_modules apps/dashboard` and confirm `apps/brain/.env` still has `VITE_CLERK_PUBLISHABLE_KEY`.
2. Rename the package to `@brain/app`, add `"@brain/api": "workspace:*"`, set `deploy` to `bun ../../scripts/v2/run.ts deploy --env prod`. In `biome.json:88` change `apps/dashboard/src/components/ui/**` to `apps/brain/src/components/ui/**`. Run `bun install`.
3. Replace `apps/brain/wrangler.jsonc` with the spike config from 3.1, using all-zero placeholder D1 and KV ids until Step 3 records real ones. It is the only config in the folder, so `cloudflare()` in `vite.config.ts` picks it.
4. Rename `apps/api/wrangler.jsonc` to `apps/api/wrangler.test.jsonc` and rewrite it under the test rules. Point `apps/api/vitest.config.ts` (`configPath`) and `cf-typegen` (`wrangler types -c wrangler.test.jsonc`) at it. Delete `deploy` and `deploy:staging` from `apps/api/package.json`.
5. `bun run --cwd apps/api test` passes.

### Step 2: first code cut and local gates

#### 2.1 API package (`apps/api`, `packages/db`)

- `createOAuthWorker({ basePath = "" })` in `apps/api/src/index.ts`:
  - OAuthProvider options: `apiHandlers: { [`${basePath}/mcp`]: wrap(mcpApiHandler) }`, `authorizeEndpoint: `${basePath}/authorize``, `tokenEndpoint: `${basePath}/oauth/token``, `clientRegistrationEndpoint: `${basePath}/register``.
  - `stripBase(request, basePath)` changes only the pathname: one leading `basePath` removed on a segment boundary, `basePath` alone mapped to `/`. Method, headers, body stream, signal and query stay. It wraps `defaultHandler.fetch` and the MCP handler (which keeps the original `ctx`). `resolveExternalToken` applies it before its regex at `:922`. With `basePath = ""` it is a no-op.
- `CreateAppOptions.meet?: boolean`, default `true`, so the unchanged `apps/api` suite still mounts the route. With `meet: false`, `createApp` skips both `mountMeet` (`index.ts:337`) and the `isMeetPath` auth exemption (`:300`), so `/ingest/meet` is handled like any unknown path: 401 without a bearer, 404 with one. Deleting the Meet code is a later cleanup.
- `apps/api/src/lib.ts` exports `createOAuthWorker`, `scheduled`, `queue`, `BrainMCP` and the five Workflow classes. Add `"exports": { ".": "./src/index.ts", "./lib": "./src/lib.ts" }` to `apps/api/package.json`.
- `queue()` dispatches on suffix and throws on an unknown queue name.
- `src/oauth/authorize.ts:126,164`: `fetch('authorize/orgs')` and `fetch('callback')`.
- `src/vault-dav/index.ts:274`: `hrefRoot` gets the prefix `davBase(env)` (ruling 5).
- Ruling 7 URL changes, including removing `NOTION_REDIRECT_URI` from `notion/oauth.ts:19`, `notion/index.ts:21` and `apps/api/src/notion/routes.ts:15,85`.
- `packages/db/src/auth/tokens.ts`: `Uint8Array<ArrayBuffer>` return types.

#### 2.2 Merged Worker (`apps/brain`)

- `src/server/api-fetch.ts`: an `AsyncLocalStorage<ApiFetch>` and `getApiFetch()`, which throws outside a request.
- `src/server.ts`:
  - At module scope: `const apiWorker = createOAuthWorker({ basePath: "/api", meet: false })`.
  - `fetch(request, env, ctx)`:
    1. `/.well-known/oauth-authorization-server`, `/.well-known/oauth-protected-resource` and `/.well-known/oauth-protected-resource/*` go to `apiWorker.fetch(request, env, ctx)` unchanged.
    2. `/api`, `/api/*`, `/mcp` and `/mcp/*` go to `apiWorker.fetch(request, env, ctx)`.
    3. Everything else runs `startHandler.fetch(request)` inside `apiFetchStorage.run(apiFetch, ...)`, where `apiFetch(path, init)` keeps path and query and calls `apiWorker.fetch(new Request(`${origin}/api${path}`, init), env, ctx)`.
  - `export default { fetch, scheduled, queue }` and named re-exports of `BrainMCP` and the five Workflow classes from `@brain/api/lib`.
- Replace the four `env.BRAIN_API.fetch` sites with `getApiFetch()`: `src/server/brain.ts:56,96` (tRPC link URL becomes `/trpc`), `src/server/fns.ts:455,731`, `src/routes/wiki-media.$id.tsx:29`. Keep the Clerk JWT bearer and `x-brain-tenant` headers. Delete `apiUrl()` and every `BRAIN_API_URL` read.
- `src/components/TenantIndicator.tsx:10`: `${window.location.origin}/mcp/${tenant}`.
- `clerkMiddleware` stays in `src/start.ts`, so it never sees `/api/*` or `/.well-known/*`.

#### 2.3 Local gates

- S1, entry and build. Pass: `bun run --cwd apps/brain build` succeeds; `dist/server/wrangler.json` has `main` set to the built entry; the built entry exports `BrainMCP`, the five Workflow classes and a default with `fetch`, `scheduled` and `queue`; `grep -rl "workers-oauth-provider\|hono" apps/brain/dist/client` finds nothing; under `vite dev`, `/` and `/api/health` answer. Fallback: `src/worker.ts`.
- S2, request context (local half). Pass: under `vite dev`, a server function calling `brainCall` and the `wiki-media` route both reach `apiFetch` (documents list, a media 404). Fallback: thread Start's request context into `brainCall`.
- S3, types. Pass: `bun run check` at the repo root. Fallback: `apps/brain/tsconfig.worker.json`.

### Step 3: remote spike

All commands use `--env spike`. Record results in `docs/reviews/single-worker-plan/spike.md`.

#### 3.1 Spike config

`apps/brain/wrangler.jsonc` has the shape of 5.2 with: `name: "brain-v2-spike"`, `brain-v2-spike*` resources, `workers_dev: true`, no `routes`, `"triggers": { "crons": [] }`, `AI_GATEWAY_ID: "default"`, `DASHBOARD_URL` set to the spike's workers.dev origin and `API_URL` to that origin plus `/api`.

#### 3.2 Create and deploy

```bash
bun run scripts/v2/run.ts preflight --env spike
bun run scripts/v2/run.ts create --env spike      # record ids in resources.ts and wrangler.jsonc
bun run scripts/v2/run.ts migrate --env spike     # 0000 to 0014 now; 0015 lands in Step 4
bun run scripts/v2/run.ts deploy --env spike
bun run scripts/v2/run.ts secret CLERK_SECRET_KEY --env spike
bun run scripts/v2/run.ts secret DEVICE_FLOW_SECRET --env spike
```

#### 3.3 Gates, in this order

Nothing signs in to the spike before S6 finishes, because a sign-in writes `orgs` and `memberships` (ruling 36).

- S4, size and startup. Pass: deploy succeeds, no startup error, gzip size under 10 MB. Record size and startup time. Fallback: stop; owner decides (trim the dashboard bundle or split the Worker again).
- S6a, atomicity probe. Write `probe.sql` with `CREATE TABLE s6_probe(a); INSERT INTO s6_probe VALUES (1); INSERT INTO s6_no_such_table VALUES (1);` and run it with `d1-run`. If `SELECT count(*) FROM s6_probe` fails or returns 0, nothing persisted and the retry rule is "rerun the file". If it returns 1, the generator also writes `$D/recovery/<file>.undo.sql` per forward file (`DELETE FROM <t> WHERE rowid BETWEEN <first> AND <last>`, which fires the delete triggers), and the rule is "run the undo file, then rerun". Then `d1-run` a file with `DROP TABLE IF EXISTS s6_probe;`.
- S6, D1 rehearsal. Generate from `~/backups/the-brain/2026-12-01/d1-the-brain.sqlite` into `~/backups/the-brain/spike-sql` (6.2), load with `d1-load-manifest`, take a fresh read-back with `readback ~/backups/the-brain/spike-readback-<timestamp>.sqlite`, then run `check postload-d1` (the D1 part of 6.4 only: rows, hashes, sequence, FTS, intra-D1 orphans). Pass: no "Statement too long"; checks pass; entity rowid 2323 byte-equal; load time recorded. Fallback for oversized rows: `d1-param-insert` through REST `/query` with bound `params`.
- S2, request context (remote half). Pass: the local checks on workers.dev, plus a dashboard `think` call whose token-spend row appears in D1 after the response (`waitUntil`).
- S5, runtime. Pass: one Workflow instance completes; a message on `brain-v2-spike-backfill` reaches `handleBackfillQueue`; the full MCP OAuth flow from Claude Code completes with consent and org picker; an MCP session on `/mcp/<tenant>` initializes, calls a tool, reconnects and calls again; an 8 MB DAV `PUT` and an 8 MB signed-upload `PUT` arrive byte-identical. Fallbacks: prefix the four MCP sites; buffer the body in `stripBase` only for DAV and upload paths.
- S7, Vectorize. Pass: `get_by_ids` with the 0.1 bearer on `brain-chunks` returns `values` and `metadata` (record whether `namespace` comes back and the largest accepted batch). An NDJSON upsert with `namespace` into `brain-v2-spike-chunks`, then a namespaced query with a `visibility` filter, returns the vector. Fallback if `values` are missing: stop; owner decides on re-embedding.
- S8, R2. Pass: a REST object `PUT` to bucket `brain-v2-spike-bodies` with `Content-Type: image/png` shows that type when the object is read back. No request goes to any legacy bucket.
- S9: withdrawn by owner decision (there is no read-only token to test).

The spike stays up for gate S12 in Step 4.

### Step 4: finish code, tests and the load gate

#### 4.1 CLI and Obsidian

- `DEFAULT_API_URL = "https://brain.hei.dev/api"` (`apps/cli/src/config.ts:18`). Add `assertNonLegacyApiUrl(apiUrl)` to `config.ts`, refusing a host ending in `.workers.dev` with `run: brain auth login --api https://brain.hei.dev/api`. Call it after precedence in `resolveSession` (`session.ts:71`) and after `applyGlobals(...)` in `handleTokenLogin` and `handleDeviceLogin` (`commands/auth.ts:50,89`), before any request. Do not call it in `getProfile` or `redactProfile`, so `brain auth status`, `whoami` and `logout` still work on a legacy config, and `brain auth login --api https://brain.hei.dev/api` repairs it.
- Obsidian: `apiBaseUrl` default and placeholder (`apps/obsidian-plugin/src/settings.ts:16,40`), `manifest.json` and README links, then `bun run --cwd apps/obsidian-plugin build` to regenerate `main.js`.

#### 4.2 Audit exporter

`readAuditSince` takes a compound cursor and queries `at > c.at OR (at = c.at AND id > c.id)` ordered by `(at, id)`; `auditExport` returns `"<at>:<id>"` of the last row. The KV reader (`sessions/idle.ts:76-80`) parses a plain decimal as `(at, +infinity)`. Tests: a tie split across a page boundary exports every row once; an old decimal cursor behaves as before.

#### 4.3 Ingest and recovery (ruling 40)

Migration `packages/db/drizzle/0015_ingest_recovery.sql`, generated with drizzle-kit, adds to `documents`: `ingest_workflow_id text`, `ingest_payload text`, `ingest_attempts integer NOT NULL DEFAULT 0`, `ingest_error text`. Update `schema/content.ts`. Only the new deployment ever applies it.

New scoped methods:

- `ScopedVectorize.upsertBatch(vectors: ScopedUpsert[])` (`packages/db/src/scoped/vectorize.ts`), one `index.upsert` call.
- `ScopedDB.claimIngest(docId, owner, payload)`, `ScopedDB.ownsIngest(rootId, owner)`, `ScopedDB.fencedUpdateDocuments(docIds, rootId, owner, patch)`, `ScopedDB.updateChunkEmbeddings(chunkIds, rootId, owner, patch)` and `ScopedDB.markIngestFailed(docIds, rootId, owner, error)`. The owner lives only on the root document; part documents are fenced through it. Every fenced write adds `AND EXISTS (SELECT 1 FROM documents WHERE id = :root AND tenant_id = :tenant AND ingest_workflow_id = :owner)` and returns whether rows changed.

The pipeline in `packages/db/src/ingest.ts` is split into plain phase functions: `planAndInsertChunks`, `embedBatch`, `finalizeParts` and `markFailed`. `runBatchIngestCore` (the inline path used by local runs and the unchanged `apps/api` suite) claims with owner `inline-<uuid>` and calls the phases in sequence. The Workflow calls the same phases, one per step, so the tests exercise the phases directly.

`BatchIngestWorkflow` (`apps/api/src/workflow.ts`), every step with `retries: { limit: 5, delay: "15 seconds", backoff: "exponential" }` (about 8 minutes worst case per step):

1. `claim`: sets `ingest_workflow_id = event.instanceId`, `ingest_payload = JSON(event.payload)`, `status = 'processing'`, `updated_at = now` (last writer wins).
2. `chunk`: checks `ownsIngest`, then reads R2, chunks and plans parts. `resolvePartOwners` reuses an existing child part found by slug `${baseSlug}-pN` instead of inserting again. For each planned chunk it compares the existing row by id: if content, visibility, team, user and scope match and the row has `embedded_at` set with the current model, the chunk is reused. If any existing row differs, it hard-deletes the family's chunks and vectors (as `supersede` does) and inserts fresh rows. Returns only part ids, chunk ranges and counts, never bodies, so step output stays far below the 1 MiB cap.
3. `embed-<i>`, one per batch of `EMBED_BATCH_SIZE` (50) chunks needing embedding: checks `ownsIngest` before inference and again right before `upsertBatch`, then calls `upsertBatch` once and the fenced `updateChunkEmbeddings` once, and touches `updated_at` (heartbeat, which also keeps `syncBackingDoc`'s 15-minute in-flight window from re-dispatching a long run). It validates one 1024-value vector per chunk. A 40041 retries this step only, so re-inference is bounded to 50 chunks. Vectors are not passed between steps: 50 vectors of 1024 floats as JSON are about 1 MB.
4. `finalize`: fenced. Each part becomes `indexed` with preview and count, `ingest_error = NULL`.
5. `extract-<docId>` for the root and each part when `skipEntityExtraction !== true`: non-fatal, as `apps/api/src/ingest.ts:72-78` does today.

Steps 2 to 4 are wrapped: on final failure, or on empty or unsupported input, `step.do("mark-failed")` sets root and parts to `failed` with `ingest_error`, fenced, then the instance ends. A failed ownership check in any step ends the instance quietly: a newer owner exists.

Sweeper `packages/db/src/ingest-sweeper.ts`, called first in the 5-minute `scheduled` with injected `BATCH_INGEST` and `DREAM` handles. Per tenant it uses `principalFromMessage(env, { tenantId })` (user `system`, role member); recovered chunks take their user from the page or the original chunks, and audit rows show `system`.

- Candidates: live root documents (`deleted_at IS NULL AND parent_document_id IS NULL`) in `pending` or `processing` with `COALESCE(updated_at, created_at)` older than 30 minutes. Rows with no timestamp are reported, not touched. Split children are handled through their root.
- Owner check: if `ingest_workflow_id` is set, call `BATCH_INGEST.get(id).status()`. `queued`, `running`, `paused`, `waiting` or `waitingForPause`: skip. `unknown`: skip, unless `updated_at` is older than 6 hours. `errored`, `terminated`, or `complete` with the document not final: eligible. If `get` throws (the docs say it throws when the id does not exist or is invalid, without telling the cases apart), the document is eligible. This is safe because a new claim fences out any old run that is in fact alive; the cost is at most one duplicate batch of inference. With no owner recorded, the document is eligible after 60 minutes.
- Backoff: eligible only when `updated_at` is older than `30 minutes * 2^ingest_attempts`. After 3 attempts the sweeper sets the root and parts to `failed` with `ingest_error = "sweeper: gave up after 3 attempts"`.
- Claim: a conditional update sets `ingest_workflow_id = "sweep-<docId>-<n>"` and `ingest_attempts = n`, only if `ingest_workflow_id` still holds the observed value and the status is still `pending` or `processing`. It does not touch `updated_at`. Losing the race means skip. Then dispatch (below) creates the instance with that id. If `create` throws because the id exists, treat it as dispatched.
- Inputs:
  - `source_kind = 'page'`: after the claim, run `syncBackingDoc(services, source_id, runIngest)` with a `runIngest` that creates the instance under the claimed id. Because the claim leaves `updated_at` alone, `syncBackingDoc` still sees the doc as stuck and takes its supersede path. This is the wiki path, so visibility, team, user, scope, path and `skipEntityExtraction` come from the live page. If the page is missing or deleted, call `deleteBackingDoc` (the canonical cascade) instead.
  - Otherwise, with `ingest_payload` set: reuse it.
  - Otherwise (copied documents): derive `r2Key` from `body_r2_key`, `contentType` by the `reprocess_document` rule, `scope` and `path` from the row, and `visibility`, `teamId`, `userId` from the document's existing chunks. Fail closed (`failed`, with the reason in `ingest_error`) if there are no chunks, if the chunks disagree on tier, if `origin` is not null, or if the R2 body is missing.
- Budget: at most 3 sweeper-owned instances (`ingest_workflow_id LIKE 'sweep-%'` on a non-final document) in flight, and at most 20 status checks per tick.
- Re-embed: `runReembedSweep` skips its tick while any sweeper-owned instance is in flight. `findCandidates` and `getCandidate` (`packages/db/src/backfill/reembed.ts:81-97`) exclude chunks whose document is `pending`, `processing` or `failed`.
- Dream: ruling 44.

Tests:

- Ingest: a fake index throwing 40041 on the first N upserts ends `indexed`, calls `upsertBatch` once per batch, and calls inference again only for the failed batch; an always-throwing index ends `failed` with `ingest_error`, parts included; a retried `chunk` step after a split reuses the child parts; a reused copied document makes no inference call; a step after a newer claim writes nothing; entity extraction runs for root and parts and is skipped for `skipEntityExtraction`.
- Sweeper: a live owner is skipped; an `unknown` status is skipped until 6 hours; a throwing `get` makes the doc eligible and the old run is then fenced out; two overlapping ticks dispatch once; a duplicate-id `create` is treated as dispatched; soft-deleted documents and split children are never selected; using the real `syncBackingDoc`, a stuck private wiki page's backing doc is dispatched and re-ingested `private` with its author; an agent page keeps `skipEntityExtraction`; a copied document with mixed-tier chunks fails closed; the third failed attempt ends `failed`; the in-flight cap holds; re-embed skips while recovery runs; Dream rows follow ruling 44.

#### 4.4 Routing and URL tests

- `apps/api/test/api-prefix.test.ts` builds `createOAuthWorker({ basePath: "/api", meet: false })` with MCP at `/mcp` and covers both discovery documents, `/api/register`, consent HTML with the relative fetches, `/api/authorize/` returning 404, `/api/authorize/orgs`, `/api/callback`, stateless `/mcp`, `/mcp/<tenant>`, an invalid slug, `/api/mcp` 404, `/mcpx` and `/api/mcpx` not 200, `/api/device_authorization`, `/api/token`, `/api/trpc`, PROPFIND hrefs under `/api/dav/`, DAV PUT, GET and DELETE, OPTIONS with `Authorization, Depth, Destination`, `/api/uploads/<token>`, `/api/ingest/meet` not routed (404 with a valid bearer), `/api/health`, and `queue()` throwing on `other-queue`.
- `apps/brain/test/router.test.ts`: each prefix reaches the right handler; `/`, `/documents`, `/sessions/x`, `/wiki/x`, `/graph` and `/cli/activate` reach Start.
- CLI tests: a legacy URL from flag, `$BRAIN_API` and profile is refused; `whoami` and `logout` work on a legacy profile; `auth login --api https://brain.hei.dev/api` succeeds over a legacy profile.
- `scripts/legacy-urls.test.ts` fails if `dominik-fretz.workers.dev` appears in `apps/*/src`, `apps/*/public` or `packages/*/src` (tests and docs excluded). The bare `.workers.dev` suffix used by the refusal is allowed.
- The existing `apps/api` suite stays unchanged. `bun run check` passes.

#### 4.5 Gate S12: final code on the spike

1. `migrate --env spike` (applies 0015). Assert `PRAGMA table_info(documents)` on the spike lists the four new columns.
2. Sign in a throwaway Clerk test user on the spike; its personal org is the load-test tenant.
3. Get a bearer for that tenant: an API key minted with the existing `mint_api_key` op, or the test user's Clerk session token.
4. `scripts/v2/ingest-load.ts` generates five different synthetic transcripts of about 300 KB each (distinct bodies, so fingerprint dedup does not fold them) and posts them at the same time to `POST /api/documents` with `Content-Type: text/markdown` and that bearer. `POST /api/ingest` cannot take them, because it caps a body at 256 KiB (ruling 42). The script records the five document ids from the responses and reads each Workflow instance id from `documents.ingest_workflow_id`.
5. Pass: each of the five documents is `indexed` with `chunk_count > 0`, its own instance is `complete`, none of the five instances errored, and no document of that tenant is in `pending` or `processing` after 30 minutes.

S12b, the sweeper on real copied rows. The spike holds the 2026-12-01 copy from S6, including the stuck documents. To keep AI spend small, `d1-run` a file on the spike that soft-deletes every stuck live root except two: one pending private wiki backing doc and one processing transcript. The copied `queued` Dream row stays. Add `"triggers": { "crons": ["*/5 * * * *"] }` to the spike config (the guard allows exactly this for spike during S12b) and deploy. Pass within 90 minutes: the wiki doc is `indexed`, its chunks are `private` with the page author; the transcript is `indexed` or `failed` with `ingest_error` (vectors were not copied to the spike, so either outcome shows the path ran); the Dream row is `failure` with `lost dispatch`; no sweeper-owned instance errored without its document being marked. Then set `"crons": []` and deploy.

Then `bun run scripts/v2/run.ts delete-spike --env spike`.

### Step 5: provision production

#### 5.1 Create

```bash
bun run scripts/v2/run.ts preflight --env prod
bun run scripts/v2/run.ts create --env prod       # record ids in resources.ts
```

#### 5.2 Production config

`apps/brain/wrangler.jsonc`:

- `name: "brain-v2"`, `main: "src/server.ts"`, `account_id` as above, `compatibility_date: "2026-06-01"`, `compatibility_flags: ["nodejs_compat", "nodejs_compat_populate_process_env"]`, `observability: { enabled: true }`, `workers_dev: false`, `preview_urls: false`, `"triggers": { "crons": [] }`. No `routes`.
- Bindings: `DB` (D1 `brain-v2`, `migrations_dir: "../../packages/db/drizzle"`), `BODIES` (`brain-v2-bodies`), `OAUTH_KV` (`brain-v2-oauth`), `AI`, `CHUNK_INDEX` (`brain-v2-chunks`), `ENTITY_INDEX` (`brain-v2-entities`).
- Queues: producers `BACKFILL_QUEUE`, `REEMBED_QUEUE`, `VAULT_EVENTS_QUEUE`, `NOTION_EVENTS_QUEUE` on the four `brain-v2-*` queues; consumers on the same four with today's settings (batch 10, timeout 30, retries 5, retry delay 30, concurrency 10, 1 for notion-events, DLQ `<queue>-dlq`).
- Workflows `brain-v2-batch-ingest`, `brain-v2-session-promote`, `brain-v2-entity-extraction`, `brain-v2-enumerator`, `brain-v2-dream`, same bindings and class names as today.
- `durable_objects.bindings: [{ "name": "BRAIN_MCP", "class_name": "BrainMCP" }]`, `migrations: [{ "tag": "v1", "new_sqlite_classes": ["BrainMCP"] }]`.
- Vars: `CLERK_FRONTEND_API = "electric-bonefish-70.clerk.accounts.dev"`, `CLERK_PUBLISHABLE_KEY` (same `pk_test_...` as today), `AI_GATEWAY_ID = "default"`, `AI_PROVIDER = "@cf"`, `API_URL = "https://brain.hei.dev/api"`, `DASHBOARD_URL = "https://brain.hei.dev"`.
- Not set: `services`, `BRAIN_API_URL`, `HB_*`, `NOTION_*`, `OPENAI_*`, `MEET_*`.

#### 5.3 Migrate, deploy, attach, secrets

```bash
bun run scripts/v2/run.ts migrate --env prod          # applies 0000 to 0015
bun run scripts/v2/run.ts deploy --env prod
bun run scripts/v2/run.ts attach-domain --env prod
bun run scripts/v2/run.ts secret CLERK_SECRET_KEY --env prod    # owner pastes the dev-instance key
openssl rand -base64 32 | bun run scripts/v2/run.ts secret DEVICE_FLOW_SECRET --env prod
```

#### 5.4 Gate S11: withdrawn

Withdrawn by owner decision. There is no per-Worker deploy token; every deploy uses the existing login through the runner.

#### 5.5 Gate S10: Clerk on the real host

Pass: `curl -fsS https://brain.hei.dev/api/health` returns `{"status":"ok"}`; sign-in at `https://brain.hei.dev` reaches the empty dashboard; `https://brain.hei.dev/api/authorize?...` from a Claude Code MCP add shows Clerk sign-in and reaches the org picker. Fallback: the owner adds `https://brain.hei.dev` to allowed origins and redirect URLs on `electric-bonefish-70` (additive) and retries. This sign-in provisions an org and membership; 6.1 resets them.

### Step 6: copy the data

#### 6.1 Final export

Take the final export when ready, away from 03:00 UTC. Before it, install the new CLI (`bun run --cwd apps/cli install:local`), which refuses the old URL, so hooks stop writing to the old Worker. No other client needs to be paused. Writes that reach the old side after this export, from connectors, Remotely Save, the Obsidian plugin or the old Worker's crons, are not carried over.

```bash
D=~/backups/the-brain/$(date -u +%F)-final; mkdir -p "$D"
bun run scripts/v2/run.ts export-legacy "$D" --env prod
bun run scripts/v2/run.ts check precopy-assert "$D" --env prod
```

`precopy-assert` fails unless: `$D/d1.sqlite-wal` is empty or absent and `PRAGMA integrity_check` is ok; `notion_connections`, `facts`, `sessions` and `session_turns` are empty; no BLOB value exists; no manifest object has custom metadata or a multipart etag; every exported base table and column exists in D1 `brain-v2` (REST); every base table in D1 `brain-v2` has 0 rows. If not, it writes `$D/recovery/reset.sql` (`PRAGMA defer_foreign_keys = on;` then `DELETE FROM <table>;` per base table); run it with `d1-run` and rerun the assertion. It also prints the live root documents in `pending` or `processing` (58 in the 2026-12-01 backup), the soft-deleted ones it will ignore (13), any rows with no timestamp, and Dream rows in `queued` or `running`.

#### 6.2 Generate SQL

`bun run scripts/v2/d1-gen.ts "$D/d1-the-brain.sqlite" "$D/sql"` opens the file with `immutable=1` and writes one file per table, split at 20 MB, each starting with `PRAGMA defer_foreign_keys = on;`, plus `$D/sql/manifest.txt` listing them in load order. Rules:

- every base table except `d1_migrations`, `sqlite_sequence`, `_cf_*` and FTS tables;
- one plain `INSERT` per row with an explicit column list and `rowid` for rowid tables; no `OR REPLACE` or `OR IGNORE`;
- statements measured in UTF-8 bytes after escaping; above 90,000 bytes, oversized TEXT columns become `''` followed by `UPDATE` pieces of at most 80,000 bytes, split on character boundaries; stop if an oversized column is not TEXT;
- if S6a showed partial application, undo files go to `$D/recovery/`, never into `$D/sql/` or the manifest.

#### 6.3 Load D1

```bash
bun run scripts/v2/run.ts d1-load-manifest "$D/sql" --env prod
```

On failure, apply the S6a retry rule to that file only (`d1-run "$D/recovery/<file>.undo.sql"` if needed), then rerun the command; files already in `loaded.log` are skipped.

#### 6.4 Verify D1

```bash
bun run scripts/v2/run.ts readback "$D/brain-v2-readback-1.sqlite" --env prod
bun run scripts/v2/run.ts check postload-d1 "$D" --env prod
```

Each verification run uses a new read-back file name. `postload-d1` checks:

- per copied table: equal row count, and equal SHA-256 over the exported columns only, serialized as JSON in rowid order (primary-key order for WITHOUT ROWID tables). The four 0015 columns are excluded and must hold their defaults;
- `max(seq)` per name in `sqlite_sequence` equals `max(id)` (`page_revisions` at least 2020);
- FTS on D1 `brain-v2` itself through REST: `count(*)` of `chunks_fts_docsize`, `entity_fts_docsize`, `facts_fts_docsize` equals base counts, and ten fixed `MATCH` queries per FTS table return the same rowids as on `$D/d1.sqlite`;
- orphans inside D1 (chunks without a document, `entity_mentions` without entity or chunk, `page_revisions` without a page), comparing with `$D/d1.sqlite`; only new orphans fail.

This must pass before 6.6 changes any chunk row.

#### 6.5 R2

```bash
bun run scripts/v2/run.ts r2-upload "$D/r2" --env prod
bun run scripts/v2/run.ts check postload-r2 "$D" --env prod
```

`r2-upload` uploads every manifest object to `brain-v2-bodies` under the same key with a REST object `PUT`, setting `Content-Type` from `http_metadata.contentType` when present. `postload-r2` lists the new bucket and compares key set and sizes, compares each single-part etag with the local MD5 (downloading and hashing any object whose new etag contains `-`), and checks that every `documents.body_r2_key` resolves to `<tenant_id>/<body_r2_key>` in the new bucket, with only orphans new against `$D/d1.sqlite` failing.

#### 6.6 Vectorize

```bash
bun run scripts/v2/run.ts vectors-copy "$D" --env prod
bun run scripts/v2/run.ts check postload-vectors "$D" --env prod
```

`vectors-copy`:

1. Ids from `$D/d1.sqlite`: live embedded chunks and live, unmerged, embedded entities (ruling 22).
2. Reads `brain-chunks` and `brain-entities` with `get_by_ids`, in batches of the size measured in S7, at most 3 requests per second, checkpointing to `$D/vectors.progress.json`.
3. Sets `namespace` (ruling 23) and stops on a mismatch.
4. Upserts NDJSON batches of 500 and polls index info until the processed mutation equals the last `mutationId`.
5. Reads every upserted id back from the new index.
6. Writes `$D/vectors.report.json` (requested, returned, upserted, read back, missing ids).
7. For missing chunk ids, writes `$D/recovery/vector-gaps.sql` (`UPDATE chunks SET embedded_at = NULL WHERE id IN (...)`) and records the expected count.

Run `d1-run "$D/recovery/vector-gaps.sql"`. `postload-vectors` then checks returned = upserted = read back, and on a fresh read-back that exactly the listed chunk ids, and no others, changed from 6.4: their `embedded_at` is NULL. Entity gaps are listed and accepted.

#### 6.7 Audit coverage and cursor

```bash
bun run scripts/v2/run.ts audit-cursors "$D" --env prod
```

Per tenant, `audit-cursors` collects the ids in `$D/r2/objects/<tenant>/audit/**/*.ndjson` and the ids in `$D/d1.sqlite` `memory_audit`. D1 rows missing from the archives are written once, ordered by `(at, id)`, to `<tenant>/audit/<YYYY-MM>/<now>-migration-backfill.ndjson` in `brain-v2-bodies`, and the coverage check is repeated until it is complete. Archive rows with no D1 row (exported after the D1 snapshot) are recorded in `$D/audit-report.json` and kept as copied history. The KV key `audit-export-cursor:<tenant>` gets `"<at>:<id>"` of the largest `(at, id)` in D1 for that tenant. A tenant with no `memory_audit` rows gets no key.

#### 6.8 Enable crons and recover stuck work

1. Set `"triggers": { "crons": ["*/5 * * * *", "0 3 * * *"] }` and run `bun run scripts/v2/run.ts deploy --env prod`.
2. The sweeper starts on the next tick: at most 3 recoveries in flight, re-embed paused while they run. Watch the `default` AI Gateway logs (filter by the new Worker) and the old Worker's error rate in the dashboard. If the new Worker's AI calls show rate-limit or capacity errors, or the old Worker shows new AI errors, set `"crons": []` and deploy again. That pauses recovery after at most one more tick (a schedule change took several minutes to apply on the spike); it resumes after the owner decides.
3. Pass: no live root document is `pending` or `processing` (`SELECT status, count(*) FROM documents WHERE deleted_at IS NULL AND parent_document_id IS NULL GROUP BY 1`); every one of the 58 copied candidates (by id, from 6.1) is `indexed` or `failed`; every `failed` one has `ingest_error`; no sweeper-owned instance is in flight; the Dream row is `success` or `failure`. Record the drain time. Deadline: 6 hours, which covers three attempts with 30, 60 and 120 minute backoff plus run time. If documents are still open then but the open count is still falling, extend once by 3 hours; otherwise stop and report. List the `failed` documents for the owner.

### Step 7: verify on brain.hei.dev

- Discovery: `/.well-known/oauth-authorization-server` has issuer `https://brain.hei.dev` and endpoints under `/api/`; `/.well-known/oauth-protected-resource/mcp` has resource `https://brain.hei.dev/mcp`; unauthenticated `POST /mcp` returns 401 with that `resource_metadata`; `/mcpx` and `/api/mcpx` are not 200, and `/api/mcp` is 404.
- Dashboard: sign in; org switcher; documents list and detail; upload a document; wiki pages and a `/wiki-media/...` image as `image/png` or `image/jpeg`; save a wiki edit (new revision id above 2020); search and think with citations; graph, facts, memory, sessions, dreams, stats; "Copy MCP URL" shows `https://brain.hei.dev/mcp/<tenant>`.
- MCP: add `https://brain.hei.dev/mcp` in claude.ai (full OAuth, org picker) and Claude Code. Run `search`, `think`, `wiki_get_page`, `memory_set` then `memory_get`, and `create_vault_credential` (must show `https://brain.hei.dev/api/dav`). Connect to `/mcp/<tenant>`, call a tool, reconnect, call again.
- CLI: `brain auth login --api https://brain.hei.dev/api` (device flow via `/cli/activate`), `brain search`, `brain context --snapshot`, one hook capture. A profile on the old URL fails with the hint, and `brain auth status` still prints it.
- Upload: `request_upload` returns a URL under `https://brain.hei.dev/api/uploads/`; `curl` it; `complete_ingest`.
- Ingest concurrency: five long synthetic transcripts through `request_upload` and `complete_ingest` at the same time. Record their document ids and instance ids. Pass: all five `indexed`, their five instances `complete`.
- Obsidian: install the new `main.js` and `manifest.json` into `<vault>/.obsidian/plugins/brain-obsidian/`, set `apiBaseUrl` in `data.json`, test think and search. PROPFIND on `https://brain.hei.dev/api/dav/` returns hrefs under `/api/dav/`. Sync one note with Remotely Save; it drains through `brain-v2-vault-events`.
- Crons and queues: a 5-minute tick completes; no audit archive appears unless audit rows were written after the copy, and any new archive contains only rows after the cursor; one stale chunk re-embeds through `brain-v2-reembed`; the 03:00 UTC Dream run completes; all four DLQs are empty.
- Isolation: a second Clerk user sees none of the first user's data.
- Old deployment: `snapshot ~/backups/the-brain/<date>-post` and diff against `-pre`. Deployment and version ids, migration ledger, queue consumers, Vectorize metadata indexes, R2 notification rules, KV namespaces, AI Gateway `default` settings, and every pre-existing DNS record, route and custom domain must match. The only allowed addition is the `brain.hei.dev` custom domain and its record. D1 and R2 content counts may grow from old crons; report that churn separately. `v2-ledger.ndjson` lists only `NEW` and `SPIKE` targets for write ops; `LEGACY` names appear only on the legacy read ops.

### Step 8: switch over

Repoint in this order and tick each off:

1. CLI: every profile in `~/.config/brain/config.json` and any `BRAIN_API` export. `brain auth status` shows `https://brain.hei.dev/api`.
2. Claude Code hooks call `~/.local/bin/brain` with that profile.
3. MCP: claude.ai connectors and Claude Code entries point at `https://brain.hei.dev/mcp`; remove the old ones.
4. Obsidian plugin `data.json`, and Remotely Save at `https://brain.hei.dev/api/dav`. The copied vault credentials work.

Notion stays off; connecting it later needs a registration with `https://brain.hei.dev/api/notion/callback` and the four `NOTION_*` secrets. The old deployment is left as it is; this plan does not decommission it.

### Risks

- Protection comes from the guard and the runner, not from permissions. The wrangler login can write to every resource in the account, `LEGACY` included, so nothing stops a manual wrangler or REST command run outside the runner. During the window, only the runner writes to Cloudflare. The legacy read ops address `LEGACY` names by design, and only the runner's code holds them to GET, `SELECT` and `get_by_ids`.
- The copy is best effort. Writes reaching the old deployment after 6.1 are lost.
- Copied `bk_` keys and vault credentials stay valid on the old Worker. A client that is not repointed keeps writing there.
- Both Workers share the `default` AI Gateway, so recovery and the old crons draw on the same account limits. The in-Worker caps (ruling 41) keep recovery small; watch it in 6.8.
- Both deployments run Dream and the re-embed sweep, because the old deployment stays up and this plan does not stop its crons. The new side's share is visible and rate-limited on its own gateway; Workers AI neurons are billed to the same account.
- Chunk ids are deterministic (`<documentId>:<index>`, `packages/db/src/ingest.ts:66`), so vectors of different attempts share ids. A stale attempt checks ownership right before `upsertBatch`, but if a newer claim lands in the few milliseconds between that check and the upsert, the stale attempt can overwrite up to 50 live vectors with embeddings of its own chunk text. Its D1 writes are fenced and fail. The vectors are wrong only if the chunk text changed between the two attempts; `reprocess_document` repairs a document if that is ever seen.
- Gates S1, S5, S6, S7, S12 and S12b carry the real unknowns: Start entry handling, the DO transport behind the strip, D1 import of a trigger-heavy schema, the REST shape of `get_by_ids`, the stepped ingest under load, and the sweeper against real copied rows.

## Part C: decisions for the owner

None open. The owner settled every item on 2026-12-01 (revision 8).
