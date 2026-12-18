/**
 * Sync & async disk snapshot readers, member status resolver, and deterministic
 * snapshot fingerprinting for Antigravity swarm watchers (OCV5-928).
 */
import { createHash } from 'node:crypto'
import {
  SWARM_MAX_CHANNELS,
  SWARM_MAX_MEMBERS,
  type SwarmChannelSnapshot,
  type SwarmMemberRole,
  type SwarmMemberSnapshot,
  type SwarmMemberStatus,
  type SwarmPhase,
  type SwarmSnapshot,
} from '@openclaude/protocol'
import {
  CONVERSATION_ID_RE,
  type IncrementalTranscriptTelemetryCache,
  readBoundedFileWithinRoot,
  readBoundedFileWithinRootAsync,
  recordOf,
} from '../antigravitySwarmTelemetry.js'
import {
  type MemberTranscriptTailCache,
  isGhostForkedSwarmRoster,
  isGhostForkedSwarmRosterAsync,
} from '../swarmWatcherCache.js'
import {
  asNonNegInt,
  asStr,
  inferRole,
  isRemoteSwarmRoster,
  parseBoardPosts,
  parseChannelsMeta,
  parseMemberTranscriptTail,
  parseMemberWorkspace,
  type LoadedMemberData,
  type RawRoster,
  type RawRosterMember,
  type TranscriptSummary,
} from './swarmTranscriptParser.js'

const MAX_MEMBERS_JSON_BYTES = 512 * 1024
const MAX_BOARD_JSONL_BYTES = 2 * 1024 * 1024
const TRANSCRIPT_TAIL_BYTES = 256 * 1024
const TRANSCRIPT_TAIL_ADAPTIVE_MAX_BYTES = 2 * 1024 * 1024

export interface ReadSwarmSnapshotOptions {
  brainDir: string
  conversationId: string
  phase: SwarmPhase
  revision: number
  startedAt?: number
  now?: number
  /** Internal collector so the watcher can stat member transcripts without exposing IDs on wire. */
  outMemberConvIds?: string[]
  /** Optional incremental transcript telemetry cache (avoids re-scanning full transcripts). */
  telemetryCache?: IncrementalTranscriptTelemetryCache
  /** Optional `(dev, ino, size, mtimeMs)` transcript tail cache for unchanged sleeping/killed members. */
  tailCache?: MemberTranscriptTailCache<TranscriptSummary>
  /** When true (terminal snapshot), drain unread telemetry backlog up to the terminal budget. */
  drainTelemetry?: boolean
}

function resolveActiveMemberStatus(
  remoteRoster: boolean,
  rawPhase: string,
  wakeMode: string | undefined,
  wakeModeLower: string | undefined,
  transcript: TranscriptSummary,
): SwarmMemberStatus {
  const defaultStatus: SwarmMemberStatus = wakeMode ? 'waiting' : 'working'
  if (remoteRoster) {
    if (rawPhase === 'RUNNING') return transcript.failed ? 'waiting' : 'working'
    return transcript.status ?? defaultStatus
  }
  if (transcript.failed) return 'waiting'
  if (transcript.status !== null) return transcript.status
  if (wakeModeLower === 'mentions' || wakeModeLower === 'all' || wakeModeLower === 'anything') {
    return 'waiting'
  }
  if (wakeModeLower === 'working' || (!wakeMode && rawPhase === 'RUNNING')) {
    return 'working'
  }
  return defaultStatus
}

function resolveMemberStatusFromRoster(
  killed: boolean,
  phase: SwarmPhase,
  remoteRoster: boolean,
  rawPhase: string,
  wakeMode: string | undefined,
  wakeModeLower: string | undefined,
  transcript: TranscriptSummary,
): SwarmMemberStatus {
  if (killed || rawPhase === 'KILLED') return 'killed'
  if (phase === 'completed' || phase === 'interrupted' || phase === 'error') {
    return transcript.status === 'killed' ? 'killed' : 'waiting'
  }
  if (transcript.hasActiveNonWaitTool) return 'working'
  if (rawPhase === 'WAITING') return 'waiting'
  if (rawPhase === 'STOPPED') return 'stopped'
  return resolveActiveMemberStatus(remoteRoster, rawPhase, wakeMode, wakeModeLower, transcript)
}

const CANCELLATION_ERROR_RE =
  /\bcancell?ed\s+by\s+user\b|^(?:turn\s+cancell?ed(?:\s+before\s+dispatch)?|(?:turn\s+)?aborted)$/i

