/** Hybrid swarm delegate projection & named-resume binding store (OCV5-1209). */
import { createHash } from 'node:crypto'
import { createLimitRegistry } from '@openclaude/kernel'
import {
  SWARM_MAX_MEMBERS,
  SWARM_MAX_POSTS,
  type SwarmBoardPost,
  type SwarmChannelSnapshot,
  type SwarmMemberRole,
  type SwarmMemberSnapshot,
  type SwarmPhase,
  type SwarmSnapshot,
} from '@openclaude/protocol'

function clampText(text: string, maxChars: number): string {
  return text.length <= maxChars ? text : `${text.slice(0, Math.max(0, maxChars - 1))}…`
}
export type DelegateWorkspaceMode = 'inherit' | 'share' | 'branch'
export const SWARM_DELEGATE_MEMBER_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/
const RESERVED_MEMBER_NAMES: ReadonlySet<string> = new Set(['all', 'coordinator'])
const VERIFIER_ROLE_RE = /(?:verif|review|audit|qa|test)/i
const _lim = createLimitRegistry()
const reg = (id: string, value: number, rationale: string) => { _lim.register({ id, domain: 'gateway.swarm_projection', tier: 'L2_budget', unit: 'entries', rationale, onHit: 'backpressure', owner: 'gateway', value }); return _lim.resolve(id) }
const TTL_MS = 12 * 60 * 60_000
const MAX_PARENTS = reg('gateway.swarm_projection.max_parents', 256, 'Cap tracked parent sessions in local swarm projection store')
const MAX_BINDINGS_PER_PARENT = reg('gateway.swarm_projection.max_bindings_per_parent', 64, 'Cap named delegate bindings per parent session')
const ACTIVITY_NOTIFY_THROTTLE_MS = 400

export interface DelegateNamedBinding {
  readonly memberName: string
  readonly sessionKey: string
  readonly targetAgentId: string
  readonly model?: string
  readonly workspaceMode?: DelegateWorkspaceMode
  readonly workspacePath?: string
  readonly workspaceBranch?: string
  readonly updatedAt: number
}

export function normalizeDelegateMemberName(
  raw: unknown,
): { ok: true; memberName?: string } | { ok: false; error: string } {
  if (raw === undefined || raw === null) return { ok: true }
  if (typeof raw !== 'string') return { ok: false, error: 'memberName 必须是字符串' }
  const trimmed = raw.trim().toLowerCase()
  if (!trimmed) return { ok: true }
  if (RESERVED_MEMBER_NAMES.has(trimmed)) {
    return { ok: false, error: `memberName 不能使用保留名 "${trimmed}"` }
  }
  if (!SWARM_DELEGATE_MEMBER_NAME_RE.test(trimmed)) {
    return { ok: false, error: 'memberName 格式非法，需为 1-32 位小写字母/数字开头，仅含 [a-z0-9_-]' }
  }
  return { ok: true, memberName: trimmed }
}

export function normalizeDelegateWorkspaceMode(
  raw: unknown,
): { ok: true; workspace?: DelegateWorkspaceMode } | { ok: false; error: string } {
  if (raw === undefined || raw === null) return { ok: true }
  if (typeof raw !== 'string') {
    return { ok: false, error: 'workspace 必须是 inherit、share 或 branch' }
  }
  const trimmed = raw.trim().toLowerCase()
  if (!trimmed) return { ok: true }
  if (trimmed === 'inherit' || trimmed === 'share' || trimmed === 'branch') {
    return { ok: true, workspace: trimmed }
  }
  return { ok: false, error: `workspace "${trimmed}" 非法，仅支持 inherit、share 或 branch` }
}

