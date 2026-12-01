/** Antigravity native swarm mode — pure zero-dependency types & helpers (OCV5-809). */
import {
  SWARM_BOARD_TOOL_NAME, SWARM_MAX_CHANNELS, SWARM_MAX_MEMBERS, SWARM_MAX_POSTS, SWARM_MAX_POST_CHARS,
  type SwarmBoardPost, type SwarmChannelSnapshot, type SwarmControlAction, type SwarmControlStatus,
  type SwarmMemberRole, type SwarmMemberSnapshot, type SwarmMemberStatus, type SwarmPhase,
  type SwarmPostControl, type SwarmPostKind, type SwarmPostsMode, type SwarmSnapshot,
  isSwarmBriefPost, isValidSnapshotLastPostSeq, normalizePreservedDirtyWorktrees,
  normalizeSwarmBoardPost, normalizeSwarmPostControl, resolveSnapshotLastPostSeq,
} from './swarmCore.js'
import {
  SWARM_COMPACT_BRIEF_MAX_CHARS, type SwarmMentionSpan, clampSwarmMarkdownText, clampSwarmText,
  clampTextClosingCodeFence, collectSwarmCodeRanges, extractSwarmMentions, scanSwarmMentionSpans,
  summarizeSwarmBriefText, swarmUtf8Bytes,
} from './swarmText.js'

export {
  SWARM_BOARD_TOOL_NAME, SWARM_COMPACT_BRIEF_MAX_CHARS, SWARM_MAX_CHANNELS, SWARM_MAX_MEMBERS,
  SWARM_MAX_POSTS, SWARM_MAX_POST_CHARS, type SwarmBoardPost, type SwarmChannelSnapshot,
  type SwarmControlAction, type SwarmControlStatus, type SwarmMemberRole, type SwarmMemberSnapshot,
  type SwarmMemberStatus, type SwarmMentionSpan, type SwarmPhase, type SwarmPostControl,
  type SwarmPostKind, type SwarmPostsMode, type SwarmSnapshot, clampSwarmMarkdownText,
  clampTextClosingCodeFence, collectSwarmCodeRanges, extractSwarmMentions, isSwarmBriefPost,
  normalizeSwarmBoardPost, normalizeSwarmPostControl, scanSwarmMentionSpans, summarizeSwarmBriefText,
}

function isOptionalStringArray(value: unknown): boolean {
  return value === undefined || (Array.isArray(value) && value.every((p) => typeof p === 'string'))
}

function isValidOptionalPostControl(value: unknown): boolean {
  if (value === undefined) return true
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const rec = value as Record<string, unknown>
  return typeof rec.action === 'string' || typeof rec.kind === 'string'
}

function isValidBoardPost(p: unknown): boolean {
  if (!p || typeof p !== 'object' || Array.isArray(p)) return false
  const r = p as Record<string, unknown>
  return typeof r.seq === 'number' && Number.isFinite(r.seq) && typeof r.agent === 'string' &&
    typeof r.text === 'string' && Array.isArray(r.mentions) && isValidOptionalPostControl(r.control)
}

const SWARM_PHASES: ReadonlySet<unknown> = new Set<SwarmPhase>([
  'starting', 'running', 'completed', 'interrupted', 'error',
])

export function isSwarmSnapshot(value: unknown): value is SwarmSnapshot {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const obj = value as Record<string, unknown>
  return (
    typeof obj.swarmId === 'string' && obj.swarmId.length > 0 && typeof obj.title === 'string' &&
    SWARM_PHASES.has(obj.phase) && typeof obj.revision === 'number' && Number.isFinite(obj.revision) &&
    typeof obj.updatedAt === 'number' && Array.isArray(obj.members) && Array.isArray(obj.channels) &&
    Array.isArray(obj.posts) && obj.posts.every(isValidBoardPost) &&
    typeof obj.totalPosts === 'number' &&
    isValidSnapshotLastPostSeq(obj.lastPostSeq, obj.totalPosts, obj.posts as SwarmBoardPost[]) &&
    isOptionalStringArray(obj.preservedDirtyWorktrees)
  )
}