function isCancellationError(err: string | undefined): boolean {
  return Boolean(err && CANCELLATION_ERROR_RE.test(err.trim()))
}

function resolveMemberActivityAndBoardWait(
  isKilled: boolean,
  status: SwarmMemberStatus,
  remoteRoster: boolean,
  rawPhase: string,
  wakeModeLower: string | undefined,
  suppressError: boolean,
  transcript: TranscriptSummary,
): { activity: string; waitingOnBoardProp: { waitingOnBoard?: boolean } } {
  const fallbackActivity =
    wakeModeLower === 'mentions' ? '等待 @提及' : status === 'waiting' ? '待命中' : '工作中…'
  const suppressStaleTranscriptActivity =
    (suppressError && transcript.activity === '步骤异常') ||
    (remoteRoster &&
      rawPhase === 'WAITING' &&
      status === 'waiting' &&
      !transcript.hasActiveNonWaitTool &&
      transcript.status === 'working')
  const activity = isKilled
    ? '已回收'
    : (!suppressStaleTranscriptActivity && transcript.activity) || fallbackActivity
  const waitingOnBoard =
    !transcript.hasActiveNonWaitTool &&
    status !== 'killed' &&
    (status === 'waiting' || status === 'stopped' || transcript.waitingOnBoard === true)
  const waitingOnBoardProp = waitingOnBoard
    ? { waitingOnBoard: true }
    : transcript.hasActiveNonWaitTool
      ? { waitingOnBoard: false }
      : {}
  return { activity, waitingOnBoardProp }
}

function computeMemberElapsedMs(
  firstStepAt: number | undefined,
  lastActiveAt: number | undefined,
  status: SwarmMemberStatus,
  snapshotNow: number,
): number | undefined {
  if (firstStepAt === undefined) return undefined
  const endTs =
    status === 'working'
      ? Math.max(snapshotNow, lastActiveAt ?? firstStepAt)
      : (lastActiveAt ?? firstStepAt)
  return Math.max(0, endTs - firstStepAt)
}

function resolveMemberPartialFlags(
  telemetryPartial: boolean,
  livenessEvidencePartial: boolean,
): Pick<SwarmMemberSnapshot, 'telemetryPartial' | 'livenessEvidencePartial'> {
  return {
    ...(telemetryPartial ? { telemetryPartial: true } : {}),
    ...(livenessEvidencePartial
      ? { livenessEvidencePartial: true }
      : telemetryPartial
        ? { livenessEvidencePartial: false }
        : {}),
  }
}

function resolveMemberTelemetryFields(
  data: LoadedMemberData,
  transcript: TranscriptSummary,
  status: SwarmMemberStatus,
  snapshotNow: number,
): Partial<SwarmMemberSnapshot> {
  const inc = data.incTelemetry
  const firstStepAt = inc?.firstStepAt ?? transcript.firstStepAt
  const lastActiveAt = inc?.lastActiveAt ?? transcript.lastActiveAt
  // When incremental cache is active, use its monotonic byte-0..offset counts directly (never Math.max with tail).
  const src = inc ?? transcript
  const telemetryPartial = inc?.partial === true || (!inc && data.tailTruncated === true)
  const elapsedMs = computeMemberElapsedMs(firstStepAt, lastActiveAt, status, snapshotNow)
  return {
    ...(lastActiveAt !== undefined ? { lastActiveAt } : {}),
    ...(elapsedMs !== undefined ? { elapsedMs } : {}),
    ...(src.inputTokens > 0 ? { inputTokens: src.inputTokens } : {}),
    ...(src.outputTokens > 0 ? { outputTokens: src.outputTokens } : {}),
    ...(src.cacheReadTokens > 0 ? { cacheReadTokens: src.cacheReadTokens } : {}),
    ...(src.thinkingTokens > 0 ? { thinkingTokens: src.thinkingTokens } : {}),
    ...(src.toolCalls > 0 ? { toolCalls: src.toolCalls } : {}),
    ...resolveMemberPartialFlags(telemetryPartial, transcript.incompleteBgEvidence === true),
  }
}

