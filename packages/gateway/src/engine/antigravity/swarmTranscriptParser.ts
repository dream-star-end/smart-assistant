/**
 * Pure transcript, roster, workspace, and board-post parsers for Antigravity
 * native & remote swarm watchers (OCV5-928).
 */
import {
  SWARM_MAX_POSTS,
  SWARM_MAX_POST_CHARS,
  clampSwarmMarkdownText,
  extractSwarmMentions,
  normalizeSwarmBoardPost,
  type SwarmBoardPost,
  type SwarmMemberRole,
  type SwarmMemberStatus,
} from '@openclaude/protocol'
import {
  analyzeBackgroundTasksInSteps,
  analyzeTurnWindow,
  createBackgroundTaskState,
  describeToolActivity,
  isSequentialActiveOnlyToolStream,
  mergeBackgroundTaskStates,
  normalizeSwarmToolName,
  type BackgroundTaskTelemetrySummary,
} from '../antigravitySwarmFormat.js'
import {
  extractStepTelemetry,
  recordOf,
  type MemberTelemetrySnapshot,
} from '../antigravitySwarmTelemetry.js'

export interface RawRosterMember {
  conversation_id?: unknown
  model?: unknown
  role?: unknown
  phase?: unknown
  wake_mode?: unknown
  wait_since?: unknown
  last_read_seq?: unknown
  killed?: unknown
  channels?: unknown
  workspace?: unknown
  workspace_mode?: unknown
  desired_state?: unknown
  desired_model?: unknown
  applied_model?: unknown
  last_nudged_seq?: unknown
  last_park_blocked_seq?: unknown
  added_by?: unknown
  runtime?: unknown
}

export interface RawRoster {
  [key: string]: unknown
  title?: unknown
  runtime?: unknown
  swarm_id?: unknown
  swarmId?: unknown
  members?: unknown
  channels?: unknown
}

export interface TranscriptSummary {
  stepCount: number
  status: SwarmMemberStatus | null
  activity?: string
  waitingOnBoard?: boolean
  hasActiveNonWaitTool?: boolean
  incompleteBgEvidence?: boolean
  failed?: boolean
  lastError?: string
  firstStepAt?: number
  lastActiveAt?: number
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  thinkingTokens: number
  toolCalls: number
}

export interface LoadedMemberData {
  name: string
  member: RawRosterMember
  transcriptText: string | null
  transcript?: TranscriptSummary
  tailTruncated?: boolean
  incTelemetry: MemberTelemetrySnapshot | null
}

type TelemetryBase = Pick<
  TranscriptSummary,
  | 'firstStepAt'
  | 'lastActiveAt'
  | 'inputTokens'
  | 'outputTokens'
  | 'cacheReadTokens'
  | 'thinkingTokens'
  | 'toolCalls'
  | 'incompleteBgEvidence'
>

export function asStr(v: unknown): string {
  return typeof v === 'string' ? v.trim() : ''
}

export function asNonNegInt(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0
}

export function clampText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  return `${text.slice(0, Math.max(0, maxChars - 1))}…`
}

export function inferRole(name: string, rawRole: unknown): SwarmMemberRole {
  const roleStr = asStr(rawRole).toLowerCase()
  const lowerName = name.toLowerCase()
  if (roleStr === 'coordinator' || lowerName === 'coordinator') return 'coordinator'
  if (roleStr === 'narrator' || /^narrator(?:-\d+)?$/.test(lowerName)) return 'narrator'
  if (roleStr === 'monitor' || /^monitor(?:-\d+)?$/.test(lowerName)) return 'monitor'
  if (roleStr === 'verifier' || /verif|review|audit|qa|test/.test(lowerName)) return 'verifier'
  return 'worker'
}

