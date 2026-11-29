/**
 * Worker slot semaphore, background scheduling, and turn execution loop for RemoteSwarmRuntime.
 */
import { createHash, randomBytes } from 'node:crypto'
import {
  type BoardPostRecord,
  type RosterMemberRecord,
  readBoardPostsFromDisk,
  readBoardPostsSinceSeq,
} from '../remoteSwarmLocks.js'
import {
  resolveRemoteSwarmMemberModel,
  resolveWorkerTurnEffort,
} from '../remoteSwarmModelPolicy.js'
import {
  buildWorkerPrompt,
  isAbortInterruptReason,
  isPostRelevantForWorker,
  type RemoteSwarmOpsHost,
  type RemoteSwarmWorkerTurnResult,
  type SwarmSessionState,
  type WorkerRuntimeState,
} from './types.js'

export async function acquireWorkerSlotOp(
  host: RemoteSwarmOpsHost,
  state: SwarmSessionState,
  signal: AbortSignal,
): Promise<boolean> {
  if (signal.aborted || state.shuttingDown) return false
  const active = host.getActiveWorkerSlots()
  if (active < host.maxParallelWorkers) {
    host.setActiveWorkerSlots(active + 1)
    return true
  }
  return new Promise<boolean>((resolveSlot) => {
    const wake = () => {
      signal.removeEventListener('abort', onAbort)
      if (signal.aborted || state.shuttingDown) {
        resolveSlot(false)
        return
      }
      host.setActiveWorkerSlots(host.getActiveWorkerSlots() + 1)
      resolveSlot(true)
    }
    const onAbort = () => {
      const idx = host.slotQueue.indexOf(wake)
      if (idx >= 0) host.slotQueue.splice(idx, 1)
      resolveSlot(false)
    }
    signal.addEventListener('abort', onAbort, { once: true })
    host.slotQueue.push(wake)
  })
}

export function releaseWorkerSlotOp(host: RemoteSwarmOpsHost): void {
  host.setActiveWorkerSlots(Math.max(0, host.getActiveWorkerSlots() - 1))
  while (host.getActiveWorkerSlots() < host.maxParallelWorkers && host.slotQueue.length > 0) {
    const next = host.slotQueue.shift()
    if (next) next()
  }
}

export function handleBackgroundWorkerFatalOp(
  host: RemoteSwarmOpsHost,
  state: SwarmSessionState,
  rt: WorkerRuntimeState,
  err: unknown,
): void {
  const msg = err instanceof Error ? err.message : String(err)
  if (rt.lastKnownConvId) {
    rt.stepCounter += 1
    host.appendTranscriptStep(state, rt.lastKnownConvId, rt.stepCounter, {
      type: 'ERROR',
      status: 'ERROR',
      error: msg,
    })
  }
  // Wake waiting coordinators on this session so a background roster/IO fault never hangs them.
  for (const waiter of [...state.waiters]) {
    if (waiter.memberName !== 'coordinator') continue
    state.waiters.delete(waiter)
    clearTimeout(waiter.timer)
    waiter.resolve({
      woke: false,
      posts: [],
      headSeq: state.boardSeqKnown,
      reason: `worker_error:${rt.name}`,
    })
  }
}

function ensureWorkerRuntimeState(
  state: SwarmSessionState,
  workerName: string,
): WorkerRuntimeState {
  const existing = state.workers.get(workerName)
  if (existing) return existing
  const cleanName = workerName.replace(/[^a-zA-Z0-9_-]/g, '_')
  const suffix = createHash('sha256')
    .update(`${state.sessionKey}:${workerName}`, 'utf8')
    .digest('hex')
    .slice(0, 12)
  const sessionSlug = `${suffix}_${cleanName}`
  const created: WorkerRuntimeState = {
    name: workerName,
    sessionSlug,
    workerSessionKey: `agent:${state.parentAgentId}:swarm:dm:${sessionSlug}_r0`,
    turnSeq: 0,
    running: false,
    pendingWake: false,
    runGeneration: state.interruptGeneration,
    abortController: null,
    runPromise: null,
    stepCounter: 0,
  }
  state.workers.set(workerName, created)
  return created
}

export function scheduleWorkerRunOp(
  host: RemoteSwarmOpsHost,
  state: SwarmSessionState,
  workerName: string,
  expectedGeneration?: number,
): boolean {
  if (state.shuttingDown || !host.getExecutor()) return false
  if (expectedGeneration !== undefined && state.interruptGeneration !== expectedGeneration) return false
  const rt = ensureWorkerRuntimeState(state, workerName)
  if (rt.running) {
    rt.pendingWake = true
    return true
  }
  // B4: Bind cancelable generation & AbortController synchronously BEFORE any await.
  const myGeneration = state.interruptGeneration
  const runAc = new AbortController()
  rt.running = true
  rt.pendingWake = false
  rt.runGeneration = myGeneration
  rt.abortController = runAc
  // B8: Catch all background rejections at the scheduling boundary so a roster/IO fault
  // NEVER escapes as an unhandledRejection and crashes the Gateway process.
  const run = runWorkerLoopOp(host, state, rt, myGeneration, runAc)
    .catch((err) => {
      handleBackgroundWorkerFatalOp(host, state, rt, err)
    })
    .finally(() => {
      if (rt.runPromise === run) rt.runPromise = null
    })
  rt.runPromise = run
  return true
}

