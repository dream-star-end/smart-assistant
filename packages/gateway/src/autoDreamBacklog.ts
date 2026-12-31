import { BOARD_PROJECT_ID_RE, isProjectContextEnabled, loadAutoDreamQueue, paths } from '@openclaude/storage'
import type { AutoDreamTrigger, AutoDreamState } from './autoDream.js'
import type { AutoDreamPolicy } from './autoDreamPolicy.js'
import { AUTO_DREAM_LIMIT_IDS as LIM, autoDreamLimits } from './autoDreamLimits.js'
import { readState } from './autoDreamState.js'
import { fetchMasterAutoDreamScopesChecked, managedPendingOwner, MASTER_DREAM_SCOPE_BATCH_MAX } from './ocDreamScopeClient.js'

type Policy = Extract<AutoDreamPolicy, { enabled: true }>
type Queue = Awaited<ReturnType<typeof loadAutoDreamQueue>>
type Pending = NonNullable<Queue['candidates']>[number]

const period = (policy: Policy) => policy.minIntervalHours * 3_600_000

// Only the authenticated master may enable sparse-project wakeups. A stored
// session id is a lookup key; it cannot authorize a new binding or paid work.
export function canWake(state: AutoDreamState, policy: Policy, now: number) {
  return policy.mode === 'legacy_memory_v1' && policy.projectAgeFallback === true &&
    isProjectContextEnabled() && ((!state.lastProjectWakeAt || now - state.lastProjectWakeAt >= period(policy)) ||
      (state.status === 'running' && !!state.prepared))
}

export function agedProject(
  trigger: AutoDreamTrigger, policy: Policy, now: number,
  rows: readonly { completedAt: number }[],
): boolean {
  return !!trigger.fromQueue && !!trigger.projectId && policy.projectAgeFallback === true &&
    rows.some(row => row.completedAt > 0 && row.completedAt <= now - period(policy))
}

/** Public counts are verified candidates, not a claim that an excerpt is
 * usable. Neither the status route nor the timer fetches transcript text.
 * No owner/project or peer id ever enters the response or the log. */
async function verifiedPending(queue: Queue, owner: string, preview?: AbortSignal) {
  const candidates = queue.candidates ?? []
  const peers = [...new Set(candidates.flatMap(row => row.peerId ? [row.peerId] : []))]
  const scopes = new Map<string, { bound: boolean; boardProjectId: string | null }>()
  const unsupported = new Set<string>()
  let unavailable = false
  for (let i = 0; i < peers.length; i += MASTER_DREAM_SCOPE_BATCH_MAX) {
    const page = peers.slice(i, i + MASTER_DREAM_SCOPE_BATCH_MAX)
    const result = await fetchMasterAutoDreamScopesChecked(page, owner, preview)
    if (!result) { unavailable = true; break }
    for (const peer of page) {
      const proof = result.get(peer)
      if (proof) scopes.set(peer, proof)
      else if (result.unsupported?.has(peer)) unsupported.add(peer)
    }
  }
  const matched = candidates.filter(row => {
    if (row.projectId !== null && (!isProjectContextEnabled() || !BOARD_PROJECT_ID_RE.test(row.projectId))) return false
    if (!row.peerId) return row.channel !== 'webchat' && row.projectId === null
    const proof = scopes.get(row.peerId)
    return proof && proof.bound === (row.projectId !== null) && proof.boardProjectId === row.projectId
  })
  // Idle selection needs only a possible scope. The worker does a full,
  // live, per-slice FTS proof before it can claim a paid attempt.
  const proof = preview && await queue.paired(
    matched.map(row => row.seq), autoDreamLimits.resolve(LIM.previewRows), preview)
  const rows = proof ? matched.filter(row => proof.paired.has(row.seq)) : matched
  const incomplete = !!queue.inspectAfter || unavailable || !!(proof?.partial && rows.length < matched.length)
  // An absent session is indistinguishable from a foreign one by design.
  // Never label it deleted or expose whether any such session exists.
  const unsupportedCount = candidates.filter(row => row.peerId && unsupported.has(row.peerId)).length
  const missing = candidates.filter(row => row.peerId && !scopes.has(row.peerId) && !unsupported.has(row.peerId)).length
  return {
    rows, unavailable, incomplete,
    pendingSessions: new Set(rows.map(row => row.id)).size,
    unpaired: proof?.partial ? undefined : matched.length - rows.length,
    excluded: unavailable ? undefined : candidates.length - matched.length,
    sourceBreakdown: unavailable ? undefined : {
      unknownOwnerOrDeleted: missing, unsupported: unsupportedCount,
      scopeMismatch: candidates.length - matched.length - unsupportedCount - missing,
      legacyWithoutSource: queue.unknownSources,
    },
  }
}