function hasSwarmWaitCall(calls: readonly unknown[]): boolean {
  return calls.some((c) => {
    const obj = recordOf(c)
    const name = normalizeSwarmToolName(asStr(obj?.name || obj?.tool_name), recordOf(obj?.arguments ?? obj?.args))
    return name.toLowerCase() === 'swarm_wait'
  })
}

function findLastPlannerInTurn(turnSteps: readonly Record<string, unknown>[]): {
  lastPlanner: Record<string, unknown> | null
  lastPlannerCalls: unknown[]
} {
  for (let i = turnSteps.length - 1; i >= 0; i -= 1) {
    const step = turnSteps[i]!
    if (asStr(step.type).toUpperCase() === 'PLANNER_RESPONSE') {
      return {
        lastPlanner: step,
        lastPlannerCalls: Array.isArray(step.tool_calls) ? step.tool_calls : [],
      }
    }
  }
  return { lastPlanner: null, lastPlannerCalls: [] }
}

function buildErrorTranscriptSummary(
  telBase: TelemetryBase,
  maxStepIndex: number,
  last: Record<string, unknown>,
): TranscriptSummary {
  return {
    ...telBase,
    stepCount: maxStepIndex,
    status: 'waiting',
    activity: '步骤异常',
    failed: true,
    lastError: clampText(asStr(last.content) || asStr(last.error) || '执行出错', 160),
  }
}

function parseTranscriptSteps(text: string): Array<Record<string, unknown>> {
  const steps: Array<Record<string, unknown>> = []
  for (const line of text.split('\n')) {
    if (line.trim().length === 0) continue
    try {
      const obj = recordOf(JSON.parse(line) as unknown)
      if (obj) steps.push(obj)
    } catch (err) {
      // Ignore partial trailing line while CLI is appending.
      void err
    }
  }
  return steps
}

function collectTranscriptTelemetry(steps: readonly Record<string, unknown>[]): {
  maxStepIndex: number
  telBase: TelemetryBase
} {
  let maxStepIndex = steps.length
  let firstStepAt: number | undefined
  let lastActiveAt: number | undefined
  let inputTokens = 0
  let outputTokens = 0
  let cacheReadTokens = 0
  let thinkingTokens = 0
  let toolCalls = 0
  for (const step of steps) {
    if (typeof step.step_index === 'number' && Number.isFinite(step.step_index)) {
      maxStepIndex = Math.max(maxStepIndex, Math.floor(step.step_index) + 1)
    }
    const tel = extractStepTelemetry(step)
    if (tel.ts !== undefined) {
      if (firstStepAt === undefined || tel.ts < firstStepAt) firstStepAt = tel.ts
      if (lastActiveAt === undefined || tel.ts > lastActiveAt) lastActiveAt = tel.ts
    }
    inputTokens += tel.inputTokens
    outputTokens += tel.outputTokens
    cacheReadTokens += tel.cacheReadTokens
    thinkingTokens += tel.thinkingTokens
    toolCalls += tel.toolCalls
  }
  return {
    maxStepIndex,
    telBase: {
      ...(firstStepAt !== undefined ? { firstStepAt } : {}),
      ...(lastActiveAt !== undefined ? { lastActiveAt } : {}),
      inputTokens,
      outputTokens,
      cacheReadTokens,
      thinkingTokens,
      toolCalls,
    },
  }
}

function summarizeEmptyTranscriptTail(opts?: {
  incBgTasks?: BackgroundTaskTelemetrySummary
  tailTruncated?: boolean
}): TranscriptSummary {
  const mergedBg = mergeBackgroundTaskStates(createBackgroundTaskState(), opts?.incBgTasks, {
    tailTruncated: opts?.tailTruncated,
  })
  const base: TranscriptSummary = {
    stepCount: 0,
    status: null,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    thinkingTokens: 0,
    toolCalls: 0,
    ...(mergedBg.incompleteEvidence ? { incompleteBgEvidence: true } : {}),
  }
  return mergedBg.activeIds.size > 0 || mergedBg.overflowed
    ? { ...base, status: 'working', activity: '后台运行命令', waitingOnBoard: false, hasActiveNonWaitTool: true }
    : base
}

