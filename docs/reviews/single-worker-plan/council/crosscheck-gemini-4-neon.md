# Final cross-check: Gemini 4 Neon

Reviewer: Gemini 4 Neon, 2026-12-01.
Target: `docs/reviews/single-worker-plan/council/final-plan.md`.
Verification scope: read-only inspection of the repository, installed `node_modules` (`@cloudflare/workers-oauth-provider` 0.8.1, `agents` 0.7.0, `@tanstack/start-server-core` 1.169.15, `@tanstack/react-start` 1.168.26, `@tanstack/start-plugin-core` 1.171.18, `@trpc/client` 11.18.0, `wrangler` 4.105.0 and 4.131.2) and the 2026-12-01 backup (`~/backups/the-brain/2026-12-01/d1-the-brain.sqlite` opened with `immutable=1`, plus `r2-the-brain-bodies/manifest.json`). Nothing was written to Cloudflare or elsewhere in the repo.

## Verdict

**approve with changes**

The core architecture, the old-deployment protection model (closed runner, scoped tokens, `wrangler logout`, guard over the built `dist/server/wrangler.json`, legacy snapshot diff and audit-log check) and the D1/R2/Vectorize/KV copy design are sound and verified against the codebase and backup. However, eight blocking defects would cause a privacy leak, repeated AI spend, data deletion during the D1 load, broken CLI recovery, or step execution failures if executed as written. Fix those eight items (and consider the five non-blocking tightenings) before starting Step 0.

## Numbered objections

### 1. [blocking] Sweeper re-dispatching through `reprocess_document` leaks all 20 private wiki pages to `world` visibility and breaks the W3 anti-loop guard

- **Evidence**:
  - `~/backups/the-brain/2026-12-01/d1-the-brain.sqlite`: all 22 `documents` rows with `status = 'pending'` (20 live, 2 soft-deleted) have `source_kind = 'page'`, and every one joins to a `pages` row with `visibility = 'private'` and `ingested_via = 'wiki'`.
  - `packages/surface/src/catalog.ts:1206-1216`: `reprocessDocumentSurfaceOp` builds `ingestParams` with only `documentId`, `r2Key`, `contentType`, `scope` and `path`. It does not read `pages` and never sets `visibility`, `userId`, `teamId` or `skipEntityExtraction`.
  - `packages/db/src/ingest.ts:146-148`: omitted `visibility` defaults to `"world"`, and omitted `userId` and `teamId` default to `null`.
  - `packages/db/src/pages/backing-doc.ts:79-81,120-130`: `syncBackingDoc` explicitly sets `visibility: page.visibility`, `userId: page.userId`, `teamId: page.teamId` and `skipEntityExtraction: page.ingestedVia === "entity"` (the W3 anti-loop invariant).
- **Risk**: Running Step 6.8 with the Step 4 sweeper indexes 20 private wiki pages as `visibility = 'world'`, exposing them to every member of the tenant (and with `user_id = null`, breaking private-author attribution). For future stuck agent-authored entity pages (`ingested_via = 'entity'`), omitting `skipEntityExtraction: true` feeds dream-synthesis prose back into the entity graph.
- **Exact text change in `final-plan.md`** (Step 4, lines 345-350):
  Replace:
  > - New sweeper in the 5-minute cron (`packages/db/src/ingest/sweeper.ts`, called from `scheduled`): documents in `pending` or `processing` with `updated_at` older than 30 minutes are re-dispatched through `reprocess_document`'s path with a nonce instance id, at most 3 times (count kept in `documents.metadata.sweepAttempts`), then set to `failed`.
  With:
  > - New sweeper in the 5-minute cron (DB queries in `packages/db/src/ingest-sweeper.ts`, invoked from `scheduled` in `apps/api/src/index.ts` with an injected `BATCH_INGEST` dispatcher): selects live rows only (`status IN ('pending', 'processing') AND deleted_at IS NULL AND updated_at < <cutoff>`). For `source_kind = 'page'` rows, load the linked `pages` row (`pages.document_id = documents.id`); if the page is missing or soft-deleted, soft-delete the orphan backing doc instead of re-ingesting, and otherwise pass `visibility: page.visibility`, `userId: page.userId`, `teamId: page.teamId`, `scope: page.scope`, `path`, and `skipEntityExtraction: page.ingestedVia === 'entity'` (preserving private visibility and the W3 anti-loop guard). For non-page rows, preserve `teamId: doc.teamId`, `userId: doc.userId`, and existing chunk `visibility` if chunks exist (else `'world'`). Re-dispatch at most 3 times (count kept in `documents.metadata.sweepAttempts`), then set to `failed` with `metadata.lastError`.

