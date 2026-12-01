/**
 * The brain-v2 Worker entry (`main` in wrangler.jsonc; Start auto-discovers it as the server
 * entry). One Worker serves the dashboard at `/`, the API under `/api` and MCP at `/mcp`.
 * Routing lives in `./server/route-request`.
 */
import {
  BatchIngestWorkflow,
  BrainMCP,
  createOAuthWorker,
  DreamWorkflow,
  EntityExtractionWorkflow,
  EnumeratorWorkflow,
  queue,
  SessionPromoteWorkflow,
  scheduled,
} from "@brain/api/lib"
import startHandler from "@tanstack/react-start/server-entry"
import { createRequestHandler } from "./server/route-request"

// Meet ingest is off in this Worker (plan ruling 29).
const apiWorker = createOAuthWorker({ basePath: "/api", mcpPath: "/mcp", meet: false })

const fetch = createRequestHandler<Env, ExecutionContext>({
  api: (request, env, ctx) => apiWorker.fetch(request, env, ctx),
  start: (request) => startHandler.fetch(request),
})

export default { fetch, scheduled, queue }

export {
  BatchIngestWorkflow,
  BrainMCP,
  DreamWorkflow,
  EntityExtractionWorkflow,
  EnumeratorWorkflow,
  SessionPromoteWorkflow,
}
