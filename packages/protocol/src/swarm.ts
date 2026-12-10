/** Antigravity native swarm mode — pure zero-dependency types & helpers (OCV5-809). */
import {
  SWARM_BOARD_TOOL_NAME, SWARM_MAX_CHANNELS, SWARM_MAX_MEMBERS, SWARM_MAX_POSTS, SWARM_MAX_POST_CHARS,
  type SwarmBoardMode, type SwarmBoardPost, type SwarmChannelSnapshot, type SwarmControlAction,
  type SwarmControlStatus, type SwarmMemberRole, type SwarmMemberSnapshot, type SwarmMemberStatus,
  type SwarmPhase, type SwarmPostControl, type SwarmPostKind, type SwarmPostsMode, type SwarmSnapshot,
  isSwarmBriefPost, isValidSnapshotLastPostSeq, normalizePreservedDirtyWorktrees,
  normalizeSwarmBoardPost, normalizeSwarmPostControl, resolveSnapshotLastPostSeq,
} from './swarmCore.js'
import {
  type RoundtableSnapshotMeta, compactRoundtableSnapshotMeta, isRoundtablePostTag,
  isRoundtableSnapshotMeta,
} from './roundtableTypes.js'
import {
  SWARM_COMPACT_BRIEF_MAX_CHARS, type SwarmMentionSpan, clampSwarmMarkdownText, clampSwarmText,
  clampTextClosingCodeFence, collectSwarmCodeRanges, extractSwarmMentions, scanSwarmMentionSpans,
  summarizeSwarmBriefText, swarmUtf8Bytes,
} from './swarmText.js'

export {
  SWARM_BOARD_TOOL_NAME, SWARM_COMPACT_BRIEF_MAX_CHARS, SWARM_MAX_CHANNELS, SWARM_MAX_MEMBERS,
  SWARM_MAX_POSTS, SWARM_MAX_POST_CHARS, type SwarmBoardMode, type SwarmBoardPost,
  type SwarmChannelSnapshot, type SwarmControlAction, type SwarmControlStatus, type SwarmMemberRole,
  type SwarmMemberSnapshot, type SwarmMemberStatus, type SwarmMentionSpan, type SwarmPhase,
  type SwarmPostControl, type SwarmPostKind, type SwarmPostsMode, type SwarmSnapshot,
  clampSwarmMarkdownText, clampTextClosingCodeFence, collectSwarmCodeRanges, extractSwarmMentions,
  isSwarmBriefPost, normalizeSwarmBoardPost, normalizeSwarmPostControl, scanSwarmMentionSpans,
  summarizeSwarmBriefText,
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
    typeof r.text === 'string' && Array.isArray(r.mentions) && isValidOptionalPostControl(r.control) &&
    (r.round === undefined || (typeof r.round === 'number' && Number.isFinite(r.round))) &&
    (r.cycle === undefined || (typeof r.cycle === 'number' && Number.isFinite(r.cycle))) &&
    (r.tag === undefined || isRoundtablePostTag(r.tag)) &&
    (r.blindHidden === undefined || typeof r.blindHidden === 'boolean')
}

function isValidOptionalBoardMode(value: unknown): boolean {
  return value === undefined || value === 'swarm' || value === 'roundtable'
}

