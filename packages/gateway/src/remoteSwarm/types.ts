/**
 * Shared types, constants, location helpers, mention matchers, and worker prompt
 * builders for RemoteSwarmRuntime.
 */
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { extractSwarmMentions } from '@openclaude/protocol'
import { antigravityRoot } from '../engine/antigravityPlatform.js'
import { GATEWAY_STALL_MONITOR_AGENT } from '../engine/swarmStallMonitor.js'
import type {
  BoardPostRecord,
  RemoteSwarmLocation,
  RosterFile,
  RosterMemberRecord,
} from '../remoteSwarmLocks.js'

export const DEFAULT_MAX_PARALLEL_WORKERS = 0
/** Staggered away from SwarmStallMonitor's 180s quiet threshold (P1-4). */
export const DEFAULT_WAIT_TIMEOUT_MS = 240_000
export const MAX_WAIT_TIMEOUT_MS = 300_000
export const DEFAULT_CALLER_TOKEN_TTL_MS = 12 * 60 * 60_000

export interface RemoteSwarmMcpContext {
  readonly coordinatorSessionKey: string
  readonly memberName: string
  readonly callerToken: string
}

export interface RemoteSwarmWorkerTurnInput {
  readonly coordinatorSessionKey: string
  readonly workerSessionKey: string
  readonly workerName: string
  readonly workerTurnSeq: number
  readonly workerTurnNonce: string
  readonly workerConversationId: string
  readonly parentAgentId: string
  readonly allowedToolsets?: readonly string[]
  readonly callerToken: string
  readonly model: string
  readonly effort?: string
  readonly workspaceCwd: string
  readonly prompt: string
  readonly signal: AbortSignal
  readonly onTelemetry: (step: RemoteSwarmTelemetryEvent) => void
}

export interface RemoteSwarmTelemetryEvent {
  readonly type: 'USER_INPUT' | 'PLANNER_RESPONSE' | 'TOOL_CALL' | 'ERROR'
  readonly status: 'ACTIVE' | 'DONE' | 'ERROR'
  readonly toolName?: string
  readonly toolArgs?: Record<string, unknown>
  readonly inputTokens?: number
  readonly outputTokens?: number
  readonly cacheReadTokens?: number
  readonly thinkingTokens?: number
  readonly error?: string
}

export interface RemoteSwarmWorkerTurnResult {
  readonly text: string
  readonly error?: string
  readonly inputTokens?: number
  readonly outputTokens?: number
  readonly cacheReadTokens?: number
  readonly thinkingTokens?: number
}

export interface RemoteSwarmWorkerExecutor {
  runWorkerTurn(input: RemoteSwarmWorkerTurnInput): Promise<RemoteSwarmWorkerTurnResult>
  releaseWorkerSession(
    workerSessionKey: string,
  ): Promise<{ released: boolean; state: string } | undefined> | Promise<void>
}

export interface WaiterResult {
  woke: boolean
  posts: BoardPostRecord[]
  headSeq: number
  reason: string
}

export interface WaiterEntry {
  readonly memberName: string
  readonly since: number
  readonly mentionsOnly: boolean
  readonly channel?: string
  readonly resolve: (result: WaiterResult) => void
  readonly timer: NodeJS.Timeout
}

export interface WorkerRuntimeState {
  readonly name: string
  readonly sessionSlug: string
  workerSessionKey: string
  turnSeq: number
  running: boolean
  pendingWake: boolean
  runGeneration: number
  abortController: AbortController | null
  runPromise: Promise<void> | null
  stepCounter: number
  lastKnownConvId?: string
}

export interface SwarmSessionState {
  readonly sessionKey: string
  readonly location: RemoteSwarmLocation
  model: string
  effort?: string
  allowedModels?: readonly string[]
  workspaceCwd: string
  parentAgentId: string
  allowedToolsets?: readonly string[]
  readonly workers: Map<string, WorkerRuntimeState>
  readonly waiters: Set<WaiterEntry>
  readonly recentWakeReceipts: Map<number, readonly string[]>
  shuttingDown: boolean
  interruptGeneration: number
  boardSeqKnown: number
  coordinatorStepCounter: number
}