function buildMemberSnapshot(
  data: LoadedMemberData,
  ctx: {
    phase: SwarmPhase
    remoteRoster: boolean
    snapshotNow: number
    headSeq: number
    lastPostByAgent: ReadonlyMap<string, number>
    memberCountByChannel: Map<string, number>
  },
): SwarmMemberSnapshot {
  const { name, member: m, transcriptText, tailTruncated, incTelemetry } = data
  const killed = m.killed === true
  const transcript =
    data.transcript ??
    parseMemberTranscriptTail(transcriptText, {
      incBgTasks: incTelemetry?.bgTasks,
      incPartial: incTelemetry?.partial === true,
      tailTruncated,
    })
  const wakeMode = asStr(m.wake_mode) || undefined
  const wakeModeLower = wakeMode?.toLowerCase()
  const rawPhase = asStr(m.phase).toUpperCase()
  const status = resolveMemberStatusFromRoster(
    killed, ctx.phase, ctx.remoteRoster, rawPhase, wakeMode, wakeModeLower, transcript,
  )
  const memberChannels = Array.isArray(m.channels) ? m.channels.map((c) => asStr(c)).filter(Boolean) : []
  const effectiveChannels = memberChannels.length > 0 ? memberChannels : ['main']
  for (const ch of new Set(['main', ...effectiveChannels])) {
    ctx.memberCountByChannel.set(ch, (ctx.memberCountByChannel.get(ch) ?? 0) + 1)
  }
  const isKilled = status === 'killed'
  const suppressError = isKilled || isCancellationError(transcript.lastError)
  const unreadCount = isKilled ? 0 : Math.max(0, ctx.headSeq - asNonNegInt(m.last_read_seq))
  const lastPostSeq = ctx.lastPostByAgent.get(name.toLowerCase())
  const { activity, waitingOnBoardProp } = resolveMemberActivityAndBoardWait(
    isKilled, status, ctx.remoteRoster, rawPhase, wakeModeLower, suppressError, transcript,
  )
  return {
    name,
    role: inferRole(name, m.role),
    status,
    ...(asStr(m.model) ? { model: asStr(m.model) } : {}),
    ...(memberChannels.length > 0 ? { channels: memberChannels } : {}),
    ...parseMemberWorkspace(m),
    ...(wakeMode ? { wakeMode } : {}),
    stepCount: transcript.stepCount,
    activity,
    ...waitingOnBoardProp,
    ...(!suppressError && transcript.failed ? { failed: true } : {}),
    ...(!suppressError && transcript.lastError ? { lastError: transcript.lastError } : {}),
    unreadCount,
    ...(lastPostSeq !== undefined ? { lastPostSeq } : {}),
    ...resolveMemberTelemetryFields(data, transcript, status, ctx.snapshotNow),
  }
}

function roleWeight(role: SwarmMemberRole): number {
  if (role === 'coordinator') return 0
  if (role === 'worker') return 1
  if (role === 'verifier') return 2
  if (role === 'monitor') return 3
  return 4
}

function sortSwarmMembers(members: SwarmMemberSnapshot[]): void {
  members.sort((a, b) => {
    if (a.status === 'killed' && b.status !== 'killed') return 1
    if (b.status === 'killed' && a.status !== 'killed') return -1
    const rw = roleWeight(a.role) - roleWeight(b.role)
    if (rw !== 0) return rw
    if (a.status === 'working' && b.status !== 'working') return -1
    if (b.status === 'working' && a.status !== 'working') return 1
    return a.name.localeCompare(b.name)
  })
}

function buildSwarmChannels(
  channelMeta: ReadonlyMap<string, { topic?: string; archived?: boolean }>,
  postCountByChannel: ReadonlyMap<string, number>,
  memberCountByChannel: ReadonlyMap<string, number>,
  memberCount: number,
): SwarmChannelSnapshot[] {
  const channelNames = new Set<string>([
    'main',
    ...channelMeta.keys(),
    ...postCountByChannel.keys(),
    ...memberCountByChannel.keys(),
  ])
  return [...channelNames]
    .slice(0, SWARM_MAX_CHANNELS)
    .sort((a, b) => (a === 'main' ? -1 : b === 'main' ? 1 : a.localeCompare(b)))
    .map((name) => {
      const meta = channelMeta.get(name)
      return {
        name,
        ...(meta?.topic ? { topic: meta.topic } : {}),
        ...(meta?.archived ? { archived: true } : {}),
        memberCount: memberCountByChannel.get(name) ?? memberCount,
        postCount: postCountByChannel.get(name) ?? 0,
      }
    })
}

