// Readers for untyped JSON (Cloudflare REST bodies, manifests, imported modules).

/** A plain object: not null and not an array. */
export const isRec = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v)

/** `o[k]` for any object (arrays included), else undefined. */
export const field = (o: unknown, k: string): unknown =>
  typeof o === "object" && o !== null ? Reflect.get(o, k) : undefined