function buildToolCallsSummary(
  telBase: TelemetryBase,
  maxStepIndex: number,
  calls: readonly unknown[],
): TranscriptSummary {
  if (hasSwarmWaitCall(calls)) {
    return {
      ...telBase,
      stepCount: maxStepIndex,
      status: 'waiting',
      activity: '等待讨论板消息',
      waitingOnBoard: true,
    }
  }
  const latest = recordOf(calls[calls.length - 1])
  return {
    ...telBase,
    stepCount: maxStepIndex,
    status: 'working',
    activity: describeToolActivity(asStr(latest?.name), recordOf(latest?.arguments ?? latest?.args)),
  }
}

function classifyPlannerResponseStep(
  telBase: TelemetryBase,
  maxStepIndex: number,
  last: Record<string, unknown>,
  lastStatus: string,
): TranscriptSummary {
  const calls = Array.isArray(last.tool_calls) ? last.tool_calls : []
  if (lastStatus === 'DONE' && calls.length === 0) {
    return { ...telBase, stepCount: maxStepIndex, status: 'waiting', activity: '已完成本轮思考', waitingOnBoard: true }
  }
  if (calls.length > 0) return buildToolCallsSummary(telBase, maxStepIndex, calls)
  return { ...telBase, stepCount: maxStepIndex, status: 'working', activity: '思考与规划中…' }
}

function isSwarmWaitBatchDone(
  turnSteps: readonly Record<string, unknown>[],
  lastPlannerCalls: readonly unknown[],
  lastStatus: string,
): boolean {
  if (lastStatus !== 'DONE') return false
  const explicitDone = turnSteps.slice(-6).some((step) => {
    const name = normalizeSwarmToolName(
      asStr(step.tool_name || step.name),
      recordOf(step.arguments ?? step.args),
    ).toLowerCase()
    return name === 'swarm_wait' && asStr(step.status).toUpperCase() === 'DONE'
  })
  return explicitDone || (lastPlannerCalls.length > 0 && hasSwarmWaitCall(lastPlannerCalls))
}

function classifyDirectToolStep(
  telBase: TelemetryBase,
  maxStepIndex: number,
  directTool: string,
  last: Record<string, unknown>,
): TranscriptSummary {
  const args = recordOf(last.arguments ?? last.args)
  const isWait = normalizeSwarmToolName(directTool, args).toLowerCase() === 'swarm_wait'
  return {
    ...telBase,
    stepCount: maxStepIndex,
    status: isWait ? 'waiting' : 'working',
    activity: describeToolActivity(directTool, args),
    ...(isWait ? { waitingOnBoard: true } : {}),
  }
}

function classifyFallbackTrailingStep(
  telBase: TelemetryBase,
  maxStepIndex: number,
  steps: readonly Record<string, unknown>[],
  turnStart: number,
  lastType: string,
  lastPlanner: Record<string, unknown> | null,
): TranscriptSummary {
  const isTurnStart = lastType === 'USER_INPUT' || lastType === 'SYSTEM_MESSAGE'
  const firstTailType = asStr(steps[0]?.type).toUpperCase()
  const truncatedMidTurn =
    turnStart === 0 && firstTailType !== 'USER_INPUT' && firstTailType !== 'SYSTEM_MESSAGE'
  if (truncatedMidTurn && lastPlanner === null && lastType === 'GENERIC') {
    return { ...telBase, stepCount: maxStepIndex, status: 'working', activity: '处理工具结果…' }
  }
  return {
    ...telBase,
    stepCount: maxStepIndex,
    status: isTurnStart ? 'working' : 'waiting',
    activity: isTurnStart ? '启动处理中…' : '待命中',
  }
}