export function buildSwarmSnapshotFromLoadedData(
  opts: {
    conversationId: string
    phase: SwarmPhase
    revision: number
    startedAt?: number
    now?: number
  },
  roster: RawRoster,
  boardRaw: string | null,
  loadedMembers: readonly LoadedMemberData[],
): SwarmSnapshot {
  const { posts, totalPosts, headSeq, lastPostByAgent, postCountByChannel } = parseBoardPosts(boardRaw)
  const rawMembersObj = recordOf(roster.members) ?? {}
  const remoteRoster = isRemoteSwarmRoster(roster, rawMembersObj)
  const channelMeta = parseChannelsMeta(roster.channels)
  const memberCountByChannel = new Map<string, number>()
  const snapshotNow = opts.now ?? Date.now()
  const members = loadedMembers.map((data) =>
    buildMemberSnapshot(data, {
      phase: opts.phase,
      remoteRoster,
      snapshotNow,
      headSeq,
      lastPostByAgent,
      memberCountByChannel,
    }),
  )
  sortSwarmMembers(members)
  const channels = buildSwarmChannels(channelMeta, postCountByChannel, memberCountByChannel, members.length)
  const truncatedPosts = totalPosts > posts.length ? totalPosts - posts.length : undefined
  return {
    swarmId: opts.conversationId,
    title: asStr(roster.title) || '蜂群协作',
    phase: opts.phase,
    revision: opts.revision,
    updatedAt: snapshotNow,
    ...(opts.startedAt !== undefined ? { startedAt: opts.startedAt } : {}),
    members,
    channels,
    posts,
    totalPosts,
    ...(truncatedPosts ? { truncatedPosts } : {}),
  }
}

function parseRosterJson(membersRaw: string | null): RawRoster | null {
  if (!membersRaw) return null
  try {
    const obj = recordOf(JSON.parse(membersRaw) as unknown)
    return obj ? (obj as RawRoster) : null
  } catch (err) {
    void err
    return null
  }
}

function buildMemberTailCacheReq(
  brainDir: string,
  memberConvId: string,
  incTelemetry: LoadedMemberData['incTelemetry'],
) {
  return {
    brainDir,
    memberConvId,
    maxBytes: TRANSCRIPT_TAIL_BYTES,
    maxAdaptiveBytes: TRANSCRIPT_TAIL_ADAPTIVE_MAX_BYTES,
    incTelemetry,
    parseTail: parseMemberTranscriptTail,
  }
}

function toCachedLoadedMemberData(
  name: string,
  member: RawRosterMember,
  cached: { summary: TranscriptSummary; tailTruncated: boolean },
  incTelemetry: LoadedMemberData['incTelemetry'],
): LoadedMemberData {
  return {
    name,
    member,
    transcriptText: null,
    transcript: cached.summary,
    tailTruncated: cached.tailTruncated,
    incTelemetry,
  }
}

function loadSingleMemberSync(
  opts: ReadSwarmSnapshotOptions,
  name: string,
  rawVal: unknown,
): LoadedMemberData {
  const m: RawRosterMember = recordOf(rawVal) ?? {}
  const memberConvId = asStr(m.conversation_id)
  const validConvId = Boolean(memberConvId && CONVERSATION_ID_RE.test(memberConvId))
  if (validConvId) opts.outMemberConvIds?.push(memberConvId)
  const incTelemetry =
    opts.telemetryCache && validConvId
      ? opts.telemetryCache.scan(opts.brainDir, memberConvId, { drainAll: opts.drainTelemetry })
      : null
  if (opts.tailCache && validConvId) {
    const cached = opts.tailCache.readOrParseSync(
      buildMemberTailCacheReq(opts.brainDir, memberConvId, incTelemetry),
    )
    return toCachedLoadedMemberData(name, m, cached, incTelemetry)
  }
  let tailTruncated = false
  const transcriptText = validConvId
    ? readBoundedFileWithinRoot(
        opts.brainDir,
        [memberConvId, '.system_generated', 'logs', 'transcript.jsonl'],
        TRANSCRIPT_TAIL_BYTES,
        { maxAdaptiveBytes: TRANSCRIPT_TAIL_ADAPTIVE_MAX_BYTES, onTruncated: () => { tailTruncated = true } },
      )
    : null
  return { name, member: m, transcriptText, tailTruncated, incTelemetry }
}

