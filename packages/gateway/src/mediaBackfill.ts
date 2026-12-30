import { createLimitRegistry } from '@openclaude/kernel'
import { isCanonicalSessionId } from '@openclaude/protocol'
import {
  type MemoryGeminiProvider,
  existingMediaPaths,
  indexMediaFile,
  isPersonalMemoryRuntime,
  memoryGeminiProvider,
} from '@openclaude/storage'
import type { AutoDreamTrigger } from './autoDream.js'
import { digest } from './contracts/engineRecallTopic.js'
import { memoryHintRevision, memoryPromptMode } from './engine/memoryPromptPolicy.js'
import { createLogger } from './logger.js'
import { type MediaBinding, type MediaSource, mediaPage, sourceCurrent } from './mediaAuthority.js'
import { mediaNotes } from './mediaNotes.js'
import { managedPendingOwner } from './ocDreamScopeClient.js'
import {
  type FeedbackScope,
  authorizeFeedback,
  feedbackSession,
  stillPersonal,
} from './taskFeedbackScope.js'

const log = createLogger({ module: 'mediaBackfill' })
const jobs = new Set<string>()
const limits = createLimitRegistry()
const budget = 'gateway.memory_media.backfill_ms'
limits.register({
  id: budget,
  domain: 'gateway.memory_media',
  tier: 'L2_budget',
  unit: 'ms',
  owner: 'gateway',
  tunable: true,
  value: 180000,
  onHit: 'backpressure',
  rationale:
    'Stop an unattended background batch; subsequent successful turns resume with missing originals',
})

export async function ensureMediaIndex(
  scope: MediaBinding,
  row: MediaSource,
  provider: MemoryGeminiProvider,
  signal: AbortSignal,
  allowed: () => Promise<boolean>,
) {
  const verify = async () =>
    !signal.aborted && (await allowed()) && (await sourceCurrent(scope, row, signal))
  if (!(await verify())) return false
  const result = await indexMediaFile(row.path, {
    provider,
    mimeType: row.mime,
    expectedSha256: row.digest,
    stillAllowed: verify,
    signal,
  })
  return result.status !== 'skipped' && result.sha256 === row.digest
}

// A rotating skip marker cannot confer access. A bad/corrupt file must not
// monopolise the front of a queue. Restarts replay only missing vectors.
const after = new Map<string, string>()
const quiet = new Map<string, number>()
const recentlyTried = new Map<string, number>()
async function backfill(s: FeedbackScope, key: string, signal: AbortSignal) {
  const provider = memoryGeminiProvider()
  const live = () => !signal.aborted && stillPersonal(s)
  if (!provider || !live()) return
  const grant = await authorizeFeedback(s)
  if (!grant || !live()) return
  const book = await mediaNotes(s.owner)
  let cursor = after.get(key)
  let count = 0
  let tried = 0
  const visited = new Set<string>()
  for (let page = 0; page < 16 && live(); page++) {
    const result = await mediaPage(s, signal, { cursor })
    if (!result || !live()) break
    const byPath = new Map<string, MediaSource>()
    for (const source of result.sources) {
      if (!book.get(source).hidden && !visited.has(source.path)) byPath.set(source.path, source)
    }
    const done = await existingMediaPaths(
      new Map([...byPath].map(([path, row]) => [path, row.digest])),
      provider,
    )
    for (const row of byPath.values()) {
      const retry = digest(key + row.id)
      if (done.has(row.path) || !live() || (recentlyTried.get(retry) ?? 0) > Date.now()) continue
      visited.add(row.path)
      const allowed = async () =>
        live() &&
        !book.get(row).hidden &&
        (await authorizeFeedback(s))?.scope === grant.scope &&
        live()
      if (await ensureMediaIndex(s, row, provider, signal, allowed).catch(() => false)) count++
      else recentlyTried.set(retry, Date.now() + 3600000)
      if (++tried >= 12) break
    }
    // Revisit the same bounded page when the write quota was consumed.
    // Existing vectors and temporarily failed originals are both skipped.
    if (tried >= 12) break
    if (result.next && result.next !== cursor) after.set(key, result.next)
    else after.delete(key)
    if (!result.next || result.next === cursor) {
      quiet.set(key, Date.now() + 15 * 60_000)
      break
    }
    cursor = result.next
  }
  if (tried)
    log.info('memory_media_backfill', { tried, indexed: count, interrupted: signal.aborted })
}

export function scheduleMediaBackfill(trigger: AutoDreamTrigger) {
  const owner = managedPendingOwner()
  const { agentId: agent, userId, channel, sessionKey } = trigger
  if (
    !owner ||
    !isPersonalMemoryRuntime() ||
    ![owner, `c:${owner}`, 'default'].includes(userId) ||
    channel !== 'webchat' ||
    memoryPromptMode(agent, sessionKey) !== 'full'
  )
    return
  const peer = sessionKey.split(':')[4]
  if (!isCanonicalSessionId(peer) || sessionKey !== `agent:${agent}:webchat:dm:${peer}`) return
  const board = trigger.projectId ?? null
  const chat = trigger.mediaChat ?? null
  const s = {
    owner,
    agent,
    channel,
    peer,
    board,
    chat,
    session: feedbackSession(owner, peer),
    revision: memoryHintRevision(),
  }
  const key = digest(JSON.stringify([owner, agent, board, chat]))
  if (jobs.has(key) || jobs.size >= 2 || (quiet.get(key) ?? 0) > Date.now()) return
  if (quiet.size > 128) quiet.clear()
  if (recentlyTried.size > 4096) recentlyTried.clear()
  if (after.size > 128) after.clear()
  jobs.add(key)
  void backfill(s, key, AbortSignal.timeout(limits.resolve(budget)))
    .catch(() => log.warn('memory_media_backfill_unavailable'))
    .finally(() => jobs.delete(key))
}