### 2. [blocking] Sweeper does not exclude soft-deleted documents, and Step 6.8 counts them in its pass query

- **Evidence**:
  - `~/backups/the-brain/2026-12-01/d1-the-brain.sqlite`: of the 71 `documents` rows in `pending` (22) or `processing` (49), 13 have `deleted_at IS NOT NULL` (2 `pending` and 11 `processing`, holding 5,571 chunks, including one 2,733-chunk document). Only 58 are live (`deleted_at IS NULL`: 20 `pending` and 38 `processing`).
  - `packages/db/src/scoped/db.ts:612-618`: `getDocumentById` filters `isNull(documents.deletedAt)`. Routing a soft-deleted doc through `reprocess_document` throws `document <id> not found`; bypassing `getDocumentById` into `BatchIngestWorkflow` wastes Workers AI embedding 5,571 deleted chunks, upserts vectors for deleted chunks into Vectorize, inserts live chunks under deleted `pending` docs, and runs `runEntityExtraction` (`apps/api/src/entity-extraction.ts:194-279`), creating live entities and mentions in the Knowledge Graph from deleted documents.
  - `docs/reviews/single-worker-plan/council/final-plan.md:556-560` and `:651`: Step 6.8 states `71 in the 2026-12-01 backup` and checks `SELECT status, count(*) FROM documents GROUP BY 1`. Once the sweeper properly filters `deleted_at IS NULL`, the 13 soft-deleted rows remain in `pending`/`processing` and Step 6.8's pass query fails.
- **Exact text change in `final-plan.md`**:
  - Step 6.8 (lines 556-560): replace `every copied non-terminal document (71 in the 2026-12-01 backup, 10 per tick, so about 40 minutes)` with `every copied live non-terminal document (58 live in the 2026-12-01 backup, 10 per tick, so about 30 minutes; 13 soft-deleted rows are ignored)` and replace `SELECT status, count(*) FROM documents GROUP BY 1` with `SELECT status, count(*) FROM documents WHERE deleted_at IS NULL GROUP BY 1`.
  - Part C item 7 (line 651): replace `reprocesses the 71 copied documents` with `reprocesses the 58 live copied stuck documents (ignoring the 13 soft-deleted ones)`.

### 3. [blocking] Sweeper 30-minute staleness threshold is shorter than the Workflow's 127-minute per-step retry backoff, causing double-dispatch and repeated AI spend

- **Evidence**:
  - `docs/reviews/single-worker-plan/council/final-plan.md:341-342`: each embed-batch step uses `retries: { limit: 8, delay: "30 seconds", backoff: "exponential" }`. Exponential backoff across 8 retries spans `30 * (1 + 2 + 4 + 8 + 16 + 32 + 64 + 128) = 7,650 seconds` (127.5 minutes) on a single batch step.
  - `packages/db/src/ingest.ts:90,157-177,189`: `documents.updated_at` is only written when entering `processing` and when finalizing to `indexed`, not between embed batches.
  - `docs/reviews/single-worker-plan/council/final-plan.md:346-348`: the sweeper re-dispatches any `pending`/`processing` document whose `updated_at` is older than 30 minutes using a fresh nonce instance id.
  - `~/backups/the-brain/2026-12-01/d1-the-brain.sqlite`: all 4,159 chunks across the 38 live `processing` documents already have `embedded_at IS NOT NULL` (embedded by the monthly reembed cron), yet the plan re-embeds them from scratch on re-dispatch.
