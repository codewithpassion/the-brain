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
// checked against LEGACY, the other environment's names and the op's allowlist before it is
// sent. A refused request throws RefusedError (run.ts) and the op fails.
//
// Each client's allowlist (run.ts policiesFor). `<acct>` is /accounts/<ACCOUNT_ID>; names and
// ids come from the env's ResourceSet; "**" is one or more path segments, "*" exactly one.
//   r2-upload     rest          GET anything (no LEGACY); PUT <acct>/r2/buckets/<set.r2>/objects/**
//   vectors-copy  legacyRead    GET <acct>/vectorize/v2/indexes/{brain-chunks,brain-entities}[/**];
//                               POST .../indexes/{brain-chunks,brain-entities}/get_by_ids
//                 rest          GET anything (no LEGACY); POST .../indexes/<own index>/upsert and
//                               .../indexes/<own index>/get_by_ids
//   audit-cursors rest          GET anything (no LEGACY); PUT <acct>/r2/buckets/<set.r2>/objects/**;
//                               PUT <acct>/storage/kv/namespaces/<set.ids.kv>/values/*
//   check         rest          GET anything; POST <acct>/d1/database/<set.ids.d1>/query (one
//                               SELECT); POST get_by_ids on the own indexes. precopy-assert also:
//                               LEGACY in GETs, SELECT on the-brain, get_by_ids on the old indexes.
// Every other method, path or body is refused, including any write to Workers scripts, secrets,
// custom domains, queues, the AI Gateway or zones.
//
// Paths:
// - Encode each path segment with encodeURIComponent. An R2 key is split on "/" and each part
//   encoded (`key.split("/").map(encodeURIComponent).join("/")`); a KV key is one segment and
//   must not contain "/". A segment that contains "/" or a backslash after decoding, or that is
//   "." or "..", is refused, and so is a path the URL parser would re-encode.
// - Query strings are allowed on GETs; non-GET requests carry none unless the rule names one.
// Bodies:
// - Data bodies (R2 object bytes, Vectorize NDJSON, KV values) are sent as given and not scanned.
// - JSON bodies of other POSTs (get_by_ids) are parsed, every key and string is checked like a
//   path segment, and the re-serialised object is sent.
// - D1 /query bodies must have exactly the keys {sql} or {sql, params}, params a list of
//   scalars, and one SELECT statement (no ";" outside quotes and comments). The re-serialised
//   object is sent, so the checked bytes are the wire bytes.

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

/** A REST response read as raw bytes (R2 object downloads). */
export interface RestBytes {
  readonly status: number
  readonly ok: boolean
  readonly bytes: Uint8Array
}

/**
 * Cloudflare REST client bound to ACCOUNT_ID. `path` is relative to
 * https://api.cloudflare.com/client/v4 and must start with `/accounts/<ACCOUNT_ID>/` (or `/zones`
 * for GET only); a query string is allowed. The bearer comes from `wrangler auth token` and is
 * refetched once after a 401.
 *
 * Policy, checked on every call before anything is sent (see the allowlists above):
 * - no path segment, query key or value, or JSON body string may equal, case-insensitively and
 *   with hex ids compared without dashes, a name from the other environment's set;
 * - a LEGACY value may appear only on a client built for a legacy read op, and then only in
 *   GET, POST `.../d1/database/<id>/query` with one SELECT, or POST
 *   `.../vectorize/v2/indexes/<name>/get_by_ids`;
 * - the request must match the op's allowlist (method, path template, query, body shape).
 */
export interface CfRest {
  get(path: string): Promise<RestResult>
  /** GET returning the raw bytes (R2 objects); same policy as `get`. */
  getBytes(path: string): Promise<RestBytes>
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

/**
 * One line of a `d1-param-insert <file>` input (NDJSON, one statement per line): a single INSERT
 * with bound params, sent to the env's own D1 through REST /query. The runner refuses any other
 * key, statement or param type. Only scalar params are accepted; blob params are not supported.
 */
export interface D1ParamStatement {
  readonly sql: string
  readonly params: readonly (string | number | boolean | null)[]
}

/** `d1-gen.ts <sqlite> <outDir>`: local only; writes the SQL files and manifest.txt. */
export type D1GenRun = (args: {
  readonly sqlite: string
  readonly outDir: string
  readonly log: Log
}) => Promise<OpOutcome>
