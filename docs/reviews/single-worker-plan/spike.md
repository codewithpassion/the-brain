# Spike results

Gate results from Step 3 of `docs/single-worker-hei-dev-plan.md`, run on 2026-12-01 through `scripts/v2/run.ts` on the `brain-v2-spike*` resources.

## Before the spike

- Legacy snapshot: `~/backups/the-brain/2026-12-01-pre/legacy-snapshot.json`. Three reads were denied (403), as plan 0.1 expected: the AI Gateway list, the `default` gateway, and the `hei.dev` DNS records. Neither old R2 bucket has event notification rules (404 on the configuration read).
- Preflight: no spike name existed.
- Create: 19 wrangler steps. D1 `brain-v2-spike` is `7f0d72e0-4197-4a84-8c69-307c2e150595`, KV is `7a309e65211a4521b5447cd8c9a21109` (`scripts/v2/ids.json`).
- Migrate: 0000 to 0014 applied.
- Deploy: version `7c715507-8bed-4fba-9b3d-17039a97b090`, all queues, Workflows and the `BrainMCP` Durable Object bound.
- Secrets: `CLERK_SECRET_KEY` (dev instance `electric-bonefish-70`, from the repo `.env`) and a new random `DEVICE_FLOW_SECRET`.

## Gates

| Gate | Result | Notes |
|---|---|---|
| S1 | Pass | Build, exports and client-bundle checks done locally in phase B. |
| S3 | Pass | Root `bun run check` passes, with `apps/brain/tsconfig.worker.json` as the fallback. |
| S4 | Pass | `index.js` plus server `assets/` is about 4.3 MB gzipped, under 10 MB. The deploy uploaded in 12.6 s with no startup error. `/api/health` answers 200, `/` answers 200 in 0.22 s. |
| S6a | Atomic | `probe.sql` (CREATE, INSERT, INSERT into a missing table) failed and left no `s6_probe` table. Retry rule: rerun the failed file. No undo files are generated. |
| S7 | Pass (read half) | `get_by_ids` on `brain-chunks` returns `values` (1024), `namespace` and `metadata` (`embedding_model`, `tenant_id`, `visibility`). The largest accepted batch is 20 ids ("max id count is 20"). An NDJSON upsert into `brain-v2-spike-chunks` with namespace `s7-tenant` was processed within about 60 s; a namespaced query with filter `visibility = world` returned it (score 0.99999). The probe vector was deleted. |
| S6 | Pass | `d1-gen` on the 2026-12-01 backup: 30 files, 344,998 rows, 2 rows split into UPDATE pieces, largest statement 80,085 bytes. `d1-load-manifest` loaded all 30 files in 3 min 35 s with no "Statement too long". A fresh read-back passed `check postload-d1`: every table's row count and SHA-256 equal (so entity rowid 2323 is byte-equal), FTS docsize counts 31,155 and 17,902 with identical MATCH results, no new orphans. The 0015 columns are absent as expected. |
| S2 | Pass | Signed in on the spike in a remote browser as a Clerk dev test user. `/documents` rendered through `apiFetch` (0 documents, no error). A dashboard `think` call returned "Ivo keeps the Kestrel Point lighthouse on Thursdays" with its citation, and `get_token_spend` for that tenant then showed 23.6 neurons recorded. |
| S5 | Pass, one gap | A `POST /api/documents` (text/markdown) ran a `brain-v2-spike-batch-ingest` instance to `complete` and the document is `indexed`. A message sent to `brain-v2-spike-backfill` (REST, spike queue) was consumed by `handleBackfillQueue` and its document is `indexed`. MCP OAuth: dynamic registration at `/api/register`, Clerk sign-in on `/api/authorize`, consent (`/api/authorize/orgs` and `/api/callback`, both relative fetches, 200), code exchange at `/api/oauth/token` with PKCE, then `tools/list` on `/mcp` with that token. `/mcp/<tenant>` with an API key: initialize, `search`, then a fresh session, initialize, `search` again, all fine. An 8 MiB signed-upload PUT to `/api/uploads/<token>` stored an object whose etag equals the local MD5. An 8 MiB DAV PUT to `/api/dav/spike/big8.md` returned 201 and read back with the same MD5; PROPFIND hrefs are under `/api/dav/`. Gap: the test user has one org, so the consent page skipped the org picker; the picker path is covered by `api-prefix.test.ts` but not run live. |
| S12 | Pass | After merging Step 4.3 and applying 0015 on the spike: `scripts/v2/ingest-load.ts` posted five distinct ~300 KB transcripts at once to `POST /api/documents`. All five ended `indexed` (153 to 155 chunks each) within about 25 s of each other, each owned by its own `brain-v2-spike-batch-ingest` instance, all instances `complete`, none errored. |
| S12b | Pass | The spike's copied rows had 58 live stuck roots. A `d1-run` soft-deleted 56, keeping one pending private wiki backing doc (`af7de486…`) and one processing transcript (`844f3cbe…`, whose R2 body was uploaded to the spike bucket). With the spike cron on `*/5 * * * *`, both were `indexed` within 10 minutes, owned by `sweep-<id>-1` with `ingest_attempts = 1`. The wiki chunk is `private` and owned by the page's user. The copied `queued` Dream row became `failure` with `lost dispatch`. |
| S8 | Pass | A REST object PUT to `brain-v2-spike-bodies` with `Content-Type: image/png` reads back as `image/png`. The probe object was deleted. |