export interface KillMemberResult {
  killed: string[]
  unconfirmed: string[]
  alreadyKilled: string[]
  notFound: boolean
  preservedDirtyWorktrees: string[]
}

export interface RemoteSwarmOpsHost {
  readonly sessions: Map<string, SwarmSessionState>
  readonly maxParallelWorkers: number
  readonly slotQueue: Array<() => void>
  getActiveWorkerSlots: () => number
  setActiveWorkerSlots: (n: number) => void
  getExecutor: () => RemoteSwarmWorkerExecutor | undefined
  setMcpContext: (sessionKey: string, ctx: RemoteSwarmMcpContext) => void
  deleteMcpContext: (sessionKey: string) => void
  deleteRuntimeIfOwner: (sessionKey: string) => void
  mintCallerToken: (sessionKey: string, memberName: string, ttlMs?: number) => string
  pathExists: (path: string) => boolean
  mutateRoster: <T>(
    state: SwarmSessionState,
    fn: (roster: RosterFile) => T,
    opts?: { persist?: boolean },
  ) => Promise<T>
  readRoster: (state: SwarmSessionState) => Promise<RosterFile>
  appendTranscriptStep: (
    state: SwarmSessionState,
    memberConvId: string,
    stepIndex: number,
    ev: RemoteSwarmTelemetryEvent,
  ) => void
  recordCoordinatorTelemetry: (sessionKey: string, ev: RemoteSwarmTelemetryEvent) => void
  appendBoardPost: (
    state: SwarmSessionState,
    input: {
      agent: string
      text: string
      channel?: string
      kind?: string
      control?: Record<string, unknown>
      expectedGeneration?: number
    },
  ) => Promise<BoardPostRecord | null>
  notifyAfterBoardPost: (
    state: SwarmSessionState,
    post: BoardPostRecord,
    preloadedPosts?: BoardPostRecord[],
    expectedGeneration?: number,
  ) => string[]
  scheduleWorkerRun: (
    state: SwarmSessionState,
    workerName: string,
    expectedGeneration?: number,
  ) => boolean
  checkIdleWaiters: (state: SwarmSessionState) => void
  killMemberInternal: (
    state: SwarmSessionState,
    targetName: string,
    reason: string,
    opts?: { forceDirtyWorktree?: boolean; stopWaitTimeoutMs?: number; caller?: string },
  ) => Promise<KillMemberResult>
}

export function deterministicSwarmUuid(seed: string): string {
  const hex = createHash('sha256').update(`remote-swarm-v1:${seed}`, 'utf8').digest('hex')
  const p1 = hex.slice(0, 8)
  const p2 = hex.slice(8, 12)
  const p3 = `4${hex.slice(13, 16)}`
  const variant = ((Number.parseInt(hex.slice(16, 18), 16) & 0x3f) | 0x80).toString(16).padStart(2, '0')
  const p4 = `${variant}${hex.slice(18, 20)}`
  const p5 = hex.slice(20, 32)
  return `${p1}-${p2}-${p3}-${p4}-${p5}`
}

export function remoteSwarmLocationForSession(
  sessionKey: string,
  rootBase: string = antigravityRoot(),
): RemoteSwarmLocation {
  const slot = `s-${createHash('sha256').update(sessionKey.trim(), 'utf8').digest('hex').slice(0, 16)}`
  const brainDir = join(rootBase, 'remote-swarm', slot, 'brain')
  const swarmId = deterministicSwarmUuid(sessionKey.trim())
  const swarmDir = join(brainDir, swarmId, '.system_generated', 'swarm')
  return { brainDir, swarmId, swarmDir }
}

export function trustedStallAlertTarget(post: BoardPostRecord): string | null {
  if (
    post.agent === GATEWAY_STALL_MONITOR_AGENT &&
    post.kind === 'control' &&
    post.control?.kind === 'stall' &&
    typeof post.control.target === 'string'
  ) {
    const clean = post.control.target.trim().toLowerCase()
    if (clean && clean !== 'all') return clean
  }
  return null
}