export function inferModelFamilyFromId(model?: string): string | undefined {
  if (typeof model !== 'string') return undefined
  const lower = model.trim().toLowerCase()
  if (!lower) return undefined
  if (/(?:anthropic|claude|opus|sonnet|haiku)/.test(lower)) return 'anthropic'
  if (
    /(?:openai|codex)/.test(lower) ||
    /(?:^|[-/:_.])gpt(?:[-/:_.]|\d|$)/.test(lower) ||
    /(?:^|[-/:_.])o[134](?:[-/:_.]|$)/.test(lower)
  ) {
    return 'openai'
  }
  if (/(?:google|gemini)/.test(lower)) return 'google'
  if (/deepseek/.test(lower)) return 'deepseek'
  if (/minimax/.test(lower)) return 'minimax'
  if (/(?:kimi|moonshot)/.test(lower) || /(?:^|[-/:_.])k[23](?:\.\d+)?(?:[-/:_.]|$)/.test(lower)) {
    return 'kimi'
  }
  if (/antigravity/.test(lower)) return 'google'
  return undefined
}

function evictOldestKey<T>(map: Map<string, T>, getTs: (v: T) => number): void {
  let oldestKey: string | undefined
  let oldestTs = Number.POSITIVE_INFINITY
  for (const [k, v] of map) {
    const ts = getTs(v)
    if (ts < oldestTs) {
      oldestTs = ts
      oldestKey = k
    }
  }
  if (oldestKey !== undefined) map.delete(oldestKey)
}

// ── Named resume bindings (per parentSessionKey, TTL + cap) ─────────────────

interface ParentNamedBindingBucket {
  bindings: Map<string, DelegateNamedBinding>
  touchedAt: number
}

const namedBindingsByParent = new Map<string, ParentNamedBindingBucket>()

function pruneNamedBindings(now: number): void {
  for (const [parentKey, bucket] of namedBindingsByParent) {
    for (const [memberName, binding] of bucket.bindings) {
      if (now - binding.updatedAt > TTL_MS) bucket.bindings.delete(memberName)
    }
    if (bucket.bindings.size === 0 || now - bucket.touchedAt > TTL_MS) {
      namedBindingsByParent.delete(parentKey)
    }
  }
}

export function lookupNamedDelegateBinding(
  parentSessionKey: string | undefined,
  memberName: string | undefined,
): DelegateNamedBinding | null {
  if (!parentSessionKey || !memberName) return null
  const normalized = memberName.trim().toLowerCase()
  if (!normalized) return null
  const now = Date.now()
  pruneNamedBindings(now)
  const found = namedBindingsByParent.get(parentSessionKey)?.bindings.get(normalized)
  if (!found || now - found.updatedAt > TTL_MS) return null
  return { ...found }
}

export function recordNamedDelegateBinding(
  parentSessionKey: string,
  binding: Omit<DelegateNamedBinding, 'updatedAt'>,
): void {
  if (!parentSessionKey) return
  const normalized = binding.memberName.trim().toLowerCase()
  if (!normalized || RESERVED_MEMBER_NAMES.has(normalized)) return
  const now = Date.now()
  pruneNamedBindings(now)
  let bucket = namedBindingsByParent.get(parentSessionKey)
  if (!bucket) {
    if (namedBindingsByParent.size >= MAX_PARENTS) evictOldestKey(namedBindingsByParent, (b) => b.touchedAt)
    bucket = { bindings: new Map(), touchedAt: now }
    namedBindingsByParent.set(parentSessionKey, bucket)
  }
  bucket.touchedAt = now
  if (!bucket.bindings.has(normalized) && bucket.bindings.size >= MAX_BINDINGS_PER_PARENT) {
    evictOldestKey(bucket.bindings, (e) => e.updatedAt)
  }
  bucket.bindings.set(normalized, { ...binding, memberName: normalized, updatedAt: now })
}

export function clearNamedDelegateBindingsForParent(parentSessionKey: string | undefined): void {
  if (parentSessionKey) namedBindingsByParent.delete(parentSessionKey)
}

// ── SwarmBoard projection store (per parentSessionKey) ──────────────────────

type TokenField = 'inputTokens' | 'outputTokens' | 'cacheReadTokens' | 'thinkingTokens'
const TOKEN_FIELDS: readonly TokenField[] = [
  'inputTokens',
  'outputTokens',
  'cacheReadTokens',
  'thinkingTokens',
]

