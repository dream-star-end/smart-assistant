/**
 * Lock-free in-memory roster cache, incremental `board.jsonl` memory index, and
 * warm/cold worker prompt builder for `RemoteSwarmRuntime` (OCV5-945).
 *
 * Key invariants:
 *   1. `RemoteSwarmRosterCache` validates `probeSwarmRosterStat` `(dev, ino, size, mtimeMs, ctimeMs)`
 *      so `readRoster()` and `verifyCallerToken()` never contend on `.roster.lock` once
 *      `members.json` exists, while symlinks and corrupt JSON still fail closed immediately.
 *   2. `RemoteSwarmBoardCache` validates `probeSwarmBoardStat` on `swarmDir` and `board.jsonl`,
 *      reading only newly appended `[byteOffset .. size)` bytes on growth and avoiding
 *      2 MiB full-board re-reads on `appendBoardPost`, `swarm_wait`, and `runWorkerLoop`.
 *   3. `buildRemoteWorkerTurnPrompt` guarantees cold / restarted / model-switched worker
 *      sessions always receive their initial `brief`, while warm continuations send only
 *      the compact delta to preserve KV cache reuse.
 */
import { join } from 'node:path'
import {
  type BoardPostRecord,
  type RemoteSwarmLocation,
  type RosterFile,
  type RosterMemberRecord,
  type SwarmFileStat,
  probeSwarmBoardStat,
  probeSwarmRosterStat,
  readBoardPostsSinceSeq,
  readRosterStrict,
  statRegularFileOrNull,
} from './remoteSwarmLocks.js'
import {
  firstMentionTargetsLegacyWorker,
  indexBriefPostIntoMap,
  scanInitialBriefForWorkerFromDisk,
  streamBoardRangeFromDisk,
} from './remoteSwarmBriefScan.js'

const MAX_CACHED_BOARD_POSTS = 2048
export const MAX_INDEXED_INITIAL_BRIEFS = 64

function cloneRoster(roster: RosterFile): RosterFile {
  const members: Record<string, RosterMemberRecord> = {}
  for (const [name, rec] of Object.entries(roster.members)) {
    members[name] = {
      ...rec,
      channels: [...(rec.channels ?? ['main'])],
      ...(rec.workspace ? { workspace: { ...rec.workspace } } : {}),
    }
  }
  const channels: RosterFile['channels'] = {}
  for (const [ch, meta] of Object.entries(roster.channels)) {
    channels[ch] = { ...meta }
  }
  const pending = roster.pending_adds
    ? Object.fromEntries(Object.entries(roster.pending_adds).map(([k, v]) => [k, { ...v }]))
    : undefined
  const policy = roster.playbook_policy
    ? {
        ...roster.playbook_policy,
        ...(roster.playbook_policy.read_only_roles
          ? { read_only_roles: [...roster.playbook_policy.read_only_roles] }
          : {}),
      }
    : undefined
  return {
    ...roster,
    ...(policy ? { playbook_policy: policy } : {}),
    members,
    channels,
    ...(pending && Object.keys(pending).length > 0 ? { pending_adds: pending } : {}),
  }
}

interface RosterCacheEntry {
  stat: SwarmFileStat
  roster: RosterFile
}

function statsMatchExact(a: SwarmFileStat, b: SwarmFileStat): boolean {
  return (
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.size === b.size &&
    a.mtimeMs === b.mtimeMs &&
    a.ctimeMs === b.ctimeMs
  )
}

export class RemoteSwarmRosterCache {
  private readonly entries = new Map<string, RosterCacheEntry>()
  private hitCount = 0
  private missCount = 0

  stats(): { hits: number; misses: number; entries: number } {
    return { hits: this.hitCount, misses: this.missCount, entries: this.entries.size }
  }

  invalidate(swarmDir: string): void {
    this.entries.delete(swarmDir)
  }