Routing checks on `https://brain-v2-spike.dominik-fretz.workers.dev`: `/.well-known/oauth-protected-resource/mcp` returns resource `<origin>/mcp`; `/api/mcp` is 404; unauthenticated `POST /mcp` is 401.

## Fixes found by the spike

- `wrangler --env-file=<f>` placed before the subcommand makes wrangler reject the subcommand's own flags ("Unknown argument: json"). The runner now appends it last.
- The first read-back failed with "insert into entity_relations failed (table entity_mentions has no column named from_entity_id)". `scripts/backup/d1-backup.ts` prepared a new Bun statement per row and never finalized it; after 178k `entity_mentions` rows a later table's insert ran against the wrong table. It now prepares one statement per column list and finalizes it after each batch. The 2026-12-01 backup was taken before this code path existed in the runner (it ran the original script) and its counts and integrity check were already verified.
- Clerk asks new devices for an email code (second factor). The `/api/authorize` page mounts clerk-js 4.73.14, whose `#/factor-two` screen renders blank. A user signing in with Google is not asked. The spike finished the factor through the Clerk JS API with a `+clerk_test` address (code 424242). This is the existing authorize page's behaviour, not a change from the merge; it is worth fixing before the owner signs in with email and password.
- Test users on the Clerk dev instance: `dev+brainv2spike@harbouredgeintelligence.ai` (API-key tests) and `dev+clerk_test@harbouredgeintelligence.ai` (OAuth and dashboard). Both should be deleted after Step 4.
- An 8 MiB markdown file PUT through DAV goes through the vault-events consumer, which ingests inline (`runDocIngestCore`, not the Workflow). The first such file was caught mid-run by a redeploy; a retry under the new code ended it `failed` with `ingest_error = "8007: Max context reached 60700 tokens but model supports only 60000"`. The test body was random letters, which tokenize far worse than prose. It ends `failed` with a reason, not stuck, but very large vault files can fail on this path.
- `run.ts d1-select "<SELECT>"` was added so the remaining checks read the target D1 through the runner (readback policy: one SELECT on the env's own D1) instead of hand-made REST calls.
- Stuck-work forecast for Step 6.8, from the 2026-12-01 backup: of the 58 live stuck roots, 20 are pending wiki backing docs (page path) and 38 are processing transcripts. All 38 have chunks of a single tier, no `origin`, and an R2 body in the export manifest, so none should fail closed.

## Step 6 rehearsal on the spike

Run from a fresh read-only export (`export-legacy` into `~/backups/the-brain/2026-12-01-rehearsal`, 2,806 R2 objects, 0 failed) with every Step 6 op under `--env spike`:

- `check precopy-assert` failed as designed on the spike's rows and wrote `recovery/reset.sql`; `d1-run` of it removed 704,899 rows; the rerun passed and listed the 58 stuck roots and the one queued Dream row.
- `d1-gen` (30 files, 344,998 rows), `d1-load-manifest` in 2 min 19 s, `readback`, `check postload-d1`: pass.
- `r2-upload`: 2,806 of 2,806. `check postload-r2` reported only 33 extra keys (2,839 in the bucket against 2,806 in the manifest), all left by the earlier spike gates: test uploads and the S12b cron's audit archives. Nothing missing or different.
- `audit-cursors`: archives cover every D1 audit row, 5 cursors written, no backfill needed.
- `vectors-copy`: first run reported 1,500 chunk and 2,500 entity ids as not returned, in whole units of 500. A direct `get_by_ids` returned the sampled ones in full. The op now retries a short batch four times before an id counts as missing, and asks again for earlier gaps on every run. The rerun copied the rest: 24,187 chunks and 17,814 entities upserted and read back, no gaps, no `vector-gaps.sql`.
- `check postload-vectors`: 4 chunks not in the export. They belong to 3 wiki backing docs that the sweeper recovered on the 08:15 cron tick, after the 08:07:48 deploy that set an empty schedule. Removing a cron takes minutes to stop it, so the 6.8 pause lever acts after up to one more tick.
- `readback` failed once more after `entity_mentions`, again with an error naming the previous table, this time inside `prepare`. `d1-backup.ts` now opens a fresh SQLite connection per table; the next read-back passed.

## Spike teardown and Step 5 (production)

- `delete-spike` first failed: Cloudflare refuses to delete a Worker that is still a queue consumer (code 10064). The op now removes the four consumers first; the rerun deleted the Worker, 5 Workflows, 8 queues, the D1, 2,839 R2 objects and the bucket, the KV namespace (title confirmed `brain-v2-spike-oauth` beforehand) and both indexes. A spike preflight then found no spike name (a deleted index answers 410, now treated as absent).
- `preflight --env prod`: no prod name existed and `brain.hei.dev` was free.
- `create --env prod`: D1 `brain-v2` `6630e1e3-7f4d-48ad-a0e5-6142bfd34560`, KV `brain-v2-oauth` `5e8beb80c62a4950ae99208ea90c8085`, R2, both indexes with the four metadata indexes, eight queues.
- `migrate --env prod`: 0000 to 0015. `deploy --env prod`: version `9763b177-83cf-4a2d-94d8-4709fbd6cb08`, 3.2 MB gzipped, `workers_dev` and `preview_urls` false, empty cron list.
- `attach-domain`: `brain.hei.dev → brain-v2`, no conflicts. Secrets `CLERK_SECRET_KEY` (dev instance) and a new `DEVICE_FLOW_SECRET`.
- Checks on `https://brain.hei.dev`: `/api/health` ok; `/` 200; discovery issuer `https://brain.hei.dev` with endpoints under `/api/`; protected resource `https://brain.hei.dev/mcp`; `/api/mcp` 404; unauthenticated `POST /mcp` 401; `/mcpx` 404; `brain-v2.dominik-fretz.workers.dev` 404.
- Gate S10: the dashboard signs in on `brain.hei.dev` (the first request answered 500 during Clerk's first handshake for that browser; the reload worked) and shows an empty tenant. MCP OAuth on the real host: registration, `/api/authorize` sign-in, consent, code exchange, then `get_stats` and `create_vault_credential` (endpoint `https://brain.hei.dev/api/dav`) on `/mcp`. Clerk needed no allowed-origin change. The sign-in provisioned the test user's org, a membership and one vault credential in D1 `brain-v2`; `precopy-assert` in 6.1 will ask for `reset.sql` before the load.

## Step 6 on production (2026-12-01)

- 6.1: new CLI installed (`~/.local/bin/brain`, refuses `*.workers.dev`). The final export (`~/backups/the-brain/2026-12-01-final`) failed twice inside `d1-backup.ts`: the insert built in the `db.transaction` callback named the previous table. The copy loop now uses explicit BEGIN/COMMIT and checks every statement's table; the third export passed. It matches the morning backup on 34 of 37 tables; `chunks`, `documents` and `memory_audit` grew by one new document's rows. `precopy-assert` asked for `reset.sql` (4 rows from the S10 test sign-in), then passed.
- 6.2 to 6.4: 30 files, 345,049 rows, loaded in 3 min 16 s; `postload-d1` passed.
- 6.5: 2,808 of 2,808 objects; `postload-r2` passed (1 orphan body key, already orphaned in the export).
- 6.6: `vectors-copy` was interrupted when the session ended and resumed from its checkpoint: 24,209 chunks and 17,814 entities upserted and read back, no gaps; `postload-vectors` passed.
- 6.7: archives cover every audit row; 5 cursors written, no backfill.
- 6.8: crons `*/5 * * * *` and `0 3 * * *` enabled at 11:46 UTC. The sweeper recovered 3 documents per tick. By 13:32 UTC all 58 copied stuck documents (20 wiki backing docs, 38 transcripts) were `indexed`: 1,287 live roots indexed, 1 failed (already failed in the export), none pending or processing. The queued Dream row became `failure` with `lost dispatch`. Drain time: 1 h 46 min.
