/**
 * Board post append, gateway stall alerts, waiter wakeup fan-out, and `swarm_wait`
 * tool execution for RemoteSwarmRuntime.
 */
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { GATEWAY_STALL_MONITOR_AGENT } from '../engine/swarmStallMonitor.js'
import { findExistingSteerPostByRequestId } from '../swarmSteerIdempotency.js'
import {
  type BoardPostRecord,
  type RosterFile,
  appendBoardLineNoSymlink,
  formatBoardTimestamp,
  readBoardHeadSeqFromDisk,
  readOrInitRosterStrict,
  withAsyncSwarmFileLock,
} from '../remoteSwarmLocks.js'
import {
  extractEffectiveBoardMentions,
  isBriefPostRecord,
  memberMatchesMention,
  resolveSwarmWaitArgs,
  trustedStallAlertTarget,
  type RemoteSwarmOpsHost,
  type SwarmSessionState,
  type SwarmWaitGeneration,
  type WaiterEntry,
  type WaiterResult,
} from './types.js'

export async function appendBoardPostOp(
  host: RemoteSwarmOpsHost,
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
): Promise<BoardPostRecord | null> {
  const expectedGen = input.expectedGeneration
  const isStaleGeneration = () =>
    expectedGen !== undefined &&
    (state.shuttingDown || state.interruptGeneration !== expectedGen)
  if (isStaleGeneration()) return null
  const channel = (input.channel || 'main').trim() || 'main'
  const cleanReqId = typeof input.requestId === 'string' && input.requestId.trim() ? input.requestId.trim() : undefined
  const writeRes = await withAsyncSwarmFileLock(state.location, '.board.lock', async () => {
    // B4: Re-check generation AFTER acquiring `.board.lock` so a Stop arriving while
    // queued on `.board.lock` prevents the stale brief post and worker wake.
    if (isStaleGeneration()) return null
    const synced = host.boardCache.syncWithAuthority(state.location.swarmDir)
    if (cleanReqId) {
      const existing = synced.posts.find((p) => p.request_id === cleanReqId && p.agent === input.agent)
      if (existing) return { post: existing, allPosts: synced.posts, deduplicated: true }
      if (synced.posts.length === 0 || synced.posts[0]!.seq > 1 || !synced.authoritativeHead) {
        const diskHit = await findExistingSteerPostByRequestId(
          join(state.location.swarmDir, 'board.jsonl'),
          cleanReqId,
          input.agent,
        )
        if (isStaleGeneration()) return null
        if (diskHit) return { post: diskHit as BoardPostRecord, allPosts: synced.posts, deduplicated: true }
      }
    }
    const diskHead = synced.authoritativeHead
      ? synced.headSeq
      : readBoardHeadSeqFromDisk(state.location.swarmDir)
    const nextSeq = Math.max(synced.headSeq, diskHead, state.boardSeqKnown) + 1
    const next: BoardPostRecord = {
      seq: nextSeq,
      agent: input.agent,
      channel,
      text: input.text,
      time: formatBoardTimestamp(),
      ...(input.kind ? { kind: input.kind } : {}),
      ...(input.control ? { control: input.control } : {}),
      request_id: cleanReqId ?? randomUUID(),
    }
    const line = `${JSON.stringify(next)}\n`
    const writtenBytes = appendBoardLineNoSymlink(state.location.swarmDir, line, {
      onRecordOffset: input.onRecordedOffset,
    })
    const allPosts = host.boardCache.recordAppendedPost(
      state.location.swarmDir,
      next,
      writtenBytes,
    )
    return { post: next, allPosts, deduplicated: false }
  })
  if (!writeRes) return null
  const posterRt = state.workers.get(writeRes.post.agent.trim().toLowerCase())
  if (posterRt && writeRes.post.seq > posterRt.lastOwnPostSeq) {
    posterRt.lastOwnPostSeq = writeRes.post.seq
  }
  if (!writeRes.deduplicated) {
    notifyUnseenPostsOp(host, state, writeRes.allPosts, expectedGen)
  }
  return writeRes.post
}