export async function queueStatus(agentId: string, state: AutoDreamState, policy: AutoDreamPolicy | null) {
  const owner = managedPendingOwner()
  const afterSeq = state.sessionsProcessedThroughSeq ?? 0
  if (owner && (!policy?.enabled || policy.mode !== 'legacy_memory_v1')) {
    return { pendingSessions: 0, ...(policy === null ? { pendingVerification: true } : {}) }
  }
  if (!owner && state.sessionsProcessedThroughSeq === undefined && !state.lastScanAt) return
  const queue = await loadAutoDreamQueue({
    inspection: { after: afterSeq, limit: MASTER_DREAM_SCOPE_BATCH_MAX * 2 },
    agentId, afterSeq, pendingOwner: owner, learningEpoch: policy?.enabled ? policy.learningEpoch : undefined,
  })
  if (!owner) return { pendingSessions: queue.pendingSessions }
  const review = await verifiedPending(queue, owner, AbortSignal.timeout(autoDreamLimits.resolve(LIM.previewMs)))
  return {
    pendingSessions: review.pendingSessions,
    ...(review.incomplete ? { pendingVerification: true } : {}),
    ...(review.excluded ? { excludedSources: review.excluded } : {}),
    ...(review.unpaired ? { unpairedSources: review.unpaired } : {}),
    ...(review.sourceBreakdown ? { sourceBreakdown: review.sourceBreakdown } : {}),
  }
}

type WakePorts = {
  now: () => number
  policy: () => Promise<AutoDreamPolicy | null>
  run: (trigger: AutoDreamTrigger, policy: Policy) => Promise<void>
}

// Reuse the resident tick. No timer per session, no cross-turn transcript
// cache. Restart reconstructs candidates from signed markers with a matching
// consent epoch. One scope per tick, and a durable per-agent claim cap.
export class ProjectWake {
  private running = false
  private next = 0
  private previous?: string
  private readonly offsets = new Map<string, number>()

  async tick(ports: WakePorts, agents: () => Promise<string[]>, live: () => boolean, throttleMs: number) {
    const owner = managedPendingOwner()
    const now = ports.now()
    if (!owner || !live() || !isProjectContextEnabled() || this.running || this.next > now) return
    this.running = true
    this.next = now + throttleMs
    try {
      const policy = await ports.policy()
      if (!live() || !policy?.enabled || policy.mode !== 'legacy_memory_v1' || !policy.projectAgeFallback) return
      const due = new Map<string, Pending>()
      for (const agentId of await agents()) {
        const state = await readState(paths.agentAutoDreamState(agentId))
        if (!live()) return
        if (!canWake(state, policy, now)) continue
        const queue = await loadAutoDreamQueue({
          agentId, afterSeq: state.sessionsProcessedThroughSeq ?? 0, pendingOwner: owner,
          projectBefore: now - period(policy), learningEpoch: policy.learningEpoch,
          inspection: { after: this.offsets.get(agentId) ?? 0, limit: MASTER_DREAM_SCOPE_BATCH_MAX },
        })
        const { rows, unavailable } = await verifiedPending(queue, owner)
        if (unavailable) continue
        if (queue.inspectAfter) this.offsets.set(agentId, queue.inspectAfter)
        else this.offsets.delete(agentId)
        for (const row of rows) {
          const key = JSON.stringify([row.agentId, row.userId, row.projectId])
          if (row.projectId && row.completedAt < (due.get(key)?.completedAt ?? Number.POSITIVE_INFINITY)) due.set(key, row)
        }
      }
      if (!live() || !due.size) return
      // A bad hash or a temporarily unreadable first page must not starve a
      // different project. Rotate even if the attempted scope had no charge.
      const order = [...due].sort(([, a], [, b]) => a.completedAt - b.completedAt)
      const next = order.findIndex(([key]) => key === this.previous) + 1
      const [key, row] = order[next % order.length]!
      this.previous = key
      await ports.run({
        fromQueue: true, agentId: row.agentId, userId: row.userId, sessionKey: row.id,
        channel: row.channel, projectId: row.projectId!, userText: '', assistantText: '',
      }, policy)
    } finally {
      this.running = false
    }
  }
}