function isValidOptionalRoundtable(value: unknown): boolean {
  return value === undefined || isRoundtableSnapshotMeta(value)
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
    isOptionalStringArray(obj.preservedDirtyWorktrees) &&
    isValidOptionalBoardMode(obj.boardMode) &&
    isValidOptionalRoundtable(obj.roundtable)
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
      ...(norm.round === undefined && prevPost?.round !== undefined ? { round: prevPost.round } : {}),
      ...(norm.cycle === undefined && prevPost?.cycle !== undefined ? { cycle: prevPost.cycle } : {}),
      ...(norm.tag === undefined && prevPost?.tag !== undefined ? { tag: prevPost.tag } : {}),
      ...(norm.blindHidden === undefined && prevPost?.blindHidden !== undefined
        ? { blindHidden: prevPost.blindHidden }
        : {}),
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
  const boardMode = incoming.boardMode ?? (sameSwarm ? prev?.boardMode : undefined)
  const roundtable = incoming.roundtable ?? (sameSwarm ? prev?.roundtable : undefined)
  return {
    ...(startedAt !== undefined ? { startedAt } : {}),
    ...(boardMode !== undefined ? { boardMode } : {}),
    ...(roundtable !== undefined ? { roundtable } : {}),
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
    ...(m.displayName ? { displayName: clampSwarmText(m.displayName, 40) } : {}),
    ...(m.family ? { family: clampSwarmText(m.family, 24) } : {}),
    ...(m.workspace ? { workspace: clampSwarmText(m.workspace, 24) } : {}),
    stepCount: m.stepCount, unreadCount: m.unreadCount, ...(m.failed ? { failed: true } : {}),
  }))
  const minimalChannels: SwarmChannelSnapshot[] = baseChannels.map((c) => ({
    name: c.name, memberCount: c.memberCount, postCount: c.postCount,
  }))
  const totalDirty = baseDirty?.length ?? 0
  const lastSeqField = trailingLastPostSeqField(resolveSnapshotLastPostSeq(cleanBase), [], cleanBase.totalPosts)
  const boardModeField = cleanBase.boardMode !== undefined ? { boardMode: cleanBase.boardMode } : {}
  const roundtableVariants: ReadonlyArray<RoundtableSnapshotMeta | undefined> = cleanBase.roundtable
    ? [
        cleanBase.roundtable,
        compactRoundtableSnapshotMeta(cleanBase.roundtable, 'slim'),
        compactRoundtableSnapshotMeta(cleanBase.roundtable, 'minimal'),
        compactRoundtableSnapshotMeta(cleanBase.roundtable, 'bare'),
      ]
    : [undefined]
  const buildMinimal = (
    mCap: number,
    cCap: number,
    dCap: number,
    rtMeta: RoundtableSnapshotMeta | undefined,
  ): SwarmSnapshot => {
    const slicedDirty = dCap > 0 && baseDirty ? baseDirty.slice(0, dCap) : undefined
    const omitted = prevOmitted + (totalDirty - dCap)
    return {
      swarmId: cleanBase.swarmId, title: clampSwarmText(cleanBase.title, 80), phase: cleanBase.phase,
      revision: cleanBase.revision, updatedAt: cleanBase.updatedAt,
      ...(cleanBase.startedAt !== undefined ? { startedAt: cleanBase.startedAt } : {}),
      ...boardModeField,
      ...(rtMeta !== undefined ? { roundtable: rtMeta } : {}),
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
  const maxDirtyForTier = (
    mCap: number,
    cCap: number,
    rtMeta: RoundtableSnapshotMeta | undefined,
  ): number => {
    if (!envelopeFits(buildMinimal(mCap, cCap, 0, rtMeta))) return -1
    let lo = 1
    let hi = totalDirty - 1
    let best = 0
    while (lo <= hi) {
      const mid = (lo + hi) >> 1
      if (envelopeFits(buildMinimal(mCap, cCap, mid, rtMeta))) {
        best = mid
        lo = mid + 1
      } else {
        hi = mid - 1
      }
    }
    return best
  }
  const tryTierGroup = (
    tiers: ReadonlyArray<readonly [number, number]>,
    rtMeta: RoundtableSnapshotMeta | undefined,
  ): SwarmSnapshot | null => {
    for (const [mCap, cCap] of tiers) {
      const cand = buildMinimal(mCap, cCap, totalDirty, rtMeta)
      if (envelopeFits(cand)) return cand
    }
    if (totalDirty > 0) {
      for (const [mCap, cCap] of tiers) {
        const best = maxDirtyForTier(mCap, cCap, rtMeta)
        if (best >= 0) return buildMinimal(mCap, cCap, best, rtMeta)
      }
    }
    return null
  }
  for (const rtMeta of roundtableVariants) {
    const fallbackHit = tryTierGroup(nonEmptyTiers, rtMeta) ?? tryTierGroup([[0, 0]], rtMeta)
    if (fallbackHit) return fallbackHit
  }
  const finalOmitted = prevOmitted + totalDirty
  const bareRoundtable = cleanBase.roundtable ? compactRoundtableSnapshotMeta(cleanBase.roundtable, 'bare') : undefined
  return {
    swarmId: cleanBase.swarmId, title: clampSwarmText(cleanBase.title, 32), phase: cleanBase.phase,
    revision: cleanBase.revision, updatedAt: cleanBase.updatedAt,
    ...boardModeField,
    ...(bareRoundtable !== undefined ? { roundtable: bareRoundtable } : {}),
    members: [], channels: [], posts: [],
    totalPosts: cleanBase.totalPosts, ...(cleanBase.totalPosts > 0 ? { truncatedPosts: cleanBase.totalPosts } : {}),
    ...lastSeqField,
    ...(finalOmitted > 0 ? { preservedDirtyWorktreesOmitted: finalOmitted } : {}),
  }
}

const ROUNDTABLE_SUMMARY_SUFFIX = '…（已摘要，完整内容见圆桌纪要）'
const ROUNDTABLE_ALL_POSTS_CHAR_TIERS = [2400, 1200, 600, 300, 160] as const
const ROUNDTABLE_PARTIAL_POSTS_CHAR_TIERS = [600, 300, 160, 80] as const

function compactRoundtablePostText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  const suffix = ROUNDTABLE_SUMMARY_SUFFIX
  if (maxChars <= suffix.length + 12) {
    return clampTextClosingCodeFence(text, maxChars)
  }
  const bodyBudget = Math.max(8, maxChars - suffix.length)
  const clamped = clampTextClosingCodeFence(text, bodyBudget)
  if (clamped.endsWith('…')) {
    return `${clamped.slice(0, -1)}${suffix}`
  }
  return `${clamped}\n${suffix}`
}

