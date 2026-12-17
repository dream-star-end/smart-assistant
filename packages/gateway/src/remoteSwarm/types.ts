/**
 * Shared types, constants, location helpers, mention matchers, and worker prompt
 * builders for RemoteSwarmRuntime.
 */
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { createLimitRegistry, type LimitOnHit, type LimitTier } from '@openclaude/kernel'
import { extractSwarmMentions } from '@openclaude/protocol'
import type { SwarmMemoryGateOptions } from '../cgroupMemoryGuard.js'
import { antigravityRoot } from '../engine/antigravityPlatform.js'
import { GATEWAY_STALL_MONITOR_AGENT } from '../engine/swarmStallMonitor.js'
import {
  enforceCanonicalPlaybookPolicyFloor,
  type TrustedSwarmPlaybookPolicy,
} from '../engine/swarmPlaybookExpand.js'
import type { RemoteSwarmBoardCache, RemoteSwarmRosterCache } from '../remoteSwarmCache.js'
import type {
  BoardPostRecord,
  RemoteSwarmLocation,
  RosterFile,
  RosterMemberRecord,
  RosterPlaybookPolicyRecord,
} from '../remoteSwarmLocks.js'

const _lim = createLimitRegistry()
const reg = (id: string, value: number, unit: string, rationale: string, tier: LimitTier = 'L1_protocol', onHit: LimitOnHit = 'fail_loud') => { _lim.register({ id, domain: 'gateway.remote_swarm_types', tier, unit, rationale, onHit, owner: 'gateway', value }); return _lim.resolve(id) }
export const DEFAULT_MAX_PARALLEL_WORKERS = reg('gateway.remote_swarm_types.default_max_parallel_workers', 0, 'workers', 'Default swarm parallel worker cap (0 = unbounded unless caller sets cap)', 'L2_budget')
/** Staggered away from SwarmStallMonitor's 180s quiet threshold (P1-4). */
export const DEFAULT_WAIT_TIMEOUT_MS = reg('gateway.remote_swarm_types.default_wait_timeout_ms', 240_000, 'ms', 'Default swarm wait_for_workers timeout staggered past 180s quiet threshold', 'L2_budget')
export const MAX_WAIT_TIMEOUT_MS = reg('gateway.remote_swarm_types.max_wait_timeout_ms', 300_000, 'ms', 'Upper bound on swarm wait_for_workers blocking timeout', 'L2_budget')
export const DEFAULT_CALLER_TOKEN_TTL_MS = reg('gateway.remote_swarm_types.default_caller_token_ttl_ms', 12 * 60 * 60_000, 'ms', 'Default swarm MCP caller token TTL across long autonomous runs', 'L2_budget')

export interface RemoteSwarmMcpContext {
  readonly coordinatorSessionKey: string
  readonly memberName: string
  readonly callerToken: string
}

export interface RemoteSwarmWarmSessionProof {
  readonly sessionKey: string
  readonly model: string
  readonly readOnly: boolean
  readonly workspaceCwd: string
  readonly operationId?: string
  readonly generation?: string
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
  readonly readOnly?: boolean
  readonly expectedWarmSession?: RemoteSwarmWarmSessionProof | null
  readonly coldFallbackPrompt?: () => string
  readonly allocateRotatedSession?: () => { workerSessionKey: string; callerToken: string }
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
  readonly warmSession?: RemoteSwarmWarmSessionProof | null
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
  getActiveLaneScopeCount?: () => number
}

export interface WaiterResult {
  woke: boolean
  posts: BoardPostRecord[]
  headSeq: number
  nextSince?: number
  hasMore?: boolean
  reason: string
}

export interface WaiterEntry {
  readonly memberName: string
  readonly since: number
  readonly mentionsOnly: boolean
  readonly channel?: string
  readonly resolve: (result: WaiterResult) => void
  readonly reject: (err: unknown) => void
  readonly timer: NodeJS.Timeout
}