  recordWritten(location: RemoteSwarmLocation, roster: RosterFile): void {
    try {
      const lst = statRegularFileOrNull(
        join(location.swarmDir, 'members.json'),
        'SWARM_ROSTER_SYMLINK_REJECTED',
      )
      if (!lst) {
        this.entries.delete(location.swarmDir)
        return
      }
      this.entries.set(location.swarmDir, { stat: lst, roster: cloneRoster(roster) })
    } catch {
      this.entries.delete(location.swarmDir)
    }
  }

  read(
    location: RemoteSwarmLocation,
    opts?: { defaultModel?: string; sessionKey?: string; workspaceCwd?: string },
  ): RosterFile | null {
    let lst: SwarmFileStat | null
    try {
      lst = probeSwarmRosterStat(location)
    } catch (err) {
      this.entries.delete(location.swarmDir)
      throw err
    }
    if (!lst) {
      this.entries.delete(location.swarmDir)
      return null
    }
    const cached = this.entries.get(location.swarmDir)
    if (cached && statsMatchExact(cached.stat, lst)) {
      this.hitCount += 1
      return cloneRoster(cached.roster)
    }

    this.missCount += 1
    const loaded = readRosterStrict(location, opts)
    if (!loaded) {
      this.entries.delete(location.swarmDir)
      return null
    }
    this.trySaveLoadedRoster(location, lst, loaded)
    return cloneRoster(loaded)
  }

  private trySaveLoadedRoster(
    location: RemoteSwarmLocation,
    before: SwarmFileStat,
    loaded: RosterFile,
  ): void {
    try {
      const after = statRegularFileOrNull(
        join(location.swarmDir, 'members.json'),
        'SWARM_ROSTER_SYMLINK_REJECTED',
      )
      if (after && statsMatchExact(after, before)) {
        this.entries.set(location.swarmDir, { stat: after, roster: cloneRoster(loaded) })
      }
    } catch {
      this.entries.delete(location.swarmDir)
    }
  }
}

interface BoardCacheEntry {
  dev: number
  ino: number
  byteOffset: number
  lastObservedSize: number
  mtimeMs: number
  headSeq: number
  approxLineCount: number
  completeFromZero: boolean
  posts: BoardPostRecord[]
  ephemeralTailPost: BoardPostRecord | null
  initialBriefByWorker: Map<string, BoardPostRecord>
}

function effectiveEntryPosts(entry: BoardCacheEntry): BoardPostRecord[] {
  return entry.ephemeralTailPost ? [...entry.posts, entry.ephemeralTailPost] : entry.posts
}

function effectiveEntryHeadSeq(entry: BoardCacheEntry): number {
  return entry.ephemeralTailPost
    ? Math.max(entry.headSeq, entry.ephemeralTailPost.seq)
    : entry.headSeq
}

function findLegacyBriefInPrefix(
  posts: readonly BoardPostRecord[],
  workerLower: string,
  addedBy?: string,
): BoardPostRecord | null {
  const allowedSenders = new Set(['coordinator', ...(addedBy ? [addedBy.trim().toLowerCase()] : [])])
  const limit = Math.min(posts.length, 128)
  for (let i = 0; i < limit; i += 1) {
    const post = posts[i]!
    if (post.kind !== undefined) continue
    if (!allowedSenders.has(post.agent.toLowerCase())) continue
    if (firstMentionTargetsLegacyWorker(post.text, workerLower)) return post
  }
  return null
}

export class RemoteSwarmBoardCache {
  private readonly entries = new Map<string, BoardCacheEntry>()
  private hitCount = 0
  private deltaReadCount = 0
  private fullBootstrapCount = 0

  stats(): { hits: number; deltaReads: number; fullBootstraps: number; entries: number } {
    return {
      hits: this.hitCount,
      deltaReads: this.deltaReadCount,
      fullBootstraps: this.fullBootstrapCount,
      entries: this.entries.size,
    }
  }

  briefIndexSize(swarmDir: string): number {
    return this.entries.get(swarmDir)?.initialBriefByWorker.size ?? 0
  }

  invalidate(swarmDir: string): void {
    this.entries.delete(swarmDir)
  }

