/** Antigravity native swarm mode — core zero-dependency types, constants, and post/control normalization. */
import {
  type RoundtablePostTag,
  type RoundtableSnapshotMeta,
  isRoundtablePostTag,
} from './roundtableTypes.js'

export const SWARM_BOARD_TOOL_NAME = 'SwarmBoard'
export const SWARM_MAX_MEMBERS = 32
export const SWARM_MAX_CHANNELS = 24
export const SWARM_MAX_POSTS = 120
export const SWARM_MAX_POST_CHARS = 4000

export type SwarmBoardMode = 'swarm' | 'roundtable'
export type SwarmMemberRole = 'coordinator' | 'worker' | 'verifier' | 'monitor' | 'narrator'
export type SwarmMemberStatus = 'working' | 'waiting' | 'stopped' | 'killed'
export type SwarmPhase = 'starting' | 'running' | 'completed' | 'interrupted' | 'error'

export interface SwarmMemberSnapshot {
  name: string
  role: SwarmMemberRole
  status: SwarmMemberStatus
  displayName?: string
  agentId?: string
  /** Exact identities for reconciling projected delegates with the background HUD. */
  delegateRunId?: string
  delegateJobId?: string
  delegateState?: 'queued' | 'running' | 'completed' | 'failed'
  family?: string
  stance?: string
  effort?: string
  selectionReason?: string
  costUsd?: number
  model?: string
  channels?: string[]
  workspace?: string
  workspaceBranch?: string
  workspacePath?: string
  wakeMode?: string
  stepCount: number
  activity?: string
  /** Structured parked-waiting state (preferred over matching localized `activity` text). */
  waitingOnBoard?: boolean
  failed?: boolean
  lastError?: string
  unreadCount: number
  lastPostSeq?: number
  lastActiveAt?: number
  elapsedMs?: number
  inputTokens?: number
  outputTokens?: number
  cacheReadTokens?: number
  thinkingTokens?: number
  toolCalls?: number
  telemetryPartial?: boolean
  livenessEvidencePartial?: boolean
}

export interface SwarmChannelSnapshot {
  name: string
  topic?: string
  archived?: boolean
  memberCount: number
  postCount: number
}

export type SwarmPostKind = 'brief' | 'post' | 'control' | (string & {})
export type SwarmControlAction = 'kill' | 'steer' | (string & {})
export type SwarmControlStatus = 'requested' | 'pending' | 'confirmed' | (string & {})

export interface SwarmPostControl {
  action: SwarmControlAction
  status?: SwarmControlStatus
  target?: string
  targets?: string[]
  killed?: string[]
  unconfirmed?: string[]
  reason?: string
}

export interface SwarmBoardPost {
  seq: number
  agent: string
  text: string
  time?: string
  channel?: string
  kind?: SwarmPostKind
  control?: SwarmPostControl
  mentions: string[]
  round?: number
  cycle?: number
  tag?: RoundtablePostTag
  blindHidden?: boolean
}

export type SwarmPostsMode = 'full' | 'delta'

export interface SwarmSnapshot {
  swarmId: string
  title: string
  phase: SwarmPhase
  revision: number
  updatedAt: number
  startedAt?: number
  boardMode?: SwarmBoardMode
  roundtable?: RoundtableSnapshotMeta
  members: SwarmMemberSnapshot[]
  channels: SwarmChannelSnapshot[]
  posts: SwarmBoardPost[]
  totalPosts: number
  truncatedPosts?: number
  postsMode?: SwarmPostsMode
  deltaBaseSeq?: number
  lastPostSeq?: number
  preservedDirtyWorktrees?: string[]
  preservedDirtyWorktreesOmitted?: number
}

export function isValidSnapshotLastPostSeq(
  lastPostSeq: unknown,
  totalPosts: number,
  posts: readonly Pick<SwarmBoardPost, 'seq'>[],
): boolean {
  if (lastPostSeq === undefined) return true
  if (typeof lastPostSeq !== 'number' || !Number.isSafeInteger(lastPostSeq) || lastPostSeq < 0) return false
  if (!(lastPostSeq <= totalPosts)) return false
  const maxPostSeq = posts.reduce((max, p) => (p.seq > max ? p.seq : max), 0)
  return lastPostSeq >= maxPostSeq
}

