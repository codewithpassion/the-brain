import type { Database } from "bun:sqlite"
import { describe, expect, test } from "bun:test"
import type { BrainBindings } from "../src/env"
import { auditExport } from "../src/governance/ops"
import {
  AUDIT_EXPORT_HOLD_BACK_MS,
  formatAuditCursor,
  GovernanceStore,
  parseAuditCursor,
} from "../src/governance/store"
import { createAuditExportCursorStore } from "../src/sessions/idle"
import type { SessionServices } from "../src/sessions/services"
import { makeDb, principal } from "./helpers"

/**
 * Audit export (plan Step 4.2): the compound `"<at>:<id>"` cursor. Proves a same-`at` group that
 * straddles the 1,000-row page boundary exports every row exactly once, that a legacy plain
 * decimal cursor still means `at > cursor`, and that the cursor round-trips through KV.
 */

const insertAudit = (sqlite: Database, id: string, at: number, tenantId = "t1"): void => {
  sqlite.run(
    "INSERT INTO memory_audit (id, tenant_id, user_id, action, target_id, at, diff) VALUES (?, ?, 'u1', 'fact.create', NULL, ?, NULL)",
    [id, tenantId, at],
  )
}

/** Real `GovernanceStore` over sqlite + an in-memory blob sink capturing each ndjson export. */
const exporter = (sqlite: Database, db: ReturnType<typeof makeDb>["db"]) => {
  const puts: string[] = []
  const services = {
    governance: new GovernanceStore(db, principal({ tenantId: "t1", role: "admin" })),
    blobs: {
      put: async (_key: string, body: string) => {
        puts.push(body)
      },
    },
  } as unknown as SessionServices
  const exportedIds = (): string[] =>
    puts.flatMap((body) =>
      body
        .trim()
        .split("\n")
        .map((line) => (JSON.parse(line) as { id: string }).id),
    )
  return { services, exportedIds, sqlite }
}

describe("auditExport compound cursor", () => {
  test("a tie split across the 1,000-row page boundary exports every row exactly once", async () => {
    const { sqlite, db } = makeDb()
    const all: string[] = []
    // 995 distinct-`at` rows, then 10 rows sharing at=5000 (straddling row 1,000), then 495 more.
    for (let i = 0; i < 995; i++) {
      const id = `a-${String(i).padStart(4, "0")}`
      insertAudit(sqlite, id, 1000 + i)
      all.push(id)
    }
    // Insert the tied ids SHUFFLED so neither rowid order (forward or backward) matches id order.
    for (const i of [3, 7, 0, 9, 5, 1, 8, 2, 6, 4]) {
      const id = `tie-${i}`
      insertAudit(sqlite, id, 5000)
      all.push(id)
    }
    for (let i = 0; i < 495; i++) {
      const id = `b-${String(i).padStart(4, "0")}`
      insertAudit(sqlite, id, 6000 + i)
      all.push(id)
    }
    insertAudit(sqlite, "other-tenant", 5000, "t2")

    const { services, exportedIds } = exporter(sqlite, db)
    let cursor = "0"
    const pages: number[] = []
    for (let guard = 0; guard < 10; guard++) {
      const result = await auditExport(services, cursor, `2026-12-01T00:00:0${guard}.000Z`)
      if (result.exported === 0) {
        expect(result.cursor).toBe(cursor)
        break
      }
      pages.push(result.exported)
      cursor = result.cursor
    }

    expect(pages).toEqual([1000, 500])
    const ids = exportedIds()
    expect(ids).toHaveLength(all.length)
    expect(new Set(ids).size).toBe(all.length)
    expect([...ids].sort()).toEqual([...all].sort())
    expect(cursor).toBe("6494:b-0494")
  })

  test("a legacy plain-decimal cursor behaves as `at > cursor` and returns a compound cursor", async () => {
    const { sqlite, db } = makeDb()
    insertAudit(sqlite, "x1", 100)
    insertAudit(sqlite, "x2", 200)
    insertAudit(sqlite, "x3", 200)
    insertAudit(sqlite, "x4", 300)
    const { services, exportedIds } = exporter(sqlite, db)

    const result = await auditExport(services, "200")
    expect(exportedIds()).toEqual(["x4"])
    expect(result.cursor).toBe("300:x4")

    // The old numeric op input is still accepted.
    const again = await auditExport(services, 100)
    expect(again.exported).toBe(3)
    expect(again.cursor).toBe("300:x4")
  })

  test("an unparseable cursor fails loudly instead of silently exporting nothing", async () => {
    const { sqlite, db } = makeDb()
    const { services } = exporter(sqlite, db)
    await expect(auditExport(services, "abc")).rejects.toThrow(/invalid audit-export cursor/)
    await expect(auditExport(services, "12:")).rejects.toThrow(/invalid audit-export cursor/)
    await expect(auditExport(services, "")).rejects.toThrow(/invalid audit-export cursor/)
  })
})