async function loadSingleMemberAsync(
  opts: ReadSwarmSnapshotOptions,
  name: string,
  rawVal: unknown,
): Promise<LoadedMemberData> {
  const m: RawRosterMember = recordOf(rawVal) ?? {}
  const memberConvId = asStr(m.conversation_id)
  const validConvId = Boolean(memberConvId && CONVERSATION_ID_RE.test(memberConvId))
  if (validConvId) opts.outMemberConvIds?.push(memberConvId)
  if (!validConvId) return { name, member: m, transcriptText: null, tailTruncated: false, incTelemetry: null }
  if (opts.tailCache) {
    const incTelemetry = opts.telemetryCache
      ? await opts.telemetryCache.scanAsync(opts.brainDir, memberConvId, { drainAll: opts.drainTelemetry })
      : null
    const cached = await opts.tailCache.readOrParseAsync(
      buildMemberTailCacheReq(opts.brainDir, memberConvId, incTelemetry),
    )
    return toCachedLoadedMemberData(name, m, cached, incTelemetry)
  }
  let tailTruncated = false
  const [transcriptText, incTelemetry] = await Promise.all([
    readBoundedFileWithinRootAsync(
      opts.brainDir,
      [memberConvId, '.system_generated', 'logs', 'transcript.jsonl'],
      TRANSCRIPT_TAIL_BYTES,
      { maxAdaptiveBytes: TRANSCRIPT_TAIL_ADAPTIVE_MAX_BYTES, onTruncated: () => { tailTruncated = true } },
    ),
    opts.telemetryCache
      ? opts.telemetryCache.scanAsync(opts.brainDir, memberConvId, { drainAll: opts.drainTelemetry })
      : Promise.resolve(null),
  ])
  return { name, member: m, transcriptText, tailTruncated, incTelemetry }
}

// Bound transcript reads, but do not let old killed entries displace a new worker.
function snapshotMemberEntries(roster: RawRoster): Array<[string, unknown]> {
  const entries = Object.entries(recordOf(roster.members) ?? {})
  if (entries.length <= SWARM_MAX_MEMBERS) return entries
  const live: Array<[string, unknown]> = []
  const archived: Array<[string, unknown]> = []
  for (const entry of entries) {
    const member = recordOf(entry[1])
    const killed = member?.killed === true || asStr(member?.phase).toUpperCase() === 'KILLED'
    if (entry[0] === 'coordinator') live.unshift(entry)
    else if (killed) archived.push(entry)
    else live.push(entry)
  }
  return [...live.slice(0, SWARM_MAX_MEMBERS), ...archived.slice(-SWARM_MAX_MEMBERS)]
}

/** Pure one-shot reader for a coordinator conversation's swarm directory. */
export function readAntigravitySwarmSnapshot(opts: ReadSwarmSnapshotOptions): SwarmSnapshot | null {
  if (!CONVERSATION_ID_RE.test(opts.conversationId)) return null
  const membersRaw = readBoundedFileWithinRoot(
    opts.brainDir,
    [opts.conversationId, '.system_generated', 'swarm', 'members.json'],
    MAX_MEMBERS_JSON_BYTES,
  )
  const roster = parseRosterJson(membersRaw)
  if (!roster) return null
  if (isGhostForkedSwarmRoster(opts.brainDir, opts.conversationId, roster)) return null

  const boardRaw = readBoundedFileWithinRoot(
    opts.brainDir,
    [opts.conversationId, '.system_generated', 'swarm', 'board.jsonl'],
    MAX_BOARD_JSONL_BYTES,
  )
  const entries = snapshotMemberEntries(roster)
  const loadedMembers = entries.map(([name, rawVal]) => loadSingleMemberSync(opts, name, rawVal))
  return buildSwarmSnapshotFromLoadedData(opts, roster, boardRaw, loadedMembers)
}

/** Async reader used by high-frequency interval polling to avoid blocking the gateway event loop. */
export async function readAntigravitySwarmSnapshotAsync(
  opts: ReadSwarmSnapshotOptions,
): Promise<SwarmSnapshot | null> {
  if (!CONVERSATION_ID_RE.test(opts.conversationId)) return null
  const membersRaw = await readBoundedFileWithinRootAsync(
    opts.brainDir,
    [opts.conversationId, '.system_generated', 'swarm', 'members.json'],
    MAX_MEMBERS_JSON_BYTES,
  )
  const roster = parseRosterJson(membersRaw)
  if (!roster) return null
  if (await isGhostForkedSwarmRosterAsync(opts.brainDir, opts.conversationId, roster)) return null

  const entries = snapshotMemberEntries(roster)
  const [boardRaw, loadedMembers] = await Promise.all([
    readBoundedFileWithinRootAsync(
      opts.brainDir,
      [opts.conversationId, '.system_generated', 'swarm', 'board.jsonl'],
      MAX_BOARD_JSONL_BYTES,
    ),
    Promise.all(entries.map(([name, rawVal]) => loadSingleMemberAsync(opts, name, rawVal))),
  ])
  return buildSwarmSnapshotFromLoadedData(opts, roster, boardRaw, loadedMembers)
}