function classifyTrailingStep(
  telBase: TelemetryBase,
  maxStepIndex: number,
  steps: readonly Record<string, unknown>[],
  turnStart: number,
  turnSteps: readonly Record<string, unknown>[],
  last: Record<string, unknown>,
  lastType: string,
  lastStatus: string,
  lastPlanner: Record<string, unknown> | null,
  lastPlannerCalls: readonly unknown[],
): TranscriptSummary {
  if (isSwarmWaitBatchDone(turnSteps, lastPlannerCalls, lastStatus)) {
    return { ...telBase, stepCount: maxStepIndex, status: 'waiting', activity: '等待讨论板消息', waitingOnBoard: true }
  }
  const directTool = asStr(last.tool_name || last.name)
  if (directTool) return classifyDirectToolStep(telBase, maxStepIndex, directTool, last)
  const isToolStep = lastType === 'TOOL_CALL' || lastType === 'TOOL_USE'
  if (isToolStep && Array.isArray(last.tool_calls) && last.tool_calls.length > 0) {
    return buildToolCallsSummary(telBase, maxStepIndex, last.tool_calls)
  }
  if (lastPlannerCalls.length > 0) {
    return buildToolCallsSummary(telBase, maxStepIndex, lastPlannerCalls)
  }
  return classifyFallbackTrailingStep(telBase, maxStepIndex, steps, turnStart, lastType, lastPlanner)
}

/**
 * Inspect a member's compact `transcript.jsonl` tail to determine its live
 * status, step count, current activity, error state, and lightweight telemetry
 * (mirrors Antigravity CLI `board.StateOf`).
 */
export function parseMemberTranscriptTail(
  text: string | null,
  opts?: { incBgTasks?: BackgroundTaskTelemetrySummary; incPartial?: boolean; tailTruncated?: boolean },
): TranscriptSummary {
  if (!text) return summarizeEmptyTranscriptTail(opts)
  const steps = parseTranscriptSteps(text)
  if (steps.length === 0) return summarizeEmptyTranscriptTail(opts)

  const { maxStepIndex, telBase: rawTelBase } = collectTranscriptTelemetry(steps)
  const bgTasks = analyzeBackgroundTasksInSteps(steps, { truncatedStart: opts?.tailTruncated })
  const mergedBg = mergeBackgroundTaskStates(bgTasks, opts?.incBgTasks, {
    tailTruncated: opts?.tailTruncated,
  })
  const telBase: TelemetryBase = {
    ...rawTelBase,
    ...(mergedBg.incompleteEvidence ? { incompleteBgEvidence: true } : {}),
  }
  const { turnStart, turnSteps, activeNonBoardTool } = analyzeTurnWindow(steps, bgTasks)
  const last = turnSteps[turnSteps.length - 1] ?? steps[steps.length - 1]!
  const lastType = asStr(last.type).toUpperCase()
  const lastStatus = asStr(last.status).toUpperCase()

  if (lastType === 'ERROR_MESSAGE') {
    return {
      ...buildErrorTranscriptSummary(telBase, maxStepIndex, last),
      ...(mergedBg.activeIds.size > 0 || mergedBg.overflowed ? { incompleteBgEvidence: true } : {}),
    }
  }

  const { lastPlanner, lastPlannerCalls } = findLastPlannerInTurn(turnSteps)
  if (activeNonBoardTool && !isSequentialActiveOnlyToolStream(turnSteps)) {
    return {
      ...telBase,
      stepCount: maxStepIndex,
      status: 'working',
      activity: describeToolActivity(activeNonBoardTool.name, activeNonBoardTool.args),
      waitingOnBoard: false,
      hasActiveNonWaitTool: true,
    }
  }
  if (mergedBg.activeIds.size > 0 || mergedBg.overflowed) {
    return {
      ...telBase,
      stepCount: maxStepIndex,
      status: 'working',
      activity: '后台运行命令',
      waitingOnBoard: false,
      hasActiveNonWaitTool: true,
    }
  }
  if (lastStatus === 'ERROR') return buildErrorTranscriptSummary(telBase, maxStepIndex, last)
  if (lastType === 'PLANNER_RESPONSE') return classifyPlannerResponseStep(telBase, maxStepIndex, last, lastStatus)
  return classifyTrailingStep(
    telBase, maxStepIndex, steps, turnStart, turnSteps, last, lastType, lastStatus, lastPlanner, lastPlannerCalls,
  )
}