/** Parse leading `/swarm` or `/swarm-playbook` slash command. Returns stripped task text when matched, else null. */
export function parseSwarmSlashCommand(rawText: string): { matched: true; task: string } | null {
  const trimmed = rawText.trim()
  const match = /^\/swarm(?:-playbook)?(?:\s+([\s\S]*))?$/i.exec(trimmed)
  if (!match) return null
  return { matched: true, task: (match[1] ?? '').trim() }
}

export type SwarmSnapshotMergeResult =
  | { ok: true; snapshot: SwarmSnapshot }
  | { ok: false; reason: 'stale' | 'missing_base' }

/** Strict merger for `SwarmSnapshot` (`'full'` or `'delta'`) validating `deltaBaseSeq` continuity (OCV5-819 B7). */
function mergeDeltaPostsMap(
  sameSwarm: boolean,
  prevPosts: readonly SwarmBoardPost[],
  incomingPosts: readonly SwarmBoardPost[],
): SwarmBoardPost[] {
  const bySeq = new Map<number, SwarmBoardPost>()
  if (sameSwarm) {
    for (const p of prevPosts) bySeq.set(p.seq, normalizeSwarmBoardPost(p))
  }
  for (const p of incomingPosts) {
    const prevPost = bySeq.get(p.seq)
    const norm = normalizeSwarmBoardPost(p)
    const inheritedControl =
      norm.control === undefined && prevPost?.control !== undefined
        ? normalizeSwarmPostControl(prevPost.control)
        : norm.control
    bySeq.set(p.seq, {
      ...norm,
      ...(norm.kind === undefined && prevPost?.kind !== undefined ? { kind: prevPost.kind } : {}),
      ...(inheritedControl ? { control: inheritedControl } : {}),
    })
  }
  const sorted = [...bySeq.values()].sort((a, b) => a.seq - b.seq)
  return sorted.length > SWARM_MAX_POSTS ? sorted.slice(sorted.length - SWARM_MAX_POSTS) : sorted
}

function dirtyWorktreeFields(
  rawPaths: readonly string[] | undefined,
  rawOmitted: number | undefined,
): { preservedDirtyWorktrees?: string[]; preservedDirtyWorktreesOmitted?: number } {
  const paths = normalizePreservedDirtyWorktrees(rawPaths)
  const omitted = typeof rawOmitted === 'number' && rawOmitted > 0 ? Math.floor(rawOmitted) : undefined
  return {
    ...(paths && paths.length > 0 ? { preservedDirtyWorktrees: paths } : {}),
    ...(omitted ? { preservedDirtyWorktreesOmitted: omitted } : {}),
  }
}

function resolveMergedDirtyState(
  sameSwarm: boolean, prev: SwarmSnapshot | null, incoming: SwarmSnapshot,
): { preservedDirtyWorktrees?: string[]; preservedDirtyWorktreesOmitted?: number } {
  if (incoming.preservedDirtyWorktrees !== undefined || incoming.preservedDirtyWorktreesOmitted !== undefined) {
    return dirtyWorktreeFields(incoming.preservedDirtyWorktrees, incoming.preservedDirtyWorktreesOmitted)
  }
  if (incoming.postsMode === 'delta' && sameSwarm && prev) {
    return dirtyWorktreeFields(prev.preservedDirtyWorktrees, prev.preservedDirtyWorktreesOmitted)
  }
  return {}
}

function trailingLastPostSeqField(
  sourceLastSeq: number,
  posts: readonly SwarmBoardPost[],
  totalPosts: number,
): { lastPostSeq?: number } {
  const retainedMax = posts.length > 0 ? posts[posts.length - 1]!.seq : 0
  return sourceLastSeq > retainedMax && sourceLastSeq <= totalPosts ? { lastPostSeq: sourceLastSeq } : {}
}

function resolveMergedOptionalFields(
  sameSwarm: boolean,
  prev: SwarmSnapshot | null,
  incoming: SwarmSnapshot,
  truncatedPosts: number | undefined,
  lastPostSeq: number | undefined,
): Partial<SwarmSnapshot> {
  const startedAt = incoming.startedAt ?? (sameSwarm ? prev?.startedAt : undefined)
  return {
    ...(startedAt !== undefined ? { startedAt } : {}),
    ...(truncatedPosts ? { truncatedPosts } : {}),
    ...(lastPostSeq !== undefined ? { lastPostSeq } : {}),
    ...resolveMergedDirtyState(sameSwarm, prev, incoming),
  }
}

