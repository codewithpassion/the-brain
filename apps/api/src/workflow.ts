/**
 * `BatchIngestWorkflow` — the deploy-time durable ingest (PRD §4, Durable execution; ruling 40).
 * It has NO local pool-workers emulation, so the e2e slice drives `runBatchIngest` directly (the
 * `/ingest` route falls back to the inline call when `env.BATCH_INGEST` is absent).
 *
 * The Workflow re-creates the tenant-scoped `ScopedServices` from the serialized `Principal` in its
 * payload and runs `runSteppedIngest` (`@brain/db`): `claim`, `chunk`, one `embed-<i>` per batch of
 * 50 chunks, `finalize`, then `extract-<docId>` per part, every step with
 * `retries: { limit: 5, delay: "15 seconds", backoff: "exponential" }`. The instance id is the
 * ingest owner recorded on the document; every write is fenced on it, so a run superseded by a
 * newer claim (a re-dispatch or the sweeper) writes nothing. Step outputs carry ids and counts,
 * never bodies or vectors, so none approaches the 1 MiB cap.
 */
import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers"
import { createScopedServices, type IngestStep, runSteppedIngest } from "@brain/db"
import type { ApiBindings } from "./bindings"
import { runEntityExtraction } from "./entity-extraction"
import type { BatchIngestResult, BatchIngestWorkflowParams } from "./ingest"

export class BatchIngestWorkflow extends WorkflowEntrypoint<
  ApiBindings,
  BatchIngestWorkflowParams
> {
  override async run(
    event: Readonly<WorkflowEvent<BatchIngestWorkflowParams>>,
    step: WorkflowStep,
  ): Promise<BatchIngestResult> {
    const { principal, ingest } = event.payload
    const services = createScopedServices(this.env, principal)
    const ingestStep: IngestStep = step
    return runSteppedIngest(services, ingest, event.instanceId, ingestStep, (docId) =>
      runEntityExtraction(services, docId),
    )
  }
}
