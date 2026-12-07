/**
 * On-demand `(dev, ino, size, mtimeMs)` transcript tail cache and ghost-fork swarm
 * directory filter for `AntigravitySwarmWatcher` (OCV5-945).
 *
 * Extracted from `antigravitySwarmWatcher.ts` so `antigravitySwarmWatcher.ts` stays
 * strictly below its file-size ratchet cap.
 */
import { readdir as readdirAsync } from 'node:fs/promises'
import type { SwarmMemberStatus } from '@openclaude/protocol'
import type { BackgroundTaskTelemetrySummary } from './antigravitySwarmBgTasks.js'
import { extractLocalGhostSignal, extractOwnedChildConvIds } from './antigravitySwarmCleanup.js'
import { listBrainSubdirsSync } from './antigravitySwarmConcurrency.js'
import {
  CONVERSATION_ID_RE,
  type MemberTelemetrySnapshot,
  readBoundedFileWithinRoot,
  readBoundedFileWithinRootAsync,
  recordOf,
  resolveRegularFileWithinRoot,
  resolveRegularFileWithinRootAsync,
} from './antigravitySwarmTelemetry.js'

export interface CachedTranscriptSummary {
  stepCount: number
  status: SwarmMemberStatus | null
  activity?: string
  failed?: boolean
  lastError?: string
  waitingOnBoard?: boolean
  waitingOnSchedule?: boolean
  activeBgTasks?: boolean
  hasActiveNonWaitTool?: boolean
  incompleteBgEvidence?: boolean
  firstStepAt?: number
  lastActiveAt?: number
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  thinkingTokens: number
  toolCalls: number
}

export type TranscriptSummary = CachedTranscriptSummary

interface TailCacheEntry<T extends CachedTranscriptSummary> {
  sig: string
  bgKey: string
  summary: T
  tailTruncated: boolean
}

function buildBgKey(
  incTelemetry: MemberTelemetrySnapshot | null | undefined,
): string {
  if (!incTelemetry) return '-'
  const bg = incTelemetry.bgTasks
  const partialFlag = incTelemetry.partial ? '1' : '0'
  if (!bg) return `${partialFlag}:none`
  const activeKey = bg.activeIds.length > 0 ? [...bg.activeIds].sort().join(',') : ''
  return `${partialFlag}:${bg.evidenceIncomplete ? '1' : '0'}:${activeKey}`
}

interface TailParseInput<T extends CachedTranscriptSummary> {
  brainDir: string
  memberConvId: string
  maxBytes: number
  maxAdaptiveBytes: number
  incTelemetry: MemberTelemetrySnapshot | null
  parseTail: (
    raw: string | null,
    parseOpts: {
      incBgTasks?: BackgroundTaskTelemetrySummary
      incPartial?: boolean
      tailTruncated?: boolean
    },
  ) => T
}

function formatStatSig(
  st: { dev: number; ino: number; size: number; mtimeMs: number } | undefined,
): string {
  return st ? `${st.dev}:${st.ino}:${st.size}:${Math.trunc(st.mtimeMs)}` : '-'
}

/**
 * Per-watcher cache mapping `memberConvId -> parsed transcript tail summary`.
 * Sleeping and killed members whose `transcript.jsonl` `(dev, ino, size, mtimeMs)`
 * has not changed skip the 256 KiB tail read + JSONL re-parse on every 750ms poll.
 */
export class MemberTranscriptTailCache<
  T extends CachedTranscriptSummary = CachedTranscriptSummary,
> {
  private readonly entries = new Map<string, TailCacheEntry<T>>()
  private hitCount = 0
  private missCount = 0

  stats(): { hits: number; misses: number; entries: number } {
    return { hits: this.hitCount, misses: this.missCount, entries: this.entries.size }
  }

  prune(keepConvIds: ReadonlySet<string>): void {
    for (const key of this.entries.keys()) {
      if (!keepConvIds.has(key)) this.entries.delete(key)
    }
  }

  clear(): void {
    this.entries.clear()
    this.hitCount = 0
    this.missCount = 0
  }

  private lookupHit(
    memberConvId: string,
    sig: string,
    bgKey: string,
  ): { summary: T; tailTruncated: boolean; fromCache: true } | null {
    const cached = this.entries.get(memberConvId)
    if (!cached || cached.sig !== sig || cached.bgKey !== bgKey) return null
    this.hitCount += 1
    return {
      summary: { ...cached.summary },
      tailTruncated: cached.tailTruncated,
      fromCache: true,
    }
  }

  private finalizeMiss(
    opts: TailParseInput<T>,
    sig: string,
    bgKey: string,
    transcriptText: string | null,
    tailTruncated: boolean,
  ): { summary: T; tailTruncated: boolean; fromCache: false } {
    const summary = opts.parseTail(transcriptText, {
      incBgTasks: opts.incTelemetry?.bgTasks,
      incPartial: opts.incTelemetry?.partial === true,
      tailTruncated,
    })
    if (sig !== '-') {
      this.entries.set(opts.memberConvId, {
        sig,
        bgKey,
        summary: { ...summary },
        tailTruncated,
      })
    } else {
      this.entries.delete(opts.memberConvId)
    }
    return { summary, tailTruncated, fromCache: false }
  }

  readOrParseSync(opts: TailParseInput<T>): {
    summary: T
    tailTruncated: boolean
    fromCache: boolean
  } {
    const segments = [opts.memberConvId, '.system_generated', 'logs', 'transcript.jsonl']
    const st = resolveRegularFileWithinRoot(opts.brainDir, segments)?.stat
    const sig = formatStatSig(st)
    const bgKey = buildBgKey(opts.incTelemetry)
    const hit = this.lookupHit(opts.memberConvId, sig, bgKey)
    if (hit) return hit

    this.missCount += 1
    let tailTruncated = false
    const transcriptText =
      st && st.size > 0
        ? readBoundedFileWithinRoot(opts.brainDir, segments, opts.maxBytes, {
            maxAdaptiveBytes: opts.maxAdaptiveBytes,
            onTruncated: () => {
              tailTruncated = true
            },
          })
        : null
    return this.finalizeMiss(opts, sig, bgKey, transcriptText, tailTruncated)
  }

  async readOrParseAsync(opts: TailParseInput<T>): Promise<{
    summary: T
    tailTruncated: boolean
    fromCache: boolean
  }> {
    const segments = [opts.memberConvId, '.system_generated', 'logs', 'transcript.jsonl']
    const st = (await resolveRegularFileWithinRootAsync(opts.brainDir, segments))?.stat
    const sig = formatStatSig(st)
    const bgKey = buildBgKey(opts.incTelemetry)
    const hit = this.lookupHit(opts.memberConvId, sig, bgKey)
    if (hit) return hit

    this.missCount += 1
    let tailTruncated = false
    const transcriptText =
      st && st.size > 0
        ? await readBoundedFileWithinRootAsync(opts.brainDir, segments, opts.maxBytes, {
            maxAdaptiveBytes: opts.maxAdaptiveBytes,
            onTruncated: () => {
              tailTruncated = true
            },
          })
        : null
    return this.finalizeMiss(opts, sig, bgKey, transcriptText, tailTruncated)
  }
}