export function parseChannelsMeta(raw: unknown): Map<string, { topic?: string; archived?: boolean }> {
  const map = new Map<string, { topic?: string; archived?: boolean }>()
  if (Array.isArray(raw)) {
    for (const item of raw) {
      const obj = recordOf(item)
      const name = asStr(obj?.name)
      if (!name) continue
      map.set(name, {
        ...(asStr(obj?.topic) ? { topic: asStr(obj?.topic) } : {}),
        ...(obj?.archived === true ? { archived: true } : {}),
      })
    }
    return map
  }
  const obj = recordOf(raw)
  if (!obj) return map
  for (const [name, val] of Object.entries(obj)) {
    const v = recordOf(val)
    if (!name.trim()) continue
    map.set(name.trim(), {
      ...(asStr(v?.topic) ? { topic: asStr(v?.topic) } : {}),
      ...(v?.archived === true ? { archived: true } : {}),
    })
  }
  return map
}

function sanitizeWorkspacePath(rawPath: string): string | undefined {
  const trimmed = rawPath.trim().replace(/\\/g, '/')
  if (!trimmed) return undefined
  const wtMarker = '.oc-swarm-worktrees/'
  const wtIdx = trimmed.indexOf(wtMarker)
  if (wtIdx >= 0) {
    const rel = trimmed.slice(wtIdx).replace(/\/+$/, '')
    const parts = rel.split('/').filter((p) => p && p !== '.' && p !== '..')
    return parts.length > 0 ? clampText(parts.join('/'), 80) : undefined
  }
  const isAbs = trimmed.startsWith('/') || /^[A-Za-z]:\//.test(trimmed)
  const parts = trimmed.replace(/^[A-Za-z]:/, '').split('/').filter((p) => p && p !== '.' && p !== '..')
  if (parts.length === 0) return undefined
  if (!isAbs) return clampText(parts.join('/'), 80)
  const tail = parts.slice(-2).join('/')
  return clampText(parts.length > 2 ? `…/${tail}` : tail, 80)
}

export function parseMemberWorkspace(m: RawRosterMember): {
  workspace?: string
  workspaceBranch?: string
  workspacePath?: string
} {
  const wsObj = recordOf(m.workspace)
  if (wsObj) {
    const mode = asStr(wsObj.mode) || asStr(m.workspace_mode) || undefined
    const branch = asStr(wsObj.branch) || undefined
    const wsPath = sanitizeWorkspacePath(asStr(wsObj.path))
    return {
      ...(mode ? { workspace: mode } : {}),
      ...(branch ? { workspaceBranch: clampText(branch, 64) } : {}),
      ...(wsPath ? { workspacePath: wsPath } : {}),
    }
  }
  const rawMode = asStr(m.workspace_mode)
  const rawWs = asStr(m.workspace)
  if (rawMode) {
    const wsPath = rawWs && rawWs !== rawMode ? sanitizeWorkspacePath(rawWs) : undefined
    return { workspace: rawMode, ...(wsPath ? { workspacePath: wsPath } : {}) }
  }
  return rawWs ? { workspace: rawWs } : {}
}

function hasNativeMemberMarkers(m: RawRosterMember): boolean {
  return (
    m.desired_state !== undefined ||
    m.desired_model !== undefined ||
    m.applied_model !== undefined ||
    m.workspace_mode !== undefined ||
    m.last_nudged_seq !== undefined ||
    m.last_park_blocked_seq !== undefined ||
    asStr(m.wake_mode).toLowerCase() === 'working'
  )
}

