/** One authoritative Master lookup contract for training, citations and withdrawal. */
import { createLimitRegistry } from '@openclaude/kernel'
import { ASSISTANT_SESSIONS_INTERNAL_PATH, isCanonicalSessionId } from '@openclaude/protocol'
import { containerBindingSettings, masterChannelEndpoint } from './settings/containerRuntime.js'
import { postDreamScope } from './transport/masterFetch.js'

export interface MasterDreamScopeEntry {
  readonly bound: boolean
  readonly boardProjectId: string | null
}
export type MasterDreamScopeMap = ReadonlyMap<string, MasterDreamScopeEntry> & {
  /** Never part of the grant map. Only owner-verified unsupported chat projects. */
  readonly unsupported?: ReadonlySet<string>
}

const _dreamQueueLim = createLimitRegistry()
_dreamQueueLim.register({
  id: 'gateway.auto_dream_queue.master_scope_timeout_ms',
  domain: 'gateway.auto_dream_queue',
  tier: 'L1_protocol',
  unit: 'ms',
  rationale: 'HTTP timeout for Master internal dream_scope session ownership check',
  onHit: 'fail_loud',
  owner: 'gateway',
  value: 3_000,
})
_dreamQueueLim.register({
  id: 'gateway.auto_dream_queue.master_scope_batch_max',
  domain: 'gateway.auto_dream_queue',
  tier: 'L1_protocol',
  unit: 'sessions',
  rationale: 'Max sessionIds per Master internal dream_scope batch matching server Zod cap',
  onHit: 'backpressure',
  owner: 'gateway',
  value: 128,
})
const MASTER_DREAM_SCOPE_TIMEOUT_MS = _dreamQueueLim.resolve('gateway.auto_dream_queue.master_scope_timeout_ms')
export const MASTER_DREAM_SCOPE_BATCH_MAX = _dreamQueueLim.resolve('gateway.auto_dream_queue.master_scope_batch_max')

function containerTriggerMatchesTenant(triggerUserId: string): boolean {
  const ocUid = containerBindingSettings().OC_USER_ID?.trim()
  if (!ocUid) return true
  return triggerUserId === 'default' || triggerUserId === ocUid || triggerUserId === `c:${ocUid}`
}

export function managedPendingOwner() {
  const id = containerBindingSettings().OC_USER_ID?.trim()
  return id && /^[1-9]\d*$/.test(id) && masterChannelEndpoint() ? id : undefined
}

function parseMasterDreamScopes(raw: unknown): MasterDreamScopeMap | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const body = raw as Record<string, unknown>
  if (body.ok !== true || !body.scopes || typeof body.scopes !== 'object' || Array.isArray(body.scopes)) {
    return null
  }
  const map = new Map<string, MasterDreamScopeEntry>()
  for (const [sessionId, value] of Object.entries(body.scopes as Record<string, unknown>)) {
    if (!isCanonicalSessionId(sessionId) || !value || typeof value !== 'object' || Array.isArray(value)) return null
    const row = value as Record<string, unknown>
    if (typeof row.bound !== 'boolean') return null
    if (row.boardProjectId !== null && typeof row.boardProjectId !== 'string') return null
    if (row.bound ? !row.boardProjectId : row.boardProjectId !== null) return null
    map.set(sessionId, { bound: row.bound, boardProjectId: row.boardProjectId })
  }
  if (body.unsupported === undefined) return map
  if (!Array.isArray(body.unsupported) || body.unsupported.length > MASTER_DREAM_SCOPE_BATCH_MAX ||
      !body.unsupported.every(id => typeof id === 'string' && isCanonicalSessionId(id) && !map.has(id))) return null
  return Object.assign(map, { unsupported: new Set<string>(body.unsupported) })
}

/**
 * Fetch authoritative session ownership and project binding from Master PG when
 * running inside a V5 container. Returns `undefined` when no Master endpoint is
 * configured (standalone/local mode), or a Map (empty on fail-closed error).
 */
export async function fetchMasterAutoDreamScopes(
  peerIds: readonly string[],
  triggerUserId: string,
): Promise<MasterDreamScopeMap | undefined> {
  const result = await fetchMasterAutoDreamScopesChecked(peerIds, triggerUserId)
  return result === null ? new Map() : result
}

// A temporary absence of evidence closes this read. It must not be confused
// with positive evidence of a missing or rebound source when retiring a note.
export async function fetchMasterAutoDreamScopesChecked(
  peerIds: readonly string[],
  triggerUserId: string,
  signal?: AbortSignal,
): Promise<MasterDreamScopeMap | null | undefined> {
  const master = masterChannelEndpoint()
  if (!master) return undefined
  if (!containerTriggerMatchesTenant(triggerUserId)) return null
  const batch = [...new Set(peerIds.filter(isCanonicalSessionId))]
  if (!batch.length || batch.length > MASTER_DREAM_SCOPE_BATCH_MAX) return null
  try {
    const timeout = AbortSignal.timeout(MASTER_DREAM_SCOPE_TIMEOUT_MS)
    const res = await postDreamScope(
      `${master.baseUrl}${ASSISTANT_SESSIONS_INTERNAL_PATH}`,
      master.bearer,
      batch,
      signal ? AbortSignal.any([signal, timeout]) : timeout,
    )
    if (!res.ok) return null
    return parseMasterDreamScopes(await res.json())
  } catch {
    return null
  }
}
