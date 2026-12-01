// Builds a human-readable tree from a backup: every document's full body and every wiki page as
// files, per tenant. Reads only the local backup (the SQLite dump and the downloaded R2 objects).
// Usage: bun readable-export.ts <backupDir>
import { Database } from "bun:sqlite"
import { mkdir, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"

const [dir] = Bun.argv.slice(2)
if (!dir) throw new Error("usage: bun readable-export.ts <backupDir>")
const db = new Database(join(dir, "d1-the-brain.sqlite"), { readonly: true })
const out = join(dir, "readable")
const r2 = (key: string) => Bun.file(join(dir, "r2-the-brain-bodies", "objects", key))

const safe = (p: string) =>
  p
    .split("/")
    .map((s) => s.replace(/[^\p{L}\p{N} ._()-]/gu, "_").slice(0, 120))
    .filter((s) => s && s !== "." && s !== "..")
    .join("/")
const used = new Set<string>()
const unique = (p: string, ext: string) => {
  let candidate = `${p}${ext}`
  for (let i = 2; used.has(candidate); i++) candidate = `${p} (${i})${ext}`
  used.add(candidate)
  return candidate
}
const frontmatter = (o: Record<string, unknown>) =>
  `---\n${Object.entries(o)
    .filter(([, v]) => v !== null && v !== undefined && v !== "")
    .map(([k, v]) => `${k}: ${JSON.stringify(v)}`)
    .join("\n")}\n---\n\n`

type Doc = {
  id: string; tenant_id: string; slug: string | null; title: string | null; path: string | null; content_type: string | null
  body_r2_key: string | null; markdown_preview: string | null; source_uri: string | null; source_kind: string | null
  created_at: string; updated_at: string; deleted_at: string | null; part_index: number | null; parent_document_id: string | null
}
let docs = 0, missing = 0, binary = 0
for (const d of db.query("SELECT * FROM documents ORDER BY tenant_id, created_at").all() as Doc[]) {
  const name = safe(d.path || d.slug || d.title || d.id) || d.id
  const base = join(d.tenant_id, d.deleted_at ? "documents-deleted" : "documents", name)
  const file = d.body_r2_key ? r2(`${d.tenant_id}/${d.body_r2_key}`) : null
  const hasBody = file ? await file.exists() : false
  const isText = !d.content_type || /^text\/|markdown|json|xml|yaml/.test(d.content_type)
  const meta = {
    id: d.id, title: d.title, path: d.path, content_type: d.content_type, source_kind: d.source_kind,
    source_uri: d.source_uri, parent_document_id: d.parent_document_id, part_index: d.part_index,
    created_at: d.created_at, updated_at: d.updated_at, deleted_at: d.deleted_at,
    body: hasBody ? "full body from R2" : "markdown_preview only (no R2 body found)",
  }
  if (hasBody && file && !isText) {
    const ext = `.${(d.content_type ?? "bin").split("/").pop()?.replace(/[^a-z0-9]/gi, "") || "bin"}`
    const p = join(out, unique(base, ext))
    await mkdir(dirname(p), { recursive: true })
    await writeFile(p, new Uint8Array(await file.arrayBuffer()))
    await writeFile(`${p}.meta.md`, frontmatter(meta))
    binary++
  } else {
    const body = hasBody && file ? await file.text() : (d.markdown_preview ?? "")
    if (!hasBody) missing++
    const p = join(out, unique(base, ".md"))
    await mkdir(dirname(p), { recursive: true })
    await writeFile(p, frontmatter(meta) + body)
  }
  docs++
}

type Page = {
  id: string; tenant_id: string; slug: string; type: string; title: string | null; visibility: string
  compiled_truth: string | null; frontmatter: string | null; created_at: string; updated_at: string; deleted_at: string | null
}
let pages = 0
for (const p of db.query("SELECT * FROM pages ORDER BY tenant_id, slug").all() as Page[]) {
  const target = join(out, unique(join(p.tenant_id, p.deleted_at ? "wiki-deleted" : "wiki", safe(p.slug) || p.id), ".md"))
  await mkdir(dirname(target), { recursive: true })
  const meta = { id: p.id, slug: p.slug, type: p.type, title: p.title, visibility: p.visibility, frontmatter: p.frontmatter,
    created_at: p.created_at, updated_at: p.updated_at, deleted_at: p.deleted_at }
  await writeFile(target, frontmatter(meta) + (p.compiled_truth ?? ""))
  pages++
}
const revisions = db.query("SELECT * FROM page_revisions ORDER BY tenant_id, page_id, version").all()
await writeFile(join(out, "wiki-revisions.json"), JSON.stringify(revisions, null, 1))

console.log(`documents: ${docs} (${binary} binary, ${missing} without an R2 body)`)
console.log(`wiki pages: ${pages}, revisions: ${revisions.length}`)