function hasRemoteMemberMarkers(m: RawRosterMember): boolean {
  const rawPhase = asStr(m.phase).toUpperCase()
  return (
    rawPhase === 'WAITING' ||
    rawPhase === 'STOPPED' ||
    m.added_by !== undefined ||
    recordOf(m.workspace) !== null
  )
}

/**
 * Distinguish RemoteSwarm rosters from native Antigravity CLI 1.5.8+ rosters.
 */
export function isRemoteSwarmRoster(roster: RawRoster, rawMembersObj: Record<string, unknown>): boolean {
  const explicitRuntime = asStr(roster.runtime).toLowerCase()
  if (explicitRuntime === 'remote') return true
  if (explicitRuntime === 'native') return false

  let hasNativeField = false
  let hasRemoteField = false
  for (const rawVal of Object.values(rawMembersObj)) {
    const m = recordOf(rawVal) as RawRosterMember | null
    if (!m) continue
    const memberRuntime = asStr(m.runtime).toLowerCase()
    if (memberRuntime === 'remote') return true
    if (memberRuntime === 'native') return false
    if (hasNativeMemberMarkers(m)) hasNativeField = true
    if (hasRemoteMemberMarkers(m)) hasRemoteField = true
  }
  return !hasNativeField && hasRemoteField
}

function parseBoardPostLine(trimmed: string, fallbackSeq: number): SwarmBoardPost | null {
  try {
    const obj = recordOf(JSON.parse(trimmed))
    if (!obj) return null
    const seq = asNonNegInt(obj.seq) || fallbackSeq
    const agent = asStr(obj.agent) || 'unknown'
    const rawText = typeof obj.text === 'string' ? obj.text : ''
    const time = asStr(obj.time) || undefined
    const channel = asStr(obj.channel) || 'main'
    const kind = asStr(obj.kind) || undefined
    return normalizeSwarmBoardPost({
      seq,
      agent,
      text: clampSwarmMarkdownText(rawText, SWARM_MAX_POST_CHARS),
      ...(time ? { time } : {}),
      channel,
      ...(kind ? { kind } : {}),
      ...(obj.control !== undefined ? { control: obj.control as SwarmBoardPost['control'] } : {}),
      mentions: extractSwarmMentions(rawText),
    })
  } catch (err) {
    // Torn final JSONL line will be parsed on next poll tick.
    void err
    return null
  }
}

export function parseBoardPosts(text: string | null): {
  posts: SwarmBoardPost[]
  totalPosts: number
  headSeq: number
  lastPostByAgent: Map<string, number>
  postCountByChannel: Map<string, number>
} {
  const lastPostByAgent = new Map<string, number>()
  const postCountByChannel = new Map<string, number>()
  if (!text) return { posts: [], totalPosts: 0, headSeq: 0, lastPostByAgent, postCountByChannel }
  const all: SwarmBoardPost[] = []
  let headSeq = 0
  for (const line of text.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    const post = parseBoardPostLine(trimmed, all.length + 1)
    if (!post) continue
    headSeq = Math.max(headSeq, post.seq)
    const agentKey = post.agent.toLowerCase()
    const prevSeq = lastPostByAgent.get(agentKey)
    if (prevSeq === undefined || post.seq > prevSeq) lastPostByAgent.set(agentKey, post.seq)
    const ch = post.channel ?? 'main'
    postCountByChannel.set(ch, (postCountByChannel.get(ch) ?? 0) + 1)
    all.push(post)
  }
  const totalPosts = Math.max(all.length, headSeq)
  const posts = all.length > SWARM_MAX_POSTS ? all.slice(all.length - SWARM_MAX_POSTS) : all
  return { posts, totalPosts, headSeq, lastPostByAgent, postCountByChannel }
}