export interface WorkerRuntimeState {
  readonly name: string
  readonly sessionSlug: string
  readonly pendingReleaseSessionKeys: Set<string>
  workerSessionKey: string
  warmSessionKey: string
  warmModel: string
  warmSession: RemoteSwarmWarmSessionProof | null
  activeTurnReadOnly: boolean
  sessionEpoch: number
  turnSeq: number
  lastConsumedSeq: number
  lastOwnPostSeq: number
  running: boolean
  inExecutorTurn: boolean
  pendingWake: boolean
  pendingWakeSeq: number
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
  playbookPolicy?: TrustedSwarmPlaybookPolicy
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
  readonly rosterCache: RemoteSwarmRosterCache
  readonly boardCache: RemoteSwarmBoardCache
  readonly memoryGateOpts?: SwarmMemoryGateOptions
  readonly logWarn: (msg: string, fields?: Record<string, unknown>) => void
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
      requestId?: string
      expectedGeneration?: number
      onRecordedOffset?: (byteOffset: number) => void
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
    triggerSeq?: number,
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

export function isPolicyCoordinatorReadOnly(
  policy: TrustedSwarmPlaybookPolicy | RosterPlaybookPolicyRecord | undefined,
): boolean {
  if (!policy) return false
  if ('allWorkersReadOnly' in policy) {
    return policy.coordinatorReadOnly === true
  }
  return policy.coordinator_read_only === true
}

export function isPolicyAllWorkersReadOnly(
  policy: TrustedSwarmPlaybookPolicy | RosterPlaybookPolicyRecord | undefined,
): boolean {
  if (!policy) return false
  if ('allWorkersReadOnly' in policy) {
    return policy.allWorkersReadOnly === true || policy.readOnly === true
  }
  return policy.all_workers_read_only === true
}

export function serializeRosterPlaybookPolicy(
  policy: TrustedSwarmPlaybookPolicy,
): RosterPlaybookPolicyRecord {
  return {
    id: policy.playbookId,
    ...(isPolicyCoordinatorReadOnly(policy) ? { coordinator_read_only: true } : {}),
    ...(isPolicyAllWorkersReadOnly(policy) ? { all_workers_read_only: true } : {}),
    ...(policy.readOnlyRoles.length > 0 ? { read_only_roles: [...policy.readOnlyRoles] } : {}),
  }
}

export function hydrateRosterPlaybookPolicy(
  raw: RosterPlaybookPolicyRecord | undefined,
): TrustedSwarmPlaybookPolicy | undefined {
  if (!raw) return undefined
  const parsed: TrustedSwarmPlaybookPolicy = {
    playbookId: raw.id,
    ...(raw.coordinator_read_only === true ? { coordinatorReadOnly: true } : {}),
    allWorkersReadOnly: raw.all_workers_read_only === true,
    readOnlyRoles: raw.read_only_roles ?? [],
  }
  return (
    enforceCanonicalPlaybookPolicyFloor(parsed) ?? {
      playbookId: raw.id,
      coordinatorReadOnly: true,
      allWorkersReadOnly: true,
      readOnlyRoles: raw.read_only_roles ?? [],
    }
  )
}

export function isMemberForcedReadOnlyByPolicy(
  memberName: string,
  policy: TrustedSwarmPlaybookPolicy | RosterPlaybookPolicyRecord | undefined,
): boolean {
  const lower = memberName.trim().toLowerCase()
  if (!lower || lower === 'coordinator' || !policy) return false
  if (isPolicyAllWorkersReadOnly(policy)) return true
  const roles = 'readOnlyRoles' in policy ? policy.readOnlyRoles : (policy.read_only_roles ?? [])
  for (const rawRole of roles) {
    const r = rawRole.trim().toLowerCase()
    if (!r) continue
    if (lower === r) return true
    if (lower.startsWith(`${r}-`) && /^\d+$/.test(lower.slice(r.length + 1))) return true
  }
  return false
}

export function isReadOnlySwarmRole(role: string | undefined): boolean {
  const r = typeof role === 'string' ? role.trim().toLowerCase() : ''
  return r === 'verifier' || r === 'narrator' || r === 'monitor'
}

export function isSwarmMemberEffectiveReadOnly(
  memberName: string,
  member: Pick<RosterMemberRecord, 'read_only' | 'role'> | undefined,
  policy: TrustedSwarmPlaybookPolicy | RosterPlaybookPolicyRecord | undefined,
): boolean {
  if (memberName.trim().toLowerCase() === 'coordinator') {
    return Boolean(member?.read_only) || isPolicyCoordinatorReadOnly(policy)
  }
  return (
    Boolean(member?.read_only) ||
    isReadOnlySwarmRole(member?.role) ||
    isPolicyCoordinatorReadOnly(policy) ||
    isMemberForcedReadOnlyByPolicy(memberName, policy)
  )
}

export function memberMatchesMention(
  memberName: string,
  mention: string,
  memberChannels: string[],
  postChannel: string,
  opts?: { exactMemberOnly?: boolean },
): boolean {
  const m = mention.toLowerCase()
  const lower = memberName.toLowerCase()
  if (opts?.exactMemberOnly) {
    void memberChannels
    void postChannel
    return Boolean(m) && m !== 'all' && !m.startsWith('#') && m === lower
  }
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

export function isBriefPostRecord(post: Pick<BoardPostRecord, 'kind'>): boolean {
  return post.kind?.trim().toLowerCase() === 'brief'
}

/**
 * B09 / R2-08: For `kind === "brief"` task-assignment posts, ONLY the first `@recipient` is an
 * actionable mention target AND matches ONLY by exact case-insensitive member name (never shard prefix).
 */
export function extractEffectiveBoardMentions(
  post: Pick<BoardPostRecord, 'text' | 'kind'>,
): string[] {
  const all = extractSwarmMentions(post.text)
  return isBriefPostRecord(post) ? all.slice(0, 1) : all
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
  const isBrief = isBriefPostRecord(post)
  const mentions = extractEffectiveBoardMentions(post)
  if (
    mentions.some((m) =>
      memberMatchesMention(workerName, m, channels, post.channel, { exactMemberOnly: isBrief }),
    )
  ) {
    return true
  }
  if (isBrief) return false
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
    `你是从简远端蜂群成员「${workerName}」（角色: ${member.role}）。`,
    wsNote,
    '你可以直接使用所有工作区 `ocbridge` 工具（读取/编辑/执行命令/检索）完成任务，并通过 `ocbridge` 暴露的 `mcp__openclaude-memory__post_message`（以及 `read_board`/`swarm`）向讨论板汇报进展与最终交付（严禁调用远端宿主原生内置工具或裸 `swarm`）。',
    '协议对齐约束：(1) 完成最终交付汇报时以 `[done] ` 开头（例如 `[done] @coordinator <总结>`），方便看板与停滞检测识别终态；(2) `@成员名` 是唤醒门铃，仅需对方响应或接棒时才 `@`，不要无故抄送（严禁 `@all [done]`）；(3) 独立 worktree 写手只改并提交自己的 worktree，禁止自行 `git push`（由 coordinator 统一合入与推送）。',
    '完成当前任务并调用 `mcp__openclaude-memory__post_message` 后直接结束本轮，等待下一次 `@` 唤醒即可（无需空等）。',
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
