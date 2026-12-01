# Final plan: one Worker on brain.hei.dev

Chair: Claude Opus 5.5, 2026-12-01. Inputs: the v1 draft, three reviews, and three v2 proposals
(Opus 5.5, GPT-6.2 Sol, Gemini 4 Neon), weighted equally.

I settled disputes by reading code, `node_modules`, the wrangler 4.105.0 bundle, the Cloudflare docs
and the 2026-12-01 backup (SQLite opened with `immutable=1`, manifest read with `jq`). I also
reproduced `git mv` behaviour in a throwaway repo under the scratchpad. Nothing was written to
Cloudflare or to the repo apart from this file.

In the evidence column, "checked" means I opened that file and line myself. "Per X" means the
claim comes from proposal X and I did not re-verify it.

## Part A: rulings

| # | Issue | Options | Ruling | Evidence |
|---|---|---|---|---|
| 1 | Worker entry file | Keep `src/server.ts` (Opus, Gemini) or rename to `src/worker.ts` (GPT) | Keep `apps/brain/src/server.ts` as `main`. Spike gate S1 checks the build. Fallback: `src/worker.ts`. | Start auto-discovers `src/server.ts` as its server entry (`@tanstack/start-plugin-core` 1.171.18 `dist/esm/planning.js:77-82`, checked). The file imports `@tanstack/react-start/server-entry`, which resolves to the concrete `dist/default-entry/esm/server.js` holding a plain `createStartHandler` call (react-start 1.168.26 `package.json:64-68`, checked), so there is no import loop. Today the dashboard has no `src/server.ts`; its `main` is the package path (`apps/dashboard/wrangler.jsonc`, checked). |
| 2 | Where `/api` is handled | Strip once at the provider boundary, or thread `basePath` through Hono | Strip. The OAuthProvider gets prefixed endpoints and sees the real URL. One `stripBase()` helper removes `/api` before `defaultHandler`. Hono routes, the auth exemptions, tRPC, device flow, DAV parsing, uploads, Notion and meet stay as they are. All three proposals end here. | The provider dispatches discovery, token, register and `apiHandlers` before `defaultHandler` (`oauth-provider.js:855-890`, checked), so it must see `/api/...`. The exemption list matches unprefixed paths (`apps/api/src/index.ts:283-303`, checked). |
| 3 | MCP handler and `resolveExternalToken` | Strip there too (Opus), or prefix `BrainMCP.serve`, `createMcpHandler` and both slug regexes (GPT, Gemini) | Strip there too, using the same helper. The MCP handler gets a stripped Request and the original `ctx`, which carries `props`. `resolveExternalToken` runs its regex on the stripped pathname. Spike gate S5 tests the DO transport. Fallback: prefix the four sites. | Sites: `apps/api/src/mcp/oauth-handler.ts:47,52,62` and `apps/api/src/index.ts:922`, checked. Unverified: whether the DO transport echoes a path back to the client (an SSE-style endpoint event would carry the stripped path). Gate S5 decides. |
| 4 | Consent page fetches | Relative URLs (Opus, GPT) or an injected `${basePath}` (Gemini) | Relative: `fetch('authorize/orgs')` and `fetch('callback')`. The page at `/api/authorize` then calls `/api/...`, and the old code's `/authorize` still calls `/...`. No plumbing needed. | `apps/api/src/oauth/authorize.ts:72,126,164`, checked. Unverified: that Hono's default strict routing makes `/api/authorize/` (trailing slash, where relative URLs would resolve wrongly) a 404. The prefix test asserts it. |
| 5 | WebDAV hrefs | Prefix taken from `env.API_URL` (Opus), or pass `basePath` into `mountVaultDav` (Gemini) | Prefix `hrefRoot` with `new URL(env.API_URL).pathname`, trailing slash removed. `API_URL` stays the single source of truth for public URLs, which `vault/ops.ts` and upload URLs already use. Path parsing needs no change after the strip. | `apps/api/src/vault-dav/index.ts:263-274`, checked. No MOVE or COPY handler exists; `Destination` only appears in the CORS list (`:168`), so no header rewrite is needed. |
| 6 | DAV queue message `bucket: "the-brain-bodies"` | Parameterize (Gemini) or leave (Opus) | Leave it. Nothing reads it. | `vault-dav/index.ts:451,476` write it. In `apps/api/src/vault-events/` the field appears only in the type (`consume.ts:46`), checked. |
| 7 | Other hard-coded old URLs | | Fix them all: `packages/db/src/vault/ops.ts:31` becomes `${env.API_URL}/dav`. Notion's redirect URI comes from `${env.API_URL}/notion/callback` in `notion/oauth.ts:19,128`, `notion/ops.ts:140` (which passes it to `buildNotionAuthorizeUrl`) and `apps/api/src/notion/routes.ts:85`. `TenantIndicator.tsx:10` builds the URL from `window.location.origin`. New defaults go in `apps/cli/src/config.ts:18` and `apps/obsidian-plugin/src/settings.ts:16,40`. | Grep for `workers.dev` across `apps/*/src` and `packages/*/src`, checked. |
| 8 | Queue dispatch | Parameterized names (Gemini, GPT) or suffix match (Opus) | Suffix match on `-backfill`, `-reembed`, `-vault-events` and `-notion-events`, throwing on anything else. It works for `brain-*` and `brain-v2-*` with no config. Opus's log says the code already uses `endsWith`. That is wrong: it uses `===`, so this is a code change. | `apps/api/src/index.ts:844-851`, checked. |
| 9 | Folder strategy | Keep `apps/dashboard` with a second config (GPT's review), or `git mv apps/dashboard apps/brain` (all three proposals; GPT's proposal reversed its review because the Vite plugin defaults to the folder's config) | `git mv`. Opus assumed the untracked `dist/`, `.wrangler/` and `.env` stay behind. They do not: `git mv` renames the whole directory. So the step deletes `apps/brain/dist` and `apps/brain/.wrangler` right after the move and keeps `.env`. | Reproduced in a scratch repo: untracked `.wrangler/` and `.env` moved. `apps/dashboard/.wrangler/deploy/config.json` redirects to `dist/server/wrangler.json`, which deploys `brain-dashboard`, checked. |
| 10 | `apps/api/wrangler.jsonc` | Replace with a test-only config and delete the deploy scripts (Opus), or keep it and rename the scripts (Gemini) | Replace it with `apps/api/wrangler.test.jsonc` (placeholder ids, no `account_id`, `brain-test-*` names, no `services`, no `triggers`), and delete `deploy` and `deploy:staging`. A bare `wrangler deploy` in `apps/api` would otherwise redeploy `brain-api` with the changed code. | `apps/api/package.json:9-10` and `vitest.config.ts` (`configPath: "./wrangler.jsonc"`), checked. `git worktree list` shows three more checkouts with the legacy configs (`.claude/worktrees/pensive-moser-b6da9f`, `../the-brain-wt/ai-os-content`, `../the-brain-wt/cp-beats`). Repo edits alone cannot remove every deploy path, so credential control (ruling 11) is mandatory. |
| 11 | Safety model | Allowlisted runner plus scoped tokens on the same account (Opus, Gemini, GPT's default), or a separate Cloudflare account (GPT's escalation) | Same account. All writes go through a closed runner with named operations (GPT's shape, with Opus's concrete checks). Reads from old resources use a read-only token. R2 writes use an S3 token scoped to `brain-v2-bodies`. After the first deploy, deploys use a token scoped to the Worker `brain`. A broad setup token exists only during provisioning and the copy, and is then revoked. No ambient `wrangler login` during the window. The separate-account option goes to Part C. | Docs: per-Worker API token roles exist (changelog 2026-09-15). Creating a Worker needs product-level Admin, and custom domains do not support per-Worker roles (`workers/authorization/workers`). D1 `/query` needs D1 Edit to write (D1 release notes 2025-05-02). Wrangler resolves a D1 name that is not in the given config account-wide (`cli.js:230301-230336`, per Opus). |
| 12 | Deploy artifact | | Always run `wrangler deploy --config apps/brain/dist/server/wrangler.json` after `vite build` and a guard over that file. An explicit `--config` skips the `.wrangler/deploy/config.json` redirect, so the file we check is the file that ships. | `cli.js:2942-2952` (explicit config returns `redirected: false`), checked. |
| 13 | Clerk build env and flags | | `nodejs_compat` plus `nodejs_compat_populate_process_env`. `VITE_CLERK_PUBLISHABLE_KEY` in `apps/brain/.env` at build time. `CLERK_PUBLISHABLE_KEY` and `CLERK_FRONTEND_API` as vars, `CLERK_SECRET_KEY` as a secret. Unanimous. | `apps/dashboard/wrangler.jsonc:6`, `src/start.ts:19-21`, `src/env.ts:29`, checked. |
| 14 | Dashboard-to-API calls | `apiWorker.fetch` with the prefixed URL (Opus, GPT), or `honoApp.fetch` directly through AsyncLocalStorage (Gemini) | `apiFetch(pathOrUrl, init)` calls `apiWorker.fetch(new Request(origin + "/api" + path, init), env, ctx)` with the real `env` and `ctx`. `src/server.ts` passes it through Start's request context. Internal and external callers then share one path. The provider's `env.OAUTH_PROVIDER` assignment lands on the real fetch `env`, exactly as it does in production today. Spike gate S2 checks it. Fallback: Gemini's AsyncLocalStorage holder. | Start forwards `requestOpts.context` to server functions and route handlers (`start-server-core/dist/esm/createStartHandler.js:219,274,282,352`, checked). Assignment: `oauth-provider.js:887`, checked. |
| 15 | DOM vs workers-types collision | Split tsconfig first (Opus), or fix types first (GPT, Gemini) | Fix types first: `Uint8Array<ArrayBuffer>` returns in `packages/db/src/auth/tokens.ts`. Add `apps/brain/tsconfig.worker.json` only if spike gate S3 shows further collisions. | `apps/dashboard/src/server/brain.ts:8-15` documents the clash (per Gemini). |
| 16 | D1 load path for oversized rows | One `--file` path with `UPDATE ... \|\|` splitting (Opus), or `--file` plus parameterized REST `/query` (Gemini, GPT) | One path, `wrangler d1 execute --file`, with Opus's split. A row whose escaped INSERT passes 90,000 bytes is inserted with its large TEXT columns empty. It is then filled by `UPDATE t SET c = c \|\| '<piece>' WHERE rowid = N` in pieces of at most 80,000 bytes. Every write then goes through one guarded op. Spike gate S6 proves it. Fallback: bound-parameter REST `/query` for those rows only. | Largest rows in raw column bytes, before escaping (checked): `entities` rowid 2323 = 237,523, 2282 = 89,891, 2263 = 75,656, 2400 = 75,511, 2255 = 73,828; `memory_audit` 36048 = 77,431; `pages` 49 = 68,443; `page_revisions` 114 = 68,318. No BLOB values in any table. D1 caps a statement at 100 KB, including inside `--file` (D1 limits and import docs). |
| 17 | FTS triggers | Keep them, or drop, load and rebuild | Keep all nine and run no `rebuild`. Unanimous across the proposals. Verify with `*_fts_docsize` counts and MATCH results queried on `brain-v2` itself through REST, because the local read-back rebuilds FTS and would always pass. | `packages/db/drizzle/0001_fts5_and_expression_indexes.sql:21-56`, checked. |
| 18 | FK and load order | FK-safe order (draft, Gemini, GPT) or deferred FKs plus an assertion (Opus) | `PRAGMA defer_foreign_keys = on` at the top of each file, plus a pre-copy assertion that `facts`, `sessions` and `session_turns` are empty. If any is not empty, stop and add two-pass loading then. | Only two FKs exist (`packages/db/drizzle/0000_init.sql:349,369`, checked). All three tables have 0 rows in the backup, checked. |
| 19 | `sqlite_sequence` | Restore it explicitly (Gemini, GPT) or let explicit ids advance it (Opus) | Do not copy it. Inserting explicit ids advances it. A post-load check asserts `seq = max(id)`. The duplicate rows in the backup come from `d1-backup.ts:101-102` inserting the sequence after the explicit-id inserts had already filled it. | Checked. Backup has `page_revisions` 2020 twice. |
| 20 | Excluded tables | | Copy every base table, including `cli_auth_sessions` (3 rows) and `cli_refresh_tokens` (0 rows); they are hashed and do not depend on `DEVICE_FLOW_SECRET`. Skip `d1_migrations` (filled by `migrations apply`), `sqlite_sequence`, `_cf_*`, and the FTS virtual and shadow tables. | Row counts checked. Token hashing at `packages/db/src/auth/device.ts:134-147` (per Opus and Gemini). |
| 21 | Audit export cursor | Seed from `MAX(at)` (Gemini), copy the old KV value (Opus), or a verified legacy cursor checked against the archives (GPT) | Derive it from the copied archives: per tenant, the largest `at` in `<tenant>/audit/**/*.ndjson` in the fresh R2 export. That is exactly what the new bucket holds, so the first sweep re-exports nothing and skips nothing it has. No extra read on the old side. Write it to KV key `audit-export-cursor:<tenantId>` as a decimal string. | The cursor is compared with `at > cursor` (`packages/db/src/governance/store.ts:411`, checked); the key and encoding are at `packages/db/src/sessions/idle.ts:76-80`, checked; archives are never rewritten (`governance/ops.ts:206-220`, checked). In the 2026-12-01 backup the archive maximum equals D1 `MAX(at)` for all five tenants, checked. |
| 22 | Vector copy scope | Include soft-deleted rows (Opus) or live rows only (GPT, Gemini) | Live rows only: chunks with `deleted_at IS NULL AND embedded_at IS NOT NULL` (24,187), and entities that are also not merged (17,814). No code path restores a soft-deleted document or chunk, so those vectors would never be queried. | Counts checked. A grep for restore paths found only `revive_fact`, which acts on facts. |
| 23 | Namespace | | Set `namespace` from the vector's returned `namespace`, else from `metadata.tenant_id`. Assert it equals the D1 row's `tenant_id`, or stop. | `packages/db/src/scoped/vectorize.ts:143-155` (upsert sets both), checked. |
| 24 | Metadata indexes on the new entity index | | Create `scope`, `team_id`, `visibility` and `embedding_model` on both new indexes before the first upsert. This does not change behaviour today. Every entity and chunk has `scope` NULL. Dedup filters only when the entity's scope is not null. `foldPartitionFilter` adds a scope filter only for principals with restricted scopes. Opus's "Dream may merge more" risk does not apply to unrestricted principals. | `scope` NULL counts checked. `dream/dedup.ts:240`, `graph/dedup.ts:88-90` and `scoped/vectorize.ts:68-71`, checked. Old `brain-entities` has no metadata indexes (per Opus, read-only `wrangler vectorize list-metadata-index`). |
| 25 | Vector verification | | Do not compare raw index totals; the old index holds orphans. Pass means every requested id was returned, upserted, and read back by id from the new index, and every gap is listed. | |
| 26 | Vector gap repair | | Chunks: set `embedded_at = NULL` on `brain-v2`, and the re-embed sweep fills them in. Entities: list the gaps and accept them, since the old index lacks them too. No new entity re-embed script. | Sweep predicate at `packages/db/src/backfill/reembed.ts:55-66`, checked. |
| 27 | Async rows in the copy | Reprocess them (Opus), or reconcile them on the new side (GPT), or copy as they are (chair draft) | Owner ruling: stuck work is a bug. Copy the rows, fix the cause in new code (batched vector upserts, stepped ingest Workflow, `failed` on final error) and add a 5-minute sweeper that reprocesses or fails them. See Step 4 and Step 6.8. | `docs/reviews/single-worker-plan/stuck-work-findings.md`: 50 errored `batch-ingest` instances, each with `VECTOR_UPSERT_ERROR (code = 40041): Too Many Requests`; per-chunk upsert at `packages/db/src/ingest.ts:155-175`; single step at `apps/api/src/workflow.ts:32`. |
| 28 | Crons | | Omit `triggers` until the data passes verification. No `CRONS_ENABLED` flag. Unanimous. | |
| 29 | Heartbeats, Notion, meet | | Heartbeats off: no `HB_*`, and `beat()` returns early. Notion off: code fix only, no secrets, no portal changes. Meet: owner decision. | `apps/api/src/beat.ts:58`, checked. `notion_connections` has 0 rows, checked. |
| 30 | Legacy baseline commands | Gemini uses `wrangler d1 migrations list the-brain` | Ban it on the old database. It runs `CREATE TABLE IF NOT EXISTS d1_migrations` against its target first. Use `SELECT * FROM d1_migrations` through REST with the read token. | `cli.js:232970-232996` defines `initMigrationsTable`, and the list command calls it at `:233406`, checked. |
| 31 | R2 copy | REST through the runner (Gemini), or `Bun.S3Client` with a bucket-scoped token (Opus) | The bucket-scoped S3 token. Old-bucket writes are then impossible by permission. Set `contentType` from the manifest. Compare size and MD5. | Manifest: 2,806 objects; 4 with `http_metadata.contentType`; 0 with custom metadata; 0 multipart etags, checked. |
| 32 | Spike shape | Remote hello world (draft), real-code remote spike (Opus), local first (GPT) | Local gates first (build, types, request context). Then a remote spike on throwaway `brain-v2-spike*` resources, created and deleted through the same runner ops as production. | |
| 33 | CLI legacy refusal | Hard refusal (Opus, GPT), or refusal with `--allow-legacy` (Gemini) | Hard refusal of any `*.workers.dev` API URL, with no override flag. Old clients may break. | |
| 34 | `/api/mcpx` lookalikes | Gate exact paths in the outer router (GPT, Gemini) or test only (Opus) | Test only: `/api/mcpx` must not return 200. After the strip it becomes `/mcpx`, which misses the slug regex and the exact `createMcpHandler` route. | `createMcpHandler` route match (agents `dist/mcp/index.js:1231`, per GPT). |
| 35 | Tests | Run the old suite twice (draft) or add focused tests | Keep the existing `apps/api` suite unchanged. Add `apps/api/test/api-prefix.test.ts`, `apps/brain/test/router.test.ts`, `scripts/legacy-urls.test.ts` and `scripts/v2/*.test.ts`. | Existing tests use root paths (per Gemini). |
| 36 | Target D1 must be empty at load | Not raised by any proposal | Any sign-in before the load writes rows: the first login auto-provisions the personal org and membership. Then a plain INSERT of `orgs` fails, or the hashes differ. The pre-copy assertion requires 0 rows in every base table of `brain-v2`. Reset rule: a generated file of `DELETE FROM <table>;` for each base table, run through `d1-load` (the delete triggers keep FTS consistent). In the spike, the D1 load runs before any sign-in. | `packages/db/src/auth/principal.ts:160-185` (`autoProvisionOrg` inserts into `orgs` and `memberships`), checked. |

Five findings appear in no proposal: rows 9 (`git mv` moves untracked files), 10 (other worktrees),
21 (cursor from the archives), 30 (`migrations list` writes) and 36 (non-empty target). Rows 8, 24 and 27 correct claims
made in proposals.

## Part B: the plan

### Goal

Run the Brain as one new Worker, `brain`, on `brain.hei.dev`. The dashboard is at `/`, the API
under `/api`, and MCP at `/api/mcp` (stateless) and `/api/mcp/<tenant>` (Durable Object). The Worker
has its own D1, R2, KV, Vectorize, queues and Workflows, filled with a copy of current data. The CLI,
the Obsidian plugin and Remotely Save move to the new URL. Old clients may break. The old
deployment and its data stay untouched.

### Hard constraint: protected resources

Nothing below may write to, migrate, redeploy or delete these. They form `LEGACY` in
`scripts/v2/resources.ts`.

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

New names, all account-wide unique: Worker `brain`; D1 `brain-v2`; R2 `brain-v2-bodies`; KV
`brain-v2-oauth`; Vectorize `brain-v2-chunks` and `brain-v2-entities`; queues
`brain-v2-{backfill,reembed,vault-events,notion-events}`, each with its `-dlq`; Workflows
`brain-v2-{batch-ingest,session-promote,entity-extraction,enumerator,dream}`. The spike uses the
same layout with prefix `brain-v2-spike`, and Worker name `brain-v2-spike`.

### Step 0: safety tooling (before anything touches Cloudflare)

#### 0.1 Tokens

The owner creates these as account-owned API tokens and stores them in `~/.config/brain-v2/.env`,
outside the repo, mode 600, together with `CF_ACCOUNT_ID=a12823016aa16d0a8dd2678b258bd751`:

- `CF_READ_TOKEN`: D1 Read, Vectorize Read, Workers R2 Storage Read, Workers KV Storage Read,
  Workers Scripts Read, Queues Read, Account Settings Read (audit log), and Zone Read plus Workers
  Routes Read on `hei.dev`. It has no Edit permission.
- `CF_SETUP_TOKEN`: Workers Admin (product level, needed to create a Worker and attach a custom
  domain), D1 Edit, Vectorize Edit, Queues Edit, Workers KV Storage Edit, Workers R2 Storage Edit
  (bucket creation), Zone Workers Routes Write on `hei.dev`. Workflows are deployed as part of the
  Worker; if the spike deploy (gate S4) fails on a Workflows permission, add Workflows Edit. It is
  used in Steps 3, 5 and 6 and for repairs in Step 7, and revoked at the end of Step 7. If the
  token UI offers resource scoping for D1, KV or Vectorize, scope it to the `brain-v2*` resources
  once they exist.
- `CF_BRAIN_TOKEN`: created after the first production deploy. Workers Editor scoped to the
  single Worker `brain`. Used for every later deploy and `secret put`, once gate S11 shows it is
  enough.
- `R2_V2_KEY_ID` and `R2_V2_SECRET`: an R2 S3 token with Object Read and Write on
  `brain-v2-bodies` only. The spike gets its own pair scoped to `brain-v2-spike`.

For the whole window, run `wrangler logout` on this machine and keep `CLOUDFLARE_API_TOKEN`
unset in shell profiles. Then no command outside the runner has credentials. This also covers the
three other worktrees that still hold legacy configs.

#### 0.2 Runner and guard

New files under `scripts/v2/`, outside `apps/` and `packages/`, so `scripts/boundary-lint.ts` is
unaffected:

- `resources.ts`: `ACCOUNT_ID`, `ZONE = "hei.dev"`, `HOST = "brain.hei.dev"`, `LEGACY`
  (the table above), and `NEW` and `SPIKE` name sets. Ids are filled in as resources are created
  and committed.
- `guard.ts <wrangler-json>`: parses the file and walks every string value. It fails on any exact
  match with a `LEGACY` value, on any `services` entry, on `remote: true`, on a D1 or KV binding
  without an id, on an id that is not in `NEW` or `SPIKE`, or on a Worker name other than `brain`
  or `brain-v2-spike`. Exact matching, so `brain-v2-batch-ingest` passes. For
  `apps/api/wrangler.test.jsonc` it applies test rules instead: no `account_id`, no `services`, no
  `remote`, names start with `brain-test`, ids are all-zero placeholders.
- `run.ts <op> [args]`: the only way to write to Cloudflare. Each op builds its own argv or URL
  from `resources.ts`. There is no passthrough. Before spawning it checks that no argv element or
  URL path segment equals a `LEGACY` value. It sets `CLOUDFLARE_ACCOUNT_ID`,
  `CLOUDFLARE_API_TOKEN` and `CI=1` for the child process (wrangler then skips its confirmation
  prompts, `cli.js:114283-114285`) and clears every other `CLOUDFLARE_*` variable. It
  appends op, target, time and result (no secrets) to `~/backups/the-brain/v2-ledger.ndjson`.
  `--env spike|prod` picks the name set. `--token setup|brain` picks the write token; `deploy` and `secret` default to `brain` once `CF_BRAIN_TOKEN` is set and gate S11 has passed, and to `setup` before that.

| Op | What it runs | Token |
|---|---|---|
| `preflight` | REST GET zone routes, Workers custom domains and DNS records for `hei.dev`. GET each `NEW` name. Fails if `brain.hei.dev` has a record, route or custom domain, if a `*.hei.dev` route exists, or if any `NEW` name exists before creation. | read |
| `snapshot <dir>` | Runs `scripts/v2/legacy-snapshot.ts` (below). | read |
| `create` | `wrangler d1 create <d1>`; `wrangler r2 bucket create <r2>`; `wrangler kv namespace create <kv>`; `wrangler vectorize create <idx> --dimensions=1024 --metric=cosine` for both indexes; `wrangler vectorize create-metadata-index <idx> --propertyName=<p> --type=string` for `scope`, `team_id`, `visibility`, `embedding_model` on both; `wrangler queues create <q>` for the eight queues. Prints the new ids to record in `resources.ts`. | setup |
| `migrate` | `guard.ts apps/brain/wrangler.jsonc`, then checks that the `DB` binding's id is in the chosen set, then `wrangler d1 migrations apply DB --remote --config apps/brain/wrangler.jsonc`. | setup |
| `deploy` | `bun run --cwd apps/brain build`, `guard.ts apps/brain/dist/server/wrangler.json`, `wrangler deploy --config apps/brain/dist/server/wrangler.json`. | setup the first time, then brain |
| `secret <NAME>` | `wrangler secret put <NAME> --config apps/brain/dist/server/wrangler.json`, value on stdin. | setup the first time, then brain |
| `d1-load <file>` | Same `DB` check as `migrate`, then `wrangler d1 execute DB --remote --config apps/brain/wrangler.jsonc --file <file>`, and appends the result to `<dir>/sql/loaded.log`. Also used for repair statements. | setup |
| `vectors-upsert <idx> <ndjson>` | REST `POST /accounts/<acct>/vectorize/v2/indexes/<idx>/upsert` with `Content-Type: application/x-ndjson`, where `<idx>` must be in the chosen set. Returns `mutationId`. | setup |
| `kv-put <key> <value>` | REST `PUT /accounts/<acct>/storage/kv/namespaces/<kvId>/values/<urlencoded key>`, where `<kvId>` is the chosen set's id. | setup |
| `delete-spike` | `wrangler delete --name brain-v2-spike --force` (removes the Worker, its queue consumers and its DO namespace), then `wrangler workflows delete` for the five spike Workflows, `wrangler queues delete` for the eight spike queues, and the delete commands for the spike D1, R2 bucket (emptied first), KV namespace and both Vectorize indexes. Refuses any name not starting with `brain-v2-spike`. | setup |

Unit tests (`scripts/v2/run.test.ts`, `guard.test.ts`): every `LEGACY` value is refused in argv and
in a config; `brain-v2-batch-ingest` passes; a config naming `the-brain` fails; a config with a
`services` entry fails; an unknown op fails; `deploy` never runs without the guard.

#### 0.3 Legacy snapshot

`scripts/v2/legacy-snapshot.ts <dir>` uses only `CF_READ_TOKEN` and writes `<dir>/legacy-snapshot.json`:

- deployment and version ids for `brain-api`, `brain-dashboard` and `brain-api-staging`
  (REST `GET /accounts/<acct>/workers/scripts/<name>/deployments`);
- D1 info for both old databases, and `SELECT * FROM d1_migrations` through REST `/query`. Never
  `wrangler d1 migrations list` (ruling 30);
- the queue list with consumers and settings;
- Vectorize info and metadata indexes for the four old indexes;
- R2 bucket info and event notification rules for both old buckets;
- the KV namespace list and the zone's routes and custom domains.

Run `bun run scripts/v2/run.ts snapshot ~/backups/the-brain/2026-12-01-pre` now. Step 7 runs it
again and diffs.

### Step 1: repository moves (no Cloudflare)

One commit:

1. `git mv apps/dashboard apps/brain`. This also moves the untracked `.env`, `dist/`,
   `.wrangler/`, `.turbo/` and `node_modules/`. Then run
   `rm -rf apps/brain/dist apps/brain/.wrangler apps/brain/.turbo apps/brain/node_modules apps/dashboard`
   and confirm that `apps/brain/.env` still has `VITE_CLERK_PUBLISHABLE_KEY`.
2. Rename the package to `@brain/app` and add `"@brain/api": "workspace:*"`. Set the
   `deploy` script to `bun ../../scripts/v2/run.ts deploy --env prod`. Run `bun install`.
3. Replace `apps/brain/wrangler.jsonc` (still the `brain-dashboard` config with the `BRAIN_API`
   binding) with the spike config from Step 3.1. It is the only config in the folder, so
   `cloudflare()` in `vite.config.ts` picks it.
4. Rename `apps/api/wrangler.jsonc` to `apps/api/wrangler.test.jsonc` and rewrite it under the
   test rules. Point `apps/api/vitest.config.ts` (`configPath`) and `cf-typegen`
   (`wrangler types -c wrangler.test.jsonc`) at it. Delete `deploy` and `deploy:staging` from
   `apps/api/package.json`.
5. `bun run --cwd apps/api test` must pass. The old configs stay in git history.

### Step 2: first code cut and local gates

#### 2.1 API package (`apps/api`)

- `createOAuthWorker({ basePath = "" })` in `src/index.ts`:
  - OAuthProvider options: `apiHandlers: { [`${basePath}/mcp`]: wrap(mcpApiHandler) }`,
    `authorizeEndpoint: `${basePath}/authorize``, `tokenEndpoint: `${basePath}/oauth/token``,
    `clientRegistrationEndpoint: `${basePath}/register``.
  - `stripBase(request, basePath)` returns a Request with only the pathname changed: one leading
    `basePath` removed on a segment boundary, and `basePath` alone mapped to `/`. Method, headers,
    body stream, signal and query stay the same. It wraps `defaultHandler.fetch` and the MCP
    handler (which gets the original `ctx` so `ctx.props` survives). `resolveExternalToken`
    applies it to the URL before its regex at `:922`. With `basePath = ""` it is a no-op.
- `src/lib.ts` exports `createOAuthWorker`, `scheduled`, `queue`, `BrainMCP` and the five Workflow
  classes. `src/index.ts` keeps its default export for tests.
- `queue()` dispatches on suffix and throws on an unknown queue name.
- `src/oauth/authorize.ts:126,164`: `fetch('authorize/orgs')` and `fetch('callback')`.
- `src/vault-dav/index.ts:274`: `hrefRoot` gets the prefix `davBase(env)`, which is
  `new URL(env.API_URL).pathname` without a trailing slash, or `""` when `API_URL` is unset.
- `packages/db/src/vault/ops.ts:31`: endpoint `${env.API_URL}/dav`.
- Notion: a helper `notionRedirectUri(env)` returns `${env.API_URL}/notion/callback`.
  `buildNotionAuthorizeUrl` takes it as a parameter, and `notion/ops.ts:140` and
  `apps/api/src/notion/routes.ts:85` pass it in.
- `packages/db/src/auth/tokens.ts`: `Uint8Array<ArrayBuffer>` return types (ruling 15).

#### 2.2 Merged Worker (`apps/brain`)

- `src/server.ts`:
  - At module scope: `const apiWorker = createOAuthWorker({ basePath: "/api" })`.
  - `fetch(request, env, ctx)`:
    1. `/.well-known/oauth-authorization-server`, `/.well-known/oauth-protected-resource` and
       `/.well-known/oauth-protected-resource/*` go to `apiWorker.fetch(request, env, ctx)`
       unchanged.
    2. `/api` and `/api/*` go to `apiWorker.fetch(request, env, ctx)`.
    3. Everything else goes to `startHandler.fetch(request, { context: { apiFetch } })`, where
       `startHandler` is the default export of `@tanstack/react-start/server-entry`, and
       `apiFetch(input, init)` takes a path or URL, keeps its path and query, and calls
       `apiWorker.fetch(new Request(`${new URL(request.url).origin}/api${path}`, init), env, ctx)`.
  - `export default { fetch, scheduled, queue }` and named re-exports of `BrainMCP` and the five
    Workflow classes from `@brain/api/lib`.
- Replace the four `env.BRAIN_API.fetch` sites with `apiFetch` from the request context:
  `src/server/brain.ts:56,96` (the tRPC link URL becomes the path `/trpc`),
  `src/server/fns.ts:455,731`, `src/routes/wiki-media.$id.tsx:29`. Keep the Clerk JWT bearer and
  `x-brain-tenant` headers. Delete `apiUrl()` and every `BRAIN_API_URL` read.
- `src/components/TenantIndicator.tsx:10`: `${window.location.origin}/api/mcp/${tenant}`.
- `clerkMiddleware` stays in `src/start.ts`, so it never sees `/api/*` or `/.well-known/*`.

#### 2.3 Local gates

- S1, entry and build. Pass: `bun run --cwd apps/brain build` succeeds;
  `dist/server/wrangler.json` has `main` set to the built entry and the spike names; the built
  entry exports `BrainMCP`, the five Workflow classes and a default with `fetch`, `scheduled` and
  `queue`; `grep -rl "workers-oauth-provider\|hono" apps/brain/dist/client` finds nothing; under
  `vite dev`, both `/` and `/api/health` answer. Fallback: rename to `src/worker.ts`, set `main` to
  it, and rerun.
- S2, request context (local half). Pass: under `vite dev` with local bindings, a server function
  and the `wiki-media` route both reach `apiFetch` and get a non-AI answer (documents list, a
  media 404). The `waitUntil` check needs the AI binding, so it runs in the remote half. Fallback:
  Gemini's AsyncLocalStorage holder set in `src/server.ts`.
- S3, types. Pass: `bun run check` at the repo root. Fallback: `apps/brain/tsconfig.worker.json`
  (no DOM lib) for `src/server.ts`, excluded from the app tsconfig, with `check` running both.

### Step 3: remote spike on throwaway resources

All commands use `--env spike`. Record results in `docs/reviews/single-worker-plan/spike.md`.

#### 3.1 Spike config

`apps/brain/wrangler.jsonc` has the same shape as the production config in 5.2, with these
differences: `name: "brain-v2-spike"`, `brain-v2-spike*` resources, no `routes` (workers.dev only),
no `triggers`, `DASHBOARD_URL` set to the spike's workers.dev origin, and `API_URL` set to that
origin plus `/api`. Without the `/api` suffix, DAV hrefs and upload URLs lose the prefix and S5
fails.

#### 3.2 Run

```bash
set -a; . ~/.config/brain-v2/.env; set +a
bun run scripts/v2/run.ts preflight --env spike
bun run scripts/v2/run.ts create --env spike      # record ids in resources.ts, fill wrangler.jsonc
bun run scripts/v2/run.ts migrate --env spike
bun run scripts/v2/run.ts deploy --env spike
bun run scripts/v2/run.ts secret CLERK_SECRET_KEY --env spike
bun run scripts/v2/run.ts secret DEVICE_FLOW_SECRET --env spike
```

#### 3.3 Gates

Order matters. Run S6 (the D1 load) right after the deploy and before anything signs in, because a
first sign-in writes `orgs` and `memberships` rows (ruling 36). S2 and S5 then run against the
loaded copy, which also gives S5 an existing vault credential for the DAV test.

- S4, size and startup. Pass: the deploy succeeds with no startup error, and the reported gzip
  size is under 10 MB. Record size and startup time. Fallback: stop, owner decides (trim the
  dashboard bundle or split the Worker again).
- S2, request context (remote half). Pass: the same checks as locally, on workers.dev, plus a
  dashboard `think` call whose token-spend row appears in D1 after the response (deferred
  `waitUntil` write).
- S5, runtime. Pass, on the spike's workers.dev URL:
  - one Workflow instance completes;
  - a message on `brain-v2-spike-backfill` reaches `handleBackfillQueue`;
  - the full MCP OAuth flow from Claude Code completes, including consent and the org picker;
  - an MCP session on `/api/mcp/<tenant>` initializes, calls a tool, reconnects and calls again;
  - an 8 MB DAV `PUT` and an 8 MB signed-upload `PUT` arrive byte-identical through `stripBase`
    (streamed bodies).
  Fallback for a DO failure: prefix the four MCP sites (ruling 3) instead of stripping. Fallback
  for streaming: buffer the body in `stripBase` only when it is a DAV or upload path.
- S6, D1 rehearsal. Run Steps 6.2, 6.3 and 6.7 on the 2026-12-01 backup into `brain-v2-spike`.
  - Pass: no "Statement too long"; per-table row counts and row hashes equal (6.7); entity rowid
    2323 is byte-equal; `*_fts_docsize` counts on `brain-v2-spike` equal base counts and the
    MATCH queries agree (both through REST); total load time recorded.
  - Atomicity check: load a three-statement file whose last statement fails, then count rows.
    If no rows persisted, the retry rule is "rerun the file". If rows persisted, the generator
    also writes `<file>.undo.sql` (`DELETE FROM <t> WHERE rowid BETWEEN <first> AND <last>`, which
    fires the delete triggers and keeps FTS right), and the retry rule is "run undo, then rerun".
  - Fallback for oversized rows: insert them through REST `/query` with bound `params` (a new op,
    `d1-param-insert`, built like `d1-load`).
- S7, Vectorize. Pass: `get_by_ids` with `CF_READ_TOKEN` on `brain-chunks` returns `values` and
  `metadata` (record whether `namespace` comes back, and the largest id batch accepted). An NDJSON
  upsert with `namespace` into `brain-v2-spike-chunks`, followed by a namespaced query with a
  `visibility` filter, returns the vector. Fallback if `values` are missing: stop, owner decides.
  The alternative is re-embedding. For chunks that means clearing `embedded_at` and letting the
  sweep run (Workers AI cost for 24,187 chunks). Entities have no re-embed sweep, so they would
  need new code.
- S8, R2. Pass: a `Bun.S3Client` write with `type: "image/png"` to `brain-v2-spike` shows that
  content type on HEAD, using the spike S3 token. A write to `the-brain-bodies` with the same
  token gets 403.
- S9, read token. Pass: `CREATE TABLE x(a)` through REST `/query` on `brain-v2-spike` with
  `CF_READ_TOKEN` fails with an authorization error.

Then `bun run scripts/v2/run.ts delete-spike` and revoke the spike S3 token.

### Step 4: finish code and tests

- CLI: `DEFAULT_API_URL = "https://brain.hei.dev/api"` (`apps/cli/src/config.ts:18`). Where the
  profile is resolved (`config.ts:91,114`), refuse any `apiUrl` from a profile or `$BRAIN_API`
  whose host ends in `.workers.dev`, with the message
  `run: brain auth login --api https://brain.hei.dev/api`.
- Obsidian: `apiBaseUrl` default and placeholder (`apps/obsidian-plugin/src/settings.ts:16,40`),
  `manifest.json` and README links, then `bun run --cwd apps/obsidian-plugin build` to regenerate
  the committed `main.js`.
- Stuck background work (owner decision after `docs/reviews/single-worker-plan/stuck-work-findings.md`;
  there should be none). The old ingest dies on `VECTOR_UPSERT_ERROR (code = 40041): Too Many
  Requests` (50 errored `batch-ingest` instances) and leaves documents in `processing`. Nothing
  cleans up. Fix it in the new code only:
  - `runBatchIngestCore` (`packages/db/src/ingest.ts:155-175`): one `vectors.upsert` per embed
    batch instead of one per chunk, and one `updateChunkEmbedding` batch per embed batch.
  - `BatchIngestWorkflow` (`apps/api/src/workflow.ts:32`): split into steps (extract and chunk,
    one step per embed batch, finalize), each with `retries: { limit: 8, delay: "30 seconds",
    backoff: "exponential" }`, so a retry resumes at its batch instead of re-embedding the whole
    document. Wrap the body so the final failure sets the document to `failed` and records the
    error, instead of leaving `processing`.
  - New sweeper in the 5-minute cron (`packages/db/src/ingest/sweeper.ts`, called from
    `scheduled`): documents in `pending` or `processing` with `updated_at` older than 30 minutes
    are re-dispatched through `reprocess_document`'s path with a nonce instance id, at most 3 times
    (count kept in `documents.metadata.sweepAttempts`), then set to `failed`. `dream_runs` in
    `queued` older than 24 hours become `failure`. Reembed ledger rows for past months become
    `success`. At most 10 documents per tick, so the sweeper cannot itself trip the Vectorize limit.
  - Tests: an ingest test whose fake vector index throws 40041 on the first N calls ends `indexed`
    after retries and calls `upsert` once per batch; a test whose index always throws ends `failed`;
    sweeper tests for each of the three row kinds and the attempt cap.
- Tests:
  - `apps/api/test/api-prefix.test.ts` builds `createOAuthWorker({ basePath: "/api" })` and covers
    both discovery documents; `/api/register`; consent HTML containing the relative fetches;
    `/api/authorize/orgs`; `/api/callback`; a stateless `/api/mcp` call; a `/api/mcp/<tenant>`
    call; an invalid tenant slug; `/api/mcpx` not returning 200; `/api/device_authorization` and
    `/api/token`; `/api/trpc`; DAV PROPFIND hrefs starting `/api/dav/`; DAV PUT, GET and DELETE;
    OPTIONS with `Authorization, Depth, Destination`; `/api/uploads/<token>`;
    `/api/ingest/meet` returning 503 without config; `/api/health`; `queue()` throwing on
    `other-queue`.
  - `apps/brain/test/router.test.ts`: each prefix reaches the right handler, and `/`,
    `/documents`, `/sessions/x`, `/wiki/x`, `/graph` and `/cli/activate` reach Start.
  - `scripts/legacy-urls.test.ts` fails if `workers.dev` appears in `apps/*/src` or
    `packages/*/src`, tests and docs excluded.
  - The existing `apps/api` suite stays unchanged. `bun run check` passes.

### Step 5: provision production

#### 5.1 Create

```bash
bun run scripts/v2/run.ts preflight --env prod
bun run scripts/v2/run.ts create --env prod       # record ids in resources.ts
```

#### 5.2 Production config

`apps/brain/wrangler.jsonc`:

- `name: "brain"`, `main: "src/server.ts"`, `account_id` as above,
  `compatibility_date: "2026-06-01"`, `compatibility_flags: ["nodejs_compat",
  "nodejs_compat_populate_process_env"]`, `observability: { enabled: true }`.
- `routes: [{ "pattern": "brain.hei.dev", "custom_domain": true }]`. No `triggers` yet.
- Bindings: `DB` (D1 `brain-v2`, `migrations_dir: "../../packages/db/drizzle"`), `BODIES`
  (`brain-v2-bodies`), `OAUTH_KV` (`brain-v2-oauth`), `AI`, `CHUNK_INDEX` (`brain-v2-chunks`),
  `ENTITY_INDEX` (`brain-v2-entities`).
- Queues: producers `BACKFILL_QUEUE`, `REEMBED_QUEUE`, `VAULT_EVENTS_QUEUE` and
  `NOTION_EVENTS_QUEUE` on the four `brain-v2-*` queues. Consumers on the same four with today's
  settings: batch 10, timeout 30, retries 5, retry delay 30, concurrency 10 (1 for
  notion-events), DLQ `<queue>-dlq`.
- Workflows `brain-v2-batch-ingest`, `brain-v2-session-promote`, `brain-v2-entity-extraction`,
  `brain-v2-enumerator` and `brain-v2-dream`, with the same bindings and class names as today.
- `durable_objects.bindings: [{ "name": "BRAIN_MCP", "class_name": "BrainMCP" }]`,
  `migrations: [{ "tag": "v1", "new_sqlite_classes": ["BrainMCP"] }]`.
- Vars: `CLERK_FRONTEND_API = "electric-bonefish-70.clerk.accounts.dev"`, `CLERK_PUBLISHABLE_KEY`
  (same `pk_test_...` as today), `AI_GATEWAY_ID = "default"`, `AI_PROVIDER = "@cf"`,
  `API_URL = "https://brain.hei.dev/api"`, `DASHBOARD_URL = "https://brain.hei.dev"`.
- Not set: `services`, `BRAIN_API_URL`, `HB_*`, `NOTION_*`, `OPENAI_*`, `MEET_*` (meet comes in
  Step 8 if the owner chooses it).

#### 5.3 Migrate, deploy, secrets

```bash
bun run scripts/v2/run.ts migrate --env prod          # applies 0000 to 0014
bun run scripts/v2/run.ts deploy --env prod           # attaches brain.hei.dev
bun run scripts/v2/run.ts secret CLERK_SECRET_KEY --env prod    # owner pastes the dev-instance key
openssl rand -base64 32 | bun run scripts/v2/run.ts secret DEVICE_FLOW_SECRET --env prod
```

#### 5.4 Gate S11: the per-Worker deploy token

Create `CF_BRAIN_TOKEN` (Editor on Worker `brain`), put it in the env file, and run
`bun run scripts/v2/run.ts deploy --env prod --token brain` with the config unchanged. Pass: the
deploy succeeds and the queue consumers and Workflows are unchanged. Fallback: add the missing
product permission the error names (for example Queues Edit) to `CF_BRAIN_TOKEN`, or keep using
`CF_SETUP_TOKEN` for deploys until Step 7 ends. Later `deploy` and `secret` ops use
`CF_BRAIN_TOKEN` once this passes.

#### 5.5 Gate S10: Clerk on the real host

Pass: `curl -fsS https://brain.hei.dev/api/health` returns `{"status":"ok"}`; signing in at
`https://brain.hei.dev` reaches the (empty) dashboard; opening
`https://brain.hei.dev/api/authorize?...` from a Claude Code MCP add shows the Clerk sign-in and
reaches the org picker. Fallback: the owner adds `https://brain.hei.dev` to allowed origins and
redirect URLs on instance `electric-bonefish-70`, as an additive change, and retries.

This sign-in auto-provisions an org and a membership in `brain-v2`. Step 6.1 resets them.

### Step 6: copy the data

#### 6.1 Quiesce and final export

Pick a window away from 03:00 UTC. Install the new CLI (`bun run --cwd apps/cli install:local`),
which refuses the old URL, so hooks stop writing to the old Worker. Disable the old MCP connectors
in claude.ai and Claude Code, pause Remotely Save and disable the Obsidian plugin. The old
Worker's own crons and the gdrive-watcher keep writing to the old side; writes after this export
are not carried over.

```bash
D=~/backups/the-brain/$(date -u +%F)-final; mkdir -p "$D"
CF_TOKEN="$CF_READ_TOKEN" bun scripts/backup/d1-backup.ts "$CF_ACCOUNT_ID" 597cc1a7-bca6-4687-8b1a-f9bb1082b37d "$D/d1.sqlite"
CF_TOKEN="$CF_READ_TOKEN" bun scripts/backup/r2-backup.ts "$CF_ACCOUNT_ID" the-brain-bodies "$D/r2"
bun run scripts/v2/precopy-assert.ts "$D"
```

`d1-backup.ts` resumes into an existing file and skips tables whose counts match, so `$D` must be
new and empty.

`precopy-assert.ts` fails unless:

- `PRAGMA integrity_check` is ok;
- `notion_connections`, `facts`, `sessions` and `session_turns` are empty;
- no BLOB value exists in any copied table;
- no manifest object has custom metadata or a multipart etag;
- every base table and column in the export exists in the migrated `brain-v2` schema (read
  through REST `/query` with the read token);
- every base table in `brain-v2` has 0 rows. If not (for example after gate S10), it writes
  `$D/sql/000-reset.sql` with `DELETE FROM <table>;` for each base table, which you run with
  `run.ts d1-load`, and then you rerun the assertion. The delete triggers keep FTS consistent.

It also prints non-terminal rows: `documents` in `pending` or `processing`, with `created_at`;
`backfill_runs` and `dream_runs` in `queued`.

#### 6.2 Generate SQL

`bun run scripts/v2/d1-gen.ts "$D/d1.sqlite" "$D/sql"` opens the file with `immutable=1` and writes
one file per table, split at 20 MB. Each file starts with `PRAGMA defer_foreign_keys = on;`.
Rules:

- covers every base table except `d1_migrations`, `sqlite_sequence`, `_cf_*` and the FTS virtual
  and shadow tables;
- one plain `INSERT` per row, with an explicit column list and `rowid` for rowid tables. No `OR
  REPLACE` or `OR IGNORE`, so a repeated row fails loudly instead of duplicating;
- each statement is measured in UTF-8 bytes after escaping. Above 90,000 bytes, the oversized
  TEXT columns are written as `''` and followed by `UPDATE` pieces of at most 80,000 bytes,
  split on character boundaries, in the same file (ruling 16). The generator stops if an
  oversized column is not TEXT;
- writes `<file>.undo.sql` if gate S6 showed partial application.

#### 6.3 Load D1

```bash
for f in "$D"/sql/*.sql; do bun run scripts/v2/run.ts d1-load "$f" --env prod || break; done
```

On a failure, apply the retry rule from gate S6 to that file only, then continue.

#### 6.4 R2

`bun run scripts/v2/r2-upload.ts "$D/r2"` uses `R2_V2_KEY_ID`/`R2_V2_SECRET` with
`Bun.S3Client` against `brain-v2-bodies`. It uploads every manifest object under the same key with
`type` from `http_metadata.contentType` when present. It then lists the new bucket and compares
key set and sizes, and compares each object's etag with the MD5 of the local file (single-part
etags are MD5). Where the new etag is multipart (contains `-`), which the S3 client may produce
for larger objects (the largest today is 6.3 MB), it downloads that object with the same token and
compares its MD5 instead.