interface ProjectedMemberInternal {
  runId: string
  jobId?: string
  queued: boolean
  name: string
  role: SwarmMemberRole
  status: 'working' | 'waiting' | 'stopped' | 'killed'
  agentId: string
  model?: string
  family?: string
  effort?: string
  workspace?: DelegateWorkspaceMode
  workspacePath?: string
  workspaceBranch?: string
  stepCount: number
  toolCalls: number
  activity?: string
  waitingOnBoard?: boolean
  failed?: boolean
  lastError?: string
  unreadCount: number
  lastPostSeq?: number
  lastActiveAt: number
  startedAt: number
  elapsedMs: number
  tokens: Record<TokenField, number>
  baseTokens: Record<TokenField, number>
  runTokens: Record<TokenField, number>
  costUsd?: number
  baseCostUsd: number
  lastNotifiedAt: number
}

interface ParentProjectionState {
  members: Map<string, ProjectedMemberInternal>
  runIdToMember: Map<string, string>
  posts: SwarmBoardPost[]
  totalPosts: number
  revision: number
  startedAt: number
  updatedAt: number
}

const activeSwarmParents = new Map<string, number>()
const projectionByParent = new Map<string, ParentProjectionState>()
const listenersByParent = new Map<string, Set<() => void>>()

function zeroTokens(): Record<TokenField, number> {
  return { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, thinkingTokens: 0 }
}

function applyRunToken(member: ProjectedMemberInternal, field: TokenField, raw: number | undefined | null): boolean {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0) return false
  const nextRun = Math.max(member.runTokens[field], Math.floor(raw))
  if (nextRun === member.runTokens[field]) return false
  member.runTokens[field] = nextRun
  member.tokens[field] = member.baseTokens[field] + nextRun
  return true
}

function pruneProjections(now: number): void {
  for (const [k, ts] of activeSwarmParents) {
    if (now - ts > TTL_MS) activeSwarmParents.delete(k)
  }
  for (const [k, s] of projectionByParent) {
    if (now - s.updatedAt > TTL_MS) projectionByParent.delete(k)
  }
}

function notifyProjectionListeners(parentSessionKey: string): void {
  const listeners = listenersByParent.get(parentSessionKey)
  if (!listeners || listeners.size === 0) return
  for (const listener of [...listeners]) {
    try {
      listener()
    } catch {
      // Never let a projection subscriber break delegate execution.
    }
  }
}

function inferProjectedRole(memberName: string, targetAgentId: string): SwarmMemberRole {
  return VERIFIER_ROLE_RE.test(memberName) || VERIFIER_ROLE_RE.test(targetAgentId)
    ? 'verifier'
    : 'worker'
}

function sanitizeAnonymousMemberName(
  targetAgentId: string,
  existingMembers: ReadonlyMap<string, ProjectedMemberInternal>,
): string {
  const cleaned = targetAgentId
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^[^a-z0-9]+/, '')
    .replace(/-+/g, '-')
    .slice(0, 24)
  const base =
    cleaned && !RESERVED_MEMBER_NAMES.has(cleaned) && SWARM_DELEGATE_MEMBER_NAME_RE.test(cleaned)
      ? cleaned
      : 'worker'
  if (!existingMembers.has(base)) return base
  for (let i = 2; i < 1000; i += 1) {
    const candidate = `${base.slice(0, 26)}-${i}`
    if (!existingMembers.has(candidate)) return candidate
  }
  return `${base.slice(0, 22)}-${Date.now().toString(36).slice(-6)}`
}

function getOrCreateProjectionState(parentSessionKey: string, now: number): ParentProjectionState {
  pruneProjections(now)
  let state = projectionByParent.get(parentSessionKey)
  if (state) return state
  if (projectionByParent.size >= MAX_PARENTS) evictOldestKey(projectionByParent, (s) => s.updatedAt)
  state = {
    members: new Map(),
    runIdToMember: new Map(),
    posts: [],
    totalPosts: 0,
    revision: 0,
    startedAt: now,
    updatedAt: now,
  }
  projectionByParent.set(parentSessionKey, state)
  return state
}

