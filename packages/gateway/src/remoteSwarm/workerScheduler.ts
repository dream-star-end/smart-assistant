/**
 * Worker slot semaphore, background scheduling, and turn execution loop for RemoteSwarmRuntime.
 */
import { createHash, randomBytes } from 'node:crypto'
import {
  drainWorkerPendingReleases,
  isMutatingTelemetryTool,
  capturePreTurnWorktreeSnapshot,
  isPolicyTightenedReadOnlyAbort,
  queryWorkerOwnPostsSinceSeq,
  type PreTurnWorktreeSnapshot,
  readSafeBoardHeadSeq,
  recoverPolicyTightenedTurnOp,
} from './workerPolicyTightenRecovery.js'

export { drainWorkerPendingReleases }
import { awaitSwarmMemoryGate } from '../cgroupMemoryGuard.js'
import { buildRemoteWorkerTurnPrompt } from '../remoteSwarmCache.js'
import type { BoardPostRecord, RosterMemberRecord } from '../remoteSwarmLocks.js'
import {
  resolveRemoteSwarmMemberModel,
  resolveWorkerTurnEffort,
} from '../remoteSwarmModelPolicy.js'
import {
  isAbortInterruptReason,
  isPostRelevantForWorker,
  isSwarmMemberEffectiveReadOnly,
  type RemoteSwarmOpsHost,
  type RemoteSwarmWarmSessionProof,
  type RemoteSwarmWorkerTurnResult,
  type SwarmSessionState,
  type WorkerRuntimeState,
} from './types.js'