#### 6.5 Vectorize

`bun run scripts/v2/vectors-copy.ts "$D"`:

1. Ids from `$D/d1.sqlite`: `SELECT id, tenant_id FROM chunks WHERE deleted_at IS NULL AND
   embedded_at IS NOT NULL`, and `SELECT id, tenant_id FROM entities WHERE deleted_at IS NULL AND
   merged_into IS NULL AND embedded_at IS NOT NULL`.
2. Read from `brain-chunks` and `brain-entities` with REST `POST .../vectorize/v2/indexes/<old>/get_by_ids`
   and `CF_READ_TOKEN`, in batches of the size measured in S7, at most 3 requests per second
   (under 1,200 per 5 minutes). Checkpoint progress to `$D/vectors.progress.json`.
3. Per vector, set `namespace` to the returned namespace, else `metadata.tenant_id`. Assert it
   equals the D1 `tenant_id`; stop on a mismatch.
4. Upsert NDJSON batches of 500 with `run.ts vectors-upsert`. Poll `GET .../indexes/<new>/info`
   until the processed mutation equals the last upsert's `mutationId`.
5. Read every upserted id back from the new index by id.
6. Write `$D/vectors.report.json` with requested, returned, upserted and read-back counts, and the
   ids the old index did not return.

Gaps: for chunk ids, write `UPDATE chunks SET embedded_at = NULL WHERE id IN (...)` to a file and
run it with `d1-load`; the re-embed sweep fills them in once crons are on. Entity gaps are listed
and accepted (ruling 26).