function resolveMergedPosts(
  sameSwarm: boolean,
  prev: SwarmSnapshot | null,
  incoming: SwarmSnapshot,
  prevHeadSeq: number,
): { ok: true; posts: SwarmBoardPost[] } | { ok: false; reason: 'missing_base' } {
  if (incoming.postsMode === 'delta') {
    const baseSeq = typeof incoming.deltaBaseSeq === 'number' && Number.isFinite(incoming.deltaBaseSeq)
      ? Math.max(0, Math.floor(incoming.deltaBaseSeq))
      : 0
    if (baseSeq > 0 && (!sameSwarm || prevHeadSeq < baseSeq)) {
      return { ok: false, reason: 'missing_base' }
    }
    if (!sameSwarm && incoming.totalPosts > incoming.posts.length) {
      return { ok: false, reason: 'missing_base' }
    }
    return { ok: true, posts: mergeDeltaPostsMap(sameSwarm, prev ? prev.posts : [], incoming.posts) }
  }
  const rawPosts =
    incoming.posts.length > SWARM_MAX_POSTS
      ? incoming.posts.slice(incoming.posts.length - SWARM_MAX_POSTS)
      : incoming.posts
  return { ok: true, posts: rawPosts.map(normalizeSwarmBoardPost) }
}

export function mergeSwarmSnapshotsStrict(
  prev: SwarmSnapshot | null,
  incoming: SwarmSnapshot,
): SwarmSnapshotMergeResult {
  const sameSwarm = prev !== null && prev.swarmId === incoming.swarmId
  if (sameSwarm && incoming.revision <= prev.revision) {
    return { ok: false, reason: 'stale' }
  }

  const prevHeadSeq = sameSwarm ? resolveSnapshotLastPostSeq(prev) : 0
  const postRes = resolveMergedPosts(sameSwarm, prev, incoming, prevHeadSeq)
  if (!postRes.ok) return postRes
  const mergedPosts = postRes.posts

  const totalPosts = Math.max(incoming.totalPosts, sameSwarm ? prev.totalPosts : 0, mergedPosts.length)
  const truncatedPosts = totalPosts > mergedPosts.length ? totalPosts - mergedPosts.length : undefined
  const effectiveLastSeq = Math.max(
    incoming.postsMode === 'delta' && sameSwarm ? prevHeadSeq : 0,
    resolveSnapshotLastPostSeq(incoming),
  )
  const { lastPostSeq } = trailingLastPostSeqField(effectiveLastSeq, mergedPosts, totalPosts)
  const normalized: SwarmSnapshot = {
    swarmId: incoming.swarmId, title: incoming.title, phase: incoming.phase,
    revision: incoming.revision, updatedAt: incoming.updatedAt,
    members: incoming.members, channels: incoming.channels, posts: mergedPosts, totalPosts,
    ...resolveMergedOptionalFields(sameSwarm, prev, incoming, truncatedPosts, lastPostSeq),
  }
  return { ok: true, snapshot: normalized }
}

/** Merge an incoming `SwarmSnapshot` onto an optional previous snapshot; returns `null` if stale/gapped. */
export function mergeSwarmSnapshots(prev: SwarmSnapshot | null, incoming: SwarmSnapshot): SwarmSnapshot | null {
  const res = mergeSwarmSnapshotsStrict(prev, incoming)
  return res.ok ? res.snapshot : null
}

function compactPostForTier(post: SwarmBoardPost, maxPostText: number): SwarmBoardPost {
  const text = isSwarmBriefPost(post)
    ? summarizeSwarmBriefText(post.text, Math.min(SWARM_COMPACT_BRIEF_MAX_CHARS, maxPostText))
    : clampTextClosingCodeFence(post.text, maxPostText)
  const control =
    post.control?.reason && post.control.reason.length > 120
      ? { ...post.control, reason: clampSwarmText(post.control.reason, 120) }
      : post.control
  return { ...post, text, ...(control ? { control } : {}) }
}