export async function postGatewayStallAlertOp(
  host: RemoteSwarmOpsHost,
  sessionKey: string,
  alert: { target: string; channel?: string; message: string; reason?: string; attempt?: number },
): Promise<BoardPostRecord | null> {
  const state = host.sessions.get(sessionKey.trim())
  if (!state || state.shuttingDown) return null
  const expectedGen = state.interruptGeneration
  const cleanTarget = alert.target.trim().toLowerCase()
  if (!cleanTarget || cleanTarget === 'all') return null
  const cachedRoster = host.rosterCache.read(state.location, {
    defaultModel: state.model,
    sessionKey: state.sessionKey,
    workspaceCwd: state.workspaceCwd,
  })
  const roster =
    cachedRoster ??
    readOrInitRosterStrict(state.location, {
      model: state.model,
      sessionKey: state.sessionKey,
      workspaceCwd: state.workspaceCwd,
    }).roster
  const targetRec = roster.members[cleanTarget]
  if (cleanTarget !== 'coordinator' && (!targetRec || targetRec.killed)) return null
  const requestedCh = (alert.channel ?? 'main').trim() || 'main'
  const channel = roster.channels[requestedCh]?.archived ? 'main' : requestedCh
  const text = alert.message.trim()
  if (!text) return null

  const stallControl = {
    kind: 'stall',
    action: 'stall',
    status: 'confirmed',
    target: cleanTarget,
    ...(alert.reason ? { reason: alert.reason } : {}),
    ...(alert.attempt !== undefined ? { attempt: alert.attempt } : {}),
  }
  return appendBoardPostOp(host, state, {
    agent: GATEWAY_STALL_MONITOR_AGENT,
    channel,
    text,
    kind: 'control',
    control: stallControl,
    requestId: randomUUID(),
    expectedGeneration: expectedGen,
  })
}

function recordWakeReceipt(state: SwarmSessionState, seq: number, woken: readonly string[]): void {
  if (woken.length === 0) return
  state.recentWakeReceipts.delete(seq)
  state.recentWakeReceipts.set(seq, woken)
  if (state.recentWakeReceipts.size > 64) {
    const oldest = state.recentWakeReceipts.keys().next().value
    if (oldest !== undefined) state.recentWakeReceipts.delete(oldest)
  }
}

export function notifyUnseenPostsOp(
  host: RemoteSwarmOpsHost,
  state: SwarmSessionState,
  allPosts: BoardPostRecord[],
  expectedGeneration?: number,
): string[] {
  const allWoken: string[] = []
  if (allPosts.length > 0 && state.boardSeqKnown < allPosts[0]!.seq - 1) {
    for (;;) {
      const prevCursor = state.boardSeqKnown
      const page = host.boardCache.querySinceSeq(state.location.swarmDir, prevCursor, {
        maxPosts: 256,
      })
      if (page.posts.length === 0) break
      for (const post of page.posts) {
        if (post.seq <= state.boardSeqKnown) continue
        state.boardSeqKnown = Math.max(state.boardSeqKnown, post.seq)
        allWoken.push(...host.notifyAfterBoardPost(state, post, page.posts, expectedGeneration))
      }
      if (!page.hasMore || page.lastScannedSeq <= prevCursor) break
      state.boardSeqKnown = Math.max(state.boardSeqKnown, page.lastScannedSeq)
    }
    return allWoken
  }
  for (const post of allPosts) {
    if (post.seq <= state.boardSeqKnown) continue
    state.boardSeqKnown = Math.max(state.boardSeqKnown, post.seq)
    allWoken.push(...host.notifyAfterBoardPost(state, post, allPosts, expectedGeneration))
  }
  return allWoken
}

function matchesWakeTarget(memberName: string, targetLower: string): boolean {
  const ml = memberName.toLowerCase()
  return ml === targetLower || (ml.startsWith(`${targetLower}-`) && /^\d+$/.test(ml.slice(targetLower.length + 1)))
}

export function onExternalBoardWriteOp(
  host: RemoteSwarmOpsHost,
  sessionKey: string,
  opts?: { seq?: number; target?: string },
): { woke: boolean; wokenMembers: string[] } {
  const state = host.sessions.get(sessionKey.trim())
  if (!state || state.shuttingDown) return { woke: false, wokenMembers: [] }
  const freshWoken = notifyUnseenPostsOp(host, state, host.boardCache.sync(state.location.swarmDir).posts)
  const wokenMembers = opts?.seq !== undefined ? [...(state.recentWakeReceipts.get(opts.seq) ?? [])] : freshWoken
  const targetLower = opts?.target?.trim().toLowerCase()
  const woke =
    !targetLower || targetLower === 'all'
      ? wokenMembers.length > 0
      : wokenMembers.some((m) => matchesWakeTarget(m, targetLower))
  return { woke, wokenMembers }
}