  private pushPostToEntry(entry: BoardCacheEntry, post: BoardPostRecord): void {
    entry.approxLineCount += 1
    if (post.seq > entry.headSeq) entry.headSeq = post.seq
    indexBriefPostIntoMap(entry.initialBriefByWorker, post, MAX_INDEXED_INITIAL_BRIEFS)
    entry.posts.push(post)
    if (entry.posts.length > MAX_CACHED_BOARD_POSTS) {
      entry.posts.splice(0, entry.posts.length - MAX_CACHED_BOARD_POSTS)
      entry.completeFromZero = false
    }
  }

  private streamDeltaIntoEntry(swarmDir: string, lst: SwarmFileStat, entry: BoardCacheEntry): void {
    const scanned = streamBoardRangeFromDisk(swarmDir, {
      expected: { dev: lst.dev, ino: lst.ino },
      startOffset: entry.byteOffset,
      startApproxLine: entry.approxLineCount,
      maxTailPosts: MAX_CACHED_BOARD_POSTS,
      maxBriefs: MAX_INDEXED_INITIAL_BRIEFS,
      targetBriefs: entry.initialBriefByWorker,
    })
    if (!scanned) {
      entry.lastObservedSize = lst.size
      entry.mtimeMs = lst.mtimeMs
      return
    }
    entry.byteOffset = scanned.byteOffset
    entry.approxLineCount = scanned.approxLineCount
    if (scanned.headSeq > entry.headSeq) entry.headSeq = scanned.headSeq
    if (scanned.evictedInScan) {
      entry.posts = scanned.posts
      entry.completeFromZero = false
    } else if (scanned.posts.length > 0) {
      entry.posts.push(...scanned.posts)
      if (entry.posts.length > MAX_CACHED_BOARD_POSTS) {
        entry.posts.splice(0, entry.posts.length - MAX_CACHED_BOARD_POSTS)
        entry.completeFromZero = false
      }
    }
    entry.ephemeralTailPost = scanned.trailingPost
    entry.lastObservedSize = scanned.observedSize
    entry.mtimeMs = scanned.mtimeMs
  }

  sync(swarmDir: string): { headSeq: number; posts: BoardPostRecord[] } {
    const res = this.syncWithAuthority(swarmDir)
    return { headSeq: res.headSeq, posts: res.posts }
  }

  syncWithAuthority(swarmDir: string): {
    headSeq: number
    posts: BoardPostRecord[]
    authoritativeHead: boolean
  } {
    let probed: { boardPath: string; stat: SwarmFileStat | null }
    try {
      probed = probeSwarmBoardStat(swarmDir)
    } catch (err) {
      this.entries.delete(swarmDir)
      throw err
    }
    const lst = probed.stat
    if (!lst || lst.size <= 0) {
      this.entries.delete(swarmDir)
      return { headSeq: 0, posts: [], authoritativeHead: true }
    }

    const existing = this.entries.get(swarmDir)
    if (
      existing &&
      existing.dev === lst.dev &&
      existing.ino === lst.ino &&
      existing.lastObservedSize === lst.size &&
      existing.mtimeMs === lst.mtimeMs
    ) {
      this.hitCount += 1
      return {
        headSeq: effectiveEntryHeadSeq(existing),
        posts: effectiveEntryPosts(existing),
        authoritativeHead: existing.byteOffset === lst.size && existing.headSeq > 0,
      }
    }

    if (!existing || existing.dev !== lst.dev || existing.ino !== lst.ino || lst.size < existing.byteOffset) {
      this.fullBootstrapCount += 1
      const fresh: BoardCacheEntry = {
        dev: lst.dev,
        ino: lst.ino,
        byteOffset: 0,
        lastObservedSize: 0,
        mtimeMs: lst.mtimeMs,
        headSeq: 0,
        approxLineCount: 0,
        completeFromZero: true,
        posts: [],
        ephemeralTailPost: null,
        initialBriefByWorker: new Map(),
      }
      this.streamDeltaIntoEntry(swarmDir, lst, fresh)
      this.entries.set(swarmDir, fresh)
      return {
        headSeq: effectiveEntryHeadSeq(fresh),
        posts: effectiveEntryPosts(fresh),
        authoritativeHead: fresh.byteOffset === fresh.lastObservedSize && fresh.headSeq > 0,
      }
    }

    this.deltaReadCount += 1
    this.streamDeltaIntoEntry(swarmDir, lst, existing)
    return {
      headSeq: effectiveEntryHeadSeq(existing),
      posts: effectiveEntryPosts(existing),
      authoritativeHead: existing.byteOffset === existing.lastObservedSize && existing.headSeq > 0,
    }
  }