function foldBriefsInSnapshot(cleanBase: SwarmSnapshot): SwarmSnapshot | null {
  let changed = false
  const posts = cleanBase.posts.map((p) => {
    if (!isSwarmBriefPost(p) || p.text.length <= SWARM_COMPACT_BRIEF_MAX_CHARS) return p
    const folded = summarizeSwarmBriefText(p.text, SWARM_COMPACT_BRIEF_MAX_CHARS)
    if (folded === p.text) return p
    changed = true
    return { ...p, text: folded }
  })
  return changed ? { ...cleanBase, posts } : null
}

function compactMinimalSnapshotFallback(
  cleanBase: SwarmSnapshot,
  baseMembers: SwarmMemberSnapshot[],
  baseChannels: SwarmChannelSnapshot[],
  baseDirty: string[] | undefined,
  prevOmitted: number,
  envelopeFits: (candidate: SwarmSnapshot) => boolean,
): SwarmSnapshot {
  const minimalMembers: SwarmMemberSnapshot[] = baseMembers.map((m) => ({
    name: m.name, role: m.role, status: m.status,
    ...(m.workspace ? { workspace: clampSwarmText(m.workspace, 24) } : {}),
    stepCount: m.stepCount, unreadCount: m.unreadCount, ...(m.failed ? { failed: true } : {}),
  }))
  const minimalChannels: SwarmChannelSnapshot[] = baseChannels.map((c) => ({
    name: c.name, memberCount: c.memberCount, postCount: c.postCount,
  }))
  const totalDirty = baseDirty?.length ?? 0
  const lastSeqField = trailingLastPostSeqField(resolveSnapshotLastPostSeq(cleanBase), [], cleanBase.totalPosts)
  const buildMinimal = (mCap: number, cCap: number, dCap: number): SwarmSnapshot => {
    const slicedDirty = dCap > 0 && baseDirty ? baseDirty.slice(0, dCap) : undefined
    const omitted = prevOmitted + (totalDirty - dCap)
    return {
      swarmId: cleanBase.swarmId, title: clampSwarmText(cleanBase.title, 80), phase: cleanBase.phase,
      revision: cleanBase.revision, updatedAt: cleanBase.updatedAt,
      ...(cleanBase.startedAt !== undefined ? { startedAt: cleanBase.startedAt } : {}),
      members: minimalMembers.slice(0, mCap), channels: minimalChannels.slice(0, cCap), posts: [],
      totalPosts: cleanBase.totalPosts, ...(cleanBase.totalPosts > 0 ? { truncatedPosts: cleanBase.totalPosts } : {}),
      ...lastSeqField,
      ...(slicedDirty ? { preservedDirtyWorktrees: slicedDirty } : {}),
      ...(omitted > 0 ? { preservedDirtyWorktreesOmitted: omitted } : {}),
    }
  }
  const nonEmptyTiers: ReadonlyArray<readonly [number, number]> =
    minimalMembers.length > 0 || minimalChannels.length > 0
      ? [[minimalMembers.length, minimalChannels.length], [16, 8], [8, 4], [4, 2]]
      : []
  const maxDirtyForTier = (mCap: number, cCap: number): number => {
    if (!envelopeFits(buildMinimal(mCap, cCap, 0))) return -1
    let lo = 1
    let hi = totalDirty - 1
    let best = 0
    while (lo <= hi) {
      const mid = (lo + hi) >> 1
      if (envelopeFits(buildMinimal(mCap, cCap, mid))) {
        best = mid
        lo = mid + 1
      } else {
        hi = mid - 1
      }
    }
    return best
  }
  const tryTierGroup = (tiers: ReadonlyArray<readonly [number, number]>): SwarmSnapshot | null => {
    for (const [mCap, cCap] of tiers) {
      const cand = buildMinimal(mCap, cCap, totalDirty)
      if (envelopeFits(cand)) return cand
    }
    if (totalDirty > 0) {
      for (const [mCap, cCap] of tiers) {
        const best = maxDirtyForTier(mCap, cCap)
        if (best >= 0) return buildMinimal(mCap, cCap, best)
      }
    }
    return null
  }
  const fallbackHit = tryTierGroup(nonEmptyTiers) ?? tryTierGroup([[0, 0]])
  if (fallbackHit) return fallbackHit
  const finalOmitted = prevOmitted + totalDirty
  return {
    swarmId: cleanBase.swarmId, title: clampSwarmText(cleanBase.title, 32), phase: cleanBase.phase,
    revision: cleanBase.revision, updatedAt: cleanBase.updatedAt, members: [], channels: [], posts: [],
    totalPosts: cleanBase.totalPosts, ...(cleanBase.totalPosts > 0 ? { truncatedPosts: cleanBase.totalPosts } : {}),
    ...lastSeqField,
    ...(finalOmitted > 0 ? { preservedDirtyWorktreesOmitted: finalOmitted } : {}),
  }
}