#### 6.6 KV cursor

`bun run scripts/v2/audit-cursors.ts "$D"` reads every `$D/r2/objects/<tenant>/audit/**/*.ndjson`,
takes the largest `at` per tenant, and checks it is not above that tenant's `MAX(at)` in
`$D/d1.sqlite` (a larger value would mean the R2 export is newer than the D1 export; that is
harmless, so it logs and continues). For each tenant it runs
`bun run scripts/v2/run.ts kv-put "audit-export-cursor:<tenant>" "<at>" --env prod`. A tenant
with no archive gets no key, so the first sweep exports all its rows, which is correct because no
archive exists for them.

#### 6.7 Post-load checks

Read `brain-v2` back:
`CF_TOKEN="$CF_READ_TOKEN" bun scripts/backup/d1-backup.ts "$CF_ACCOUNT_ID" <brain-v2-id> "$D/brain-v2.sqlite"`.
Then `bun run scripts/v2/postload-check.ts "$D"` checks:

- per copied table: equal row count, and equal SHA-256 over all rows serialized as JSON in rowid
  order (primary-key order for WITHOUT ROWID tables);
- `max(seq)` per name in `sqlite_sequence` equals `max(id)` of that table (`page_revisions` is at
  least 2020);
- FTS, queried on `brain-v2` itself through REST `/query` with the read token (the local
  read-back skips the shadow tables and rebuilds FTS, so it cannot test the triggers):
  `count(*)` of `chunks_fts_docsize`, `entity_fts_docsize` and `facts_fts_docsize` equals the
  base table counts, and ten fixed `MATCH` queries per FTS table return the same rowids as the
  same queries on `$D/d1.sqlite`. `facts_fts` is empty in both;