export function resolveSnapshotLastPostSeq(
  snap: Pick<SwarmSnapshot, 'posts' | 'lastPostSeq' | 'totalPosts'>,
): number {
  const maxPostSeq = snap.posts.reduce((max, p) => (p.seq > max ? p.seq : max), 0)
  const raw = snap.lastPostSeq
  const valid =
    typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= maxPostSeq && raw <= snap.totalPosts
  return valid ? raw : maxPostSeq
}

function normalizeUniqueTrimmedStrings(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of raw) {
    if (typeof item !== 'string') continue
    const trimmed = item.trim()
    if (!trimmed || seen.has(trimmed)) continue
    seen.add(trimmed)
    out.push(trimmed)
  }
  return out
}

export function normalizePreservedDirtyWorktrees(raw: readonly string[] | undefined): string[] | undefined {
  return normalizeUniqueTrimmedStrings(raw)
}

function normalizeControlTargets(raw: unknown): string[] | undefined {
  const out = normalizeUniqueTrimmedStrings(raw)
  return out && out.length > 0 ? out : undefined
}

function nonEmptyControlStr(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const t = raw.trim()
  return t.length > 0 ? t : undefined
}

function fallbackControlTargets(
  killed: readonly string[] | undefined,
  unconfirmed: readonly string[] | undefined,
): string[] | undefined {
  return killed || unconfirmed ? normalizeControlTargets([...(killed ?? []), ...(unconfirmed ?? [])]) : undefined
}

export function normalizeSwarmPostControl(raw: unknown): SwarmPostControl | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const rec = raw as Record<string, unknown>
  const rawAction = nonEmptyControlStr(rec.action) ?? nonEmptyControlStr(rec.kind)
  const action = rawAction?.toLowerCase() === 'terminate' ? 'kill' : rawAction
  if (!action) return undefined
  const status = nonEmptyControlStr(rec.status) ?? nonEmptyControlStr(rec.state)
  const target = nonEmptyControlStr(rec.target)
  const killed = normalizeControlTargets(rec.killed)
  const unconfirmed = normalizeControlTargets(rec.unconfirmed)
  const targets = normalizeControlTargets(rec.targets) ?? fallbackControlTargets(killed, unconfirmed)
  const reason = nonEmptyControlStr(rec.reason)
  return {
    action,
    ...(status ? { status } : {}),
    ...(target ? { target } : {}),
    ...(targets ? { targets } : {}),
    ...(killed ? { killed } : {}),
    ...(unconfirmed ? { unconfirmed } : {}),
    ...(reason ? { reason } : {}),
  }
}

export function normalizeSwarmBoardPost(post: SwarmBoardPost): SwarmBoardPost {
  const cleanKind = typeof post.kind === 'string' && post.kind.trim().length > 0 ? post.kind.trim() : undefined
  const cleanControl = normalizeSwarmPostControl(post.control)
  const cleanRound = typeof post.round === 'number' && Number.isFinite(post.round) ? post.round : undefined
  const cleanCycle = typeof post.cycle === 'number' && Number.isFinite(post.cycle) ? post.cycle : undefined
  const cleanTag = isRoundtablePostTag(post.tag) ? post.tag : undefined
  const cleanBlindHidden = typeof post.blindHidden === 'boolean' ? post.blindHidden : undefined
  const { kind: _k, control: _c, round: _r, cycle: _cy, tag: _t, blindHidden: _bh, ...rest } = post
  void _k
  void _c
  void _r
  void _cy
  void _t
  void _bh
  return {
    ...rest,
    ...(cleanKind ? { kind: cleanKind } : {}),
    ...(cleanControl ? { control: cleanControl } : {}),
    ...(cleanRound !== undefined ? { round: cleanRound } : {}),
    ...(cleanCycle !== undefined ? { cycle: cleanCycle } : {}),
    ...(cleanTag !== undefined ? { tag: cleanTag } : {}),
    ...(cleanBlindHidden !== undefined ? { blindHidden: cleanBlindHidden } : {}),
  }
}

export function isSwarmBriefPost(post: Pick<SwarmBoardPost, 'kind'>): boolean {
  return post.kind === 'brief'
}