function shouldWakeWaiterForPost(
  waiter: WaiterEntry,
  post: BoardPostRecord,
  roster: RosterFile,
  trustedStallTarget: string | null,
  mentions: readonly string[],
): boolean {
  if (post.seq <= waiter.since) return false
  if (post.agent.toLowerCase() === waiter.memberName.toLowerCase()) return false
  if (waiter.channel && waiter.channel !== '*' && post.channel !== waiter.channel) return false
  const memberChannels = roster.members[waiter.memberName]?.channels ?? ['main']
  const isBrief = isBriefPostRecord(post)
  const mentioned = trustedStallTarget
    ? waiter.memberName.toLowerCase() === trustedStallTarget
    : mentions.some((m) =>
        memberMatchesMention(waiter.memberName, m, memberChannels, post.channel, {
          exactMemberOnly: isBrief,
        }),
      )
  if (trustedStallTarget || waiter.mentionsOnly || isBrief) return mentioned
  const inChannel =
    waiter.memberName === 'coordinator' ||
    post.channel === 'main' ||
    memberChannels.includes(post.channel)
  return inChannel || mentioned
}

function wakeMatchingWaiters(
  host: RemoteSwarmOpsHost,
  state: SwarmSessionState,
  post: BoardPostRecord,
  roster: RosterFile,
  trustedStallTarget: string | null,
  mentions: readonly string[],
  preloadedPosts?: BoardPostRecord[],
): string[] {
  const wokenMembers: string[] = []
  void preloadedPosts

  for (const waiter of [...state.waiters]) {
    if (!shouldWakeWaiterForPost(waiter, post, roster, trustedStallTarget, mentions)) continue
    const memberChannels = roster.members[waiter.memberName]?.channels ?? ['main']
    try {
      if (waiter.since === post.seq - 1) {
        const headSeq = Math.max(state.boardSeqKnown, post.seq)
        waiter.resolve({
          woke: true,
          posts: [post],
          headSeq,
          nextSince: headSeq,
          hasMore: false,
          reason: 'new_post',
        })
        wokenMembers.push(waiter.memberName)
        continue
      }
      const queried = host.boardCache.querySinceSeq(state.location.swarmDir, waiter.since, {
        maxPosts: 256,
        filter: (p) =>
          matchesWaitFilterPost(p, {
            since: waiter.since,
            caller: waiter.memberName,
            channel: waiter.channel,
            mentionsOnly: waiter.mentionsOnly,
            memberChannels,
          }),
      })
      const headSeq = Math.max(queried.headSeq, state.boardSeqKnown, post.seq)
      const nextSince = queried.hasMore ? queried.lastScannedSeq : headSeq
      waiter.resolve({
        woke: true,
        posts: queried.posts,
        headSeq,
        nextSince,
        hasMore: queried.hasMore,
        reason: 'new_post',
      })
      wokenMembers.push(waiter.memberName)
    } catch (err) {
      waiter.reject(err)
    }
  }
  return wokenMembers
}

function wakeMatchingWorkers(
  host: RemoteSwarmOpsHost,
  state: SwarmSessionState,
  post: BoardPostRecord,
  roster: RosterFile,
  trustedStallTarget: string | null,
  mentions: readonly string[],
  wokenMembers: string[],
  expectedGeneration?: number,
): void {
  if (
    expectedGeneration !== undefined &&
    (state.shuttingDown || state.interruptGeneration !== expectedGeneration)
  ) {
    return
  }
  const isBrief = isBriefPostRecord(post)
  for (const [name, member] of Object.entries(roster.members)) {
    if (name === 'coordinator' || member.killed) continue
    if (name.toLowerCase() === post.agent.toLowerCase()) continue
    const channels = member.channels ?? ['main']
    const shouldWake = trustedStallTarget
      ? name.toLowerCase() === trustedStallTarget
      : mentions.some((m) =>
          memberMatchesMention(name, m, channels, post.channel, { exactMemberOnly: isBrief }),
        ) ||
        (!isBrief && member.wake_mode === 'all' && (post.channel === 'main' || channels.includes(post.channel)))
    if (shouldWake && host.scheduleWorkerRun(state, name, expectedGeneration, post.seq)) {
      wokenMembers.push(name)
    }
  }
}

export function notifyAfterBoardPostOp(
  host: RemoteSwarmOpsHost,
  state: SwarmSessionState,
  post: BoardPostRecord,
  preloadedPosts?: BoardPostRecord[],
  expectedGeneration?: number,
): string[] {
  // Ordinary board messages NEVER parse or execute kill directives (BLOCKER 4).
  let roster: RosterFile | null = null
  try {
    roster = host.rosterCache.read(state.location, {
      defaultModel: state.model,
      sessionKey: state.sessionKey,
      workspaceCwd: state.workspaceCwd,
    })
  } catch (err) {
    void err
    return []
  }
  if (!roster) return []

  const trustedStallTarget = trustedStallAlertTarget(post)
  const mentions = trustedStallTarget ? [trustedStallTarget] : extractEffectiveBoardMentions(post)
  const wokenMembers = wakeMatchingWaiters(
    host, state, post, roster, trustedStallTarget, mentions, preloadedPosts,
  )
  wakeMatchingWorkers(host, state, post, roster, trustedStallTarget, mentions, wokenMembers, expectedGeneration)
  recordWakeReceipt(state, post.seq, wokenMembers)
  return wokenMembers
}

