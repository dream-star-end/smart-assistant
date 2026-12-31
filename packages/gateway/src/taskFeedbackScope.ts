import { isCanonicalSessionId } from '@openclaude/protocol'
import { getSessionsDb, isPersonalMemoryRuntime } from '@openclaude/storage'
import type { AutoDreamPolicy } from './autoDreamPolicy.js'
import { resolveOptionalGatewayPort } from './gatewayTypes.js'
import { digest } from './contracts/engineRecallTopic.js'
import { memoryHintRevision, memoryPromptMode } from './engine/memoryPromptPolicy.js'
import { fetchMasterAutoDreamScopesChecked, managedPendingOwner } from './ocDreamScopeClient.js'
import type { AgentSession } from './sessionTypes.js'
import { retireFeedback, type FeedbackEvent } from './taskFeedbackLedger.js'

type ReadPolicy = () => Promise<AutoDreamPolicy | null>

export interface FeedbackScope {
  owner: string
  agent: string
  channel: string
  board: string | null
  chat: string | null
  peer: string
  session: string
  revision: number
}
export interface FeedbackGrant { scope: string; enhanced: boolean }

export function feedbackSession(owner: string, peer: string) {
  return digest(JSON.stringify(['task-feedback', owner, peer]))
}

/** Called only inside an admitted, personal DM. Keep the peer transient: on
 * disk an event has one non-reversible, owner-scoped revocation key. */
export function feedbackScope(s: AgentSession, purpose?: 'media'): FeedbackScope | undefined {
  const owner = managedPendingOwner()
  if (!owner || !isPersonalMemoryRuntime() || ![owner, `c:${owner}`, 'default'].includes(s.userId ?? '')) return
  const web = s.channel === 'webchat'
  if (web && !isCanonicalSessionId(s.peerId)) return
  if (!web && (s.projectId || s.turnChatProjectId)) return
  // The media reader independently verifies chat ownership even without
  // a linked task board. Text feedback still requires both bindings.
  if (!!s.projectId !== !!s.turnChatProjectId && !(purpose === 'media' && web && !s.projectId)) return
  return {
    owner, agent: s.agentId, channel: s.channel, peer: s.peerId,
    board: s.projectId ?? null, chat: s.turnChatProjectId ?? null,
    session: feedbackSession(owner, web ? s.peerId : s.sessionKey), revision: memoryHintRevision(),
  }
}

export function stillPersonal(s: FeedbackScope) {
  return s.revision === memoryHintRevision() && isPersonalMemoryRuntime() &&
    managedPendingOwner() === s.owner && memoryPromptMode(s.agent) === 'full'
}

export function makeFeedbackGrant(s: FeedbackScope, policy: AutoDreamPolicy | null): FeedbackGrant | undefined {
  if (!policy?.enabled || policy.mode !== 'legacy_memory_v1') return
  const enhanced = Boolean(policy.enhanced && policy.authorizationEpoch)
  const scope = digest(JSON.stringify([
    'v1', s.owner, s.agent, s.channel, s.board, s.chat, s.channel === 'webchat' ? null : s.session,
    policy.learningEpoch ?? 'legacy', enhanced ? policy.authorizationEpoch : null,
  ]))
  return { scope, enhanced }
}

export async function authorizeFeedback(s: FeedbackScope) {
  if (!stillPersonal(s)) return
  const read = resolveOptionalGatewayPort<ReadPolicy>('taskLearningConsent')
  if (!read) return
  const policy = await read()
  return stillPersonal(s) ? makeFeedbackGrant(s, policy) : undefined
}

export async function sourcePeers(s: FeedbackScope, wanted: Set<string>, after: number) {
  const peers = new Map([[s.session, s.peer]])
  if (wanted.size > 1 || !wanted.has(s.session)) {
    const db = await getSessionsDb()
    const rows = db.prepare(`SELECT peer_id FROM sessions_meta
      WHERE agent_id=? AND channel='webchat' AND last_at>=? ORDER BY last_at DESC LIMIT 4096`)
      .all(s.agent, after) as { peer_id: string }[]
    for (const { peer_id: peer } of rows) {
      const key = feedbackSession(s.owner, peer)
      if (wanted.has(key) && isCanonicalSessionId(peer)) peers.set(key, peer)
      if (peers.size >= Math.min(64, wanted.size + Number(!wanted.has(s.session)))) break
    }
  }
  return peers
}

// Reconstruct peers from existing metadata only. Never read transcripts.
// A missing source or an unavailable verifier is not a usable prior. A
// confirmed deletion/rebind also retires the old evidence against late writes.
export async function confirmedFeedback(
  s: FeedbackScope, events: FeedbackEvent[], now: number, verify = fetchMasterAutoDreamScopesChecked,
): Promise<FeedbackEvent[]> {
  if (!events.length) return []
  if (s.channel !== 'webchat') return events.filter(e => e.session === s.session)
  const wanted = new Set(events.map(e => e.session))
  const peers = await sourcePeers(s, wanted, now - 90 * 86_400_000)
  const membership = await verify([...peers.values()], s.owner)
  if (!membership) return []
  const authorized = (peer: string) => membership.get(peer)?.boardProjectId === s.board
  if (!authorized(s.peer)) return []
  const retired = new Map<string, number>()
  const confirmed = events.filter(event => {
    const peer = peers.get(event.session)
    if (!peer) return false
    if (authorized(peer)) return true
    retired.set(event.session, Math.max(event.at, retired.get(event.session) ?? 0))
    return false
  })
  for (const [key, at] of retired) void retireFeedback(key, at).catch(() => {})
  return confirmed
}

export async function canRecordFeedback(s: FeedbackScope) {
  if (s.channel !== 'webchat') return true
  const membership = await fetchMasterAutoDreamScopesChecked([s.peer], s.owner)
  return membership?.get(s.peer)?.boardProjectId === s.board
}
