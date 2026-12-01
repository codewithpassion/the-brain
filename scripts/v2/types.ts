// Interfaces between scripts/v2/run.ts and the modules it imports (plan 0.2: "Copy and check
// scripts are modules the runner imports; each receives only the clients it needs").
//
// A later-phase module is a file next to run.ts that exports `run` with the signature below:
//   scripts/v2/r2-upload.ts      export const run: R2UploadRun
//   scripts/v2/vectors-copy.ts   export const run: VectorsCopyRun
//   scripts/v2/audit-cursors.ts  export const run: AuditCursorsRun
//   scripts/v2/check.ts          export const run: CheckRun
//   scripts/v2/d1-gen.ts         export const run: D1GenRun (standalone, no Cloudflare access;
//                                the plan runs it directly, not through run.ts)
// Until the file exists the runner fails the op with "not implemented yet".
//
// Modules never build their own fetch or spawn. They get a policed client, so every request is
// checked against LEGACY, the other environment's names and the op's read/write policy before
// it is sent. A refused request throws RefusedError (run.ts) and the op fails.

import type { EnvName, ResourceSet } from "./resources"

export type HttpMethod = "GET" | "POST" | "PUT" | "DELETE"

/** Request body: a string (JSON, NDJSON, text) or raw bytes (R2 objects). */
export type RestBody = string | Uint8Array

/** A REST response. Non-2xx statuses do not throw; callers check `ok` or `status`. */
export interface RestResult {
  readonly status: number
  readonly ok: boolean
  /** Parsed JSON when the response is JSON, otherwise the raw text. */
  readonly body: unknown
}

/**
 * Cloudflare REST client bound to ACCOUNT_ID. `path` is relative to
 * https://api.cloudflare.com/client/v4 and must start with `/accounts/<ACCOUNT_ID>/` (or `/zones`
 * for GET only); a query string is allowed. The bearer comes from `wrangler auth token` and is
 * refetched once after a 401.
 *
 * Policy, checked on every call before anything is sent:
 * - no path segment or query value may equal a name from the other environment's set;
 * - a LEGACY value may appear only on a client built for a legacy read op, and then only in
 *   GET, POST `.../d1/database/<id>/query` with one generated SELECT, or POST
 *   `.../vectorize/v2/indexes/<name>/get_by_ids`;
 * - a read-only client allows only those three shapes on every path.
 */
export interface CfRest {
  get(path: string): Promise<RestResult>
  /** `contentType` defaults to application/json; pass `application/x-ndjson` for upserts. */
  post(path: string, body: RestBody, contentType?: string): Promise<RestResult>
  /** `contentType` is sent when given (R2 objects: the manifest's http_metadata.contentType). */
  put(path: string, body: RestBody, contentType?: string): Promise<RestResult>
}

export interface SpawnRequest {
  readonly cmd: readonly string[]
  readonly cwd: string
  readonly env: Readonly<Record<string, string>>
  /** "inherit" lets a value be piped in (secret put); "ignore" otherwise. */
  readonly stdin: "inherit" | "ignore"
  /** true: collect stdout/stderr and return them. false: stream them to the terminal. */
  readonly capture: boolean
}

export interface SpawnResult {
  readonly code: number
  readonly stdout: string
  readonly stderr: string
}

export type Spawner = (req: SpawnRequest) => Promise<SpawnResult>

/** Runs `wrangler <args>` from the repo root with CI=1, metrics off and the account pinned. */
export interface Wrangler {
  run(args: readonly string[], opts?: { capture?: boolean }): Promise<SpawnResult>
}

export interface LedgerEntry {
  readonly op: string
  readonly env: EnvName
  /** What the op addressed: resource names, a file or a directory. Never a secret value. */
  readonly target: string
  readonly time: string
  readonly result: "ok" | "fail" | "refused"
  readonly detail?: string
}

/** Append-only NDJSON ledger (~/backups/the-brain/v2-ledger.ndjson). */
export interface Ledger {
  append(entry: Omit<LedgerEntry, "time">): void
}

export type Log = (line: string) => void

/** What every module returns. `ok: false` fails the op with `summary` as the reason. */
export interface OpOutcome {
  readonly ok: boolean
  readonly summary: string
}

/** `r2-upload <dir>`: REST object PUT of `<dir>/r2` (export-legacy output) into `set.r2`. */
export type R2UploadRun = (args: {
  readonly set: ResourceSet
  /** Write client for the env's bucket; LEGACY refused. */
  readonly rest: CfRest
  readonly dir: string
  readonly log: Log
}) => Promise<OpOutcome>

/** `vectors-copy <dir>`: get_by_ids on the old indexes, upsert into `set.vectorize`. */
export type VectorsCopyRun = (args: {
  readonly set: ResourceSet
  /** Read-only client that may address LEGACY indexes (get_by_ids, GET only). */
  readonly legacyRead: CfRest
  /** Write client for the env's indexes; LEGACY refused. */
  readonly rest: CfRest
  readonly dir: string
  readonly log: Log
}) => Promise<OpOutcome>

/** `audit-cursors <dir>`: backfill archives into `set.r2` and cursor writes into the env's KV. */
export type AuditCursorsRun = (args: {
  readonly set: ResourceSet
  readonly rest: CfRest
  readonly dir: string
  readonly log: Log
}) => Promise<OpOutcome>

export const CHECK_NAMES = [
  "precopy-assert",
  "postload-d1",
  "postload-r2",
  "postload-vectors",
] as const
export type CheckName = (typeof CHECK_NAMES)[number]

/** `check <name> <dir>`: read-only verification. */
export type CheckRun = (args: {
  readonly name: CheckName
  readonly set: ResourceSet
  /** Read-only on every path. For `precopy-assert` it may also address LEGACY (reads only). */
  readonly rest: CfRest
  readonly dir: string
  readonly log: Log
}) => Promise<OpOutcome>

/** `d1-gen.ts <sqlite> <outDir>`: local only; writes the SQL files and manifest.txt. */
export type D1GenRun = (args: {
  readonly sqlite: string
  readonly outDir: string
  readonly log: Log
}) => Promise<OpOutcome>