type PollOutcome =
  | { kind: 'stop' }
  | { kind: 'continue' }
  | {
      kind: 'run'
      member: RosterMemberRecord
      relevant: BoardPostRecord[]
      consumedSeq: number
      hasMore: boolean
    }

async function pollWorkerUnreadBatch(
  host: RemoteSwarmOpsHost,
  state: SwarmSessionState,
  rt: WorkerRuntimeState,
  isCancelled: () => boolean,
): Promise<PollOutcome> {
  const roster = await host.readRoster(state)
  if (isCancelled()) return { kind: 'stop' }
  const member = roster.members[rt.name]
  if (!member || member.killed) return { kind: 'stop' }
  rt.lastKnownConvId = member.conversation_id

  const batch = readBoardPostsSinceSeq(state.location.swarmDir, member.last_read_seq ?? 0, {
    maxPosts: 256,
  })
  const unread = batch.posts
  if (unread.length === 0 && !rt.pendingWake) return { kind: 'stop' }
  rt.pendingWake = false

  const relevant = unread.filter((p) => isPostRelevantForWorker(p, rt.name, member))
  const consumedSeq = unread.reduce((m, p) => Math.max(m, p.seq), member.last_read_seq ?? 0)
  if (relevant.length === 0) {
    if (isCancelled()) return { kind: 'stop' }
    await host.mutateRoster(state, (r) => {
      const m = r.members[rt.name]
      if (m && !m.killed) m.last_read_seq = Math.max(m.last_read_seq ?? 0, consumedSeq)
    })
    return batch.hasMore ? { kind: 'continue' } : { kind: 'stop' }
  }
  return { kind: 'run', member, relevant, consumedSeq, hasMore: batch.hasMore }
}

async function markWorkerRunningForTurn(
  host: RemoteSwarmOpsHost,
  state: SwarmSessionState,
  rt: WorkerRuntimeState,
  consumedSeq: number,
  isCancelled: () => boolean,
): Promise<RosterMemberRecord | null> {
  return host.mutateRoster(state, (freshRoster) => {
    if (isCancelled()) return null
    const m = freshRoster.members[rt.name]
    if (!m || m.killed) return null
    if (m.workspace?.path && m.workspace.mode !== 'inherit' && !host.pathExists(m.workspace.path)) {
      throw new Error(`SWARM_WORKTREE_MISSING:${m.workspace.path}`)
    }
    m.phase = 'RUNNING'
    m.last_read_seq = Math.max(m.last_read_seq ?? 0, consumedSeq)
    return { ...m, channels: [...(m.channels ?? ['main'])] }
  })
}

async function invokeWorkerTurnExecutor(
  host: RemoteSwarmOpsHost,
  state: SwarmSessionState,
  rt: WorkerRuntimeState,
  freshMember: RosterMemberRecord,
  relevant: readonly BoardPostRecord[],
  turnSessionKey: string,
  turnNonce: string,
  workerCallerToken: string,
  runAc: AbortController,
  isCancelled: () => boolean,
): Promise<RemoteSwarmWorkerTurnResult> {
  const workerPrompt = buildWorkerPrompt(rt.name, freshMember, state.workspaceCwd, relevant)
  const targetCwd = freshMember.workspace?.path || state.workspaceCwd
  const verifiedWorkerModel = resolveRemoteSwarmMemberModel(freshMember.model || state.model, {
    defaultModel: state.model,
    defaultEffort: state.effort,
    allowedModels: state.allowedModels,
  })
  let emittedErrorThisTurn = false
  const result = await host.getExecutor()!.runWorkerTurn({
    coordinatorSessionKey: state.sessionKey,
    workerSessionKey: turnSessionKey,
    workerName: rt.name,
    workerTurnSeq: rt.turnSeq,
    workerTurnNonce: turnNonce,
    workerConversationId: freshMember.conversation_id,
    parentAgentId: state.parentAgentId,
    allowedToolsets: state.allowedToolsets,
    callerToken: workerCallerToken,
    model: verifiedWorkerModel.canonicalModel,
    effort: resolveWorkerTurnEffort(freshMember, state.effort),
    workspaceCwd: targetCwd,
    prompt: workerPrompt,
    signal: runAc.signal,
    onTelemetry: (ev) => {
      if (ev.type === 'ERROR' || ev.status === 'ERROR') emittedErrorThisTurn = true
      rt.stepCounter += 1
      host.appendTranscriptStep(state, freshMember.conversation_id, rt.stepCounter, ev)
    },
  })
  if (result.error && !emittedErrorThisTurn && !isCancelled()) {
    rt.stepCounter += 1
    host.appendTranscriptStep(state, freshMember.conversation_id, rt.stepCounter, {
      type: 'ERROR',
      status: 'ERROR',
      error: result.error,
    })
  }
  return result
}

