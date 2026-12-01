import { env } from "cloudflare:test"
import { afterEach, beforeAll, describe, expect, test, vi } from "vitest"
import { type AuditExportCursorStore, runAuditExportSweep } from "../src/sessions"
import type { SessionBindings } from "../src/sessions/bindings"
import { seedOrg } from "./seed"

/**
 * `runAuditExportSweep` isolates tenants: one tenant whose export throws is logged and skipped,
 * and every other tenant still exports and advances its cursor.
 */

const BROKEN = "audit-sweep-broken"
const HEALTHY = "audit-sweep-healthy"
const OLD_AT = 1_700_000_000_000

beforeAll(async () => {
  await seedOrg(BROKEN, "audit-sweep-broken")
  await seedOrg(HEALTHY, "audit-sweep-healthy")
  for (const tenantId of [BROKEN, HEALTHY]) {
    await env.DB.prepare(
      "INSERT INTO memory_audit (id, tenant_id, user_id, action, target_id, at, diff) VALUES (?, ?, 'u1', 'fact.create', NULL, ?, NULL)",
    )
      .bind(`${tenantId}-row`, tenantId, OLD_AT)
      .run()
  }
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe("runAuditExportSweep", () => {
  test("a failing tenant is logged and skipped; the others still export", async () => {
    const saved = new Map<string, string>()
    const cursors: AuditExportCursorStore = {
      get: async (tenantId) => {
        if (tenantId === BROKEN) throw new Error("cursor store unavailable")
        return saved.get(tenantId) ?? "0"
      },
      set: async (tenantId, cursor) => {
        saved.set(tenantId, cursor)
      },
    }
    const logged = vi.spyOn(console, "error").mockImplementation(() => {})

    const total = await runAuditExportSweep(env as unknown as SessionBindings, cursors)

    expect(total).toBeGreaterThanOrEqual(1)
    expect(saved.get(HEALTHY)).toBe(`${OLD_AT}:${HEALTHY}-row`)
    expect(saved.has(BROKEN)).toBe(false)
    expect(logged).toHaveBeenCalledWith(
      `audit export failed for tenant ${BROKEN}`,
      expect.any(Error),
    )
  })
})
