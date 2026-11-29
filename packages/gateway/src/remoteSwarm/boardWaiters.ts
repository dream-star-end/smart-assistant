/**
 * Board post append, gateway stall alerts, waiter wakeup fan-out, and `swarm_wait`
 * tool execution for RemoteSwarmRuntime.
 */
import { randomUUID } from 'node:crypto'
import { extractSwarmMentions } from '@openclaude/protocol'
import { GATEWAY_STALL_MONITOR_AGENT } from '../engine/swarmStallMonitor.js'
import {
  type BoardPostRecord,
  type RosterFile,
  appendBoardLineNoSymlink,
  formatBoardTimestamp,
  readBoardHeadSeqFromDisk,
  readBoardPostsFromDisk,
  readOrInitRosterStrict,
  readRosterStrict,
  withAsyncSwarmFileLock,
  withSwarmFileLockNonBlocking,
} from '../remoteSwarmLocks.js'
import {
  memberMatchesMention,
  resolveSwarmWaitArgs,
  trustedStallAlertTarget,
  type RemoteSwarmOpsHost,
  type SwarmSessionState,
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
    expectedGeneration?: number
  },
): Promise<BoardPostRecord | null> {
  const expectedGen = input.expectedGeneration
  const isStaleGeneration = () =>
    expectedGen !== undefined &&
    (state.shuttingDown || state.interruptGeneration !== expectedGen)
  if (isStaleGeneration()) return null
  const channel = (input.channel || 'main').trim() || 'main'
  const writeRes = await withAsyncSwarmFileLock(state.location, '.board.lock', () => {
    // B4: Re-check generation AFTER acquiring `.board.lock` so a Stop arriving while
    // queued on `.board.lock` prevents the stale brief post and worker wake.
    if (isStaleGeneration()) return null
    const existing = readBoardPostsFromDisk(state.location.swarmDir)
    const headSeq = readBoardHeadSeqFromDisk(state.location.swarmDir)
    const next: BoardPostRecord = {
      seq: headSeq + 1,
      agent: input.agent,
      channel,
      text: input.text,
      time: formatBoardTimestamp(),
      ...(input.kind ? { kind: input.kind } : {}),
      ...(input.control ? { control: input.control } : {}),
      request_id: randomUUID(),
    }
    appendBoardLineNoSymlink(state.location.swarmDir, `${JSON.stringify(next)}\n`)
    return { post: next, allPosts: [...existing, next] }
  })
  if (!writeRes) return null
  notifyUnseenPostsOp(host, state, writeRes.allPosts, expectedGen)
  return writeRes.post
}

export function postGatewayStallAlertOp(
  host: RemoteSwarmOpsHost,
  sessionKey: string,
  alert: { target: string; channel?: string; message: string; reason?: string; attempt?: number },
): BoardPostRecord | null {
  const state = host.sessions.get(sessionKey.trim())
  if (!state || state.shuttingDown) return null
  const cleanTarget = alert.target.trim().toLowerCase()
  if (!cleanTarget || cleanTarget === 'all') return null
  const { roster } = readOrInitRosterStrict(state.location, {
    model: state.model,
    sessionKey: state.sessionKey,
    workspaceCwd: state.workspaceCwd,
  })
  const targetRec = roster.members[cleanTarget]
  if (cleanTarget !== 'coordinator' && (!targetRec || targetRec.killed)) return null
  const requestedCh = (alert.channel ?? 'main').trim() || 'main'
  const channel = roster.channels[requestedCh]?.archived ? 'main' : requestedCh
  const text = alert.message.trim()
  if (!text) return null

  const { post, allPosts } = withSwarmFileLockNonBlocking(state.location, '.board.lock', () => {
    const existing = readBoardPostsFromDisk(state.location.swarmDir)
    const headSeq = readBoardHeadSeqFromDisk(state.location.swarmDir)
    const next: BoardPostRecord = {
      seq: headSeq + 1,
      agent: GATEWAY_STALL_MONITOR_AGENT,
      channel,
      text,
      time: formatBoardTimestamp(),
      kind: 'control',
      control: {
        kind: 'stall',
        target: cleanTarget,
        ...(alert.reason ? { reason: alert.reason } : {}),
        ...(alert.attempt !== undefined ? { attempt: alert.attempt } : {}),
      },
      request_id: randomUUID(),
    }
    appendBoardLineNoSymlink(state.location.swarmDir, `${JSON.stringify(next)}\n`)
    return { post: next, allPosts: [...existing, next] }
  })
  notifyUnseenPostsOp(host, state, allPosts)
  return post
}

