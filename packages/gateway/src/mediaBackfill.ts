import { realpath } from 'node:fs/promises'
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
import { type MediaAttempt, MediaBackfillPass } from './mediaBackfillPass.js'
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

async function attemptMediaIndex(
  scope: MediaBinding,
  row: MediaSource,
  provider: MemoryGeminiProvider,
  signal: AbortSignal,
  allowed: () => Promise<boolean>,
): Promise<MediaAttempt> {
  const verify = async () =>
    !signal.aborted && (await allowed()) && (await sourceCurrent(scope, row, signal))
  if (signal.aborted || !(await allowed())) return { status: 'skipped', reason: 'consent_changed' }
  if (!(await sourceCurrent(scope, row, signal))) {
    // A vanished local file must not hold the page hostage. Failure to establish
    // authority over a present file is different: keep the cursor and stop.
    const local = await realpath(row.path).catch(() => undefined)
    return { status: 'skipped', reason: local === row.path ? 'proof_unavailable' : 'file_not_found' }
  }
  const result = await indexMediaFile(row.path, {
    provider,
    mimeType: row.mime,
    expectedSha256: row.digest,
    stillAllowed: verify,
    signal,
  })
  if (result.status !== 'skipped' && result.sha256 !== row.digest) {
    return { status: 'skipped', reason: 'digest_mismatch' }
  }
  return result
}

// The foreground path retains its boolean contract and does not wait for
// background retry windows. Every attempt checks its own current grant.
export async function ensureMediaIndex(...args: Parameters<typeof attemptMediaIndex>) {
  return (await attemptMediaIndex(...args)).status !== 'skipped'
}

// A rotating skip marker cannot confer access. A bad/corrupt file must not
// monopolise the front of a queue. Restarts replay only missing vectors.
const after = new Map<string, string>()
const quiet = new Map<string, number>()
const recentlyTried = new Map<string, number>()
// One personal gateway has one assigned embedding provider, shared by projects.
let providerRetryAt = 0
async function backfill(s: FeedbackScope, key: string, signal: AbortSignal) {
  const provider = memoryGeminiProvider()
  const live = () => !signal.aborted && stillPersonal(s)
  if (!provider || !live()) return
  const grant = await authorizeFeedback(s)
  if (!grant || !live()) return
  const book = await mediaNotes(s.owner)
  let cursor = after.get(key)
  const pass = new MediaBackfillPass()
  const visited = new Set<string>()
  const consent = async () => live() && (await authorizeFeedback(s))?.scope === grant.scope && live()
  const scanPage = async (sources: MediaSource[]) => {
    const byPath = new Map<string, MediaSource>()
    for (const source of sources) {
      if (!book.get(source).hidden && !visited.has(source.path)) byPath.set(source.path, source)
    }
    const done = await existingMediaPaths(
      new Map([...byPath].map(([path, row]) => [path, row.digest])),
      provider,
    )
    for (const row of byPath.values()) {
      if (!live() || providerRetryAt > Date.now()) {
        pass.stopped = live() ? 'provider_backoff' : 'cancelled'
        break
      }
      const retry = digest(key + row.id)
      if (done.has(row.path) || (recentlyTried.get(retry) ?? 0) > Date.now()) continue
      visited.add(row.path)
      const allowed = async () => !book.get(row).hidden && (await consent()) && !book.get(row).hidden
      const attempt = await attemptMediaIndex(s, row, provider, signal, allowed)
        .catch((): MediaAttempt => ({ status: 'skipped', reason: 'index_unavailable' }))
      const action = pass.record(live() ? attempt : { status: 'skipped', reason: 'cancelled' })
      if (action === 'stop') {
        if (pass.retryMs) providerRetryAt = Math.max(providerRetryAt, Date.now() + pass.retryMs)
        break
      }
      if (action === 'coolFile') recentlyTried.set(retry, Date.now() + 3600000)
      if (pass.tried >= 12) break
    }
  }
  for (let page = 0; page < 16 && live(); page++) {
    const result = await mediaPage(s, signal, { cursor })
    if (!result) {
      pass.stopped = live() ? 'proof_unavailable' : 'cancelled'
      break
    }
    await scanPage(result.sources)
    // Never consume the cursor on a partial page or an interrupted write.
    if (pass.stopped || pass.tried >= 12) break
    if (!(await consent())) {
      pass.stopped = 'consent_changed'
      break
    }
    if (!result.next || result.next === cursor) {
      after.delete(key)
      quiet.set(key, Date.now() + 15 * 60_000)
      break
    }
    cursor = result.next
    after.set(key, cursor)
  }
  if (pass.tried || pass.stopped)
    log.info('memory_media_backfill', { ...pass, interrupted: signal.aborted })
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
  if (jobs.has(key) || jobs.size >= 2 || Math.max(quiet.get(key) ?? 0, providerRetryAt) > Date.now()) return
  if (quiet.size > 128) quiet.clear()
  if (recentlyTried.size > 4096) recentlyTried.clear()
  if (after.size > 128) after.clear()
  jobs.add(key)
  return backfill(s, key, AbortSignal.timeout(limits.resolve(budget)))
    .catch(() => log.warn('memory_media_backfill_unavailable'))
    .finally(() => jobs.delete(key))
}
