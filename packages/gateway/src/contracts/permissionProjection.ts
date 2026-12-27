import type { PendingPermissionCatchupEntry } from './routeHelloReplay.js'

/**
 * Pending permission snapshot: the catch-up frames a reconnecting client gets for
 * permission prompts that are still waiting, and the runtime permission snapshot
 * attached to session reads. Moved verbatim out of server.ts (FINDINGS §7 step 2a,
 * OCV5-465) because both the WebSocket hello replay (server.ts) and the client
 * session routes (routes/clientSessions.ts) use it; one module, no import back
 * into server.ts. server.ts re-exports these names for existing importers.
 */
const PERMISSION_LOOKUP_MAX_IDS = 16

export function parsePermissionLookupQuery(raw: string | null | undefined): string[] {
  if (typeof raw !== 'string' || raw === '') return []
  const seen = new Set<string>()
  const ids: string[] = []
  for (const part of raw.split(',')) {
    const id = part.trim()
    if (id === '' || seen.has(id) || id.length > 200) continue
    seen.add(id)
    ids.push(id)
    if (ids.length >= PERMISSION_LOOKUP_MAX_IDS) break
  }
  return ids
}

type RuntimePermissionSnapshotItem = {
  requestId: string
  clientMessageId: string | null
  toolUseId: string | null
  toolName: string
  inputJson: Record<string, unknown>
  status: 'pending'
  behavior: null
  reason: null
  answers: null
  expiresAt: number
  createdAt: number
  updatedAt: number
}

/** SQLite / no-PG session GET: project still-answerable runtime pending entries.
 *  Never forges responded/cancelled/expired — those require PG. Completeness is
 *  therefore `unavailable` so the client will not treat absence as "all answered". */
export function projectRuntimePermissionSnapshot(
  pending: ReadonlyMap<string, PendingPermissionCatchupEntry>,
  sessionId: string,
  userId: string,
  nowMs: number = Date.now(),
): {
  items: RuntimePermissionSnapshotItem[]
  completeness: 'unavailable'
  source: 'runtime'
} {
  const items: RuntimePermissionSnapshotItem[] = []
  const userColon = `${userId}:`
  const userPipe = `${userId}|`
  for (const [requestId, entry] of pending) {
    if (entry.peer?.id !== sessionId) continue
    if (
      typeof entry.peerKey !== 'string' ||
      !(entry.peerKey.startsWith(userColon) || entry.peerKey.startsWith(userPipe))
    )
      continue
    if (!(typeof entry.expiresAt === 'number' && entry.expiresAt > nowMs)) continue
    items.push({
      requestId,
      clientMessageId: entry.clientMessageId ?? null,
      toolUseId: entry.toolUseId ?? null,
      toolName: entry.toolName,
      inputJson: entry.input,
      status: 'pending',
      behavior: null,
      reason: null,
      answers: null,
      expiresAt: entry.expiresAt,
      createdAt: nowMs,
      updatedAt: nowMs,
    })
  }
  return { items, completeness: 'unavailable', source: 'runtime' }
}

export function attachPermissionSnapshotIfMissing<
  T extends {
    id: string
    userId?: string
    permissionPrompts?: unknown
  },
>(
  session: T,
  pending: ReadonlyMap<string, PendingPermissionCatchupEntry>,
  userId: string,
  nowMs: number = Date.now(),
): T {
  if (session.permissionPrompts != null) return session
  return {
    ...session,
    permissionPrompts: projectRuntimePermissionSnapshot(pending, session.id, userId, nowMs),
  }
}