function acquireWorkerSemaphoreSlot(
  host: RemoteSwarmOpsHost,
  state: SwarmSessionState,
  signal: AbortSignal,
): Promise<boolean> {
  const active = host.getActiveWorkerSlots()
  if (active < host.maxParallelWorkers) {
    host.setActiveWorkerSlots(active + 1)
    return Promise.resolve(true)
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

export async function acquireWorkerSlotOp(
  host: RemoteSwarmOpsHost,
  state: SwarmSessionState,
  signal: AbortSignal,
): Promise<boolean> {
  if (signal.aborted || state.shuttingDown) return false
  const slotAcquired = await acquireWorkerSemaphoreSlot(host, state, signal)
  if (!slotAcquired) return false
  try {
    await awaitSwarmMemoryGate({
      ...host.memoryGateOpts,
      scope: 'remote',
      signal,
    })
    if (signal.aborted || state.shuttingDown) {
      releaseWorkerSlotOp(host)
      return false
    }
    return true
  } catch (err) {
    releaseWorkerSlotOp(host)
    if (signal.aborted || state.shuttingDown) return false
    throw err
  }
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
    pendingReleaseSessionKeys: new Set(),
    workerSessionKey: `agent:${state.parentAgentId}:swarm:dm:${sessionSlug}_r0`,
    warmSessionKey: '',
    warmModel: '',
    warmSession: null,
    activeTurnReadOnly: false,
    sessionEpoch: 0,
    turnSeq: 0,
    lastConsumedSeq: 0,
    lastOwnPostSeq: 0,
    running: false,
    inExecutorTurn: false,
    pendingWake: false,
    pendingWakeSeq: 0,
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
  triggerSeq?: number,
): boolean {
  if (state.shuttingDown || !host.getExecutor()) return false
  if (expectedGeneration !== undefined && state.interruptGeneration !== expectedGeneration) return false
  const rt = ensureWorkerRuntimeState(state, workerName)
  if (rt.running) {
    if (triggerSeq !== undefined && triggerSeq > rt.pendingWakeSeq) rt.pendingWakeSeq = triggerSeq
    if (triggerSeq === undefined || triggerSeq > rt.lastConsumedSeq) rt.pendingWake = true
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
      preBatchSeq: number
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

  const batchCursor = member.last_completed_seq ?? member.last_read_seq ?? 0
  const batch = host.boardCache.querySinceSeq(state.location.swarmDir, batchCursor, { maxPosts: 256 })
  const unread = batch.posts
  if (unread.length === 0) {
    rt.pendingWake = false
    return { kind: 'stop' }
  }
  const relevant = unread.filter((p) => isPostRelevantForWorker(p, rt.name, member))
  const consumedSeq = unread.reduce((m, p) => Math.max(m, p.seq), batchCursor)
  if (rt.pendingWakeSeq <= consumedSeq) rt.pendingWake = false
  rt.lastConsumedSeq = Math.max(rt.lastConsumedSeq, consumedSeq)
  if (relevant.length === 0) {
    if (isCancelled()) return { kind: 'stop' }
    await host.mutateRoster(state, (r) => {
      const m = r.members[rt.name]
      if (!m || m.killed) return
      m.last_read_seq = Math.max(m.last_read_seq ?? 0, consumedSeq)
      m.last_completed_seq = Math.max(m.last_completed_seq ?? 0, consumedSeq)
    })
    return batch.hasMore ? { kind: 'continue' } : { kind: 'stop' }
  }
  return { kind: 'run', member, relevant, preBatchSeq: batchCursor, consumedSeq, hasMore: batch.hasMore }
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
    const effectiveReadOnly = isSwarmMemberEffectiveReadOnly(
      rt.name,
      m,
      state.playbookPolicy ?? freshRoster.playbook_policy,
    )
    if (effectiveReadOnly) m.read_only = true
    if (
      !effectiveReadOnly &&
      m.workspace?.path &&
      m.workspace.mode !== 'inherit' &&
      !host.pathExists(m.workspace.path)
    ) {
      throw new Error(`SWARM_WORKTREE_MISSING:${m.workspace.path}`)
    }
    m.phase = 'RUNNING'
    m.last_read_seq = Math.max(m.last_read_seq ?? 0, consumedSeq)
    m.last_completed_seq = Math.max(m.last_completed_seq ?? 0, consumedSeq)
    return { ...m, channels: [...(m.channels ?? ['main'])] }
  })
}

function mintWorkerGenerationSessionKey(
  parentAgentId: string,
  sessionSlug: string,
  epoch: number,
  readOnly: boolean,
  turnSeq: number,
  nonce: string,
): string {
  return `agent:${parentAgentId}:swarm:dm:${sessionSlug}_g${epoch}_${readOnly ? 'ro' : 'rw'}_w${turnSeq}_${nonce}`
}

function isWarmProofCompatible(
  proof: RemoteSwarmWarmSessionProof | null,
  warmKey: string,
  model: string,
  readOnly: boolean,
  targetCwd: string,
): proof is RemoteSwarmWarmSessionProof {
  return (
    proof !== null &&
    Boolean(warmKey) &&
    proof.sessionKey === warmKey &&
    proof.model === model &&
    proof.readOnly === readOnly &&
    proof.workspaceCwd === targetCwd
  )
}

function createWorkerTurnPromptsAndRotator(input: {
  host: RemoteSwarmOpsHost
  state: SwarmSessionState
  rt: WorkerRuntimeState
  freshMember: RosterMemberRecord
  relevant: readonly BoardPostRecord[]
  canonicalModel: string
  memberReadOnly: boolean
  isWarm: boolean
}): {
  workerPrompt: string
  coldFallbackPrompt: () => string
  allocateRotatedSession: () => { workerSessionKey: string; callerToken: string }
} {
  const { host, state, rt, freshMember, relevant, canonicalModel, memberReadOnly, isWarm } = input
  const buildColdPrompt = (): string => {
    const initialBrief = host.boardCache.findInitialBriefForWorker(state.location.swarmDir, rt.name, {
      knownMember: true,
      addedBy: freshMember.added_by,
      briefSeq: freshMember.brief_seq,
      briefByteOffset: freshMember.brief_byte_offset,
    })
    return buildRemoteWorkerTurnPrompt({
      workerName: rt.name,
      role: freshMember.role,
      readOnly: memberReadOnly,
      workspace: freshMember.workspace,
      baseWorkspaceCwd: state.workspaceCwd,
      relevantPosts: relevant,
      initialBrief,
      isWarmContinuation: false,
    })
  }
  const workerPrompt = isWarm
    ? buildRemoteWorkerTurnPrompt({
        workerName: rt.name,
        role: freshMember.role,
        readOnly: memberReadOnly,
        workspace: freshMember.workspace,
        baseWorkspaceCwd: state.workspaceCwd,
        relevantPosts: relevant,
        initialBrief: null,
        isWarmContinuation: true,
      })
    : buildColdPrompt()
  const allocateRotatedSession = () => {
    const prevKey = rt.workerSessionKey
    rt.sessionEpoch += 1
    const rotNonce = randomBytes(4).toString('hex')
    const nextKey = mintWorkerGenerationSessionKey(
      state.parentAgentId, rt.sessionSlug, rt.sessionEpoch, memberReadOnly, rt.turnSeq, rotNonce,
    )
    const nextToken = host.mintCallerToken(state.sessionKey, rt.name)
    rt.pendingReleaseSessionKeys.add(nextKey)
    rt.warmSession = null
    rt.warmSessionKey = nextKey
    rt.warmModel = canonicalModel
    rt.workerSessionKey = nextKey
    host.setMcpContext(nextKey, { coordinatorSessionKey: state.sessionKey, memberName: rt.name, callerToken: nextToken })
    if (prevKey && prevKey !== nextKey) host.deleteMcpContext(prevKey)
    return { workerSessionKey: nextKey, callerToken: nextToken }
  }
  return { workerPrompt, coldFallbackPrompt: buildColdPrompt, allocateRotatedSession }
}

async function prepareWorkerTurnExecution(
  host: RemoteSwarmOpsHost,
  state: SwarmSessionState,
  rt: WorkerRuntimeState,
  freshMember: RosterMemberRecord,
  relevant: readonly BoardPostRecord[],
): Promise<{
  turnSessionKey: string
  turnNonce: string
  canonicalModel: string
  memberReadOnly: boolean
  expectedWarmSession: RemoteSwarmWarmSessionProof | null
  workerCallerToken: string
  workerPrompt: string
  coldFallbackPrompt: () => string
  allocateRotatedSession: () => { workerSessionKey: string; callerToken: string }
  targetCwd: string
}> {
  const verifiedWorkerModel = resolveRemoteSwarmMemberModel(freshMember.model || state.model, {
    defaultModel: state.model,
    defaultEffort: state.effort,
    allowedModels: state.allowedModels,
  })
  const memberReadOnly = isSwarmMemberEffectiveReadOnly(rt.name, freshMember, state.playbookPolicy)
  rt.activeTurnReadOnly = memberReadOnly
  const targetCwd = memberReadOnly
    ? state.workspaceCwd
    : (freshMember.workspace?.path || state.workspaceCwd)
  const warmReusable = isWarmProofCompatible(
    rt.warmSession,
    rt.warmSessionKey,
    verifiedWorkerModel.canonicalModel,
    memberReadOnly,
    targetCwd,
  )
  if (!warmReusable) {
    if (rt.warmSessionKey) host.deleteMcpContext(rt.warmSessionKey)
    rt.warmSessionKey = ''
    rt.warmModel = ''
    rt.warmSession = null
  }
  await drainWorkerPendingReleases(host, rt, {
    ...(warmReusable && rt.warmSessionKey ? { keepSessionKey: rt.warmSessionKey } : {}),
  })
  rt.turnSeq += 1
  const turnNonce = randomBytes(4).toString('hex')
  const expectedWarmSession = warmReusable ? rt.warmSession : null
  if (!expectedWarmSession) {
    rt.sessionEpoch += 1
    rt.warmSessionKey = mintWorkerGenerationSessionKey(
      state.parentAgentId, rt.sessionSlug, rt.sessionEpoch, memberReadOnly, rt.turnSeq, turnNonce,
    )
    rt.warmModel = verifiedWorkerModel.canonicalModel
    rt.warmSession = null
  }
  const turnSessionKey = rt.warmSessionKey
  rt.pendingReleaseSessionKeys.add(turnSessionKey)
  rt.workerSessionKey = turnSessionKey
  const workerCallerToken = host.mintCallerToken(state.sessionKey, rt.name)
  host.setMcpContext(turnSessionKey, {
    coordinatorSessionKey: state.sessionKey,
    memberName: rt.name,
    callerToken: workerCallerToken,
  })
  rt.stepCounter += 1
  host.appendTranscriptStep(state, freshMember.conversation_id, rt.stepCounter, {
    type: 'USER_INPUT',
    status: 'DONE',
  })
  const { workerPrompt, coldFallbackPrompt, allocateRotatedSession } = createWorkerTurnPromptsAndRotator({
    host,
    state,
    rt,
    freshMember,
    relevant,
    canonicalModel: verifiedWorkerModel.canonicalModel,
    memberReadOnly,
    isWarm: Boolean(expectedWarmSession),
  })
  return {
    turnSessionKey,
    turnNonce,
    canonicalModel: verifiedWorkerModel.canonicalModel,
    memberReadOnly,
    expectedWarmSession,
    workerCallerToken,
    workerPrompt,
    coldFallbackPrompt,
    allocateRotatedSession,
    targetCwd,
  }
}

async function invokeWorkerTurnExecutor(
  host: RemoteSwarmOpsHost,
  state: SwarmSessionState,
  rt: WorkerRuntimeState,
  freshMember: RosterMemberRecord,
  prepared: Awaited<ReturnType<typeof prepareWorkerTurnExecution>>,
  runAc: AbortController,
  isCancelled: () => boolean,
  onMutatingToolSeen?: () => void,
): Promise<RemoteSwarmWorkerTurnResult | null> {
  let emittedErrorThisTurn = false
  rt.inExecutorTurn = true
  let result: RemoteSwarmWorkerTurnResult
  try {
    result = await host.getExecutor()!.runWorkerTurn({
      coordinatorSessionKey: state.sessionKey,
      workerSessionKey: prepared.turnSessionKey,
      workerName: rt.name,
      workerTurnSeq: rt.turnSeq,
      workerTurnNonce: prepared.turnNonce,
      workerConversationId: freshMember.conversation_id,
      parentAgentId: state.parentAgentId,
      allowedToolsets: state.allowedToolsets,
      readOnly: prepared.memberReadOnly,
      expectedWarmSession: prepared.expectedWarmSession,
      coldFallbackPrompt: prepared.coldFallbackPrompt,
      allocateRotatedSession: prepared.allocateRotatedSession,
      callerToken: prepared.workerCallerToken,
      model: prepared.canonicalModel,
      effort: resolveWorkerTurnEffort(freshMember, state.effort),
      workspaceCwd: prepared.targetCwd,
      prompt: prepared.workerPrompt,
      signal: runAc.signal,
      onTelemetry: (ev) => {
        if (isMutatingTelemetryTool(ev.toolName, ev.toolArgs)) onMutatingToolSeen?.()
        if (ev.type === 'ERROR' || ev.status === 'ERROR') emittedErrorThisTurn = true
        rt.stepCounter += 1
        host.appendTranscriptStep(state, freshMember.conversation_id, rt.stepCounter, ev)
      },
    })
  } finally {
    rt.inExecutorTurn = false
  }
  if (runAc.signal.aborted || isCancelled()) {
    rt.warmSessionKey = ''
    rt.warmModel = ''
    rt.warmSession = null
    return null
  }
  // B07 / R2-05: Only mark worker session warm when zero turn error occurred AND the executor
  // confirms native turn acceptance (or succeeded cleanly in lightweight mock executors without `warmSession: null`).
  if (result.error || result.warmSession === null) {
    rt.warmSession = null
    rt.warmSessionKey = ''
    rt.warmModel = ''
  } else if (result.warmSession) {
    rt.warmSession = result.warmSession
    rt.warmSessionKey = result.warmSession.sessionKey
    rt.warmModel = result.warmSession.model
    rt.workerSessionKey = result.warmSession.sessionKey
    rt.pendingReleaseSessionKeys.add(result.warmSession.sessionKey)
  } else {
    rt.warmSession = {
      sessionKey: rt.workerSessionKey,
      model: prepared.canonicalModel,
      readOnly: prepared.memberReadOnly,
      workspaceCwd: prepared.targetCwd,
    }
  }
  if (result.error && !emittedErrorThisTurn) {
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
  const ownCheck = queryWorkerOwnPostsSinceSeq(
    host, state.location.swarmDir, rt.name, consumedSeq, rt.lastOwnPostSeq,
  )
  const latestRoster = await host.readRoster(state)
  if (isCancelled()) return false
  const latestMember = latestRoster.members[rt.name]
  if (!latestMember || latestMember.killed) return true

  let postedFallbackSeq = 0
  if (!ownCheck.hasOwnPost) {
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
    refreshedMember.wait_since = Math.max(consumedSeq, postedFallbackSeq, ownCheck.maxOwnSeq)
    refreshedMember.last_read_seq = Math.max(refreshedMember.last_read_seq ?? 0, consumedSeq)
    refreshedMember.last_completed_seq = Math.max(refreshedMember.last_completed_seq ?? 0, consumedSeq)
  })
  return true
}

async function handleWorkerTurnFailure(
  host: RemoteSwarmOpsHost,
  state: SwarmSessionState,
  rt: WorkerRuntimeState,
  activeMemberConvId: string | null,
  consumedSeq: number,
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
        errMember.last_read_seq = Math.max(errMember.last_read_seq ?? 0, consumedSeq)
        errMember.last_completed_seq = Math.max(errMember.last_completed_seq ?? 0, consumedSeq)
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
  let heldSlot = false
  let turnSessionKey = ''
  let activeMemberConvId: string | null = batch.member.conversation_id
  let activeWorkspacePath: string | undefined = batch.member.workspace?.path
  const preReadSeq = batch.preBatchSeq
  const turnStartBoardHeadSeq = readSafeBoardHeadSeq(host, state.location.swarmDir, batch.consumedSeq)
  rt.lastOwnPostSeq = 0
  let preWorktreeSnapshot: PreTurnWorktreeSnapshot = { status: 'clean', fingerprint: null }
  let sawMutatingTool = false
  let markedRunning = false
  try {
    const gotSlot = await acquireWorkerSlotOp(host, state, runAc.signal)
    if (!gotSlot || isCancelled()) {
      if (gotSlot) releaseWorkerSlotOp(host)
      return false
    }
    heldSlot = true
    const freshMember = await markWorkerRunningForTurn(host, state, rt, batch.consumedSeq, isCancelled)
    if (!freshMember) return false
    markedRunning = true
    activeMemberConvId = freshMember.conversation_id
    activeWorkspacePath = freshMember.workspace?.path
    rt.lastKnownConvId = freshMember.conversation_id
    preWorktreeSnapshot = await capturePreTurnWorktreeSnapshot(activeWorkspacePath, runAc.signal)
    if (isCancelled()) return false
    const prepared = await prepareWorkerTurnExecution(host, state, rt, freshMember, batch.relevant)
    turnSessionKey = prepared.turnSessionKey
    if (isCancelled()) return false
    const result = await invokeWorkerTurnExecutor(
      host, state, rt, freshMember, prepared, runAc, isCancelled, () => { sawMutatingTool = true },
    )
    if (!result || isCancelled()) return false
    return await settleWorkerTurnSuccess(host, state, rt, batch.consumedSeq, myGeneration, result, isCancelled)
  } catch (err) {
    if (!isPolicyTightenedReadOnlyAbort(runAc.signal)) {
      await handleWorkerTurnFailure(host, state, rt, activeMemberConvId, batch.consumedSeq, myGeneration, err, isCancelled)
    }
    return !isCancelled()
  } finally {
    try {
      if (markedRunning && isPolicyTightenedReadOnlyAbort(runAc.signal)) {
        await recoverPolicyTightenedTurnOp(host, state, rt, {
          preReadSeq,
          consumedSeq: batch.consumedSeq,
          turnStartBoardHeadSeq,
          myGeneration,
          sawMutatingTool,
          workspacePath: activeWorkspacePath,
          preWorktreeSnapshot,
        })
      }
    } finally {
      if (turnSessionKey) host.deleteMcpContext(turnSessionKey)
      if (rt.workerSessionKey && rt.workerSessionKey !== turnSessionKey) {
        host.deleteMcpContext(rt.workerSessionKey)
      }
      if (heldSlot) releaseWorkerSlotOp(host)
    }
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
  const completedSeq = postTurnMember.last_completed_seq ?? postTurnMember.last_read_seq ?? 0
  const peek = host.boardCache.querySinceSeq(state.location.swarmDir, completedSeq, {
    maxPosts: 1,
    filter: (p) => p.agent.toLowerCase() !== rt.name.toLowerCase(),
  })
  return peek.posts.length > 0
}

async function teardownWorkerLoop(
  host: RemoteSwarmOpsHost,
  state: SwarmSessionState,
  rt: WorkerRuntimeState,
  _myGeneration: number,
  runAc: AbortController,
  lastInterrupted: boolean,
): Promise<void> {
  try {
    const cachedPhase = host.rosterCache.read(state.location)?.members[rt.name]?.phase
    if (!cachedPhase || cachedPhase === 'RUNNING') {
      await host.mutateRoster(state, (settleRoster) => {
        const settleMember = settleRoster.members[rt.name]
        if (settleMember && !settleMember.killed && settleMember.phase === 'RUNNING') {
          settleMember.phase = lastInterrupted ? 'STOPPED' : 'WAITING'
        }
      })
    }
  } catch (err) {
    void err
  } finally {
    rt.running = false
    if (rt.abortController === runAc) rt.abortController = null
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