function stripVolatileMemberFields(m: SwarmMemberSnapshot) {
  const { lastActiveAt: _la, elapsedMs: _em, ...rest } = m
  return rest
}

/**
 * Exclude volatile timestamps AND incremental historical telemetry counters from
 * dormant activation comparison so draining a >128KB historical worker transcript
 * never falsely flips a non-swarm follow-up turn into `turnActive = true` (OCV5-842).
 */
function stripActivationVolatileMemberFields(m: SwarmMemberSnapshot) {
  const {
    lastActiveAt: _la,
    elapsedMs: _em,
    inputTokens: _it,
    outputTokens: _ot,
    cacheReadTokens: _crt,
    thinkingTokens: _tt,
    toolCalls: _tc,
    telemetryPartial: _tp,
    livenessEvidencePartial: _lep,
    ...rest
  } = m
  return rest
}

export function snapshotFingerprint(snap: SwarmSnapshot): string {
  const { revision: _r, updatedAt: _u, startedAt: _s, postsMode: _pm, deltaBaseSeq: _dbs, ...rest } = snap
  return createHash('sha256')
    .update(JSON.stringify({ ...rest, members: rest.members.map(stripVolatileMemberFields) }), 'utf8')
    .digest('hex')
}

export function structuralFingerprint(snap: SwarmSnapshot): string {
  const normalized = {
    swarmId: snap.swarmId,
    title: snap.title,
    phase: snap.phase,
    channels: snap.channels,
    posts: snap.posts,
    totalPosts: snap.totalPosts,
    ...(snap.preservedDirtyWorktrees ? { preservedDirtyWorktrees: snap.preservedDirtyWorktrees } : {}),
    members: snap.members.map((m) => ({
      name: m.name,
      role: m.role,
      status: m.status,
      model: m.model,
      channels: m.channels,
      workspace: m.workspace,
      workspaceBranch: m.workspaceBranch,
      workspacePath: m.workspacePath,
      wakeMode: m.wakeMode,
      waitingOnBoard: m.waitingOnBoard,
      failed: m.failed,
      lastError: m.lastError,
      lastPostSeq: m.lastPostSeq,
    })),
  }
  return createHash('sha256').update(JSON.stringify(normalized), 'utf8').digest('hex')
}

export function swarmActivationFingerprint(snap: SwarmSnapshot): string {
  const normalized = {
    swarmId: snap.swarmId,
    title: snap.title,
    channels: snap.channels,
    posts: snap.posts,
    totalPosts: snap.totalPosts,
    members: snap.members.map((m) =>
      m.role === 'coordinator'
        ? {
            name: m.name,
            role: m.role,
            model: m.model,
            channels: m.channels,
            unreadCount: m.unreadCount,
            lastPostSeq: m.lastPostSeq,
          }
        : stripActivationVolatileMemberFields(m),
    ),
  }
  return createHash('sha256').update(JSON.stringify(normalized), 'utf8').digest('hex')
}

export function trackedSignaturesAdvanced(
  prevIds: readonly string[],
  preSig: string,
  nextIds: readonly string[],
  postSig: string,
): boolean {
  const preParts = preSig.split('|')
  const postParts = postSig.split('|')
  if (preParts[0] !== postParts[0] || preParts[1] !== postParts[1]) return true
  const prevSet = new Set(prevIds)
  for (const id of nextIds) {
    if (!prevSet.has(id)) return true
  }
  const postById = new Map<string, string>()
  for (let i = 0; i < nextIds.length; i += 1) {
    postById.set(nextIds[i]!, postParts[i + 2] ?? '-')
  }
  for (let i = 0; i < prevIds.length; i += 1) {
    const after = postById.get(prevIds[i]!)
    if (after !== undefined && after !== (preParts[i + 2] ?? '-')) return true
  }
  return false
}