- orphans: chunks without a document, `entity_mentions` without an entity or chunk,
  `page_revisions` without a page, and `documents.body_r2_key` with no object
  `<tenant_id>/<body_r2_key>` in the new bucket. Compare against the same query on
  `$D/d1.sqlite`; only new orphans fail;
- the vector report shows returned = upserted = read back.

#### 6.8 Enable crons

Add `"triggers": { "crons": ["*/5 * * * *", "0 3 * * *"] }` to `apps/brain/wrangler.jsonc` and
run `bun run --cwd apps/brain deploy`. The sweeper from Step 4 then picks up every copied
non-terminal document (71 in the 2026-12-01 backup, 10 per tick, so about 40 minutes) and the
queued Dream run. Pass: after one hour, `SELECT status, count(*) FROM documents GROUP BY 1` on
`brain-v2` shows no `pending` or `processing` rows, and each `failed` row has an error recorded.
List the `failed` ones for the owner.

### Step 7: verify on brain.hei.dev

- Discovery: `/.well-known/oauth-authorization-server` has issuer `https://brain.hei.dev` and
  endpoints under `/api/`; `/.well-known/oauth-protected-resource/api/mcp` has resource
  `https://brain.hei.dev/api/mcp`; an unauthenticated `POST /api/mcp` returns 401 with that
  `resource_metadata`; `/api/mcpx` is not 200.