- **Risk**: A slow or retrying `BatchIngestWorkflow` stays alive past 30 minutes, causing the sweeper to spawn a second (and third) concurrent Workflow instance for the same document. Both instances call Workers AI on the same chunks and race on `documents.status`, `chunks` and `entity_mentions`.
- **Exact text change in `final-plan.md`** (Step 4, lines 340-350):
  Replace:
  > each with `retries: { limit: 8, delay: "30 seconds", backoff: "exponential" }`
  With:
  > each with `retries: { limit: 5, delay: "15 seconds", backoff: "exponential" }` (about 8 minutes worst-case per batch). Touch `documents.updated_at` at the end of each embed-batch step (heartbeat), and skip chunks in the batch that already have `embedded_at IS NOT NULL AND embedding_model = EMBEDDING_MODEL` (so retries and the 38 copied `processing` docs do not re-pay Workers AI for already-embedded chunks). Record the dispatched Workflow instance id in `documents.metadata.workflowInstanceId`; before re-dispatching a stale document, the sweeper checks `(await env.BATCH_INGEST.get(id).status()).status` and skips any instance still `queued`, `running`, `waiting` or `waitingForPause`, re-dispatching only when the instance is `errored`, `terminated`, `complete` (without finalizing) or missing.

### 4. [blocking] Stepped `BatchIngestWorkflow` drops KG entity extraction, omits required batch/metadata methods, and risks the 1 MiB Workflow step-output cap

- **Evidence**:
  - `apps/api/src/workflow.ts:32` calls `runBatchIngest` (`apps/api/src/ingest.ts:60-81`), which runs `runBatchIngestCore` followed by non-fatal `runEntityExtraction(services, docId)` for `[params.documentId, ...result.partDocumentIds]` when `result.status !== "failed" && params.skipEntityExtraction !== true`. Step 4 (`final-plan.md:340-344`) decomposes `BatchIngestWorkflow` into `(extract and chunk, one step per embed batch, finalize)` and omits entity extraction completely.
  - `packages/db/src/scoped/vectorize.ts:143-154`: `ScopedVectorize.upsert` accepts only a single `ScopedUpsert`, not an array.
  - `packages/db/src/scoped/db.ts:901-911`: `ScopedDB.updateChunkEmbedding` updates only one chunk per `db.batch` plus audit row.
  - `packages/db/drizzle/0000_init.sql:24-50` and `packages/db/src/scoped/db.ts:157-166,918-937`: `documents` has no `error` column (only `metadata` TEXT) and `UpdateDocumentStatusInput` has no `metadata` field.
  - `apps/api/src/workflow.ts:10-12` and `packages/shared/src/constants.ts:51-53`: Cloudflare Workflows caps each `step.do` output at 1 MiB, while documents can be up to `MAX_BODY_BYTES = 8 MiB` / `MAX_CHUNKS_PER_DOC = 4000` chunks; returning chunk contents from step 1 breaks on large documents.
  - `packages/db/src/ingest.ts:208-250`: `resolvePartOwners` calls `insertDocument` for child parts when `parts.length > 1`, which collides on `ux_documents_tenant_slug` (`${baseSlug}-pN`) if step 1 re-runs after a partial split.
  - `apps/api/src/bindings.ts:19-23` vs `packages/db/src/env.ts:9-93`: `BATCH_INGEST` is typed in `apps/api`, not `packages/db`, and `packages/db/src/ingest.ts` already exists (so creating `packages/db/src/ingest/sweeper.ts` risks module-path ambiguity with `packages/db/src/ingest.ts`).
- **Exact text change in `final-plan.md`** (Step 4, lines 338-344):
  Replace the two bullets for `runBatchIngestCore` and `BatchIngestWorkflow` with:
  > - Add `ScopedVectorize.upsertBatch(vectors: ScopedUpsert[])` (`packages/db/src/scoped/vectorize.ts`), `ScopedDB.updateChunkEmbeddings(chunkIds, patch)` (`packages/db/src/scoped/db.ts`), and optional `metadata` patch support on `ScopedDB.updateDocumentStatus` (storing `lastError`, `sweepAttempts` and `workflowInstanceId` in `documents.metadata` JSON). Update `runBatchIngestCore` (`packages/db/src/ingest.ts:155-175`) to call `upsertBatch` and `updateChunkEmbeddings` once per embed batch, and make `resolvePartOwners` (`ingest.ts:208-250`) reuse existing child part rows by slug instead of failing on `ux_documents_tenant_slug` on retry.
  > - `BatchIngestWorkflow` (`apps/api/src/workflow.ts:32`): split into durable steps that never return chunk bodies across step boundaries (staying well under the 1 MiB step cap): (1) `extract-and-chunk` reads R2, plans parts, inserts chunks into D1, and returns only `{ owners, totalChunks, markdownPreview }`; (2) one `embed-batch-<i>` step per `EMBED_BATCH_SIZE` slice loads its batch from D1, skips already-embedded chunks on `EMBEDDING_MODEL`, embeds, calls `upsertBatch` and `updateChunkEmbeddings`, and touches `documents.updated_at`; (3) `finalize` marks each part `indexed`; (4) if `params.skipEntityExtraction !== true`, a non-fatal `entity-extraction-<docId>` step runs `runEntityExtraction` for `[documentId, ...partDocumentIds]` (matching `apps/api/src/ingest.ts:72-78`). Wrap steps 1-3 in `try/catch` so final exhaustion runs `step.do("mark-failed", ...)` to set `status: "failed"` and record `metadata.lastError` before rethrowing.

