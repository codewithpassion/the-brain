import { describe, expect, test } from "bun:test"
import { checkOrigin, ingestLoad, transcript } from "./ingest-load"

interface Sent {
  readonly url: string
  readonly headers: Record<string, string>
  readonly body: string
}

const server = (reply: (i: number) => unknown) => {
  const sent: Sent[] = []
  let inFlight = 0
  let maxInFlight = 0
  const fetch = async (url: string, init: RequestInit): Promise<Response> => {
    const i = sent.length
    sent.push({ url, headers: init.headers as Record<string, string>, body: String(init.body) })
    inFlight++
    maxInFlight = Math.max(maxInFlight, inFlight)
    await Bun.sleep(5)
    inFlight--
    return Response.json(reply(i))
  }
  return { sent, fetch, maxInFlight: () => maxInFlight }
}

describe("ingest-load", () => {
  test("accepts only the two new Worker origins over https", () => {
    expect(checkOrigin("https://brain.hei.dev")).toBe("https://brain.hei.dev")
    expect(checkOrigin("https://brain-v2-spike.dominik-fretz.workers.dev/")).toBe(
      "https://brain-v2-spike.dominik-fretz.workers.dev",
    )
    for (const bad of [
      "http://brain.hei.dev",
      "https://brain-api.dominik-fretz.workers.dev",
      "https://brain-v2.dominik-fretz.workers.dev",
      "https://brain.hei.dev/api",
      "https://brain.hei.dev.evil.example",
      "https://user@brain.hei.dev",
      "https://brain.hei.dev:8443",
      "brain.hei.dev",
    ])
      expect(() => checkOrigin(bad)).toThrow()
  })

  test("posts five distinct ~300 KB markdown bodies at once and records the ids", async () => {
    const s = server((i) => ({
      documentId: `doc-${i}`,
      slug: "s",
      status: "accepted",
      chunkCount: 0,
    }))
    const r = await ingestLoad({
      origin: "https://brain.hei.dev",
      token: "tok",
      fetch: s.fetch,
      log: () => {},
      nonce: "2026-12-01T00:00:00.000Z",
    })
    expect(r.ok).toBe(true)
    expect(r.results.map((x) => x.documentId)).toEqual([
      "doc-0",
      "doc-1",
      "doc-2",
      "doc-3",
      "doc-4",
    ])
    expect(s.maxInFlight()).toBe(5)
    expect(new Set(s.sent.map((x) => x.body)).size).toBe(5)
    for (const x of s.sent) {
      expect(x.url.startsWith("https://brain.hei.dev/api/documents?title=")).toBe(true)
      expect(x.headers["Content-Type"]).toBe("text/markdown")
      expect(x.headers.Authorization).toBe("Bearer tok")
      expect(x.body.length).toBeGreaterThanOrEqual(300_000)
      expect(x.body.length).toBeLessThan(310_000)
    }
  })

  test("a duplicate or a shared id is a failure", async () => {
    const dup = server((i) =>
      i === 2
        ? { documentId: "old", status: "duplicate", deduped: true }
        : { documentId: `d${i}`, status: "accepted" },
    )
    const base = { origin: "https://brain.hei.dev", token: "t", log: () => {}, nonce: "n" }
    expect((await ingestLoad({ ...base, fetch: dup.fetch })).ok).toBe(false)
    const same = server(() => ({ documentId: "same", status: "accepted" }))
    expect((await ingestLoad({ ...base, fetch: same.fetch })).ok).toBe(false)
  })

  test("bodies differ between runs as well as within one", () => {
    expect(transcript("run-a", 0, 2000)).not.toBe(transcript("run-b", 0, 2000))
    expect(transcript("run-a", 0, 2000)).not.toBe(transcript("run-a", 1, 2000))
    expect(transcript("run-a", 3, 2000)).toBe(transcript("run-a", 3, 2000))
  })
})
