// Test helpers for the data modules: a CfRest that runs every call through the real policy
// check (run.ts checkRequest with policiesFor) before a fake handler answers, and a builder for
// an export directory. Nothing here touches Cloudflare.

import { Database } from "bun:sqlite"
import { mkdirSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import type { EnvName } from "./resources"
import { checkRequest, otherNames, type RequestPolicy } from "./run"
import { SETS } from "./test-fixtures"
import type { CfRest, HttpMethod, RestBody, RestBytes, RestResult } from "./types"

export interface Call {
  readonly method: HttpMethod
  readonly path: string
  readonly body: RestBody | undefined
  readonly contentType: string | undefined
}

export interface Reply {
  readonly status: number
  readonly body?: unknown
  readonly bytes?: Uint8Array
}

export type Handler = (call: Call) => Reply

export interface FakeRest {
  readonly rest: CfRest
  readonly calls: Call[]
}

export const fakeRest = (policy: RequestPolicy, env: EnvName, handler: Handler): FakeRest => {
  const other = otherNames(env, SETS)
  const calls: Call[] = []
  const send = (
    method: HttpMethod,
    path: string,
    body: RestBody | undefined,
    contentType: string | undefined,
  ): Reply => {
    const checked = checkRequest(method, path, body, policy, other)
    const call = { method, path, body: checked.body, contentType }
    calls.push(call)
    return handler(call)
  }
  const result = (r: Reply): RestResult => ({ status: r.status, ok: r.status < 300, body: r.body })
  return {
    calls,
    rest: {
      get: async (path) => result(send("GET", path, undefined, undefined)),
      getBytes: async (path): Promise<RestBytes> => {
        const r = send("GET", path, undefined, undefined)
        return { status: r.status, ok: r.status < 300, bytes: r.bytes ?? new Uint8Array() }
      },
      post: async (path, body, contentType = "application/json") =>
        result(send("POST", path, body, contentType)),
      put: async (path, body, contentType) => result(send("PUT", path, body, contentType)),
    },
  }
}

export const ok = (result: unknown): Reply => ({ status: 200, body: { success: true, result } })

/** Answers a D1 /query body by running it on `db` (the fake env D1). */
export const d1Reply = (db: Database, body: RestBody | undefined): Reply => {
  const parsed = JSON.parse(String(body)) as { sql: string; params?: (string | number | null)[] }
  const results = db.query(parsed.sql).all(...(parsed.params ?? []))
  return ok([{ results, success: true }])
}

/** The tables and columns the data modules read, as in packages/db. */
export const SCHEMA = `
CREATE TABLE documents (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, body_r2_key TEXT, deleted_at TEXT);
CREATE TABLE chunks (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, embedded_at TEXT, deleted_at TEXT);
CREATE TABLE entities (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, embedded_at TEXT, merged_into TEXT, deleted_at TEXT);
CREATE TABLE memory_audit (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, user_id TEXT NOT NULL, action TEXT NOT NULL, target_id TEXT, at INTEGER NOT NULL, diff TEXT);
`

/** Writes `<dir>/d1.sqlite` with SCHEMA and runs `fill` on it. */
export const writeExportDb = (dir: string, fill: (db: Database) => void): void => {
  mkdirSync(dir, { recursive: true })
  const db = new Database(join(dir, "d1.sqlite"))
  db.exec("PRAGMA journal_mode = DELETE")
  db.exec(SCHEMA)
  db.transaction(() => fill(db))()
  db.close()
}

export interface ExportObject {
  readonly key: string
  readonly bytes: Uint8Array
  readonly contentType?: string
}

export const md5 = (bytes: Uint8Array): string =>
  new Bun.CryptoHasher("md5").update(bytes).digest("hex")

/** Writes `<r2>/manifest.json` and `<r2>/objects/<key>` in r2-backup's format. */
export const writeExportR2 = (
  r2: string,
  objects: readonly ExportObject[],
  failures: string[] = [],
): void => {
  for (const o of objects) {
    const path = join(r2, "objects", o.key)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, o.bytes)
  }
  const manifest = {
    bucket: "the-brain-bodies",
    count: objects.length,
    failures,
    objects: objects.map((o) => ({
      key: o.key,
      etag: md5(o.bytes),
      last_modified: "2026-12-01T00:00:00.000Z",
      size: o.bytes.length,
      http_metadata: o.contentType ? { contentType: o.contentType } : {},
      custom_metadata: {},
      storage_class: "Standard",
    })),
  }
  mkdirSync(r2, { recursive: true })
  writeFileSync(join(r2, "manifest.json"), JSON.stringify(manifest))
}

export const text = (s: string): Uint8Array => new TextEncoder().encode(s)