  recordAppendedPost(
    swarmDir: string,
    post: BoardPostRecord,
    serializedBytes: number,
  ): BoardPostRecord[] {
    const entry = this.entries.get(swarmDir)
    let lst: SwarmFileStat | null = null
    try {
      lst = statRegularFileOrNull(join(swarmDir, 'board.jsonl'), 'SWARM_BOARD_SYMLINK_REJECTED')
    } catch {
      lst = null
    }
    if (
      lst &&
      entry &&
      entry.dev === lst.dev &&
      entry.ino === lst.ino &&
      entry.ephemeralTailPost === null &&
      entry.byteOffset + serializedBytes === lst.size
    ) {
      this.pushPostToEntry(entry, post)
      entry.byteOffset = lst.size
      entry.lastObservedSize = lst.size
      entry.mtimeMs = lst.mtimeMs
      return entry.posts
    }
    if (lst && !entry && lst.size === serializedBytes) {
      const fresh: BoardCacheEntry = {
        dev: lst.dev,
        ino: lst.ino,
        byteOffset: lst.size,
        lastObservedSize: lst.size,
        mtimeMs: lst.mtimeMs,
        headSeq: 0,
        approxLineCount: 0,
        completeFromZero: true,
        posts: [],
        ephemeralTailPost: null,
        initialBriefByWorker: new Map(),
      }
      this.pushPostToEntry(fresh, post)
      this.entries.set(swarmDir, fresh)
      return fresh.posts
    }
    return this.sync(swarmDir).posts
  }

  querySinceSeq(
    swarmDir: string,
    sinceSeq: number,
    opts?: { maxPosts?: number; filter?: (post: BoardPostRecord) => boolean },
  ): { posts: BoardPostRecord[]; hasMore: boolean; headSeq: number; lastScannedSeq: number } {
    const { headSeq, posts } = this.sync(swarmDir)
    const entry = this.entries.get(swarmDir)
    if (!entry || posts.length === 0) {
      return { posts: [], hasMore: false, headSeq, lastScannedSeq: sinceSeq }
    }
    if (entry.completeFromZero || sinceSeq >= posts[0]!.seq - 1) {
      const maxPosts = Math.max(1, opts?.maxPosts ?? 256)
      const matches = opts?.filter ?? (() => true)
      const collected: BoardPostRecord[] = []
      let hasMore = false
      let lastScannedSeq = sinceSeq
      for (const p of posts) {
        if (p.seq <= sinceSeq) continue
        if (!matches(p)) {
          if (p.seq > lastScannedSeq) lastScannedSeq = p.seq
          continue
        }
        if (collected.length >= maxPosts) {
          hasMore = true
          break
        }
        collected.push(p)
        if (p.seq > lastScannedSeq) lastScannedSeq = p.seq
      }
      return { posts: collected, hasMore, headSeq, lastScannedSeq }
    }
    return readBoardPostsSinceSeq(swarmDir, sinceSeq, opts)
  }