### 5. [blocking] Step 6.3 glob `for f in "$D"/sql/*.sql` executes `<file>.undo.sql` (and `000-reset.sql`), deleting every loaded table if undo files exist

- **Evidence**:
  - `docs/reviews/single-worker-plan/council/final-plan.md:460`: Step 6.1 writes `$D/sql/000-reset.sql` containing `DELETE FROM <table>;` for every base table.
  - `docs/reviews/single-worker-plan/council/final-plan.md:480`: Step 6.2 writes `<file>.undo.sql` in `$D/sql/` if Gate S6 shows partial application.
  - `docs/reviews/single-worker-plan/council/final-plan.md:485`: Step 6.3 executes `for f in "$D"/sql/*.sql; do bun run scripts/v2/run.ts d1-load "$f" --env prod || break; done`.
- **Risk**: Every `<file>.undo.sql` matches `*.sql` and sorts lexicographically right after `<file>.sql`. If Gate S6 triggers undo-file generation, Step 6.3 loads a table file and immediately executes its `.undo.sql` file, deleting the rows it just loaded. Keeping `000-reset.sql` in `$D/sql/` also causes Step 6.3 to re-run `DELETE FROM` on every table.
- **Exact text change in `final-plan.md`**:
  - Step 6.1 (line 460): replace `$D/sql/000-reset.sql` with `$D/reset.sql` (and prepend `PRAGMA defer_foreign_keys = on;` to it).
  - Step 6.2 (line 480): replace `writes <file>.undo.sql if gate S6 showed partial application.` with `writes undo files into a separate directory $D/undo/<basename>.undo.sql (never inside $D/sql/) if gate S6 showed partial application.`
  - Step 6.3 (line 485): keep `$D/sql/` strictly for forward-load files.

### 6. [blocking] CLI legacy URL refusal at `config.ts:91,114` breaks `brain auth login --api https://brain.hei.dev/api` and misses `$BRAIN_API` and `--api`

- **Evidence**:
  - `apps/cli/src/config.ts:90-91`: `getProfile(config, name)` reads the stored profile from `~/.config/brain/config.json` before CLI flags or `$BRAIN_API` are applied.
  - `apps/cli/src/commands/auth.ts:88-89`: `handleDeviceLogin` (`brain auth login --api https://brain.hei.dev/api`) calls `applyGlobals(getProfile(config, name), globals)`. Throwing inside `getProfile` crashes the very recovery command printed by the error message before `--api` can override the legacy URL; it also breaks `brain login --token ... --api ...` (`auth.ts:50`), `brain logout` (`auth.ts:61`) and `brain auth status` / `whoami` (`auth.ts:77,177-178`, which calls `redactProfile` at `config.ts:114`).
  - `apps/cli/src/session.ts:71`: `const apiUrl = flags.api?.trim() || env.BRAIN_API?.trim() || profile.apiUrl` is where `$BRAIN_API`, `--api` and `profile.apiUrl` are actually resolved.
- **Exact text change in `final-plan.md`** (Step 4, lines 327-330):
  Replace:
  > CLI: `DEFAULT_API_URL = "https://brain.hei.dev/api"` (`apps/cli/src/config.ts:18`). Where the profile is resolved (`config.ts:91,114`), refuse any `apiUrl` from a profile or `$BRAIN_API` whose host ends in `.workers.dev`, with the message `run: brain auth login --api https://brain.hei.dev/api`.
  With:
  > CLI: `DEFAULT_API_URL = "https://brain.hei.dev/api"` (`apps/cli/src/config.ts:18`). Add an `assertNonLegacyApiUrl(apiUrl)` helper in `apps/cli/src/config.ts` that refuses any URL whose host ends in `.workers.dev` with the message `run: brain auth login --api https://brain.hei.dev/api`, and call it after merging `--api`, `$BRAIN_API` and the profile in `resolveSession` (`apps/cli/src/session.ts:71`) and after `applyGlobals(...)` in `handleDeviceLogin` and `handleTokenLogin` (`apps/cli/src/commands/auth.ts:50,89`). Do not throw in `getProfile` or `redactProfile` so `brain auth status`, `brain logout` and `brain auth login --api https://brain.hei.dev/api` still work against a legacy config file.