function compactRoundtablePostForTier(post: SwarmBoardPost, maxChars: number): SwarmBoardPost {
  const text = compactRoundtablePostText(post.text, maxChars)
  const control =
    post.control?.reason && post.control.reason.length > 120
      ? { ...post.control, reason: clampSwarmText(post.control.reason, 120) }
      : post.control
  return { ...post, text, ...(control ? { control } : {}) }
}

function buildRoundtablePostPriorityIndices(posts: readonly SwarmBoardPost[]): number[] {
  const n = posts.length
  if (n <= 1) return n === 1 ? [0] : []
  const picked = new Set<number>()
  const priority: number[] = []
  // Always keep the latest post first so lastPostSeq stays anchored.
  picked.add(n - 1)
  priority.push(n - 1)
  const seenRounds = new Set<number>()
  const lastRound = typeof posts[n - 1]?.round === 'number' ? posts[n - 1]!.round! : -1
  if (lastRound >= 0) seenRounds.add(lastRound)
  // Next, take the latest post from every other round (newest round -> oldest round).
  for (let i = n - 2; i >= 0; i -= 1) {
    const r = posts[i]?.round
    if (typeof r === 'number' && !seenRounds.has(r)) {
      seenRounds.add(r)
      picked.add(i)
      priority.push(i)
    }
  }
  // Fill remaining slots from newest to oldest.
  for (let i = n - 2; i >= 0; i -= 1) {
    if (!picked.has(i)) {
      picked.add(i)
      priority.push(i)
    }
  }
  return priority
}

function pickPostsByPriority(
  posts: readonly SwarmBoardPost[],
  priorityIndices: readonly number[],
  count: number,
): SwarmBoardPost[] {
  if (count >= posts.length) return [...posts]
  if (count <= 0) return []
  const selected = priorityIndices.slice(0, count).sort((a, b) => a - b)
  return selected.map((idx) => posts[idx]!)
}

function compactRoundtableSlimMembers(baseMembers: readonly SwarmMemberSnapshot[]): SwarmMemberSnapshot[] {
  return baseMembers.map((m) => {
    const { selectionReason: _sr, ...rest } = m
    void _sr
    return {
      ...rest,
      ...(m.activity ? { activity: clampSwarmText(m.activity, 40) } : {}),
      ...(m.lastError ? { lastError: clampSwarmText(m.lastError, 80) } : {}),
      ...(m.workspaceBranch ? { workspaceBranch: clampSwarmText(m.workspaceBranch, 48) } : {}),
      ...(m.workspacePath ? { workspacePath: clampSwarmText(m.workspacePath, 48) } : {}),
      ...(m.stance ? { stance: clampSwarmText(m.stance, 60) } : {}),
    }
  })
}