async function settleWorkerTurnSuccess(
  host: RemoteSwarmOpsHost,
  state: SwarmSessionState,
  rt: WorkerRuntimeState,
  consumedSeq: number,
  myGeneration: number,
  result: RemoteSwarmWorkerTurnResult,
  isCancelled: () => boolean,
): Promise<boolean> {
  const afterPosts = readBoardPostsFromDisk(state.location.swarmDir)
  const ownPostsDuringTurn = afterPosts.filter(
    (p) => p.seq > consumedSeq && p.agent.toLowerCase() === rt.name.toLowerCase(),
  )
  const latestRoster = await host.readRoster(state)
  if (isCancelled()) return false
  const latestMember = latestRoster.members[rt.name]
  if (!latestMember || latestMember.killed) return true

  let postedFallbackSeq = 0
  if (ownPostsDuringTurn.length === 0) {
    const fallbackText = result.error
      ? `@coordinator [worker-error] ${result.error}`
      : result.text.trim()
        ? `@coordinator ${result.text.trim().slice(0, 6000)}`
        : '@coordinator 已完成本轮执行（无额外文本输出）。'
    const preferredChannel =
      (latestMember.channels ?? ['main']).find(
        (c) => c !== 'main' && latestRoster.channels[c] && !latestRoster.channels[c]?.archived,
      ) ?? 'main'
    const posted = await host.appendBoardPost(state, {
      agent: rt.name,
      channel: preferredChannel,
      text: fallbackText,
      expectedGeneration: myGeneration,
    })
    if (!posted) return false
    postedFallbackSeq = posted.seq
  }
  await host.mutateRoster(state, (refreshedRoster) => {
    const refreshedMember = refreshedRoster.members[rt.name]
    if (!refreshedMember || refreshedMember.killed) return
    refreshedMember.phase = isCancelled() ? 'STOPPED' : 'WAITING'
    refreshedMember.wait_since = Math.max(
      consumedSeq,
      postedFallbackSeq,
      ...ownPostsDuringTurn.map((p) => p.seq),
    )
    refreshedMember.last_read_seq = Math.max(refreshedMember.last_read_seq ?? 0, consumedSeq)
  })
  return true
}

async function handleWorkerTurnFailure(
  host: RemoteSwarmOpsHost,
  state: SwarmSessionState,
  rt: WorkerRuntimeState,
  activeMemberConvId: string | null,
  myGeneration: number,
  err: unknown,
  isCancelled: () => boolean,
): Promise<void> {
  const msg = err instanceof Error ? err.message : String(err)
  if (isCancelled()) return
  try {
    let convId = activeMemberConvId
    let shouldPostFallback = false
    await host.mutateRoster(state, (errRoster) => {
      const errMember = errRoster.members[rt.name]
      if (!errMember) return
      convId = errMember.conversation_id
      if (!errMember.killed && !isCancelled()) {
        errMember.phase = 'WAITING'
        shouldPostFallback = true
      }
    })
    if (convId) {
      rt.stepCounter += 1
      host.appendTranscriptStep(state, convId, rt.stepCounter, {
        type: 'ERROR',
        status: 'ERROR',
        error: msg,
      })
    }
    if (shouldPostFallback && !isCancelled()) {
      await host.appendBoardPost(state, {
        agent: rt.name,
        channel: 'main',
        text: `@coordinator [worker-error] ${msg.slice(0, 500)}`,
        expectedGeneration: myGeneration,
      })
    }
  } catch (reportErr) {
    // Best-effort error reporting if roster itself is corrupt/unavailable.
    void reportErr
  }
}