const MAX_ROSTER_PROBE_BYTES = 512 * 1024
const siblingRosterCache = new Map<string, { sig: string; childConvIds: Set<string> }>()

function storeSiblingCache(key: string, sig: string, childConvIds: Set<string>): void {
  if (siblingRosterCache.size >= 256) {
    const oldest = siblingRosterCache.keys().next().value
    if (oldest !== undefined) siblingRosterCache.delete(oldest)
  }
  siblingRosterCache.set(key, { sig, childConvIds })
}

function tryParseJsonRecord(raw: string): Record<string, unknown> | null {
  try {
    return recordOf(JSON.parse(raw))
  } catch {
    return null
  }
}

function checkCachedSiblingChildren(
  brainDir: string,
  entry: string,
  targetLower: string,
  st: { dev: number; ino: number; size: number; mtimeMs: number },
): { hit: boolean; matched: boolean; cacheKey: string; sig: string } {
  const sig = formatStatSig(st)
  const cacheKey = `${brainDir}::${entry.toLowerCase()}`
  const cached = siblingRosterCache.get(cacheKey)
  if (cached && cached.sig === sig) {
    return { hit: true, matched: cached.childConvIds.has(targetLower), cacheKey, sig }
  }
  return { hit: false, matched: false, cacheKey, sig }
}

function parseAndMatchSiblingRoster(
  cacheKey: string,
  sig: string,
  entry: string,
  targetLower: string,
  raw: string | null,
): boolean {
  if (!raw) return false
  const parsed = tryParseJsonRecord(raw)
  if (!parsed) return false
  const children = extractOwnedChildConvIds(entry, parsed)
  storeSiblingCache(cacheKey, sig, children)
  return children.has(targetLower)
}

/**
 * Detect ghost `.system_generated/swarm` directories left inside child worker
 * conversations when a worker was spawned via `fork: "coordinator"`.
 */
export function isGhostForkedSwarmRoster(
  brainDir: string,
  conversationId: string,
  roster: Record<string, unknown>,
): boolean {
  if (extractLocalGhostSignal(conversationId, roster)) return true
  const targetLower = conversationId.trim().toLowerCase()
  for (const entry of listBrainSubdirsSync(brainDir)) {
    if (!CONVERSATION_ID_RE.test(entry) || entry.toLowerCase() === targetLower) continue
    const segments = [entry, '.system_generated', 'swarm', 'members.json']
    const resolved = resolveRegularFileWithinRoot(brainDir, segments)
    if (!resolved) continue
    const probe = checkCachedSiblingChildren(brainDir, entry, targetLower, resolved.stat)
    if (probe.hit) {
      if (probe.matched) return true
      continue
    }
    const raw = readBoundedFileWithinRoot(brainDir, segments, MAX_ROSTER_PROBE_BYTES)
    if (parseAndMatchSiblingRoster(probe.cacheKey, probe.sig, entry, targetLower, raw)) return true
  }
  return false
}

export async function isGhostForkedSwarmRosterAsync(
  brainDir: string,
  conversationId: string,
  roster: Record<string, unknown>,
): Promise<boolean> {
  if (extractLocalGhostSignal(conversationId, roster)) return true
  const targetLower = conversationId.trim().toLowerCase()
  let entries: string[]
  try {
    entries = await readdirAsync(brainDir)
  } catch {
    return false
  }
  for (const entry of entries) {
    if (!CONVERSATION_ID_RE.test(entry) || entry.toLowerCase() === targetLower) continue
    const segments = [entry, '.system_generated', 'swarm', 'members.json']
    const resolved = await resolveRegularFileWithinRootAsync(brainDir, segments)
    if (!resolved) continue
    const probe = checkCachedSiblingChildren(brainDir, entry, targetLower, resolved.stat)
    if (probe.hit) {
      if (probe.matched) return true
      continue
    }
    const raw = await readBoundedFileWithinRootAsync(brainDir, segments, MAX_ROSTER_PROBE_BYTES)
    if (parseAndMatchSiblingRoster(probe.cacheKey, probe.sig, entry, targetLower, raw)) return true
  }
  return false
}