  findInitialBriefForWorker(
    swarmDir: string,
    workerName: string,
    opts?: { knownMember?: boolean; addedBy?: string; briefSeq?: number; briefByteOffset?: number },
  ): BoardPostRecord | null {
    this.sync(swarmDir)
    const entry = this.entries.get(swarmDir)
    const lower = workerName.trim().toLowerCase()
    if (!lower) return null
    if (entry) {
      const exact = entry.initialBriefByWorker.get(lower)
      if (exact && (opts?.briefSeq === undefined || exact.seq === opts.briefSeq)) return exact
      if (entry.completeFromZero) {
        return opts?.knownMember ? findLegacyBriefInPrefix(entry.posts, lower, opts.addedBy) : null
      }
    }
    const found = scanInitialBriefForWorkerFromDisk(swarmDir, lower, opts)
    if (
      found &&
      found.kind?.trim().toLowerCase() === 'brief' &&
      entry &&
      !entry.initialBriefByWorker.has(lower) &&
      entry.initialBriefByWorker.size < MAX_INDEXED_INITIAL_BRIEFS
    ) {
      entry.initialBriefByWorker.set(lower, found)
    }
    return found
  }
}

export function buildRemoteWorkerTurnPrompt(input: {
  workerName: string
  role: RosterMemberRecord['role']
  readOnly?: boolean
  workspace?: RosterMemberRecord['workspace']
  baseWorkspaceCwd: string
  relevantPosts: readonly BoardPostRecord[]
  initialBrief: BoardPostRecord | null
  isWarmContinuation: boolean
}): string {
  const wsNote = input.readOnly
    ? `当前工作目录: ${input.baseWorkspaceCwd}（严格只读成员：写文件与命令执行工具已在执行边界禁用）。`
    : input.workspace?.path && input.workspace.mode !== 'inherit'
      ? `你的独立 Git Worktree 工作目录是: ${input.workspace.path}（模式: ${input.workspace.mode}）。请只在此目录内修改并提交你的变更，禁止自行 \`git push\`（由 coordinator 统一检查合入与推送）。`
      : `当前工作目录: ${input.baseWorkspaceCwd}。`
  const toolNote = input.readOnly
    ? '你处于严格只读权限边界（仅可使用读取/检索工具及 `read_board` / `post_message` / `swarm_wait` 汇报核验结论；严禁尝试写文件或执行修改命令）。'
    : '你可以直接使用所有工作区工具（读取/编辑/执行命令/检索）完成任务，并通过 `post_message` 向讨论板汇报进展与最终交付。'
  const digest = input.relevantPosts.map((p) => `[#${p.seq} #${p.channel} ${p.agent}]: ${p.text}`).join('\n\n')

  if (input.isWarmContinuation) {
    return [
      `<swarm_wake name="${input.workerName}">`,
      wsNote,
      '以下是自上次休眠后你收到的最新讨论板消息（处理完毕并通过 `post_message` 回复后直接结束本轮即可）：',
      '</swarm_wake>',
      '',
      digest,
    ].join('\n')
  }

  const needsInitialBrief =
    input.initialBrief !== null && !input.relevantPosts.some((p) => p.seq === input.initialBrief!.seq)
  const briefSection = needsInitialBrief
    ? [
        '以下是你的初始任务书（冷启动上下文）：',
        `[#${input.initialBrief!.seq} #${input.initialBrief!.channel} ${input.initialBrief!.agent}]: ${input.initialBrief!.text}`,
        '',
      ]
    : []

  return [
    `<swarm_worker name="${input.workerName}" role="${input.role}">`,
    `你是 OpenClaude 远端蜂群成员「${input.workerName}」（角色: ${input.role}）。`,
    wsNote,
    toolNote,
    '协议对齐约束：(1) 完成最终交付汇报时以 `[done] ` 开头（例如 `[done] @coordinator <总结>`），方便看板与停滞检测识别终态；(2) `@成员名` 是唤醒门铃，仅需对方响应或接棒时才 `@`，不要无故抄送（严禁 `@all [done]`）；(3) 独立 worktree 写手只改并提交自己的 worktree，禁止自行 `git push`（由 coordinator 统一合入与推送）。',
    '完成当前任务并调用 `post_message` 后直接结束本轮，等待下一次 `@` 唤醒即可（无需空等）。',
    '</swarm_worker>',
    '',
    ...briefSection,
    '以下是你收到的最新讨论板消息：',
    digest,
  ].join('\n')
}