async function executeWorkerTurnWithSlot(
  host: RemoteSwarmOpsHost,
  state: SwarmSessionState,
  rt: WorkerRuntimeState,
  batch: Extract<PollOutcome, { kind: 'run' }>,
  myGeneration: number,
  runAc: AbortController,
  isCancelled: () => boolean,
): Promise<boolean> {
  rt.turnSeq += 1
  const turnNonce = randomBytes(4).toString('hex')
  const turnSessionKey = `agent:${state.parentAgentId}:swarm:dm:${rt.sessionSlug}_r${rt.turnSeq}_${turnNonce}`
  rt.workerSessionKey = turnSessionKey
  const workerCallerToken = host.mintCallerToken(state.sessionKey, rt.name)
  host.setMcpContext(turnSessionKey, {
    coordinatorSessionKey: state.sessionKey,
    memberName: rt.name,
    callerToken: workerCallerToken,
  })
  let activeMemberConvId: string | null = batch.member.conversation_id
  try {
    const freshMember = await markWorkerRunningForTurn(host, state, rt, batch.consumedSeq, isCancelled)
    if (!freshMember || isCancelled()) return false
    activeMemberConvId = freshMember.conversation_id
    rt.lastKnownConvId = freshMember.conversation_id
    rt.stepCounter += 1
    host.appendTranscriptStep(state, freshMember.conversation_id, rt.stepCounter, {
      type: 'USER_INPUT',
      status: 'DONE',
    })
    if (isCancelled()) return false
    const result = await invokeWorkerTurnExecutor(
      host, state, rt, freshMember, batch.relevant, turnSessionKey, turnNonce, workerCallerToken, runAc, isCancelled,
    )
    if (isCancelled()) return false
    return await settleWorkerTurnSuccess(host, state, rt, batch.consumedSeq, myGeneration, result, isCancelled)
  } catch (err) {
    await handleWorkerTurnFailure(host, state, rt, activeMemberConvId, myGeneration, err, isCancelled)
    return !isCancelled()
  } finally {
    host.deleteMcpContext(turnSessionKey)
    releaseWorkerSlotOp(host)
  }
}

async function hasMoreUnreadAfterTurn(
  host: RemoteSwarmOpsHost,
  state: SwarmSessionState,
  rt: WorkerRuntimeState,
  batchHasMore: boolean,
  isCancelled: () => boolean,
): Promise<boolean> {
  const postTurnRoster = await host.readRoster(state)
  if (isCancelled()) return false
  const postTurnMember = postTurnRoster.members[rt.name]
  if (!postTurnMember || postTurnMember.killed) return false
  if (rt.pendingWake || batchHasMore) return true
  const peek = readBoardPostsSinceSeq(state.location.swarmDir, postTurnMember.last_read_seq ?? 0, {
    maxPosts: 1,
    filter: (p) => p.agent.toLowerCase() !== rt.name.toLowerCase(),
  })
  return peek.posts.length > 0
}

async function teardownWorkerLoop(
  host: RemoteSwarmOpsHost,
  state: SwarmSessionState,
  rt: WorkerRuntimeState,
  myGeneration: number,
  runAc: AbortController,
  lastInterrupted: boolean,
): Promise<void> {
  rt.running = false
  if (rt.abortController === runAc) rt.abortController = null
  try {
    await host.mutateRoster(state, (settleRoster) => {
      const settleMember = settleRoster.members[rt.name]
      if (settleMember && !settleMember.killed && settleMember.phase === 'RUNNING') {
        settleMember.phase = lastInterrupted ? 'STOPPED' : 'WAITING'
      }
    })
  } catch (err) {
    void err
  }
  host.checkIdleWaiters(state)
  // Re-schedule when a wake arrived either after an interrupt (new generation) or in the
  // same-generation microtask gap right before `rt.running = false`.
  if (!state.shuttingDown && rt.pendingWake) {
    host.scheduleWorkerRun(state, rt.name)
  }
}

export async function runWorkerLoopOp(
  host: RemoteSwarmOpsHost,
  state: SwarmSessionState,
  rt: WorkerRuntimeState,
  myGeneration: number,
  runAc: AbortController,
): Promise<void> {
  let lastInterrupted = false
  const isCancelled = (): boolean => {
    if (state.interruptGeneration !== myGeneration || isAbortInterruptReason(runAc.signal)) {
      lastInterrupted = true
      return true
    }
    return state.shuttingDown || runAc.signal.aborted
  }
  try {
    while (!isCancelled()) {
      const polled = await pollWorkerUnreadBatch(host, state, rt, isCancelled)
      if (polled.kind === 'stop') return
      if (polled.kind === 'continue') continue
      if (isCancelled()) return
      const gotSlot = await acquireWorkerSlotOp(host, state, runAc.signal)
      if (!gotSlot || isCancelled()) {
        if (gotSlot) releaseWorkerSlotOp(host)
        return
      }
      const keepLooping = await executeWorkerTurnWithSlot(
        host, state, rt, polled, myGeneration, runAc, isCancelled,
      )
      if (!keepLooping || isCancelled()) break
      if (!(await hasMoreUnreadAfterTurn(host, state, rt, polled.hasMore, isCancelled))) break
    }
  } catch (err) {
    if (!isCancelled()) handleBackgroundWorkerFatalOp(host, state, rt, err)
  } finally {
    await teardownWorkerLoop(host, state, rt, myGeneration, runAc, lastInterrupted)
  }
}