- Dashboard: sign in; org switcher; documents list and detail; upload a document; wiki pages and a
  `/wiki-media/...` image served as `image/png` or `image/jpeg`; save a wiki edit (new revision id
  above 2020); search and think with citations; graph, facts, memory, sessions, dreams, stats;
  "Copy MCP URL" shows `https://brain.hei.dev/api/mcp/<tenant>`.
- MCP: add `https://brain.hei.dev/api/mcp` in claude.ai (full OAuth with org picker) and in Claude
  Code. Run `search`, `think`, `wiki_get_page`, `memory_set` then `memory_get`, and
  `create_vault_credential`, which must show `https://brain.hei.dev/api/dav`. Connect to
  `/api/mcp/<tenant>`, call a tool, reconnect, call again.
- CLI: `brain auth login --api https://brain.hei.dev/api` (device flow through `/cli/activate`),
  `brain search`, `brain context --snapshot`, one hook capture. A profile on the old URL fails with
  the hint.
- Upload: `request_upload` returns a URL under `https://brain.hei.dev/api/uploads/`; `curl` it;
  `complete_ingest`.
- Obsidian: install the new `main.js` and `manifest.json` into
  `<vault>/.obsidian/plugins/brain-obsidian/`, set `apiBaseUrl` in its `data.json`, test think and
  search. PROPFIND on `https://brain.hei.dev/api/dav/` returns hrefs under `/api/dav/`. Sync one
  note with Remotely Save; it drains through `brain-v2-vault-events`.