function appendProjectedPost(
  state: ParentProjectionState,
  post: Omit<SwarmBoardPost, 'seq'>,
): SwarmBoardPost {
  state.totalPosts += 1
  const entry: SwarmBoardPost = { ...post, seq: state.totalPosts }
  state.posts.push(entry)
  if (state.posts.length > SWARM_MAX_POSTS) state.posts.splice(0, state.posts.length - SWARM_MAX_POSTS)
  return entry
}

function toMemberSnapshot(
  m: ProjectedMemberInternal,
  overrideLastPostSeq?: number | null,
): SwarmMemberSnapshot {
  const lastPostSeq =
    overrideLastPostSeq === null ? undefined : (overrideLastPostSeq ?? m.lastPostSeq)
  return {
    name: m.name,
    role: m.role,
    status: m.status,
    agentId: m.agentId,
    delegateRunId: m.runId,
    ...(m.jobId ? { delegateJobId: m.jobId } : {}),
    delegateState: m.queued ? 'queued' : m.failed ? 'failed' : m.status === 'working' ? 'running' : 'completed',
    ...(m.model ? { model: m.model } : {}),
    ...(m.family ? { family: m.family } : {}),
    ...(m.effort ? { effort: m.effort } : {}),
    ...(m.workspace ? { workspace: m.workspace } : {}),
    ...(m.workspacePath ? { workspacePath: m.workspacePath } : {}),
    ...(m.workspaceBranch ? { workspaceBranch: m.workspaceBranch } : {}),
    channels: ['main'],
    stepCount: m.stepCount,
    unreadCount: m.unreadCount,
    ...(m.toolCalls > 0 ? { toolCalls: m.toolCalls } : {}),
    ...(m.activity ? { activity: m.activity } : {}),
    ...(m.waitingOnBoard ? { waitingOnBoard: true } : {}),
    ...(m.failed ? { failed: true } : {}),
    ...(m.lastError ? { lastError: m.lastError } : {}),
    ...(lastPostSeq !== undefined ? { lastPostSeq } : {}),
    lastActiveAt: m.lastActiveAt,
    ...(m.elapsedMs > 0 ? { elapsedMs: m.elapsedMs } : {}),
    ...(m.tokens.inputTokens > 0 ? { inputTokens: m.tokens.inputTokens } : {}),
    ...(m.tokens.outputTokens > 0 ? { outputTokens: m.tokens.outputTokens } : {}),
    ...(m.tokens.cacheReadTokens > 0 ? { cacheReadTokens: m.tokens.cacheReadTokens } : {}),
    ...(m.tokens.thinkingTokens > 0 ? { thinkingTokens: m.tokens.thinkingTokens } : {}),
    ...(m.costUsd !== undefined ? { costUsd: m.costUsd } : {}),
  }
}

export function markParentSessionSwarmActive(parentSessionKey: string, active: boolean): void {
  if (!parentSessionKey) return
  if (active) activeSwarmParents.set(parentSessionKey, Date.now())
  else activeSwarmParents.delete(parentSessionKey)
}

export function isParentSessionSwarmActive(parentSessionKey: string | undefined): boolean {
  if (!parentSessionKey) return false
  const ts = activeSwarmParents.get(parentSessionKey)
  if (ts === undefined) return false
  if (Date.now() - ts > TTL_MS) {
    activeSwarmParents.delete(parentSessionKey)
    return false
  }
  return true
}

