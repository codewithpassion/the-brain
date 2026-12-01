import { env } from "cloudflare:test"
import type { BrainBindings } from "@brain/db"
import { describe, expect, test } from "vitest"
import { type BackfillBindings, type ReembedMessage, runReembedSweep } from "../src/backfill"
import worker from "../src/index"
import { seedOrg } from "./seed"

/**
 * Ruling 40/41 wiring on real local D1 + R2 in workerd: re-embed pauses while a sweeper-owned
 * ingest run is in flight, and the 5-minute cron runs the ingest sweeper before the re-embed sweep.
 */

const env_ = env as unknown as BrainBindings
const OLD = "2026-01-01T00:00:00.000Z"

const seedDocument = async (d: {
  id: string
  tenantId: string
  status: string
  owner?: string | null
}): Promise<void> => {
  await env_.DB.prepare(
    `INSERT INTO documents (id, tenant_id, user_id, slug, status, fingerprint, ingest_workflow_id,
       body_r2_key, content_type, created_at, updated_at)
     VALUES (?, ?, 'userA', ?, ?, ?, ?, ?, 'text/markdown', ?, ?)`,
  )
    .bind(
      d.id,
      d.tenantId,
      `slug-${d.id}`,
      d.status,
      `fp-${d.id}`,
      d.owner ?? null,
      `documents/${d.id}`,
      OLD,
      OLD,
    )
    .run()
}

/** A never-embedded chunk: a re-embed candidate while its document is final. */
const seedStaleChunk = async (id: string, tenantId: string, documentId: string): Promise<void> => {
  await env_.DB.prepare(
    `INSERT INTO chunks (id, tenant_id, document_id, visibility, chunk_index, content,
       embedding_model, embedding_dims, updated_at)
     VALUES (?, ?, ?, 'world', 0, 'stale chunk', '@cf/baai/bge-m3', 1024, ?)`,
  )
    .bind(id, tenantId, documentId, OLD)
    .run()
}

describe("ingest recovery wiring", () => {
  test("re-embed skips its tick while a sweeper-owned run is in flight", async () => {
    await seedOrg("recA", "rec-a")
    await seedDocument({ id: "recA-done", tenantId: "recA", status: "indexed" })
    await seedStaleChunk("recA-done:0", "recA", "recA-done")
    await seedDocument({
      id: "recA-stuck",
      tenantId: "recA",
      status: "processing",
      owner: "sweep-recA-stuck-1",
    })

    const queue: ReembedMessage[] = []
    const enqueue = async (message: ReembedMessage) => {
      queue.push(message)
    }
    const paused = await runReembedSweep(env_ as unknown as BackfillBindings, {
      tenantIds: ["recA"],
      enqueue,
    })
    expect(paused.enqueued).toBe(0)

    await env_.DB.prepare("UPDATE documents SET status = 'indexed' WHERE id = 'recA-stuck'").run()
    const resumed = await runReembedSweep(env_ as unknown as BackfillBindings, {
      tenantIds: ["recA"],
      enqueue,
    })
    expect(resumed.enqueued).toBe(1)
    expect(queue.map((m) => m.chunkId)).toEqual(["recA-done:0"])
  })

  test("the 5-minute cron runs the ingest sweeper first, so re-embed sees the new run", async () => {
    await seedOrg("recB", "rec-b")
    // A stuck copied document: no owner, consistent chunks, body in R2.
    await seedDocument({ id: "recB-stuck", tenantId: "recB", status: "processing" })
    await env_.DB.prepare(
      `INSERT INTO chunks (id, tenant_id, document_id, visibility, chunk_index, content,
         embedding_model, embedding_dims, updated_at, embedded_at)
       VALUES ('recB-stuck:0', 'recB', 'recB-stuck', 'world', 0, 'copied', '@cf/baai/bge-m3', 1024, ?, ?)`,
    )
      .bind(OLD, OLD)
      .run()
    await env_.BODIES.put("recB/documents/recB-stuck", "# copied body\n\nhello")
    // A stale chunk re-embed would pick up if it ran in the same tick.
    await seedDocument({ id: "recB-done", tenantId: "recB", status: "indexed" })
    await seedStaleChunk("recB-done:0", "recB", "recB-done")

    const created: { id: string; documentId: string }[] = []
    const sent: unknown[] = []
    const cronEnv = {
      ...env,
      HB_SERVICE: undefined,
      BATCH_INGEST: {
        get: async (id: string) => {
          throw new Error(`instance ${id} not found`)
        },
        create: async (opts: { id: string; params: { ingest: { documentId: string } } }) => {
          created.push({ id: opts.id, documentId: opts.params.ingest.documentId })
        },
      },
      REEMBED_QUEUE: {
        send: async (message: unknown) => {
          sent.push(message)
        },
      },
    }
    const pending: Promise<unknown>[] = []
    const ctx = {
      waitUntil: (p: Promise<unknown>) => void pending.push(p),
      passThroughOnException: () => undefined,
    } as unknown as ExecutionContext
    const run = worker.scheduled as unknown as (
      c: { cron: string },
      e: unknown,
      x: ExecutionContext,
    ) => Promise<void>
    await run({ cron: "*/5 * * * *" }, cronEnv, ctx)
    await Promise.allSettled(pending)

    expect(created).toEqual([{ id: "sweep-recB-stuck-1", documentId: "recB-stuck" }])
    expect(sent).toEqual([])
  })
})
