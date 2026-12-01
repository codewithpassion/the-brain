import { describe, expect, test } from "bun:test"
import { readdirSync, readFileSync, statSync } from "node:fs"
import { join, relative } from "node:path"

/**
 * No shipped source names the old `*.dominik-fretz.workers.dev` hosts (plan 4.4, ruling 7).
 * Scans `apps/<app>/src`, `apps/<app>/public` and `packages/<pkg>/src`; test files and docs are
 * excluded. The bare `.workers.dev` suffix (the CLI's legacy-URL refusal) is allowed.
 */

const ROOT = join(import.meta.dir, "..")
const LEGACY_HOST = "dominik-fretz.workers.dev"
const SKIP_DIRS = new Set(["node_modules", "dist", "test", "tests", "__tests__", "docs"])
const isExcludedFile = (name: string): boolean =>
  /\.(test|spec)\.[cm]?[jt]sx?$/.test(name) || /\.mdx?$/i.test(name)

export const findLegacyHost = (text: string): number[] =>
  text.split("\n").flatMap((line, i) => (line.includes(LEGACY_HOST) ? [i + 1] : []))

const walk = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (entry.isDirectory()) return SKIP_DIRS.has(entry.name) ? [] : walk(join(dir, entry.name))
    return entry.isFile() && !isExcludedFile(entry.name) ? [join(dir, entry.name)] : []
  })

const isDir = (path: string): boolean => {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

const scanRoots = (): string[] =>
  ["apps", "packages"].flatMap((group) =>
    readdirSync(join(ROOT, group)).flatMap((name) =>
      (group === "apps" ? ["src", "public"] : ["src"])
        .map((sub) => join(ROOT, group, name, sub))
        .filter(isDir),
    ),
  )

describe("legacy workers.dev hosts", () => {
  test("the matcher flags the legacy host and allows the bare suffix", () => {
    expect(findLegacyHost('const u = "https://brain-api.dominik-fretz.workers.dev/mcp"')).toEqual([1])
    expect(findLegacyHost('ok\nif (host.endsWith(".workers.dev")) refuse()')).toEqual([])
  })

  test("the scan covers the app and package sources", () => {
    const roots = scanRoots().map((r) => relative(ROOT, r))
    expect(roots).toContain(join("apps", "brain", "src"))
    expect(roots).toContain(join("apps", "brain", "public"))
    expect(roots).toContain(join("packages", "db", "src"))
  })

  test("no source or public file names *.dominik-fretz.workers.dev", () => {
    const hits = scanRoots()
      .flatMap(walk)
      .flatMap((file) =>
        findLegacyHost(readFileSync(file, "utf8")).map((line) => `${relative(ROOT, file)}:${line}`),
      )
    expect(hits).toEqual([])
  })
})
