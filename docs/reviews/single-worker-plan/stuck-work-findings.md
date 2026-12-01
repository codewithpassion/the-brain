# Stuck background work in the old deployment

Investigated 2026-12-01 from the local backup and with read-only `wrangler workflows instances` calls.
Nothing in production was changed.

## What the copy contains

| Kind | Count | Real problem? |
|---|---|---|
| Documents in `processing` | 49 (meeting transcripts and long notes, July to 27 Nov) | Yes, ingest bug plus no cleanup |
| Documents in `pending` (wiki page backing docs) | 22 (mostly July) | Yes, lost dispatch plus no cleanup |
| `backfill_runs` reembed rows in `queued` | 7 | No, these are monthly ledger rows that are never closed |
| `dream_runs` in `queued` | 1 (4 Sep) of 2,458 | Minor, one lost dispatch |

## Cause 1: ingest dies on a Vectorize rate limit and leaves the document in `processing`

`BatchIngestWorkflow` (`apps/api/src/workflow.ts:32`) runs the whole pipeline in one `step.do`.
Inside it, `runBatchIngestCore` (`packages/db/src/ingest.ts:155-175`) upserts each chunk's vector
with its own `services.vectors.upsert` call. When several large documents arrive together (the
gdrive-watcher sends a batch of Meet transcripts), Vectorize answers
`VECTOR_UPSERT_ERROR (code = 40041): Too Many Requests`.

The step retries from the start each time. It re-embeds every chunk and pays Workers AI again, then
hits the limit again. After about 6 retries over 6 to 10 minutes the instance ends as Errored.
`wrangler workflows instances list batch-ingest --status errored` shows 50 errored instances, and
the one described (9 Nov) has `VECTOR_UPSERT_ERROR ... Too Many Requests` on every attempt.

Nothing marks the document `failed` when the Workflow errors. Status was set to `processing` in
step 1, so it stays there. Its chunks rows exist (inserted before the embed loop), which is why all
49 stuck documents have chunks.

The monthly reembed cron (`apps/api/src/backfill/reembed.ts`) later finds those chunks as stale
candidates and embeds them, so the chunks become searchable. That is also why the reembed ledger
shows 1,570 re-embedded chunks in November. The document row is never fixed: no `indexed` status,
no `chunk_count`, no `markdown_preview`, and entity extraction never ran for it.

## Cause 2: wiki backing docs stuck in `pending`

`syncBackingDoc` (`packages/db/src/pages/backing-doc.ts:160-185`) inserts the backing doc as
`pending`, then dispatches the ingest from `ctx.waitUntil` (`packages/surface/src/catalog.ts:628`).
If that background dispatch is cut off or `workflow.create` fails, the error is only logged and the
doc stays `pending` with no chunks. All 22 have zero chunks. Self-heal only runs when the page is
saved again (and only after the in-flight window), so a page nobody edits stays unindexed. Before
the nonce fix noted at `catalog.ts:609`, reused Workflow instance ids also caused this.

## Cause 3: no sweeper

No cron job looks for documents stuck in `pending`/`processing`, Workflow instances that errored,
or Dream runs that never left `queued`. The 5-minute cron has room for one.

## Fixes for the new deployment

1. Upsert vectors in batches (one `upsert` per embed batch, not per chunk), and back off on 40041.
2. Split the ingest Workflow into steps (extract and chunk, one step per embed batch, finalize), so
   a retry resumes instead of re-embedding the whole document.
3. Wrap the Workflow body so a final failure sets the document to `failed` with the error, instead
   of leaving it in `processing`.
4. Add a sweeper to the 5-minute cron: re-dispatch documents in `pending`/`processing` older than a
   threshold (bounded attempts, then `failed`), fail Dream runs stuck in `queued`, and close reembed
   ledger rows for past months.
5. After the data copy, run the sweeper (or `reprocess_document`) once on the new deployment for the
   71 stuck documents. Don't touch them in the old deployment.