describe("audit export hold-back window", () => {
  const NOW = 1_800_000_000_000
  const EDGE = NOW - AUDIT_EXPORT_HOLD_BACK_MS

  test("a row exactly at now - 60s is read; one millisecond newer is held back", async () => {
    const { sqlite, db } = makeDb()
    insertAudit(sqlite, "edge", EDGE)
    insertAudit(sqlite, "young", EDGE + 1)
    const store = new GovernanceStore(db, principal({ tenantId: "t1", role: "admin" }))
    const rows = await store.readAuditSince(parseAuditCursor("0"), 1000, NOW)
    expect(rows.map((r) => r.id)).toEqual(["edge"])
  })

  test("a late same-millisecond insert sorting before the exported id is exported later", async () => {
    const { sqlite, db } = makeDb()
    const store = new GovernanceStore(db, principal({ tenantId: "t1", role: "admin" }))
    const at = NOW - 1_000
    insertAudit(sqlite, "m-2", at)

    // Inside the window: nothing is exported and the cursor does not move past `at`.
    expect(await store.readAuditSince(parseAuditCursor("0"), 1000, NOW)).toEqual([])

    // A row with the same `at` but a smaller id lands late, still inside the window.
    insertAudit(sqlite, "m-1", at)

    // Once both have aged out, both are exported, in (at, id) order.
    const later = NOW + AUDIT_EXPORT_HOLD_BACK_MS
    const rows = await store.readAuditSince(parseAuditCursor("0"), 1000, later)
    expect(rows.map((r) => r.id)).toEqual(["m-1", "m-2"])
  })

  test("auditExport leaves a just-written row for a later sweep", async () => {
    const { sqlite, db } = makeDb()
    const oldAt = Date.now() - 2 * AUDIT_EXPORT_HOLD_BACK_MS
    insertAudit(sqlite, "old", oldAt)
    insertAudit(sqlite, "fresh", Date.now())
    const { services, exportedIds } = exporter(sqlite, db)
    const result = await auditExport(services, "0")
    expect(exportedIds()).toEqual(["old"])
    expect(result.cursor).toBe(`${oldAt}:old`)
  })
})

describe("audit cursor format", () => {
  test("parse/format round-trip, splitting on the first colon only", () => {
    for (const raw of ["0", "1733011200000", "1733011200000:abc", "5:urn:x:y"]) {
      expect(formatAuditCursor(parseAuditCursor(raw))).toBe(raw)
    }
    expect(parseAuditCursor("5:urn:x:y")).toEqual({ at: 5, id: "urn:x:y" })
    expect(parseAuditCursor("42")).toEqual({ at: 42, id: null })
  })

  test("the KV cursor store round-trips the compound cursor, and resuming from it exports nothing", async () => {
    const kv = new Map<string, string>()
    const env = {
      OAUTH_KV: {
        get: async (key: string) => kv.get(key) ?? null,
        put: async (key: string, value: string) => {
          kv.set(key, value)
        },
      },
    } as unknown as BrainBindings
    const store = createAuditExportCursorStore(env)
    expect(await store.get("t1")).toBe("0")

    const { sqlite, db } = makeDb()
    insertAudit(sqlite, "r1", 10)
    insertAudit(sqlite, "r2", 10)
    const { services } = exporter(sqlite, db)

    const first = await auditExport(services, await store.get("t1"))
    expect(first.exported).toBe(2)
    await store.set("t1", first.cursor)
    expect(kv.get("audit-export-cursor:t1")).toBe("10:r2")

    const second = await auditExport(services, await store.get("t1"))
    expect(second.exported).toBe(0)
    expect(second.cursor).toBe("10:r2")

    // A legacy decimal already in KV is read back verbatim and still resumes as `at > cursor`.
    kv.set("audit-export-cursor:t1", "5")
    const legacy = await auditExport(services, await store.get("t1"))
    expect(legacy.exported).toBe(2)
  })
})