- Ingest under load: ingest five long Meet transcripts at once (the case that failed on the old
  side). All five reach `indexed`, `wrangler workflows instances list brain-v2-batch-ingest
  --status errored` is empty, and no document is left in `processing`.
- Crons and queues: one 5-minute tick completes; no new audit archive appears in R2 unless audit
  rows were written after the copy; one stale chunk re-embeds through `brain-v2-reembed`; the
  03:00 UTC Dream run completes; all four DLQs are empty.
- Isolation: a second Clerk user sees none of the first user's data.
- Old deployment: run `snapshot ~/backups/the-brain/<date>-post` and diff it against the `-pre`
  snapshot. Deployment and version ids, the migration ledger, queue consumers, Vectorize metadata
  indexes, R2 notification rules, KV namespaces and the zone's routes must match. D1 and R2
  content counts may grow from the old crons. The account audit log
  (`GET /accounts/<acct>/audit_logs?since=<window start>&per_page=1000` with `CF_READ_TOKEN`,
  all pages) must show no write event whose resource matches a `LEGACY` name or id.
  `v2-ledger.ndjson` must list only `NEW` and `SPIKE` targets.
- When everything above passes and no repair is pending, revoke `CF_SETUP_TOKEN`.

### Step 8: switch over

Repoint in this order and tick each off:

1. CLI: every profile in `~/.config/brain/config.json`, and any `BRAIN_API` export in shell
   profiles. `brain auth status` shows `https://brain.hei.dev/api`.
2. Claude Code hooks: confirm they call `~/.local/bin/brain` with that profile.
3. MCP: claude.ai connectors and Claude Code entries point at `https://brain.hei.dev/api/mcp`;
   remove the old ones.
4. Obsidian plugin `data.json`, and Remotely Save at `https://brain.hei.dev/api/dav`. The copied
   vault credentials work.
5. If the owner chose it: set `MEET_INGEST_TENANT_ID` (var) and `MEET_INGEST_TOKEN` (new random
   secret) on `brain`, test `POST /api/ingest/meet`, then repoint the gdrive-watcher to it with the
   new token.

Notion stays off. Connecting it later needs its own registration with
`https://brain.hei.dev/api/notion/callback` and the four `NOTION_*` secrets. The old Workers keep
running untouched until a separate decommission decision. Run `wrangler login` again only after
this step.

### Risks

- The runner, guard and token split stop accidents, not a determined manual command. D1, KV,
  Vectorize and queue write permissions are account-wide while `CF_SETUP_TOKEN` exists, which is
  why it lives only until the end of Step 7.
- The copy is best effort. Writes that reach the old deployment after 6.1 are lost.
- Copied `bk_` keys and vault credentials stay valid on the old Worker. A client that is not
  repointed keeps writing there.