export function startProjectedDelegateMember(input: {
  parentSessionKey: string
  runId: string
  jobId?: string
  queued?: boolean
  memberName?: string
  targetAgentId: string
  model?: string
  effort?: string
  goal: string
  workspaceMode?: DelegateWorkspaceMode
  workspacePath?: string
  workspaceBranch?: string
  now?: number
}): { memberName: string } | null {
  if (!input.parentSessionKey) return null
  const normalizedName =
    typeof input.memberName === 'string' ? input.memberName.trim().toLowerCase() : ''
  if (!normalizedName && !isParentSessionSwarmActive(input.parentSessionKey)) return null

  const now = input.now ?? Date.now()
  const state = getOrCreateProjectionState(input.parentSessionKey, now)
  const reserved = state.runIdToMember.get(input.runId)
  if (reserved && input.queued) return { memberName: reserved }
  const sameName = state.members.get(normalizedName)
  const busy = sameName && state.runIdToMember.has(sameName.runId)
  const memberName = reserved || (normalizedName && !busy
    ? normalizedName
    : sanitizeAnonymousMemberName(normalizedName || input.targetAgentId, state.members))
  const existing = state.members.get(memberName)
  const family = inferModelFamilyFromId(input.model) ?? existing?.family
  const goalSummary = clampText(input.goal.trim().replace(/\s+/g, ' '), 240)
  const prevTokens = existing ? { ...existing.tokens } : zeroTokens()

  const member: ProjectedMemberInternal = {
    runId: input.runId,
    jobId: input.jobId,
    queued: input.queued === true,
    name: memberName,
    role: inferProjectedRole(memberName, input.targetAgentId),
    status: input.queued ? 'waiting' : 'working',
    agentId: input.targetAgentId,
    model: input.model ?? existing?.model,
    family,
    effort: input.effort ?? existing?.effort,
    workspace: input.workspaceMode ?? existing?.workspace,
    workspacePath: input.workspacePath ?? existing?.workspacePath,
    workspaceBranch: input.workspaceBranch ?? existing?.workspaceBranch,
    stepCount: existing?.stepCount ?? 0,
    toolCalls: existing?.toolCalls ?? 0,
    activity: input.queued ? clampText('排队中 · ' + goalSummary, 80) : goalSummary ? clampText(goalSummary, 80) : '执行中',
    waitingOnBoard: false,
    failed: false,
    lastError: undefined,
    unreadCount: existing?.unreadCount ?? 0,
    lastPostSeq: existing?.lastPostSeq,
    lastActiveAt: now,
    startedAt: existing?.startedAt ?? now,
    elapsedMs: existing?.elapsedMs ?? 0,
    tokens: { ...prevTokens },
    baseTokens: { ...prevTokens },
    runTokens: zeroTokens(),
    costUsd: existing?.costUsd,
    baseCostUsd: existing?.costUsd ?? 0,
    lastNotifiedAt: now,
  }

  state.members.set(memberName, member)
  state.runIdToMember.set(input.runId, memberName)
  if (!reserved) appendProjectedPost(state, {
    agent: 'coordinator',
    kind: 'brief',
    channel: 'main',
    time: new Date(now).toISOString(),
    text: `@${memberName} ${goalSummary || input.targetAgentId}`,
    mentions: [memberName],
  })
  state.revision += 1
  state.updatedAt = now
  notifyProjectionListeners(input.parentSessionKey)
  return { memberName }
}

export function updateProjectedDelegateActivity(input: {
  parentSessionKey: string
  runId: string
  activity?: string
  stepIncrement?: number
  toolCallIncrement?: number
  inputTokens?: number
  outputTokens?: number
  cacheReadTokens?: number
  thinkingTokens?: number
  model?: string
  now?: number
}): void {
  const state = projectionByParent.get(input.parentSessionKey)
  const memberName = state?.runIdToMember.get(input.runId)
  const member = memberName ? state?.members.get(memberName) : undefined
  if (!state || !member) return

  const now = input.now ?? Date.now()
  let changed = false
  let urgentChange = false

  if (typeof input.activity === 'string' && input.activity.trim()) {
    const nextActivity = clampText(input.activity.trim(), 100)
    if (nextActivity !== member.activity) {
      member.activity = nextActivity
      changed = true
      urgentChange = true
    }
  }
  if (typeof input.stepIncrement === 'number' && input.stepIncrement > 0) {
    member.stepCount += Math.floor(input.stepIncrement)
    changed = true
    urgentChange = true
  }
  if (typeof input.toolCallIncrement === 'number' && input.toolCallIncrement > 0) {
    member.toolCalls += Math.floor(input.toolCallIncrement)
    changed = true
    urgentChange = true
  }
  for (const field of TOKEN_FIELDS) {
    if (applyRunToken(member, field, input[field])) changed = true
  }
  if (typeof input.model === 'string' && input.model.trim() && input.model !== member.model) {
    member.model = input.model.trim()
    member.family = inferModelFamilyFromId(member.model) ?? member.family
    changed = true
    urgentChange = true
  }
  if (!changed) return

  member.lastActiveAt = now
  member.elapsedMs = Math.max(0, now - member.startedAt)
  state.revision += 1
  state.updatedAt = now
  if (urgentChange || now - member.lastNotifiedAt >= ACTIVITY_NOTIFY_THROTTLE_MS) {
    member.lastNotifiedAt = now
    notifyProjectionListeners(input.parentSessionKey)
  }
}