export function checkIdleWaitersOp(host: RemoteSwarmOpsHost, state: SwarmSessionState): void {
  const anyRunning = [...state.workers.values()].some((w) => w.running)
  if (anyRunning) return
  for (const waiter of [...state.waiters]) {
    if (waiter.memberName !== 'coordinator') continue
    try {
      const queried = host.boardCache.querySinceSeq(state.location.swarmDir, waiter.since, { maxPosts: 256 })
      if (queried.posts.length > 0) {
        waiter.resolve({
          woke: true,
          posts: queried.posts,
          headSeq: queried.headSeq,
          nextSince: queried.hasMore ? queried.lastScannedSeq : queried.headSeq,
          hasMore: queried.hasMore,
          reason: 'workers_settled',
        })
      }
    } catch (err) {
      waiter.reject(err)
    }
  }
}

function matchesWaitFilterPost(
  p: BoardPostRecord,
  opts: {
    since: number
    caller: string
    channel?: string
    mentionsOnly: boolean
    memberChannels: string[]
  },
): boolean {
  const lowerCaller = opts.caller.toLowerCase()
  if (p.seq <= opts.since || p.agent.toLowerCase() === lowerCaller) return false
  if (opts.channel && opts.channel !== '*' && p.channel !== opts.channel) return false
  const stallTarget = trustedStallAlertTarget(p)
  if (stallTarget !== null) return stallTarget === lowerCaller
  const isBrief = isBriefPostRecord(p)
  const mentions = extractEffectiveBoardMentions(p)
  const mentioned = mentions.some((m) =>
    memberMatchesMention(opts.caller, m, opts.memberChannels, p.channel, {
      exactMemberOnly: isBrief,
    }),
  )
  if (opts.mentionsOnly || isBrief) return mentioned
  const inChannel =
    opts.caller === 'coordinator' ||
    p.channel === 'main' ||
    opts.memberChannels.includes(p.channel)
  return inChannel || mentioned
}

function waitInterruption(state: SwarmSessionState, epoch: SwarmWaitGeneration): WaiterResult | null {
  if (!state.shuttingDown && state.interruptGeneration === epoch.generation && epoch.reason === undefined) return null
  const reason = epoch.reason ?? (state.shuttingDown ? 'session_shutdown' : 'interrupted')
  return { woke: false, posts: [], headSeq: state.boardSeqKnown, reason }
}

function waitResponse(waited: WaiterResult) {
  return {
    ok: true,
    woke: waited.woke,
    head_seq: waited.headSeq,
    next_since: waited.nextSince ?? waited.headSeq,
    has_more: Boolean(waited.hasMore),
    posts: waited.posts,
    reason: waited.reason,
  }
}

function checkPostRegistrationWaitState(
  host: RemoteSwarmOpsHost,
  state: SwarmSessionState,
  opts: {
    caller: string
    since: number
    epoch: SwarmWaitGeneration
    matchSinglePost: (post: BoardPostRecord) => boolean
  },
): WaiterResult | null {
  const interrupted = waitInterruption(state, opts.epoch)
  if (interrupted) return interrupted
  const rechecked = host.boardCache.querySinceSeq(state.location.swarmDir, opts.since, {
    maxPosts: 256,
    filter: opts.matchSinglePost,
  })
  if (rechecked.posts.length > 0) {
    return {
      woke: true,
      posts: rechecked.posts,
      headSeq: rechecked.headSeq,
      nextSince: rechecked.hasMore ? rechecked.lastScannedSeq : rechecked.headSeq,
      hasMore: rechecked.hasMore,
      reason: 'already_available',
    }
  }
  if (opts.caller === 'coordinator' && ![...state.workers.values()].some((w) => w.running)) {
    const unseen = host.boardCache.querySinceSeq(state.location.swarmDir, opts.since, { maxPosts: 256 })
    return {
      woke: unseen.posts.length > 0,
      posts: unseen.posts,
      headSeq: unseen.headSeq,
      nextSince: unseen.hasMore ? unseen.lastScannedSeq : unseen.headSeq,
      hasMore: unseen.hasMore,
      reason: unseen.posts.length > 0 ? 'workers_settled' : 'no_working_members',
    }
  }
  return null
}