export function memberMatchesMention(
  memberName: string,
  mention: string,
  memberChannels: string[],
  postChannel: string,
): boolean {
  const m = mention.toLowerCase()
  const lower = memberName.toLowerCase()
  if (m === 'all' || m === lower) return true
  if (lower.startsWith(`${m}-`) && /^\d+$/.test(lower.slice(m.length + 1))) return true
  if (m.startsWith('#')) {
    const ch = m.slice(1)
    if (ch && ch !== 'main' && memberChannels.includes(ch)) return true
  }
  void postChannel
  return false
}

export function isAbortInterruptReason(signal: AbortSignal): boolean {
  const r = signal.reason
  const msg = r instanceof Error ? r.message : typeof r === 'string' ? r : ''
  return msg.startsWith('SWARM_INTERRUPTED:')
}

export function isPostRelevantForWorker(
  post: BoardPostRecord,
  workerName: string,
  member: Pick<RosterMemberRecord, 'channels' | 'wake_mode'>,
): boolean {
  if (post.agent.toLowerCase() === workerName.toLowerCase()) return false
  const stallTarget = trustedStallAlertTarget(post)
  if (stallTarget !== null) return stallTarget === workerName.toLowerCase()
  const channels = member.channels ?? ['main']
  const mentions = extractSwarmMentions(post.text)
  if (mentions.some((m) => memberMatchesMention(workerName, m, channels, post.channel))) {
    return true
  }
  return member.wake_mode === 'all' && (post.channel === 'main' || channels.includes(post.channel))
}

export function buildWorkerPrompt(
  workerName: string,
  member: Pick<RosterMemberRecord, 'role' | 'workspace'>,
  workspaceCwd: string,
  relevant: readonly BoardPostRecord[],
): string {
  const digest = relevant.map((p) => `[#${p.seq} #${p.channel} ${p.agent}]: ${p.text}`).join('\n\n')
  const wsNote =
    member.workspace?.path && member.workspace.mode !== 'inherit'
      ? `你的独立 Git Worktree 工作目录是: ${member.workspace.path}（模式: ${member.workspace.mode}）。请只在此目录内修改并提交你的变更，禁止自行 \`git push\`（由 coordinator 统一检查合入与推送）。`
      : `当前工作目录: ${workspaceCwd}。`
  return [
    `<swarm_worker name="${workerName}" role="${member.role}">`,
    `你是 OpenClaude 远端蜂群成员「${workerName}」（角色: ${member.role}）。`,
    wsNote,
    '你可以直接使用所有工作区工具（读取/编辑/执行命令/检索）完成任务，并通过 `post_message` 向讨论板汇报进展与最终交付。',
    '协议对齐约束：(1) 完成最终交付汇报时以 `[done] ` 开头（例如 `[done] @coordinator <总结>`），方便看板与停滞检测识别终态；(2) `@成员名` 是唤醒门铃，仅需对方响应或接棒时才 `@`，不要无故抄送（严禁 `@all [done]`）；(3) 独立 worktree 写手只改并提交自己的 worktree，禁止自行 `git push`（由 coordinator 统一合入与推送）。',
    '完成当前任务并调用 `post_message` 后直接结束本轮，等待下一次 `@` 唤醒即可（无需空等）。',
    '</swarm_worker>',
    '',
    '以下是你收到的最新讨论板消息：',
    digest,
  ].join('\n')
}

export function resolveSwarmWaitArgs(args: Record<string, unknown>): {
  since: number
  mentionsOnly: boolean
  channel?: string
  timeoutMs: number
} {
  const since =
    typeof args.since === 'number' && Number.isFinite(args.since) && args.since >= 0
      ? Math.floor(args.since)
      : 0
  const mentionsOnly = args.mentions_only !== false
  const channel = typeof args.channel === 'string' ? args.channel.trim() : undefined
  const rawTimeout =
    typeof args.timeout_ms === 'number' && Number.isFinite(args.timeout_ms)
      ? Math.floor(args.timeout_ms)
      : typeof args.timeout_seconds === 'number' && Number.isFinite(args.timeout_seconds)
        ? Math.floor(args.timeout_seconds * 1_000)
        : DEFAULT_WAIT_TIMEOUT_MS
  return {
    since,
    mentionsOnly,
    channel,
    timeoutMs: Math.max(1_000, Math.min(MAX_WAIT_TIMEOUT_MS, rawTimeout)),
  }
}