function formatWorkspaceHint(workspacePath?: string, workspaceBranch?: string): string {
  if (workspaceBranch && workspacePath) return ` [branch: ${workspaceBranch} | worktree: ${workspacePath}]`
  if (workspaceBranch) return ` [branch: ${workspaceBranch}]`
  if (workspacePath) return ` [worktree: ${workspacePath}]`
  return ''
}

export function finishProjectedDelegateMember(input: {
  parentSessionKey: string
  runId: string
  ok: boolean
  output?: string
  error?: string
  cancelled?: boolean
  actualModel?: string
  tokensIn?: number | null
  tokensOut?: number | null
  costUsd?: number | null
  workspacePath?: string
  workspaceBranch?: string
  now?: number
}): void {
  const state = projectionByParent.get(input.parentSessionKey)
  const memberName = state?.runIdToMember.get(input.runId)
  const member = memberName ? state?.members.get(memberName) : undefined
  if (!state || !memberName || !member) return

  const now = input.now ?? Date.now()
  state.runIdToMember.delete(input.runId)
  member.queued = false
  if (input.actualModel) {
    member.model = input.actualModel
    member.family = inferModelFamilyFromId(input.actualModel) ?? member.family
  }
  if (input.workspacePath) member.workspacePath = input.workspacePath
  if (input.workspaceBranch) member.workspaceBranch = input.workspaceBranch
  applyRunToken(member, 'inputTokens', input.tokensIn)
  applyRunToken(member, 'outputTokens', input.tokensOut)
  if (typeof input.costUsd === 'number' && Number.isFinite(input.costUsd) && input.costUsd >= 0) {
    member.costUsd = member.baseCostUsd + input.costUsd
  }
  member.lastActiveAt = now
  member.elapsedMs = Math.max(0, now - member.startedAt)
  member.lastNotifiedAt = now

  if (input.ok && !input.cancelled) {
    member.status = 'waiting'
    member.failed = false
    member.waitingOnBoard = true
    member.lastError = undefined
    member.activity = '已完成，待命'
    const summary = clampText((input.output ?? '').trim().replace(/\s+/g, ' ') || '任务已完成', 320)
    const hint = formatWorkspaceHint(
      member.workspace && member.workspace !== 'inherit' ? member.workspacePath : input.workspacePath,
      member.workspaceBranch ?? input.workspaceBranch,
    )
    const post = appendProjectedPost(state, {
      agent: memberName,
      kind: 'post',
      channel: 'main',
      time: new Date(now).toISOString(),
      text: `[done] @coordinator ${summary}${hint}`,
      mentions: ['coordinator'],
    })
    member.lastPostSeq = post.seq
  } else {
    member.status = 'stopped'
    member.failed = true
    member.waitingOnBoard = false
    const errDetail = clampText(
      (input.error ?? '').trim() || (input.cancelled ? '任务已取消' : '执行失败'),
      360,
    )
    member.lastError = clampText(errDetail, 160)
    member.activity = input.cancelled ? '已取消' : '执行失败'
    const post = appendProjectedPost(state, {
      agent: memberName,
      kind: 'post',
      channel: 'main',
      time: new Date(now).toISOString(),
      text: `[error] @coordinator ${errDetail}`,
      mentions: ['coordinator'],
    })
    member.lastPostSeq = post.seq
  }

  state.revision += 1
  state.updatedAt = now
  notifyProjectionListeners(input.parentSessionKey)
}

