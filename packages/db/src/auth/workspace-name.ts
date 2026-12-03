/**
 * Display name for a user's auto-provisioned personal workspace ("Dominik's Workspace").
 *
 * The Clerk session JWT carries only `sub` (and sometimes `email`), so the first name comes from
 * the Clerk Backend API (`GET /v1/users/{id}`). This runs once, when the personal org is first
 * created, and NEVER throws: a missing `CLERK_SECRET_KEY`, a non-200 or a network error falls back
 * to the email local-part, then to "My Workspace". It never falls back to the raw user id.
 */

/** The fields of a Clerk BAPI user object this helper reads. */
interface ClerkBapiUserName {
  first_name: string | null
  username: string | null
}

const FALLBACK_NAME = "My Workspace"

const workspaceNameFor = (owner: string): string => `${owner}'s Workspace`

const fetchClerkFirstName = async (
  clerkSecretKey: string,
  userId: string,
  fetcher: typeof fetch,
): Promise<string | null> => {
  try {
    const resp = await fetcher(`https://api.clerk.com/v1/users/${encodeURIComponent(userId)}`, {
      headers: { Authorization: `Bearer ${clerkSecretKey}` },
      // A stalled Clerk reply must not hold up a first login; time out into the fallback.
      signal: AbortSignal.timeout(3000),
    })
    if (!resp.ok) return null
    const user = (await resp.json()) as Partial<ClerkBapiUserName>
    const name = user.first_name?.trim() || user.username?.trim()
    return name || null
  } catch {
    return null
  }
}

export const personalWorkspaceName = async (
  clerkSecretKey: string | undefined,
  identity: { userId: string; email?: string },
  fetcher: typeof fetch = fetch,
): Promise<string> => {
  if (clerkSecretKey) {
    const firstName = await fetchClerkFirstName(clerkSecretKey, identity.userId, fetcher)
    if (firstName) return workspaceNameFor(firstName)
  }
  const localPart = identity.email?.split("@")[0]?.trim()
  return localPart ? workspaceNameFor(localPart) : FALLBACK_NAME
}
