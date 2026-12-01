import { describe, expect, test } from "bun:test"
import type { Principal } from "@brain/shared"
import { buildCatalog } from "../src/catalog"
import type { SurfaceContext, SurfaceEnv } from "../src/context"

const principal: Principal = {
  tenantId: "t1",
  userId: "u1",
  teamIds: [],
  role: "owner",
  allowedScopes: "*",
  capabilities: ["read", "write"],
  readOnly: false,
}

const requestUpload = async (apiUrl: string): Promise<string> => {
  const op = buildCatalog().find((o) => o.def.name === "request_upload")
  if (op === undefined) throw new Error("request_upload missing from the catalog")
  const ctx: SurfaceContext = {
    principal,
    env: { API_URL: apiUrl, DEVICE_FLOW_SECRET: "test-secret" } as unknown as SurfaceEnv,
    waitUntil: () => {},
    surface: "mcp",
  }
  const out = (await op.invoke(ctx, { contentType: "text/markdown" })) as { url: string }
  return out.url
}

describe("request_upload URL", () => {
  test("a trailing slash on API_URL does not double", async () => {
    const url = await requestUpload("https://brain.test/api/")
    expect(url).toStartWith("https://brain.test/api/uploads/")
  })

  test("API_URL without a trailing slash is used as is", async () => {
    expect(await requestUpload("https://brain.test/api")).toStartWith(
      "https://brain.test/api/uploads/",
    )
  })
})