export function hasProjectedDelegatesForParent(parentSessionKey: string | undefined): boolean {
  if (!parentSessionKey) return false
  const state = projectionByParent.get(parentSessionKey)
  return Boolean(state && state.members.size > 0)
}

export function clearProjectedDelegatesForParent(parentSessionKey: string | undefined): void {
  if (!parentSessionKey) return
  projectionByParent.delete(parentSessionKey)
  activeSwarmParents.delete(parentSessionKey)
}

export function subscribeProjectedDelegatesForParent(
  parentSessionKey: string,
  listener: () => void,
): () => void {
  let set = listenersByParent.get(parentSessionKey)
  if (!set) {
    set = new Set()
    listenersByParent.set(parentSessionKey, set)
  }
  set.add(listener)
  return () => {
    const cur = listenersByParent.get(parentSessionKey)
    if (!cur) return
    cur.delete(listener)
    if (cur.size === 0) listenersByParent.delete(parentSessionKey)
  }
}

function computeSnapshotHeadSeq(
  snap: Pick<SwarmSnapshot, 'posts' | 'lastPostSeq' | 'totalPosts'>,
): number {
  const maxPostSeq = snap.posts.reduce((max, p) => (p.seq > max ? p.seq : max), 0)
  const raw = snap.lastPostSeq
  return typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= maxPostSeq && raw <= snap.totalPosts
    ? raw
    : maxPostSeq
}

// Native and delegate execution have independent limits. Bound history separately.
function projectedWindow(state: ParentProjectionState): ProjectedMemberInternal[] {
  const members = [...state.members.values()]
  if (members.length <= SWARM_MAX_MEMBERS) return members
  const active = members.filter((m) => state.runIdToMember.has(m.runId))
  const recent = members.filter((m) => !state.runIdToMember.has(m.runId))
    .sort((a, b) => b.lastActiveAt - a.lastActiveAt)
  return [...active, ...recent.slice(0, SWARM_MAX_MEMBERS)]
}