- Both deployments run Dream, the re-embed sweep and the Notion poll on the same AI Gateway until
  the old crons stop, so AI spend roughly doubles.
- Gates S1, S5, S6 and S7 carry the real unknowns: Start entry handling, the DO transport behind
  the strip, D1 import of a trigger-heavy schema at 120 MB, and the REST shape of `get_by_ids`.

## Part C: decisions for the owner

1. Safety model. The recommendation is the same account with the runner and scoped tokens from
   Step 0. The alternative is a separate Cloudflare account, which makes old-resource writes
   impossible by permission. I did not verify whether a Worker on another account can serve
   `brain.hei.dev` without moving or delegating DNS for `hei.dev`, so that option may need a DNS
   change or another domain.
2. Names: hostname `brain.hei.dev`, Worker `brain`, resource prefix `brain-v2-`.
3. Clerk: keep dev instance `electric-bonefish-70` (tenant ids embed Clerk user ids). Supply
   `CLERK_SECRET_KEY` for Step 5.3, and make the additive allowlist change if gate S10 needs it.
4. Tokens: create the four tokens in Step 0.1, and accept `wrangler logout` on this machine for
   the window. That also pauses wrangler use in the other worktrees.
5. Copy window: choose when to quiesce clients. Accept that writes to the old side after the
   final export are not carried over.
6. gdrive-watcher: switch it in Step 8 (set the meet tenant and a new token) or leave it feeding
   the old Worker for now.
7. Stuck documents: decided. They are a bug, not expected state. The new code fixes the ingest
   failure and adds a sweeper (Step 4), and the sweeper reprocesses the 71 copied documents after
   crons are enabled (Step 6.8). The old deployment keeps its stuck rows.
8. Old deployment: its crons keep running, and AI spend doubles until a separate decommission
   decision. Revoking copied keys or vault credentials on the old side is a write there, so this
   plan does not do it.
