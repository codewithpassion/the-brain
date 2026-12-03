import { describe, expect, test } from "bun:test"
import { eq } from "drizzle-orm"
import { renameOrgCore } from "../src/admin/ops"
import { AuthError } from "../src/auth/errors"
import { autoProvisionOrg } from "../src/auth/principal"
import { personalWorkspaceName } from "../src/auth/workspace-name"
import { memoryAudit, orgs } from "../src/schema"
import { makeDb, principal } from "./helpers"

/**
 * Personal workspace naming on first sign-in, and the `rename_org` op.
 */

const clerkStub =
  (status: number, body: unknown): typeof fetch =>
  async () =>
    new Response(JSON.stringify(body), { status })

describe("personalWorkspaceName", () => {
  test("uses the Clerk first name", async () => {
    const seen: string[] = []
    const fetcher: typeof fetch = async (url) => {
      seen.push(String(url))
      return new Response(JSON.stringify({ first_name: "Dominik", username: null }))
    }
    const name = await personalWorkspaceName("sk_test", { userId: "user_1" }, fetcher)
    expect(name).toBe("Dominik's Workspace")
    expect(seen).toEqual(["https://api.clerk.com/v1/users/user_1"])
  })

  test("falls back to the Clerk username when there is no first name", async () => {
    const name = await personalWorkspaceName(
      "sk_test",
      { userId: "user_1" },
      clerkStub(200, { first_name: "", username: "dom" }),
    )
    expect(name).toBe("dom's Workspace")
  })

  test("falls back to the email local-part when Clerk fails", async () => {
    const name = await personalWorkspaceName(
      "sk_test",
      { userId: "user_1", email: "dom@example.com" },
      clerkStub(500, {}),
    )
    expect(name).toBe("dom's Workspace")
  })

  test("falls back to the email local-part when the fetch throws", async () => {
    const fetcher: typeof fetch = async () => {
      throw new Error("network down")
    }
    const name = await personalWorkspaceName(
      "sk_test",
      { userId: "user_1", email: "dom@example.com" },
      fetcher,
    )
    expect(name).toBe("dom's Workspace")
  })

  test("never calls Clerk without a secret key, and never uses the user id", async () => {
    let called = false
    const fetcher: typeof fetch = async () => {
      called = true
      return new Response("{}")
    }
    const name = await personalWorkspaceName(undefined, { userId: "user_1" }, fetcher)
    expect(called).toBe(false)
    expect(name).toBe("My Workspace")
  })
})

describe("autoProvisionOrg naming", () => {
  test("a lazy name is resolved on first provision only, so a later login keeps the name", async () => {
    const { db } = makeDb()
    let calls = 0
    const lazy = async () => {
      calls += 1
      return "Dominik's Workspace"
    }
    const tenantId = await autoProvisionOrg(db, "user_1", lazy)
    await db.update(orgs).set({ name: "Renamed" }).where(eq(orgs.id, tenantId))
    await autoProvisionOrg(db, "user_1", lazy)
    expect(calls).toBe(1)
    const rows = await db.select().from(orgs)
    expect(rows).toHaveLength(1)
    expect(rows[0]?.name).toBe("Renamed")
  })
})

describe("rename_org", () => {
  const seed = (sqlite: ReturnType<typeof makeDb>["sqlite"]) => {
    sqlite.run(`INSERT INTO orgs (id, name, slug) VALUES ('t1', 'user_123', 'u-abc')`)
    sqlite.run(`INSERT INTO orgs (id, name, slug) VALUES ('t2', 'Other', 'other')`)
  }
  const admin = principal({
    tenantId: "t1",
    role: "owner",
    capabilities: ["read", "write", "admin"],
  })

  test("an admin renames the active org; slug and other orgs are unchanged; audit row written", async () => {
    const { sqlite, db } = makeDb()
    seed(sqlite)
    const out = await renameOrgCore(db, admin, { name: "  Dominik's Workspace  " })
    expect(out).toEqual({ id: "t1", name: "Dominik's Workspace" })
    const t1 = (await db.select().from(orgs).where(eq(orgs.id, "t1")))[0]
    const t2 = (await db.select().from(orgs).where(eq(orgs.id, "t2")))[0]
    expect(t1?.name).toBe("Dominik's Workspace")
    expect(t1?.slug).toBe("u-abc")
    expect(t2?.name).toBe("Other")
    const audit = await db.select().from(memoryAudit)
    expect(audit).toHaveLength(1)
    expect(audit[0]?.action).toBe("org.rename")
    expect(audit[0]?.tenantId).toBe("t1")
  })

  test("members and readonly users get 403", async () => {
    const { sqlite, db } = makeDb()
    seed(sqlite)
    for (const role of ["member", "readonly"] as const) {
      const p = principal({ tenantId: "t1", role, capabilities: ["read", "write"] })
      const err = await renameOrgCore(db, p, { name: "Nope" }).catch((e: unknown) => e)
      expect(err).toBeInstanceOf(AuthError)
      expect((err as AuthError).status).toBe(403)
    }
    const t1 = (await db.select().from(orgs).where(eq(orgs.id, "t1")))[0]
    expect(t1?.name).toBe("user_123")
  })

  test("a blank name is rejected", async () => {
    const { sqlite, db } = makeDb()
    seed(sqlite)
    const err = await renameOrgCore(db, admin, { name: "   " }).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(AuthError)
    expect((err as AuthError).status).toBe(400)
  })
})