function recordWakeReceipt(state: SwarmSessionState, seq: number, woken: readonly string[]): void {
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
  const freshWoken = notifyUnseenPostsOp(host, state, readBoardPostsFromDisk(state.location.swarmDir))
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
  const mentioned = trustedStallTarget
    ? waiter.memberName.toLowerCase() === trustedStallTarget
    : mentions.some((m) => memberMatchesMention(waiter.memberName, m, memberChannels, post.channel))
  if (trustedStallTarget || waiter.mentionsOnly) return mentioned
  const inChannel =
    waiter.memberName === 'coordinator' ||
    post.channel === 'main' ||
    memberChannels.includes(post.channel)
  return inChannel || mentioned
}

function wakeMatchingWaiters(
  state: SwarmSessionState,
  post: BoardPostRecord,
  roster: RosterFile,
  trustedStallTarget: string | null,
  mentions: readonly string[],
  preloadedPosts?: BoardPostRecord[],
): string[] {
  const wokenMembers: string[] = []
  let cachedAllPosts: BoardPostRecord[] | null = preloadedPosts ?? null
  let cachedHeadSeq: number | null =
    preloadedPosts !== undefined
      ? preloadedPosts.reduce((m, p) => Math.max(m, p.seq), post.seq)
      : null

  for (const waiter of [...state.waiters]) {
    if (!shouldWakeWaiterForPost(waiter, post, roster, trustedStallTarget, mentions)) continue
    state.waiters.delete(waiter)
    clearTimeout(waiter.timer)
    if (waiter.since === post.seq - 1 && !cachedAllPosts) {
      waiter.resolve({
        woke: true,
        posts: [post],
        headSeq: Math.max(state.boardSeqKnown, post.seq),
        reason: 'new_post',
      })
      wokenMembers.push(waiter.memberName)
      continue
    }
    if (cachedAllPosts === null) {
      cachedAllPosts = readBoardPostsFromDisk(state.location.swarmDir)
    }
    if (cachedHeadSeq === null) {
      cachedHeadSeq = cachedAllPosts.reduce((m, p) => Math.max(m, p.seq), post.seq)
    }
    waiter.resolve({
      woke: true,
      posts: cachedAllPosts.filter((p) => p.seq > waiter.since),
      headSeq: cachedHeadSeq,
      reason: 'new_post',
    })
    wokenMembers.push(waiter.memberName)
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
  for (const [name, member] of Object.entries(roster.members)) {
    if (name === 'coordinator' || member.killed) continue
    if (name.toLowerCase() === post.agent.toLowerCase()) continue
    const channels = member.channels ?? ['main']
    const shouldWake = trustedStallTarget
      ? name.toLowerCase() === trustedStallTarget
      : mentions.some((m) => memberMatchesMention(name, m, channels, post.channel)) ||
        (member.wake_mode === 'all' && (post.channel === 'main' || channels.includes(post.channel)))
    if (shouldWake && host.scheduleWorkerRun(state, name, expectedGeneration)) {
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
    roster = readRosterStrict(state.location, {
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
  const mentions = trustedStallTarget ? [trustedStallTarget] : extractSwarmMentions(post.text)
  const wokenMembers = wakeMatchingWaiters(state, post, roster, trustedStallTarget, mentions, preloadedPosts)
  wakeMatchingWorkers(host, state, post, roster, trustedStallTarget, mentions, wokenMembers, expectedGeneration)
  recordWakeReceipt(state, post.seq, wokenMembers)
  return wokenMembers
}

export function checkIdleWaitersOp(state: SwarmSessionState): void {
  const anyRunning = [...state.workers.values()].some((w) => w.running)
  if (anyRunning) return
  let allPosts: BoardPostRecord[]
  try {
    allPosts = readBoardPostsFromDisk(state.location.swarmDir)
  } catch (err) {
    void err
    return
  }
  const headSeq = allPosts.reduce((m, p) => Math.max(m, p.seq), 0)
  for (const waiter of [...state.waiters]) {
    if (waiter.memberName !== 'coordinator') continue
    const delta = allPosts.filter((p) => p.seq > waiter.since)
    if (delta.length > 0) {
      state.waiters.delete(waiter)
      clearTimeout(waiter.timer)
      waiter.resolve({ woke: true, posts: delta, headSeq, reason: 'workers_settled' })
    }
  }
}

function filterWaitPosts(
  posts: readonly BoardPostRecord[],
  opts: {
    since: number
    caller: string
    channel?: string
    mentionsOnly: boolean
    memberChannels: string[]
  },
): BoardPostRecord[] {
  const lowerCaller = opts.caller.toLowerCase()
  return posts.filter((p) => {
    if (p.seq <= opts.since || p.agent.toLowerCase() === lowerCaller) return false
    if (opts.channel && opts.channel !== '*' && p.channel !== opts.channel) return false
    const stallTarget = trustedStallAlertTarget(p)
    if (stallTarget !== null) return stallTarget === lowerCaller
    const mentions = extractSwarmMentions(p.text)
    const mentioned = mentions.some((m) =>
      memberMatchesMention(opts.caller, m, opts.memberChannels, p.channel),
    )
    if (opts.mentionsOnly) return mentioned
    const inChannel =
      opts.caller === 'coordinator' ||
      p.channel === 'main' ||
      opts.memberChannels.includes(p.channel)
    return inChannel || mentioned
  })
}

function checkPostRegistrationWaitState(
  state: SwarmSessionState,
  opts: {
    caller: string
    since: number
    waitStartGen: number
    matchWaitPosts: (posts: readonly BoardPostRecord[]) => BoardPostRecord[]
  },
): WaiterResult | null {
  if (state.shuttingDown) {
    return { woke: false, posts: [], headSeq: state.boardSeqKnown, reason: 'session_shutdown' }
  }
  if (state.interruptGeneration !== opts.waitStartGen) {
    return { woke: false, posts: [], headSeq: state.boardSeqKnown, reason: 'interrupted' }
  }
  const rechecked = readBoardPostsFromDisk(state.location.swarmDir)
  const recheckHead = rechecked.reduce((m, p) => Math.max(m, p.seq), 0)
  const recheckMatched = opts.matchWaitPosts(rechecked)
  if (recheckMatched.length > 0) {
    return { woke: true, posts: recheckMatched, headSeq: recheckHead, reason: 'already_available' }
  }
  if (opts.caller === 'coordinator' && ![...state.workers.values()].some((w) => w.running)) {
    const delta = rechecked.filter((p) => p.seq > opts.since)
    return {
      woke: delta.length > 0,
      posts: delta,
      headSeq: recheckHead,
      reason: delta.length > 0 ? 'workers_settled' : 'no_working_members',
    }
  }
  return null
}

function awaitRegisteredBoardWaiter(
  state: SwarmSessionState,
  opts: {
    caller: string
    since: number
    mentionsOnly: boolean
    channel?: string
    timeoutMs: number
    waitStartGen: number
    matchWaitPosts: (posts: readonly BoardPostRecord[]) => BoardPostRecord[]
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
        const cur = readBoardPostsFromDisk(state.location.swarmDir)
        settle({
          woke: false,
          posts: cur.filter((p) => p.seq > opts.since),
          headSeq: cur.reduce((m, p) => Math.max(m, p.seq), 0),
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
      timer,
    }
    state.waiters.add(entry)
    try {
      const immediate = checkPostRegistrationWaitState(state, opts)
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
  const roster = await host.readRoster(state)
  const memberChannels = roster.members[caller]?.channels ?? ['main']
  const matchWaitPosts = (posts: readonly BoardPostRecord[]) =>
    filterWaitPosts(posts, { since, caller, channel, mentionsOnly, memberChannels })

  const existing = readBoardPostsFromDisk(state.location.swarmDir)
  const headSeq = existing.reduce((m, p) => Math.max(m, p.seq), 0)
  const alreadyMatching = matchWaitPosts(existing)
  if (alreadyMatching.length > 0) {
    return { ok: true, woke: true, head_seq: headSeq, posts: alreadyMatching, reason: 'already_available' }
  }
  const anyRunning = [...state.workers.values()].some((w) => w.running)
  if (!anyRunning && caller === 'coordinator') {
    return {
      ok: true,
      woke: false,
      head_seq: headSeq,
      posts: existing.filter((p) => p.seq > since),
      reason: 'no_working_members',
    }
  }

  const waitStartGen = state.interruptGeneration
  await host.mutateRoster(state, (r) => {
    const m = r.members[caller]
    if (m && !m.killed) {
      m.phase = 'WAITING'
      m.wait_since = since
    }
  })

  let waited: WaiterResult
  try {
    waited = await awaitRegisteredBoardWaiter(state, {
      caller,
      since,
      mentionsOnly,
      channel,
      timeoutMs,
      waitStartGen,
      matchWaitPosts,
    })
  } finally {
    if (!state.shuttingDown) {
      try {
        await host.mutateRoster(state, (resumeRoster) => {
          const resumeMember = resumeRoster.members[caller]
          if (resumeMember && !resumeMember.killed) resumeMember.phase = 'RUNNING'
        })
      } catch (err) {
        void err
      }
    }
  }
  return {
    ok: true,
    woke: waited.woke,
    head_seq: waited.headSeq,
    posts: waited.posts,
    reason: waited.reason,
  }
}
