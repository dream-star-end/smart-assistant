// The shared snapshot view is deliberately independent of scheduling and
// delegate registration. The projection writer owns eviction and updates.
import { createHash } from 'node:crypto'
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

import type { DelegateWorkspaceMode } from '../execEnv/swarmProjection.js'

export type TokenField = 'inputTokens' | 'outputTokens' | 'cacheReadTokens' | 'thinkingTokens'

export interface ProjectedMemberInternal {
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

export interface ParentProjectionState {
  members: Map<string, ProjectedMemberInternal>
  runIdToMember: Map<string, string>
  posts: SwarmBoardPost[]
  totalPosts: number
  revision: number
  startedAt: number
  updatedAt: number
}

export const projectionByParent = new Map<string, ParentProjectionState>()
export const listenersByParent = new Map<string, Set<() => void>>()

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

function projectedUsage(m: ProjectedMemberInternal) {
  return {
    ...(m.elapsedMs > 0 ? { elapsedMs: m.elapsedMs } : {}),
    ...(m.tokens.inputTokens > 0 ? { inputTokens: m.tokens.inputTokens } : {}),
    ...(m.tokens.outputTokens > 0 ? { outputTokens: m.tokens.outputTokens } : {}),
    ...(m.tokens.cacheReadTokens > 0 ? { cacheReadTokens: m.tokens.cacheReadTokens } : {}),
    ...(m.tokens.thinkingTokens > 0 ? { thinkingTokens: m.tokens.thinkingTokens } : {}),
    ...(m.costUsd !== undefined ? { costUsd: m.costUsd } : {}),
  }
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
    ...projectedUsage(m),
  }
}

export function hasProjectedDelegatesForParent(parentSessionKey: string | undefined): boolean {
  if (!parentSessionKey) return false
  const state = projectionByParent.get(parentSessionKey)
  return Boolean(state && state.members.size > 0)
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

interface HybridBoardOptions {
  fallbackSwarmId?: string
  fallbackTitle?: string
  coordinatorModel?: string
  phase?: SwarmPhase
  now?: number
}

function standaloneBoard(
  parentSessionKey: string,
  state: ParentProjectionState,
  hasWorkingProjected: boolean,
  now: number,
  opts?: HybridBoardOptions,
): SwarmSnapshot {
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

export function mergeProjectedDelegatesIntoSwarmSnapshot(
  parentSessionKey: string | undefined,
  baseSnapshot: SwarmSnapshot | null,
  opts?: HybridBoardOptions,
): SwarmSnapshot | null {
  if (!parentSessionKey) return baseSnapshot
  const state = projectionByParent.get(parentSessionKey)
  if (!state || state.members.size === 0) return baseSnapshot

  const hasWorkingProjected = state.runIdToMember.size > 0
  const now = opts?.now ?? state.updatedAt

  if (baseSnapshot === null) {
    return standaloneBoard(parentSessionKey, state, hasWorkingProjected, now, opts)

  }

  const baseHeadSeq = computeSnapshotHeadSeq(baseSnapshot)
  const existingNames = new Set(baseSnapshot.members.map((m) => m.name.toLowerCase()))
  const addedProjectedMembers: SwarmMemberSnapshot[] = []
  const aliases = new Map<string, string>()
  for (const m of projectedWindow(state)) {
    let name = m.name
    for (let suffix = 1; existingNames.has(name.toLowerCase()); suffix += 1) {
      name = `dlg-${m.name.slice(0, 22)}-${suffix}`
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
    text: p.kind === 'brief' ? p.text.replace(/^@([a-z0-9_-]+)/, (_, n: string) => `@${aliases.get(n) ?? n}`) : p.text,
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