export function mergeProjectedDelegatesIntoSwarmSnapshot(
  parentSessionKey: string | undefined,
  baseSnapshot: SwarmSnapshot | null,
  opts?: {
    fallbackSwarmId?: string
    fallbackTitle?: string
    coordinatorModel?: string
    phase?: SwarmPhase
    now?: number
  },
): SwarmSnapshot | null {
  if (!parentSessionKey) return baseSnapshot
  const state = projectionByParent.get(parentSessionKey)
  if (!state || state.members.size === 0) return baseSnapshot

  const hasWorkingProjected = state.runIdToMember.size > 0
  const now = opts?.now ?? state.updatedAt

  if (baseSnapshot === null) {
    const swarmId =
      opts?.fallbackSwarmId ||
      `hybrid-${createHash('sha256').update(parentSessionKey).digest('hex').slice(0, 12)}`
    const title = opts?.fallbackTitle || '跨家族蜂群协作'
    const phase: SwarmPhase = hasWorkingProjected ? 'running' : (opts?.phase ?? 'running')
    const coordinatorFamily = inferModelFamilyFromId(opts?.coordinatorModel)
    const coordinator: SwarmMemberSnapshot = {
      name: 'coordinator',
      role: 'coordinator',
      status: hasWorkingProjected ? 'working' : 'waiting',
      ...(opts?.coordinatorModel ? { model: opts.coordinatorModel } : {}),
      ...(coordinatorFamily ? { family: coordinatorFamily } : {}),
      channels: ['main'],
      stepCount: state.posts.filter((p) => p.agent === 'coordinator').length,
      unreadCount: 0,
      lastActiveAt: state.updatedAt,
    }
    const members = [coordinator, ...projectedWindow(state).map((m) => toMemberSnapshot(m))]
    const posts = state.posts.map((p) => ({ ...p, mentions: [...p.mentions] }))
    const totalPosts = state.totalPosts
    const truncatedPosts = totalPosts > posts.length ? totalPosts - posts.length : undefined
    const channels: SwarmChannelSnapshot[] = [
      { name: 'main', memberCount: members.length, postCount: totalPosts },
    ]
    return {
      swarmId,
      title,
      phase,
      revision: state.revision,
      updatedAt: Math.max(now, state.updatedAt),
      startedAt: state.startedAt,
      members,
      channels,
      posts,
      totalPosts,
      ...(truncatedPosts ? { truncatedPosts } : {}),
      postsMode: 'full',
      lastPostSeq: totalPosts,
    }
  }

  const baseHeadSeq = computeSnapshotHeadSeq(baseSnapshot)
  const existingNames = new Set(baseSnapshot.members.map((m) => m.name.toLowerCase()))
  const addedProjectedMembers: SwarmMemberSnapshot[] = []
  const aliases = new Map<string, string>()
  for (const m of projectedWindow(state)) {
    let name = m.name
    for (let suffix = 1; existingNames.has(name.toLowerCase()); suffix += 1) {
      name = 'dlg-' + m.name.slice(0, 22) + '-' + suffix
    }
    if (name !== m.name) aliases.set(m.name, name)
    existingNames.add(name.toLowerCase())
    const idx = m.lastPostSeq !== undefined ? state.posts.findIndex((p) => p.seq === m.lastPostSeq) : -1
    addedProjectedMembers.push({ ...toMemberSnapshot(m, idx >= 0 ? baseHeadSeq + idx + 1 : null), name })
  }

  const mergedMembers = [...baseSnapshot.members.map((m) => ({ ...m })), ...addedProjectedMembers]
  const remappedPosts: SwarmBoardPost[] = state.posts.map((p, idx) => ({
    ...p,
    seq: baseHeadSeq + idx + 1,
    agent: aliases.get(p.agent) ?? p.agent,
    text: p.kind === 'brief' ? p.text.replace(/^@([a-z0-9_-]+)/, (_, n: string) => '@' + (aliases.get(n) ?? n)) : p.text,
    mentions: p.mentions.map((n) => aliases.get(n) ?? n),
  }))
  const combinedPosts = [
    ...baseSnapshot.posts.map((p) => ({ ...p, mentions: [...p.mentions] })),
    ...remappedPosts,
  ]
  const mergedPosts =
    combinedPosts.length > SWARM_MAX_POSTS
      ? combinedPosts.slice(combinedPosts.length - SWARM_MAX_POSTS)
      : combinedPosts
  const newLastPostSeq = remappedPosts.length > 0 ? baseHeadSeq + remappedPosts.length : baseHeadSeq
  const newTotalPosts = Math.max(
    baseSnapshot.totalPosts + state.totalPosts,
    newLastPostSeq,
    mergedPosts.length,
  )
  const truncatedPosts =
    newTotalPosts > mergedPosts.length ? newTotalPosts - mergedPosts.length : undefined

  const mergedChannels = baseSnapshot.channels.map((c) => ({ ...c }))
  const mainChIdx = mergedChannels.findIndex((c) => c.name === 'main')
  if (mainChIdx >= 0) {
    const ch = mergedChannels[mainChIdx]!
    mergedChannels[mainChIdx] = {
      ...ch,
      memberCount: ch.memberCount + addedProjectedMembers.length,
      postCount: ch.postCount + state.totalPosts,
    }
  } else {
    mergedChannels.push({
      name: 'main',
      memberCount: mergedMembers.length,
      postCount: state.totalPosts,
    })
  }

  const phase: SwarmPhase =
    hasWorkingProjected && baseSnapshot.phase === 'starting' ? 'running' : baseSnapshot.phase
  const { deltaBaseSeq: _droppedDeltaBase, truncatedPosts: _droppedTruncated, ...restBase } = baseSnapshot
  void _droppedDeltaBase
  void _droppedTruncated

  return {
    ...restBase,
    phase,
    revision: baseSnapshot.revision + state.revision,
    updatedAt: Math.max(baseSnapshot.updatedAt, state.updatedAt, now),
    members: mergedMembers,
    channels: mergedChannels,
    posts: mergedPosts,
    totalPosts: newTotalPosts,
    ...(truncatedPosts ? { truncatedPosts } : {}),
    postsMode: 'full',
    lastPostSeq: newLastPostSeq,
  }
}