### 7. [blocking] `apps/api/package.json` lacks an `"exports"` map for `@brain/api/lib`, and `biome.json:88` hardcodes `apps/dashboard/src/components/ui/**`

- **Evidence**:
  - `apps/api/package.json:1-6`: declares `"main": "./src/index.ts"` with no `"exports"` field. Importing `@brain/api/lib` in `apps/brain/src/server.ts` (Step 2.2, line 232) fails TypeScript (`tsc --noEmit`) and Vite module resolution because `@brain/api/lib` does not map to `./src/lib.ts`.
  - `biome.json:88`: has `"includes": ["apps/dashboard/src/components/ui/**"]` relaxing `noExplicitAny` and `noNonNullAssertion` for UI primitives. After `git mv apps/dashboard apps/brain` in Step 1, that override no longer matches `apps/brain/src/components/ui/**`.
- **Exact text change in `final-plan.md`**:
  - Step 1 item 2 (lines 182-183): append `Update biome.json:88 from apps/dashboard/src/components/ui/** to apps/brain/src/components/ui/**.`
  - Step 2.1 (line 206): append `Add "exports": { ".": "./src/index.ts", "./lib": "./src/lib.ts" } to apps/api/package.json.`

### 8. [blocking] `wrangler delete --name brain-v2-spike --force` uses a nonexistent `--name` flag, breaking spike teardown

- **Evidence**:
  - Verified against both `apps/dashboard/node_modules/.bin/wrangler` (4.105.0) and global `wrangler` (4.131.2): `wrangler delete --help` defines `name` only as a positional argument (`wrangler delete [name]`), with options `--dry-run` and `--force`. There is no `--name` flag.
  - Also verified: `wrangler d1 delete <name>` and `wrangler kv namespace delete` accept `-y` (`--skip-confirmation`), and `wrangler vectorize delete <name>` accepts `-y` (`--force`).
- **Exact text change in `final-plan.md`** (Step 0.2, line 152):
  Replace:
  > `wrangler delete --name brain-v2-spike --force` (removes the Worker, its queue consumers and its DO namespace), then `wrangler workflows delete` for the five spike Workflows, `wrangler queues delete` for the eight spike queues, and the delete commands for the spike D1, R2 bucket (emptied first), KV namespace and both Vectorize indexes.
  With:
  > `wrangler delete brain-v2-spike --force` (positional Worker name, no `--name`; removes the Worker, its queue consumers and its DO namespace), then `wrangler workflows delete` for the five spike Workflows, `wrangler queues delete` for the eight spike queues, `wrangler d1 delete brain-v2-spike -y`, empty `brain-v2-spike` R2 bucket (via `Bun.S3Client` with the spike S3 token or REST delete) then `wrangler r2 bucket delete brain-v2-spike`, `wrangler kv namespace delete --namespace-id <spike-kv-id> -y`, and `wrangler vectorize delete <idx> -y` for both spike indexes.

---

### 9. [non-blocking] Ruling 14 / Step 2.2 omits how `brainCall` (`src/server/brain.ts:93`) reaches `apiFetch` across its 60 callers in `fns.ts`