/** Produce a UTF-8 byte-bounded copy of a SwarmSnapshot whose `{ swarmId, title, phase, snapshot }` envelope fits `<= maxBytes`. */
export function compactSwarmSnapshotToByteBudget(snap: SwarmSnapshot, maxBytes: number): SwarmSnapshot {
  const envelopeFits = (c: SwarmSnapshot): boolean =>
    swarmUtf8Bytes(JSON.stringify({ swarmId: c.swarmId, title: c.title, phase: c.phase, snapshot: c })) <= maxBytes
  const dirty = dirtyWorktreeFields(snap.preservedDirtyWorktrees, snap.preservedDirtyWorktreesOmitted)
  const sourceLastSeq = resolveSnapshotLastPostSeq(snap)
  const cleanPosts = snap.posts.map(normalizeSwarmBoardPost)
  const cleanBase: SwarmSnapshot = {
    swarmId: snap.swarmId, title: snap.title, phase: snap.phase, revision: snap.revision, updatedAt: snap.updatedAt,
    ...(snap.startedAt !== undefined ? { startedAt: snap.startedAt } : {}),
    members: snap.members, channels: snap.channels, posts: cleanPosts,
    totalPosts: snap.totalPosts, ...(snap.truncatedPosts ? { truncatedPosts: snap.truncatedPosts } : {}),
    ...trailingLastPostSeqField(sourceLastSeq, cleanPosts, snap.totalPosts),
    ...dirty,
  }
  if (envelopeFits(cleanBase)) return cleanBase

  const briefFolded = foldBriefsInSnapshot(cleanBase)
  if (briefFolded && envelopeFits(briefFolded)) return briefFolded

  const baseMembers = cleanBase.members.map((m) => ({
    ...m,
    ...(m.activity ? { activity: clampSwarmText(m.activity, 80) } : {}),
    ...(m.lastError ? { lastError: clampSwarmText(m.lastError, 120) } : {}),
    ...(m.workspaceBranch ? { workspaceBranch: clampSwarmText(m.workspaceBranch, 64) } : {}),
    ...(m.workspacePath ? { workspacePath: clampSwarmText(m.workspacePath, 80) } : {}),
  }))
  const baseChannels = cleanBase.channels.map((c) => ({
    ...c, ...(c.topic ? { topic: clampSwarmText(c.topic, 80) } : {}),
  }))
  for (const [maxPosts, maxPostText] of [
    [80, 1200], [40, 600], [40, 320], [24, 220], [12, 160], [6, 120], [0, 0],
  ] as const) {
    const posts = maxPosts === 0 ? [] : cleanBase.posts.slice(-maxPosts).map((p) => compactPostForTier(p, maxPostText))
    const truncatedPosts = cleanBase.totalPosts > posts.length ? cleanBase.totalPosts - posts.length : undefined
    const candidate: SwarmSnapshot = {
      swarmId: cleanBase.swarmId, title: clampSwarmText(cleanBase.title, 120), phase: cleanBase.phase,
      revision: cleanBase.revision, updatedAt: cleanBase.updatedAt,
      ...(cleanBase.startedAt !== undefined ? { startedAt: cleanBase.startedAt } : {}),
      members: baseMembers, channels: baseChannels, posts, totalPosts: cleanBase.totalPosts,
      ...(truncatedPosts ? { truncatedPosts } : {}),
      ...trailingLastPostSeqField(sourceLastSeq, posts, cleanBase.totalPosts),
      ...dirty,
    }
    if (envelopeFits(candidate)) return candidate
  }
  return compactMinimalSnapshotFallback(
    cleanBase, baseMembers, baseChannels, dirty.preservedDirtyWorktrees, dirty.preservedDirtyWorktreesOmitted ?? 0, envelopeFits,
  )
}
