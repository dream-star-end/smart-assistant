import { sha256Hex } from '@openclaude/kernel'
import {
  classifyMemoryTurnPolicy,
  getChatProjectBindBySessionId,
  isProjectContextEnabled,
  loadAutoDreamQueue,
  verifyClientSessionOwnership,
} from '@openclaude/storage'
import type { AutoDreamTrigger } from './autoDream.js'
import { AUTO_DREAM_LIMIT_IDS as LIM, autoDreamLimits, renderAutoDreamExcerpt } from './autoDreamLimits.js'
import { masterChannelEndpoint } from './settings/containerRuntime.js'
import {
  fetchMasterAutoDreamScopes, fetchMasterAutoDreamScopesChecked,
  type MasterDreamScopeEntry, type MasterDreamScopeMap,
} from './ocDreamScopeClient.js'

export { fetchMasterAutoDreamScopes, type MasterDreamScopeEntry, type MasterDreamScopeMap } from './ocDreamScopeClient.js'

export type QueuePage = Awaited<ReturnType<typeof loadAutoDreamQueue>>
type Source = QueuePage['sources'][number]
export type ReviewSlice = { seq: number; offset: number; end: number; done: boolean }
type Excerpt = { sessionKey: string; channel: string; text: string }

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
  if (trigger.fromQueue && (!source.peerId || source.channel !== 'webchat')) return false
  if (!source.peerId) return source.channel !== 'webchat' || !masterChannelEndpoint()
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

export async function prepareExcerpts(
  trigger: AutoDreamTrigger, sources: QueuePage['sources'], locateTurns: QueuePage['locateTurns'],
  minimum = 1,
) {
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
    ? await fetchMasterAutoDreamScopesChecked(peerIds, trigger.userId)
    : undefined
  const eligible: Source[] = []
  for (const source of sources) {
    if (masterScopes === null && source.peerId) continue
    if (await sourceAllowed(source, trigger, masterScopes ?? undefined)) eligible.push(source)
  }
  // A moved or unowned session must not accelerate other sessions' learning,
  // or repeatedly scan their FTS history just because a raw counter is high.
  const direct = !trigger.fromQueue && !trigger.markerSeq
  const eligibleSessions = new Set(eligible.map(row => row.id))
  if (direct) eligibleSessions.add(trigger.sessionKey)
  if (eligibleSessions.size < minimum) return {
    excerpts, reviewed, selected, userSlices, scan: {
      unavailable: masterScopes === null, eligible: eligible.length, missing: 0, changed: 0, distinct: 0,
    },
  }
  const read = await locateTurns(eligible.map(row => row.seq))
  let missing = 0
  let changed = 0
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
  const seenSessions = new Set<string>()
  for (const candidate of eligible) {
    if ((!seenSessions.has(candidate.id) && seenSessions.size >= maxCount) || remaining <= 0) break
    const source = { ...candidate, readTurn: () => read(candidate.seq) }
    const current = source.seq === trigger.markerSeq && source.id === trigger.sessionKey
    const turn = current
      ? { user: trigger.userText, assistant: trigger.assistantText }
      : source.readTurn()
    if (!turn) { missing++; continue }
    if (sha256Hex(turn.user) !== source.userHash) { changed++; continue }
    if (!classifyMemoryTurnPolicy(turn.user, source.channel).allowed) continue
    const user = turn.user.trim()
    const end = Math.min(user.length, source.offset + maxUser)
    if (end <= source.offset) continue
    if (!add(source.id, source.channel, user.slice(source.offset, end), turn.assistant)) continue
    seenSessions.add(source.id)
    userSlices.push(user.slice(source.offset, end))
    selected.push(source)
    reviewed.push({ seq: source.seq, offset: source.offset, end, done: end === user.length })
  }
  // Compatibility for direct, in-process callers without a persisted marker.
  // Never acknowledge a different event for an unbound trigger.
  if (direct && seenSessions.size < maxCount && !selected.some((s) => s.id === trigger.sessionKey)) {
    add(trigger.sessionKey, trigger.channel, trigger.userText, trigger.assistantText)
  }
  return { excerpts, reviewed, selected, userSlices, scan: {
    unavailable: masterScopes === null, eligible: eligible.length, missing, changed,
    distinct: new Set(excerpts.map(row => row.sessionKey)).size,
  } }
}
