import { createLimitRegistry, sha256Hex } from '@openclaude/kernel'
import { ASSISTANT_SESSIONS_INTERNAL_PATH, isCanonicalSessionId } from '@openclaude/protocol'
import {
  classifyMemoryTurnPolicy,
  getChatProjectBindBySessionId,
  isProjectContextEnabled,
  loadAutoDreamQueue,
  verifyClientSessionOwnership,
} from '@openclaude/storage'
import type { AutoDreamTrigger } from './autoDream.js'
import { AUTO_DREAM_LIMIT_IDS as LIM, autoDreamLimits, renderAutoDreamExcerpt } from './autoDreamLimits.js'
import { containerBindingSettings, masterChannelEndpoint } from './settings/containerRuntime.js'

export type QueuePage = Awaited<ReturnType<typeof loadAutoDreamQueue>>
type Source = QueuePage['sources'][number]
export type ReviewSlice = { seq: number; offset: number; end: number; done: boolean }
type Excerpt = { sessionKey: string; channel: string; text: string }

export interface MasterDreamScopeEntry {
  readonly bound: boolean
  readonly boardProjectId: string | null
}
export type MasterDreamScopeMap = ReadonlyMap<string, MasterDreamScopeEntry>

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
const MASTER_DREAM_SCOPE_BATCH_MAX = _dreamQueueLim.resolve('gateway.auto_dream_queue.master_scope_batch_max')

function containerTriggerMatchesTenant(triggerUserId: string): boolean {
  const ocUid = containerBindingSettings().OC_USER_ID?.trim()
  if (!ocUid) return true
  return triggerUserId === 'default' || triggerUserId === ocUid || triggerUserId === `c:${ocUid}`
}

function parseMasterDreamScopes(raw: unknown): Map<string, MasterDreamScopeEntry> | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const body = raw as Record<string, unknown>
  if (body.ok !== true || !body.scopes || typeof body.scopes !== 'object' || Array.isArray(body.scopes)) {
    return null
  }
  const map = new Map<string, MasterDreamScopeEntry>()
  for (const [sessionId, value] of Object.entries(body.scopes as Record<string, unknown>)) {
    if (!isCanonicalSessionId(sessionId) || !value || typeof value !== 'object' || Array.isArray(value)) continue
    const row = value as Record<string, unknown>
    if (typeof row.bound !== 'boolean') continue
    if (row.boardProjectId !== null && typeof row.boardProjectId !== 'string') continue
    map.set(sessionId, { bound: row.bound, boardProjectId: row.boardProjectId })
  }
  return map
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
  const master = masterChannelEndpoint()
  if (!master) return undefined
  if (!containerTriggerMatchesTenant(triggerUserId)) return new Map()
  const batch = [...new Set(peerIds.filter(isCanonicalSessionId))].slice(0, MASTER_DREAM_SCOPE_BATCH_MAX)
  if (batch.length === 0) return new Map()
  try {
    const res = await fetch(`${master.baseUrl}${ASSISTANT_SESSIONS_INTERNAL_PATH}`, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(MASTER_DREAM_SCOPE_TIMEOUT_MS),
      headers: {
        'content-type': 'application/json; charset=utf-8',
        authorization: `Bearer ${master.bearer}`,
      },
      body: JSON.stringify({ action: 'dream_scope', sessionIds: batch }),
    })
    if (!res.ok) return new Map()
    return parseMasterDreamScopes(await res.json()) ?? new Map()
  } catch {
    return new Map()
  }
}

function matchMasterScope(entry: MasterDreamScopeEntry | undefined, trigger: AutoDreamTrigger): boolean {
  if (!entry) return false
  if (!entry.bound) return !trigger.projectId
  return Boolean(entry.boardProjectId) && entry.boardProjectId === trigger.projectId
}

export async function sourceAllowed(
  source: Source,
  trigger: AutoDreamTrigger,
  preloadedMasterScopes?: MasterDreamScopeMap,
): Promise<boolean> {
  if (trigger.projectId && !isProjectContextEnabled()) return false
  if (!source.peerId) return true
  if (preloadedMasterScopes) {
    return matchMasterScope(preloadedMasterScopes.get(source.peerId), trigger)
  }
  if (masterChannelEndpoint()) {
    const scopes = await fetchMasterAutoDreamScopes([source.peerId], trigger.userId)
    return matchMasterScope(scopes?.get(source.peerId), trigger)
  }
  const owner = await verifyClientSessionOwnership(source.peerId, trigger.userId)
  if (owner !== 'owner') return false
  const bind = await getChatProjectBindBySessionId(source.peerId)
  if (!bind) return !trigger.projectId
  return bind.userId === trigger.userId && Boolean(bind.boardProjectId) && bind.boardProjectId === trigger.projectId
}

export async function prepareExcerpts(trigger: AutoDreamTrigger, sources: QueuePage['sources']) {
  const excerpts: Excerpt[] = []
  const reviewed: ReviewSlice[] = []
  const selected: Source[] = []
  const userSlices: string[] = []
  let remaining = autoDreamLimits.resolve(LIM.excerptsMaxTotalChars)
  const maxCount = autoDreamLimits.resolve(LIM.excerptsMaxCount)
  const maxChars = autoDreamLimits.resolve(LIM.excerptsMaxCharsPerSession)
  const maxUser = autoDreamLimits.resolve(LIM.excerptsMaxUserTurnChars)
  const peerIds = sources.map((s) => s.peerId).filter((id): id is string => Boolean(id))
  const masterScopes = peerIds.length
    ? await fetchMasterAutoDreamScopes(peerIds, trigger.userId)
    : undefined
  const add = (id: string, channel: string, user: string, assistant: string) => {
    if (!user.trim() || !classifyMemoryTurnPolicy(user, channel).allowed) return false
    const text = renderAutoDreamExcerpt([
      { role: 'user', content: user },
      { role: 'assistant', content: assistant },
    ], maxChars).trim()
    if (!text || text.length > remaining || !text.startsWith('User:')) return false
    excerpts.push({ sessionKey: id, channel, text })
    remaining -= text.length
    return true
  }
  for (const source of sources) {
    if (excerpts.length >= maxCount || remaining <= 0) break
    if (!(await sourceAllowed(source, trigger, masterScopes))) continue
    const current = source.seq === trigger.markerSeq && source.id === trigger.sessionKey
    const turn = current
      ? { user: trigger.userText, assistant: trigger.assistantText }
      : source.readTurn()
    if (!turn || sha256Hex(turn.user) !== source.userHash ||
        !classifyMemoryTurnPolicy(turn.user, source.channel).allowed) continue
    const user = turn.user.trim()
    const end = Math.min(user.length, source.offset + maxUser)
    if (end <= source.offset) continue
    if (!add(source.id, source.channel, user.slice(source.offset, end), turn.assistant)) continue
    userSlices.push(user.slice(source.offset, end))
    selected.push(source)
    reviewed.push({ seq: source.seq, offset: source.offset, end, done: end === user.length })
  }
  // Compatibility for direct, in-process callers without a persisted marker.
  // Never acknowledge a different event for an unbound trigger.
  if (!trigger.markerSeq && excerpts.length < maxCount && !selected.some((s) => s.id === trigger.sessionKey)) {
    add(trigger.sessionKey, trigger.channel, trigger.userText, trigger.assistantText)
  }
  return { excerpts, reviewed, selected, userSlices }
}