function awaitRegisteredBoardWaiter(
  host: RemoteSwarmOpsHost,
  state: SwarmSessionState,
  opts: {
    caller: string
    since: number
    mentionsOnly: boolean
    channel?: string
    timeoutMs: number
    epoch: SwarmWaitGeneration
    matchSinglePost: (post: BoardPostRecord) => boolean
  },
): Promise<WaiterResult> {
  return new Promise<WaiterResult>((resolveWait, rejectWait) => {
    let settled = false
    const settle = (res: WaiterResult) => {
      if (settled) return
      settled = true
      state.waiters.delete(entry)
      clearTimeout(timer)
      resolveWait(res)
    }
    const fail = (err: unknown) => {
      if (settled) return
      settled = true
      state.waiters.delete(entry)
      clearTimeout(timer)
      rejectWait(err)
    }
    const timer = setTimeout(() => {
      if (settled) return
      try {
        const cur = host.boardCache.querySinceSeq(state.location.swarmDir, opts.since, { maxPosts: 256 })
        settle({
          woke: false,
          posts: cur.posts,
          headSeq: cur.headSeq,
          nextSince: cur.hasMore ? cur.lastScannedSeq : cur.headSeq,
          hasMore: cur.hasMore,
          reason: 'timeout',
        })
      } catch (err) {
        fail(err)
      }
    }, opts.timeoutMs)
    timer.unref?.()
    const entry: WaiterEntry = {
      memberName: opts.caller,
      since: opts.since,
      mentionsOnly: opts.mentionsOnly,
      channel: opts.channel,
      resolve: settle,
      reject: fail,
      timer,
    }
    state.waiters.add(entry)
    try {
      const immediate = checkPostRegistrationWaitState(host, state, opts)
      if (immediate) settle(immediate)
    } catch (err) {
      fail(err)
    }
  })
}

export async function executeSwarmWaitTool(
  host: RemoteSwarmOpsHost,
  state: SwarmSessionState,
  caller: string,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const { since, mentionsOnly, channel, timeoutMs } = resolveSwarmWaitArgs(args)
  const epoch = state.waitGeneration ??= { generation: state.interruptGeneration }
  const roster = await host.readRoster(state)
  const interrupted = waitInterruption(state, epoch)
  if (interrupted) return waitResponse(interrupted)
  const memberChannels = roster.members[caller]?.channels ?? ['main']
  const matchSinglePost = (post: BoardPostRecord) =>
    matchesWaitFilterPost(post, { since, caller, channel, mentionsOnly, memberChannels })

  const existingMatch = host.boardCache.querySinceSeq(state.location.swarmDir, since, {
    maxPosts: 256,
    filter: matchSinglePost,
  })
  if (existingMatch.posts.length > 0) {
    return {
      ok: true,
      woke: true,
      head_seq: existingMatch.headSeq,
      next_since: existingMatch.hasMore ? existingMatch.lastScannedSeq : existingMatch.headSeq,
      has_more: existingMatch.hasMore,
      posts: existingMatch.posts,
      reason: 'already_available',
    }
  }
  const anyRunning = [...state.workers.values()].some((w) => w.running)
  if (!anyRunning && caller === 'coordinator') {
    const unseen = host.boardCache.querySinceSeq(state.location.swarmDir, since, { maxPosts: 256 })
    return {
      ok: true,
      woke: false,
      head_seq: unseen.headSeq,
      next_since: unseen.hasMore ? unseen.lastScannedSeq : unseen.headSeq,
      has_more: unseen.hasMore,
      posts: unseen.posts,
      reason: 'no_working_members',
    }
  }

  await host.mutateRoster(state, (r) => {
    if (waitInterruption(state, epoch)) return
    const m = r.members[caller]
    if (m && !m.killed) {
      m.phase = 'WAITING'
      m.wait_since = since
    }
  })

  let waited: WaiterResult
  try {
    waited = await awaitRegisteredBoardWaiter(host, state, {
      caller,
      since,
      mentionsOnly,
      channel,
      timeoutMs,
      epoch,
      matchSinglePost,
    })
  } finally {
    if (!state.shuttingDown) {
      try {
        await host.mutateRoster(state, (resumeRoster) => {
          const resumeMember = resumeRoster.members[caller]
          if (resumeMember?.phase === 'WAITING' && !resumeMember.killed) resumeMember.phase = 'RUNNING'
        })
      } catch (err) {
        void err
      }
    }
  }
  return waitResponse(waited)
}