- **Evidence**:
  - `apps/dashboard/src/server/brain.ts:93`: `brainCall<T>(name, readOnly, input)` takes no `context` parameter and is called at 60 sites in `apps/dashboard/src/server/fns.ts`.
  - `node_modules/.bun/@tanstack+start-server-core@1.169.15/node_modules/@tanstack/start-server-core/dist/esm/index.js:1-6` and `node_modules/.bun/@tanstack+react-start-server@1.167.20+7492c01c6988791b/node_modules/@tanstack/react-start-server/dist/esm/index.js:1-5`: `@tanstack/react-start/server` does not export `getStartContext()`.
  - Passing `{ context: { apiFetch } }` into `startHandler.fetch` makes `context.apiFetch` available inside `.handler(({ data, context }) => ...)` in `fns.ts` and `GET: ({ params, context })` in `wiki-media.$id.tsx`, but `brainCall` cannot read it without either threading `context.apiFetch` through all 60 callers in `fns.ts` or using an `AsyncLocalStorage` holder set in `src/server.ts` around `startHandler.fetch` (Ruling 14's fallback, which keeps edits to the 4 `BRAIN_API.fetch` sites).
- **Exact text change in `final-plan.md`** (Step 2.2, lines 233-235):
  Clarify: either thread `context.apiFetch` into `brainCall` across its 60 callers in `src/server/fns.ts`, or wrap `startHandler.fetch` in `src/server.ts` with a request-scoped `AsyncLocalStorage<typeof apiFetch>` read by `brain.ts`, `fns.ts:455,731` and `wiki-media.$id.tsx:29`.

### 10. [non-blocking] `run.ts secret` skips `guard.ts`, and `guard.ts` does not enforce the chosen `--env`

- **Evidence**:
  - `docs/reviews/single-worker-plan/council/final-plan.md:127-130`: `guard.ts <wrangler-json>` accepts any id in `NEW` or `SPIKE` and any name in `{brain, brain-v2-spike}` without checking whether it matches `--env spike|prod`. Running `run.ts deploy --env prod` while `apps/brain/wrangler.jsonc` still holds spike config passes `guard.ts`.
  - `docs/reviews/single-worker-plan/council/final-plan.md:148`: `secret <NAME>` runs `wrangler secret put <NAME> --config apps/brain/dist/server/wrangler.json` without running `guard.ts` first, so a stale `dist/server/wrangler.json` is not caught.
- **Exact text change in `final-plan.md`** (Step 0.2, lines 127-130 and 148):
  Require `guard.ts <wrangler-json> --env spike|prod|test` so `guard.ts` accepts only the selected environment's name and id set, and run `guard.ts apps/brain/dist/server/wrangler.json --env <env>` at the start of `secret <NAME>`.

### 11. [non-blocking] Step 1.3 placeholder ids before Step 3.2, optional `env.API_URL` in tests, and `NOTION_REDIRECT_URI` re-export

- **Evidence**:
  - `docs/reviews/single-worker-plan/council/final-plan.md:184-186`: Step 1.3 writes the spike config to `apps/brain/wrangler.jsonc` before Step 3.2 creates the spike D1 and KV namespace, so Steps 1-2 need all-zero placeholder ids until Step 3.2 fills real ids.
  - `packages/db/src/env.ts:58`: `API_URL?: string` is optional and unset in unit tests (`apps/api/test/`). Unguarded `${env.API_URL}/dav` in `packages/db/src/vault/ops.ts:31` or `${env.API_URL}/notion/callback` in `notionRedirectUri(env)` yields `"undefined/dav"` when `API_URL` is unset (compare `packages/surface/src/catalog.ts:1024`, which guards with `ctx.env.API_URL ?? ""`).
  - `packages/db/src/notion/index.ts:21`: re-exports `NOTION_REDIRECT_URI` from `./oauth`; removing that constant in `oauth.ts:19` without updating `notion/index.ts:21` breaks `tsc`.
- **Exact text change in `final-plan.md`**:
  - Step 1 item 3 (line 185): note that `apps/brain/wrangler.jsonc` uses all-zero placeholder D1/KV ids during Steps 1-2 until Step 3.2 records the created spike ids.
  - Step 2.1 (lines 212-215): use `${(env.API_URL ?? "").replace(/\/$/, "")}/dav` and `${(env.API_URL ?? "").replace(/\/$/, "")}/notion/callback`, and replace the `NOTION_REDIRECT_URI` export in `packages/db/src/notion/index.ts:21` with `notionRedirectUri`.

### 12. [non-blocking] `CF_READ_TOKEN` audit-log permission name and R2 omission in Risks

- **Evidence**:
  - `docs/reviews/single-worker-plan/council/final-plan.md:100`: lists `Account Settings Read (audit log)` on `CF_READ_TOKEN`. In Cloudflare API tokens, `GET /accounts/<acct>/audit_logs` (Step 7, line 596) requires `Audit Logs Read` (separate from `Account Settings Read`).
  - `docs/reviews/single-worker-plan/council/final-plan.md:103` vs `:624`: `CF_SETUP_TOKEN` carries `Workers R2 Storage Edit`, so R2 write permission is also account-wide while `CF_SETUP_TOKEN` exists, but Risks line 624 lists only `D1, KV, Vectorize and queue write permissions`.
- **Exact text change in `final-plan.md`**:
  - Step 0.1 (line 100): change `Account Settings Read (audit log)` to `Audit Logs Read, Account Settings Read`.
  - Risks (line 624): change `D1, KV, Vectorize and queue write permissions` to `D1, R2, KV, Vectorize and queue write permissions`.

### 13. [non-blocking] Static report under `public/` still links to legacy `workers.dev` URLs

- **Evidence**:
  - `apps/dashboard/public/brain-features-report.html:94,401-402` embeds `brain-dashboard.dominik-fretz.workers.dev` and `brain-api.dominik-fretz.workers.dev`. It is copied verbatim into `dist/client/brain-features-report.html`, while `scripts/legacy-urls.test.ts` (Step 4, line 365) only scans `apps/*/src` and `packages/*/src`.
- **Exact text change in `final-plan.md`** (Step 4 or Ruling 7): note that `apps/brain/public/brain-features-report.html` either gets updated or removed (or explicitly left as historical documentation).

## Rulings explicitly endorsed

I verified against the codebase, `node_modules` and the 2026-12-01 backup and explicitly endorse these rulings:

- **Ruling 1** (`src/server.ts` entry with S1 gate): confirmed `@tanstack/start-plugin-core` `planning.js:77-82` and `@tanstack/react-start` `dist/default-entry/esm/server.js:1-11`.
- **Ruling 2** (strip `/api` once at the OAuthProvider boundary): confirmed `oauth-provider.js:855-890,2946-2979` (`parseAuthRequest` reads only `searchParams`, not `pathname`) and `apps/api/src/index.ts:283-303`.
- **Ruling 3** (strip `/api` for MCP handler and `resolveExternalToken`, verified by S5): confirmed `apps/api/src/mcp/oauth-handler.ts:47,52,62`, `apps/api/src/index.ts:922`, and `agents/dist/mcp/index.js:25-31,1518-1538` (default `streamable-http` transport uses `mcp-session-id` header, not an SSE endpoint path).
- **Ruling 4** (relative consent-page fetches `authorize/orgs` and `callback`): confirmed `apps/api/src/oauth/authorize.ts:72,126,164`.
- **Ruling 5** (WebDAV `hrefRoot` prefixed from `env.API_URL` pathname): confirmed `apps/api/src/vault-dav/index.ts:263-274`.
- **Ruling 6** (leave `bucket: "the-brain-bodies"` in DAV queue payload): confirmed unused outside the type in `apps/api/src/vault-events/consume.ts:46`.
- **Ruling 8** (queue dispatch by suffix, throwing on unknown queues): confirmed `apps/api/src/index.ts:844-851` currently uses `===`.
- **Ruling 9** (`git mv apps/dashboard apps/brain` and immediate removal of moved `dist/` and `.wrangler/`): confirmed `apps/dashboard/.wrangler/deploy/config.json` redirects to `dist/server/wrangler.json` (`brain-dashboard`). (Update `biome.json:88` per Objection 7.)
- **Ruling 10** (`apps/api/wrangler.test.jsonc`, delete API deploy scripts, enforce credential control for the three extra worktrees): confirmed `apps/api/package.json:9-10`, `apps/api/vitest.config.ts:34` and `git worktree list`.
- **Ruling 11** (same account, closed runner, scoped tokens, `wrangler logout`): strong defense in depth; tighten with Objections 10 and 12.
- **Ruling 12** (always pass `--config apps/brain/dist/server/wrangler.json` after guarding it): eliminates `.wrangler/deploy/config.json` redirect drift.
- **Ruling 13** (Clerk build-time `VITE_CLERK_PUBLISHABLE_KEY` plus `nodejs_compat_populate_process_env`): confirmed `apps/dashboard/wrangler.jsonc:6`, `src/start.ts:19-21`, `src/env.ts:29` and `.env`.
- **Ruling 15** (fix `Uint8Array<ArrayBuffer>` in `packages/db/src/auth/tokens.ts` first, split tsconfig only if S3 needs it): confirmed `apps/dashboard/src/server/brain.ts:8-15` and `packages/db/src/auth/tokens.ts:22-28`.
- **Ruling 16** (single `wrangler d1 execute --file` path with `UPDATE ... ||` splitting above 90,000 bytes, verified by S6): confirmed backup row sizes (`entities` rowid 2323 has `source_chunk_ids` = 236,937 bytes; `entities` 2282/2263/2400/2255, `memory_audit` 36048, `pages` 49; no BLOBs) and SQLite accepts explicit `rowid` alongside `INTEGER PRIMARY KEY`.
- **Ruling 17** (keep all 9 FTS5 triggers, verify `*_fts_docsize` and `MATCH` remotely via REST): confirmed `packages/db/drizzle/0001_fts5_and_expression_indexes.sql:21-56` and `scripts/backup/d1-backup.ts:99` (local read-back rebuilds FTS).
- **Ruling 18** (`PRAGMA defer_foreign_keys = on` plus assertion that `facts`, `sessions`, `session_turns` are empty): confirmed only two FKs in `packages/db/drizzle/0000_init.sql:349,369` and 0 rows in all three tables in the backup.
- **Ruling 19** (do not copy `sqlite_sequence`, verify `seq = max(id)`): confirmed backup has duplicate `page_revisions 2020` caused by `scripts/backup/d1-backup.ts:101-102`.
- **Ruling 20** (copy all base tables including `cli_auth_sessions` and `cli_refresh_tokens`; skip `d1_migrations`, `sqlite_sequence`, `_cf_*` and FTS tables): confirmed row counts in backup (`cli_auth_sessions` = 3, `cli_refresh_tokens` = 0).
- **Ruling 21** (derive `audit-export-cursor:<tenantId>` from the copied R2 archives): confirmed `packages/db/src/governance/store.ts:411` (`gt(memoryAudit.at, cursor)`) and `packages/db/src/sessions/idle.ts:76-80`.
- **Ruling 22** (copy live embedded vectors only): confirmed backup counts (24,187 chunks, 17,814 entities).
- **Ruling 23** (set vector `namespace` from returned namespace else `metadata.tenant_id`, assert equality with D1 `tenant_id`): confirmed `packages/db/src/scoped/vectorize.ts:143-155`.
- **Ruling 24** (create metadata indexes on both new Vectorize indexes before first upsert): confirmed `scope` is NULL on all chunks and entities in the backup and checked `packages/db/src/dream/dedup.ts:240`, `packages/db/src/graph/dedup.ts:88-90` and `packages/db/src/scoped/vectorize.ts:68-71`.
- **Ruling 25** (verify vectors by read-back per id, not raw index totals): sound given orphan vectors in old indexes.
- **Ruling 26** (repair chunk gaps by setting `embedded_at = NULL`, accept entity gaps): confirmed `packages/db/src/backfill/reembed.ts:55-66`.
- **Ruling 28** (omit `triggers` until data passes verification): essential to prevent premature cron writes.
- **Ruling 29** (heartbeats off, Notion off, Meet as owner decision): confirmed `apps/api/src/beat.ts:58` and `notion_connections` = 0 rows.
- **Ruling 30** (ban `wrangler d1 migrations list` on old DB; use REST SELECT with read token): confirmed `scripts/backup/d1-backup.ts:16` enforces SELECT-only and avoids `initMigrationsTable`.
- **Ruling 31** (bucket-scoped R2 S3 token for `brain-v2-bodies` uploads): enforces old-bucket isolation by permission.
- **Ruling 32** (local gates first, then throwaway `brain-v2-spike*` remote spike): right sequence to catch build, DO, D1 and Vectorize unknowns cheaply.
- **Ruling 33** (hard refusal of `*.workers.dev` in CLI): endorse the policy, with the implementation sites corrected per Objection 6.
- **Ruling 34** (`/api/mcpx` verified by test rather than extra outer-router code): confirmed `oauth-provider.js:1067-1075` and `agents/dist/mcp/index.js:1231` reject `/mcpx` after strip.
- **Ruling 35** (keep existing `apps/api` suite unchanged, add focused prefix/router/legacy-url/runner tests): clean separation.
- **Ruling 36** (assert target D1 is empty before load; reset if S10 auto-provisioned rows): confirmed `packages/db/src/auth/principal.ts:160-185`, with reset/undo files moved out of `$D/sql/` per Objection 5.