function compactRoundtableToByteBudget(
  cleanBase: SwarmSnapshot,
  baseMembers: SwarmMemberSnapshot[],
  baseChannels: SwarmChannelSnapshot[],
  dirty: { preservedDirtyWorktrees?: string[]; preservedDirtyWorktreesOmitted?: number },
  sourceLastSeq: number,
  envelopeFits: (candidate: SwarmSnapshot) => boolean,
): SwarmSnapshot | null {
  const buildCandidate = (
    posts: SwarmBoardPost[],
    rtMeta: RoundtableSnapshotMeta | undefined,
    members: SwarmMemberSnapshot[] = baseMembers,
  ): SwarmSnapshot => {
    const truncatedPosts = cleanBase.totalPosts > posts.length ? cleanBase.totalPosts - posts.length : undefined
    return {
      swarmId: cleanBase.swarmId, title: clampSwarmText(cleanBase.title, 120), phase: cleanBase.phase,
      revision: cleanBase.revision, updatedAt: cleanBase.updatedAt,
      ...(cleanBase.startedAt !== undefined ? { startedAt: cleanBase.startedAt } : {}),
      ...(cleanBase.boardMode !== undefined ? { boardMode: cleanBase.boardMode } : {}),
      ...(rtMeta !== undefined ? { roundtable: rtMeta } : {}),
      members, channels: baseChannels, posts, totalPosts: cleanBase.totalPosts,
      ...(truncatedPosts ? { truncatedPosts } : {}),
      ...trailingLastPostSeqField(sourceLastSeq, posts, cleanBase.totalPosts),
      ...dirty,
    }
  }
  const fitNewestUntruncatedPosts = (
    rtMeta: RoundtableSnapshotMeta | undefined,
    members: SwarmMemberSnapshot[],
  ): { candidate: SwarmSnapshot; keptCount: number } | null => {
    const n = cleanBase.posts.length
    if (n === 0) return null
    if (!envelopeFits(buildCandidate(cleanBase.posts.slice(-1), rtMeta, members))) return null
    let lo = 1
    let hi = n
    let best = 1
    while (lo <= hi) {
      const mid = (lo + hi) >> 1
      if (envelopeFits(buildCandidate(cleanBase.posts.slice(-mid), rtMeta, members))) {
        best = mid
        lo = mid + 1
      } else {
        hi = mid - 1
      }
    }
    return { candidate: buildCandidate(cleanBase.posts.slice(-best), rtMeta, members), keptCount: best }
  }

  const fullRt = cleanBase.roundtable
  const slimRt = fullRt ? compactRoundtableSnapshotMeta(fullRt, 'slim') : undefined
  const minimalRt = fullRt ? compactRoundtableSnapshotMeta(fullRt, 'minimal') : undefined
  const bareRtWithPaths = fullRt
    ? {
        ...compactRoundtableSnapshotMeta(fullRt, 'bare'),
        ...(fullRt.resolutionPath !== undefined ? { resolutionPath: fullRt.resolutionPath } : {}),
        ...(fullRt.transcriptPath !== undefined ? { transcriptPath: fullRt.transcriptPath } : {}),
      }
    : undefined
  const slimMembers = compactRoundtableSlimMembers(baseMembers)
  const n = cleanBase.posts.length

  if (n > 0) {
    // Phase 1: Keep as many newest untruncated posts as possible when they fit cleanly.
    const withFullRt = fitNewestUntruncatedPosts(fullRt, baseMembers)
    if (withFullRt && withFullRt.keptCount >= Math.min(2, n)) {
      return withFullRt.candidate
    }
    if (slimRt) {
      const withSlimRt = fitNewestUntruncatedPosts(slimRt, baseMembers)
      if (withSlimRt && withSlimRt.keptCount >= Math.max(Math.min(2, n), Math.ceil(n / 2))) {
        return withSlimRt.candidate
      }
    }

    // Phase 2a: Progressive tiered post summarization keeping ALL posts across rounds.
    const metaTiers: ReadonlyArray<{ rt: RoundtableSnapshotMeta | undefined; members: SwarmMemberSnapshot[] }> =
      fullRt
        ? [
            { rt: fullRt, members: baseMembers },
            { rt: slimRt, members: baseMembers },
            { rt: minimalRt, members: slimMembers },
            { rt: bareRtWithPaths, members: slimMembers },
          ]
        : [
            { rt: undefined, members: baseMembers },
            { rt: undefined, members: slimMembers },
          ]

    for (const { rt, members } of metaTiers) {
      if (!envelopeFits(buildCandidate([], rt, members))) continue
      for (const maxChars of ROUNDTABLE_ALL_POSTS_CHAR_TIERS) {
        const summarized = cleanBase.posts.map((p) => compactRoundtablePostForTier(p, maxChars))
        const cand = buildCandidate(summarized, rt, members)
        if (envelopeFits(cand)) return cand
      }
    }

    // Phase 2b: Partial summarized posts prioritized across rounds so we never drop to posts: []
    // whenever at least one summarized post fits.
    const priorityIndices = buildRoundtablePostPriorityIndices(cleanBase.posts)
    let singlePostFallback: SwarmSnapshot | null = null
    for (const { rt, members } of metaTiers) {
      if (!envelopeFits(buildCandidate([], rt, members))) continue
      for (const maxChars of ROUNDTABLE_PARTIAL_POSTS_CHAR_TIERS) {
        const summarized = cleanBase.posts.map((p) => compactRoundtablePostForTier(p, maxChars))
        if (!envelopeFits(buildCandidate(pickPostsByPriority(summarized, priorityIndices, 1), rt, members))) {
          continue
        }
        let lo = 1
        let hi = n
        let best = 1
        while (lo <= hi) {
          const mid = (lo + hi) >> 1
          if (envelopeFits(buildCandidate(pickPostsByPriority(summarized, priorityIndices, mid), rt, members))) {
            best = mid
            lo = mid + 1
          } else {
            hi = mid - 1
          }
        }
        const cand = buildCandidate(pickPostsByPriority(summarized, priorityIndices, best), rt, members)
        if (best >= Math.min(2, n)) return cand
        if (!singlePostFallback) singlePostFallback = cand
      }
    }
    if (singlePostFallback) return singlePostFallback
  }

  for (const rtMeta of fullRt ? [fullRt, slimRt, minimalRt] : [undefined]) {
    const noPostsCand = buildCandidate([], rtMeta, baseMembers)
    if (envelopeFits(noPostsCand)) return noPostsCand
  }
  return null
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
    ...(snap.boardMode !== undefined ? { boardMode: snap.boardMode } : {}),
    ...(snap.roundtable !== undefined ? { roundtable: snap.roundtable } : {}),
    members: snap.members, channels: snap.channels, posts: cleanPosts,
    totalPosts: snap.totalPosts, ...(snap.truncatedPosts ? { truncatedPosts: snap.truncatedPosts } : {}),
    ...trailingLastPostSeqField(sourceLastSeq, cleanPosts, snap.totalPosts),
    ...dirty,
  }
  if (envelopeFits(cleanBase)) return cleanBase

  const baseMembers = cleanBase.members.map((m) => ({
    ...m,
    ...(m.activity ? { activity: clampSwarmText(m.activity, 80) } : {}),
    ...(m.lastError ? { lastError: clampSwarmText(m.lastError, 120) } : {}),
    ...(m.workspaceBranch ? { workspaceBranch: clampSwarmText(m.workspaceBranch, 64) } : {}),
    ...(m.workspacePath ? { workspacePath: clampSwarmText(m.workspacePath, 80) } : {}),
    ...(m.stance ? { stance: clampSwarmText(m.stance, 120) } : {}),
    ...(m.selectionReason ? { selectionReason: clampSwarmText(m.selectionReason, 120) } : {}),
  }))
  const baseChannels = cleanBase.channels.map((c) => ({
    ...c, ...(c.topic ? { topic: clampSwarmText(c.topic, 80) } : {}),
  }))

  if (cleanBase.boardMode === 'roundtable') {
    const rtFit = compactRoundtableToByteBudget(cleanBase, baseMembers, baseChannels, dirty, sourceLastSeq, envelopeFits)
    if (rtFit) return rtFit
    return compactMinimalSnapshotFallback(
      cleanBase, baseMembers, baseChannels, dirty.preservedDirtyWorktrees, dirty.preservedDirtyWorktreesOmitted ?? 0, envelopeFits,
    )
  }

  const briefFolded = foldBriefsInSnapshot(cleanBase)
  if (briefFolded && envelopeFits(briefFolded)) return briefFolded

  for (const [maxPosts, maxPostText] of [
    [80, 1200], [40, 600], [40, 320], [24, 220], [12, 160], [6, 120], [0, 0],
  ] as const) {
    const posts = maxPosts === 0 ? [] : cleanBase.posts.slice(-maxPosts).map((p) => compactPostForTier(p, maxPostText))
    const truncatedPosts = cleanBase.totalPosts > posts.length ? cleanBase.totalPosts - posts.length : undefined
    const candidate: SwarmSnapshot = {
      swarmId: cleanBase.swarmId, title: clampSwarmText(cleanBase.title, 120), phase: cleanBase.phase,
      revision: cleanBase.revision, updatedAt: cleanBase.updatedAt,
      ...(cleanBase.startedAt !== undefined ? { startedAt: cleanBase.startedAt } : {}),
      ...(cleanBase.boardMode !== undefined ? { boardMode: cleanBase.boardMode } : {}),
      ...(cleanBase.roundtable !== undefined ? { roundtable: cleanBase.roundtable } : {}),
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
