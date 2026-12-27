/**
 * Interrupt, 3-phase kill, operator kill/steer, session shutdown, and MCP tool
 * dispatch for RemoteSwarmRuntime.
 */
import type { BoardPostRecord, RosterMemberRecord } from '../remoteSwarmLocks.js'
import {
  normalizeRemoteSwarmAddArgsForWorkspace,
  removeWorkerGitWorktree,
} from '../remoteSwarmReconcile.js'
import {
  type RemoteSwarmToolHost,
  executePostMessageTool,
  executeReadBoardTool,
  executeSwarmAddAction,
  executeSwarmChannelAction,
  executeSwarmModelAction,
  executeSwarmModelsAction,
  executeSwarmStatusAction,
  inferMemberRole,
} from '../remoteSwarmTools.js'
import { executeSwarmWaitTool } from './boardWaiters.js'
import { drainWorkerPendingReleases } from './workerScheduler.js'
import {
  isReadOnlySwarmRole,
  isSwarmMemberEffectiveReadOnly,
  type KillMemberResult,
  type RemoteSwarmOpsHost,
  type SwarmSessionState,
  type WorkerRuntimeState,
} from './types.js'

function unblockSessionWaiters(state: SwarmSessionState, reason: string): number {
  // A wait can be inside readRoster/mutateRoster and not yet in the waiter set.
  if (state.waitGeneration) {
    state.waitGeneration.reason = reason
    state.waitGeneration = undefined
  }
  let count = 0
  for (const waiter of [...state.waiters]) {
    state.waiters.delete(waiter)
    clearTimeout(waiter.timer)
    count += 1
    waiter.resolve({ woke: false, posts: [], headSeq: state.boardSeqKnown, reason })
  }
  return count
}

export async function interruptSessionWorkersOp(
  host: RemoteSwarmOpsHost,
  sessionKey: string,
  reason = 'user_stop',
  opts?: { stopWaitTimeoutMs?: number },
): Promise<{
  interrupted: boolean
  abortedWorkers: string[]
  unblockedWaiters: number
}> {
  const state = host.sessions.get(sessionKey.trim())
  if (!state) return { interrupted: false, abortedWorkers: [], unblockedWaiters: 0 }

  state.interruptGeneration += 1
  const unblockedWaiters = unblockSessionWaiters(state, reason)
  const waitMs = Math.max(50, opts?.stopWaitTimeoutMs ?? 3_000)
  const abortedWorkers: string[] = []
  const abortedSet = new Set<string>()
  const activeWaits: Promise<void>[] = []

  for (const rt of state.workers.values()) {
    const wasActive = rt.running || rt.pendingWake || rt.abortController !== null
    rt.pendingWake = false
    host.deleteMcpContext(rt.workerSessionKey)
    if (rt.warmSessionKey) host.deleteMcpContext(rt.warmSessionKey)
    if (wasActive) {
      abortedWorkers.push(rt.name)
      abortedSet.add(rt.name)
    }
    rt.abortController?.abort(new Error(`SWARM_INTERRUPTED:${reason}`))
    if (rt.runPromise) {
      activeWaits.push(
        Promise.race([
          // best-effort: aborted worker runPromise rejection is expected during interrupt
          rt.runPromise.catch(() => {}),
          new Promise<void>((r) => setTimeout(r, waitMs).unref?.()),
        ]),
      )
    }
  }
  await Promise.allSettled(activeWaits)

  const releases: Promise<unknown>[] = []
  for (const rt of state.workers.values()) {
    host.deleteMcpContext(rt.workerSessionKey)
    if (rt.warmSessionKey) host.deleteMcpContext(rt.warmSessionKey)
    rt.warmSessionKey = ''
    rt.warmModel = ''
    rt.warmSession = null
    if (abortedSet.has(rt.name) || rt.turnSeq > 0 || rt.pendingReleaseSessionKeys.size > 0) {
      releases.push(drainWorkerPendingReleases(host, rt, { forceAttemptCurrent: true }))
    }
  }
  await Promise.allSettled(releases)

  if (abortedWorkers.length > 0 || unblockedWaiters > 0) {
    try {
      await host.mutateRoster(state, (roster) => {
        for (const [name, member] of Object.entries(roster.members)) {
          if (name === 'coordinator' || member.killed) continue
          if (abortedSet.has(name) || member.phase === 'RUNNING') member.phase = 'STOPPED'
        }
      })
    } catch (err) {
      console.warn('[remoteSwarm] failed to mark interrupted members STOPPED in roster:', err)
    }
  }
  return {
    interrupted: abortedWorkers.length > 0 || unblockedWaiters > 0,
    abortedWorkers,
    unblockedWaiters,
  }
}

export async function executeOperatorKillOp(
  host: RemoteSwarmOpsHost,
  sessionKey: string,
  targetName: string,
  reason = 'operator_kill',
): Promise<{
  ok: boolean
  confirmed: boolean
  killed: string[]
  unconfirmed: string[]
  alreadyKilled: string[]
  notFound: boolean
  preservedDirtyWorktrees: string[]
}> {
  const state = host.sessions.get(sessionKey.trim())
  if (!state) {
    return {
      ok: false,
      confirmed: false,
      killed: [],
      unconfirmed: [],
      alreadyKilled: [],
      notFound: true,
      preservedDirtyWorktrees: [],
    }
  }
  const res = await host.killMemberInternal(state, targetName, reason)
  const confirmed = !res.notFound && res.unconfirmed.length === 0
  if (!res.notFound && (res.killed.length > 0 || res.unconfirmed.length > 0)) {
    await host.appendBoardPost(state, {
      agent: 'operator',
      channel: 'main',
      kind: 'control',
      control: {
        kind: 'kill',
        action: 'kill',
        target: targetName.trim().toLowerCase(),
        targets: confirmed ? res.killed : res.unconfirmed,
        killed: res.killed,
        ...(res.unconfirmed.length > 0 ? { unconfirmed: res.unconfirmed } : {}),
        state: confirmed ? 'confirmed' : 'pending',
        status: confirmed ? 'confirmed' : 'pending',
        reason,
      },
      text: confirmed
        ? `[control:kill:confirmed] target=${res.killed.join(',')} (${reason})`
        : `[control:kill:pending] target=${res.unconfirmed.join(',')} (${reason})`,
    })
  }
  return { ok: !res.notFound && confirmed, confirmed, ...res }
}

export async function executeOperatorSteerOp(
  host: RemoteSwarmOpsHost,
  sessionKey: string,
  targetName: string,
  directive: string,
  channel = 'main',
  requestId?: string,
): Promise<BoardPostRecord> {
  const state = host.sessions.get(sessionKey.trim())
  if (!state) throw new Error('REMOTE_SWARM_SESSION_NOT_REGISTERED')
  const cleanTarget = targetName.trim().toLowerCase()
  if (!cleanTarget) throw new Error('SWARM_MEMBER_NAME_REQUIRED')
  const post = await host.appendBoardPost(state, {
    agent: 'operator',
    channel,
    kind: 'control',
    control: { kind: 'steer', action: 'steer', status: 'confirmed', target: cleanTarget },
    text: `@${cleanTarget} ${directive.trim()}`,
    ...(requestId ? { requestId } : {}),
  })
  return post!
}

const pendingKillCleanupWorkers = new WeakSet<WorkerRuntimeState>()

function isWorkerActiveForKill(rt: WorkerRuntimeState): boolean {
  return (
    rt.running ||
    rt.inExecutorTurn ||
    rt.pendingWake ||
    rt.runPromise !== null ||
    rt.abortController !== null
  )
}

function hasPendingKillCleanup(state: SwarmSessionState, name: string): boolean {
  const rt = state.workers.get(name)
  if (!rt) return false
  return (
    pendingKillCleanupWorkers.has(rt) ||
    isWorkerActiveForKill(rt) ||
    rt.pendingReleaseSessionKeys.size > 0 ||
    Boolean(rt.warmSessionKey) ||
    rt.warmSession !== null
  )
}

function captureAndRevokeKilledWorkerSessionKeys(
  host: RemoteSwarmOpsHost,
  rt: WorkerRuntimeState,
): void {
  if (rt.workerSessionKey) {
    rt.pendingReleaseSessionKeys.add(rt.workerSessionKey)
    host.deleteMcpContext(rt.workerSessionKey)
  }
  if (rt.warmSessionKey) {
    rt.pendingReleaseSessionKeys.add(rt.warmSessionKey)
    host.deleteMcpContext(rt.warmSessionKey)
  }
  rt.warmSessionKey = ''
  rt.warmModel = ''
  rt.warmSession = null
}

type KillPhase1Result =
  | { notFound: true; alreadyKilled: string[]; toKill: [] }
  | {
      notFound: false
      alreadyKilled: string[]
      toKill: Array<{ name: string; workspace?: RosterMemberRecord['workspace'] }>
    }

async function markMembersKilledPhase1(
  host: RemoteSwarmOpsHost,
  state: SwarmSessionState,
  lower: string,
  caller?: string,
): Promise<KillPhase1Result> {
  return host.mutateRoster<KillPhase1Result>(state, (roster) => {
    if (caller && caller !== 'coordinator' && lower === 'coordinator') {
      throw new Error('SWARM_KILL_FORBIDDEN')
    }
    const matchedNames = Object.keys(roster.members).filter((name) => {
      const n = name.toLowerCase()
      if (n === 'coordinator') return false
      return n === lower || (n.startsWith(`${lower}-`) && /^\d+$/.test(n.slice(lower.length + 1)))
    })
    if (matchedNames.length === 0) {
      return { notFound: true, alreadyKilled: [], toKill: [] }
    }
    if (caller && caller !== 'coordinator') {
      for (const name of matchedNames) {
        if (roster.members[name]?.added_by?.toLowerCase() !== caller) {
          throw new Error('SWARM_KILL_FORBIDDEN')
        }
      }
    }
    const alreadyKilled: string[] = []
    const toKill: Array<{ name: string; workspace?: RosterMemberRecord['workspace'] }> = []
    for (const name of matchedNames) {
      const rec = roster.members[name]!
      if (rec.killed && !hasPendingKillCleanup(state, name)) {
        alreadyKilled.push(name)
        continue
      }
      rec.killed = true
      rec.phase = 'KILLED'
      const rt = state.workers.get(name)
      if (rt) pendingKillCleanupWorkers.add(rt)
      toKill.push({ name, workspace: rec.workspace ? { ...rec.workspace } : undefined })
    }
    return { notFound: false, alreadyKilled, toKill }
  })
}

async function stopSingleKilledMember(
  host: RemoteSwarmOpsHost,
  state: SwarmSessionState,
  name: string,
  waitMs: number,
): Promise<boolean> {
  const rt = state.workers.get(name)
  if (!rt) return true
  let stopConfirmed = true
  captureAndRevokeKilledWorkerSessionKeys(host, rt)
  rt.pendingWake = false
  rt.abortController?.abort(new Error('SWARM_MEMBER_KILLED'))
  if (rt.runPromise) {
    let settled = false
    await Promise.race([
      // best-effort: killed worker runPromise rejection is expected after abort
      rt.runPromise.catch(() => {}).then(() => { settled = true }),
      new Promise<void>((r) => setTimeout(r, waitMs).unref?.()),
    ])
    if (!settled) stopConfirmed = false
  }
  captureAndRevokeKilledWorkerSessionKeys(host, rt)
  if (rt.running || rt.inExecutorTurn || rt.runPromise !== null) {
    stopConfirmed = false
  }
  const releasedAll = await drainWorkerPendingReleases(host, rt, { forceAttemptCurrent: true })
  if (!releasedAll || rt.pendingReleaseSessionKeys.size > 0) stopConfirmed = false
  return stopConfirmed
}

export async function killMemberInternalOp(
  host: RemoteSwarmOpsHost,
  state: SwarmSessionState,
  targetName: string,
  _reason: string,
  opts?: { forceDirtyWorktree?: boolean; stopWaitTimeoutMs?: number; caller?: string },
): Promise<KillMemberResult> {
  const lower = targetName.toLowerCase()
  const caller = opts?.caller?.trim().toLowerCase()
  const phase1 = await markMembersKilledPhase1(host, state, lower, caller)
  if (phase1.notFound) {
    return { killed: [], unconfirmed: [], alreadyKilled: [], notFound: true, preservedDirtyWorktrees: [] }
  }

  const killed: string[] = []
  const unconfirmed: string[] = []
  const preservedDirtyWorktrees: string[] = []
  const waitMs = Math.max(50, opts?.stopWaitTimeoutMs ?? 5_000)

  for (const { name, workspace } of phase1.toKill) {
    const rt = state.workers.get(name)
    const stopConfirmed = await stopSingleKilledMember(host, state, name, waitMs)
    if (!stopConfirmed) {
      if (rt) pendingKillCleanupWorkers.add(rt)
      unconfirmed.push(name)
      continue
    }
    if (workspace?.path && workspace.mode !== 'inherit') {
      const wtRes = removeWorkerGitWorktree(state.workspaceCwd, workspace.path, {
        forceDirty: opts?.forceDirtyWorktree,
        ...(workspace.branch ? { branchName: workspace.branch } : {}),
        expectedSwarmId: state.location.swarmId,
        expectedMemberName: name,
      })
      if (wtRes.preservedDirtyPath) preservedDirtyWorktrees.push(wtRes.preservedDirtyPath)
    }
    if (rt) pendingKillCleanupWorkers.delete(rt)
    killed.push(name)
  }

  if (killed.length > 0 || unconfirmed.length > 0) {
    await host.mutateRoster(state, (latestRoster) => {
      for (const name of [...killed, ...unconfirmed]) {
        const rec = latestRoster.members[name]
        if (rec) {
          rec.killed = true
          rec.phase = 'KILLED'
        }
      }
    })
  }
  return {
    killed,
    unconfirmed,
    alreadyKilled: phase1.alreadyKilled,
    notFound: false,
    preservedDirtyWorktrees,
  }
}

async function handleModelSwitchAction(
  host: RemoteSwarmOpsHost,
  toolHost: RemoteSwarmToolHost,
  state: SwarmSessionState,
  caller: string,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const preTarget =
    typeof args.name === 'string' && args.name.trim() ? args.name.trim().toLowerCase() : caller
  const preRt = preTarget !== 'coordinator' ? state.workers.get(preTarget) : undefined
  if (preRt?.running && !preRt.inExecutorTurn && preRt.runPromise) {
    await Promise.race([
      // best-effort: pre-model-switch drain ignores prior turn error before model change
      preRt.runPromise.catch(() => {}),
      new Promise<void>((r) => setTimeout(r, 250).unref?.()),
    ])
  }
  const res = await executeSwarmModelAction(toolHost, caller, args)
  const targetName = typeof res.name === 'string' ? res.name : ''
  const nextModel = typeof res.model === 'string' ? res.model : ''
  const rt = targetName && targetName !== 'coordinator' ? state.workers.get(targetName) : undefined
  if (rt?.warmSessionKey && rt.warmModel && rt.warmModel !== nextModel) {
    const oldKey = rt.warmSessionKey
    rt.pendingReleaseSessionKeys.add(oldKey)
    rt.warmSessionKey = ''
    rt.warmModel = ''
    rt.warmSession = null
    host.deleteMcpContext(oldKey)
    await drainWorkerPendingReleases(host, rt)
  }
  return res
}

function isForcedReadOnlyAddPrecheck(
  args: Record<string, unknown>,
  callerReadOnly: boolean,
  state: SwarmSessionState,
): boolean {
  if (callerReadOnly || args.read_only === true || args.readOnly === true) return true
  if (isReadOnlySwarmRole(typeof args.role === 'string' ? args.role : undefined)) return true
  if (state.playbookPolicy?.allWorkersReadOnly === true) return true
  const baseName = typeof args.name === 'string' ? args.name.trim().toLowerCase() : ''
  if (baseName && isReadOnlySwarmRole(inferMemberRole(baseName))) return true
  const roles = state.playbookPolicy?.readOnlyRoles ?? []
  return Boolean(
    baseName &&
      roles.some(
        (r) => baseName === r || (baseName.startsWith(`${r}-`) && /^\d+$/.test(baseName.slice(r.length + 1))),
      ),
  )
}

async function handleSwarmTitleAction(
  host: RemoteSwarmOpsHost,
  state: SwarmSessionState,
  caller: string,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  if (caller !== 'coordinator') throw new Error('SWARM_TITLE_COORDINATOR_ONLY')
  const title = typeof args.title === 'string' ? args.title.trim().slice(0, 120) : ''
  if (!title) throw new Error('SWARM_TITLE_REQUIRED')
  await host.mutateRoster(state, (roster) => { roster.title = title })
  return { ok: true, title }
}

async function handleSwarmAddAction(
  host: RemoteSwarmOpsHost,
  toolHost: RemoteSwarmToolHost,
  state: SwarmSessionState,
  caller: string,
  callerReadOnly: boolean,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const forceRo = isForcedReadOnlyAddPrecheck(args, callerReadOnly, state)
  const effectiveArgs = forceRo ? { ...args, read_only: true, workspace: 'inherit' } : args
  const normalized = normalizeRemoteSwarmAddArgsForWorkspace(
    state.workspaceCwd,
    state.location.swarmId,
    effectiveArgs,
    { warn: host.logWarn },
  )
  const addRes = await executeSwarmAddAction(toolHost, caller, normalized.args)
  return normalized.fellBackFromShare ? { ...addRes, workspace_fallback: 'inherit' } : addRes
}

async function handleSwarmKillAction(
  host: RemoteSwarmOpsHost,
  state: SwarmSessionState,
  caller: string,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const target = typeof args.name === 'string' ? args.name.trim().toLowerCase() : ''
  if (!target) throw new Error('SWARM_MEMBER_NAME_REQUIRED')
  const res = await host.killMemberInternal(state, target, 'tool_kill', { caller })
  if (res.notFound) throw new Error(`SWARM_MEMBER_NOT_FOUND:${target}`)
  return {
    ok: true,
    killed: res.killed,
    already_killed: res.alreadyKilled,
    ...(res.preservedDirtyWorktrees.length > 0
      ? { preserved_dirty_worktrees: res.preservedDirtyWorktrees }
      : {}),
  }
}

function assertReadOnlyCallerAllowedAction(callerReadOnly: boolean, action: string): void {
  if (!callerReadOnly) return
  if (action !== 'status' && action !== 'models' && action !== 'channel') {
    throw new Error(`SWARM_READ_ONLY_FORBIDDEN:${action}`)
  }
}

async function executeSwarmAction(
  host: RemoteSwarmOpsHost,
  toolHost: RemoteSwarmToolHost,
  state: SwarmSessionState,
  caller: string,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const action = typeof args.action === 'string' ? args.action.trim().toLowerCase() : ''
  const callerRoster = caller !== 'coordinator' ? await host.readRoster(state) : null
  const callerReadOnly =
    caller !== 'coordinator' &&
    isSwarmMemberEffectiveReadOnly(
      caller,
      callerRoster?.members[caller],
      state.playbookPolicy ?? callerRoster?.playbook_policy,
    )
  assertReadOnlyCallerAllowedAction(callerReadOnly, action)
  if (action === 'title') return handleSwarmTitleAction(host, state, caller, args)
  if (action === 'status') return executeSwarmStatusAction(toolHost)
  if (action === 'models') return executeSwarmModelsAction(toolHost)
  if (action === 'channel') {
    const op = typeof args.op === 'string' ? args.op.trim().toLowerCase() : 'list'
    if (callerReadOnly && op !== 'list') throw new Error(`SWARM_READ_ONLY_FORBIDDEN:channel:${op}`)
    return executeSwarmChannelAction(toolHost, caller, args)
  }
  if (action === 'add') return handleSwarmAddAction(host, toolHost, state, caller, callerReadOnly, args)
  if (action === 'model') return handleModelSwitchAction(host, toolHost, state, caller, args)
  if (action === 'kill') return handleSwarmKillAction(host, state, caller, args)
  throw new Error(`SWARM_ACTION_UNSUPPORTED:${action}`)
}

export async function handleToolCallOp(
  host: RemoteSwarmOpsHost,
  input: {
    sessionKey: string
    callerMember?: string
    tool: 'swarm' | 'post_message' | 'read_board' | 'swarm_wait'
    args: Record<string, unknown>
  },
): Promise<Record<string, unknown>> {
  const state = host.sessions.get(input.sessionKey.trim())
  if (!state || state.shuttingDown) throw new Error('REMOTE_SWARM_SESSION_NOT_REGISTERED')
  const caller = (input.callerMember || 'coordinator').trim() || 'coordinator'
  if (caller === 'coordinator') {
    host.recordCoordinatorTelemetry(state.sessionKey, {
      type: 'TOOL_CALL',
      status: 'ACTIVE',
      toolName: input.tool,
      toolArgs: input.args,
    })
  }
  const toolHost: RemoteSwarmToolHost = {
    location: state.location,
    model: state.model,
    effort: state.effort,
    allowedModels: state.allowedModels,
    workspaceCwd: state.workspaceCwd,
    playbookPolicy: state.playbookPolicy,
    isWorkerRunning: (name) => Boolean(state.workers.get(name)?.running),
    getInterruptGeneration: () => state.interruptGeneration,
    isSessionStopped: (expectedGen) =>
      state.shuttingDown || state.interruptGeneration !== expectedGen,
    readRoster: () => host.readRoster(state),
    mutateRoster: (fn) => host.mutateRoster(state, fn),
    appendBoardPost: (postInput) => host.appendBoardPost(state, postInput),
  }
  if (input.tool === 'post_message') return executePostMessageTool(toolHost, caller, input.args)
  if (input.tool === 'read_board') return executeReadBoardTool(toolHost, caller, input.args)
  if (input.tool === 'swarm_wait') return executeSwarmWaitTool(host, state, caller, input.args)
  return executeSwarmAction(host, toolHost, state, caller, input.args)
}

async function stopAllWorkersForShutdown(
  host: RemoteSwarmOpsHost,
  state: SwarmSessionState,
): Promise<Set<string>> {
  const unconfirmed = new Set<string>()
  const activeWaits: Promise<void>[] = []
  for (const rt of state.workers.values()) {
    rt.pendingWake = false
    rt.abortController?.abort(new Error('SWARM_SESSION_SHUTDOWN'))
    if (rt.runPromise) {
      activeWaits.push((async () => {
        let settled = false
        await Promise.race([
          // best-effort: worker runPromise rejection is expected during session shutdown abort
          rt.runPromise!.catch(() => {}).then(() => { settled = true }),
          new Promise<void>((r) => setTimeout(r, 5_000).unref?.()),
        ])
        if (!settled || rt.running) unconfirmed.add(rt.name)
      })())
    }
  }
  await Promise.allSettled(activeWaits)
  const releases: Promise<unknown>[] = []
  for (const rt of state.workers.values()) {
    host.deleteMcpContext(rt.workerSessionKey)
    if (rt.warmSessionKey) host.deleteMcpContext(rt.warmSessionKey)
    rt.warmSessionKey = ''
    rt.warmModel = ''
    rt.warmSession = null
    releases.push(
      drainWorkerPendingReleases(host, rt, { forceAttemptCurrent: rt.turnSeq > 0 }).then((ok) => {
        if (!ok) unconfirmed.add(rt.name)
      }),
    )
  }
  await Promise.allSettled(releases)
  return unconfirmed
}

export async function shutdownSessionOp(
  host: RemoteSwarmOpsHost,
  sessionKey: string,
): Promise<{ preservedDirtyWorktrees: string[] }> {
  const cleanKey = sessionKey.trim()
  const state = host.sessions.get(cleanKey)
  if (!state) return { preservedDirtyWorktrees: [] }
  state.shuttingDown = true
  host.deleteMcpContext(cleanKey)
  host.deleteRuntimeIfOwner(cleanKey)
  unblockSessionWaiters(state, 'session_shutdown')

  const unconfirmed = await stopAllWorkersForShutdown(host, state)
  const preservedDirtyWorktrees: string[] = []
  try {
    const roster = host.rosterCache.read(state.location)
    for (const [memberName, rec] of Object.entries(roster?.members ?? {})) {
      if (!rec.workspace?.path || rec.workspace.mode === 'inherit') continue
      if (unconfirmed.has(memberName) || state.workers.get(memberName)?.running) {
        if (host.pathExists(rec.workspace.path)) preservedDirtyWorktrees.push(rec.workspace.path)
        continue
      }
      const wtRes = removeWorkerGitWorktree(state.workspaceCwd, rec.workspace.path, {
        ...(rec.workspace.branch ? { branchName: rec.workspace.branch } : {}),
        expectedSwarmId: state.location.swarmId,
        expectedMemberName: memberName,
      })
      if (wtRes.preservedDirtyPath) preservedDirtyWorktrees.push(wtRes.preservedDirtyPath)
    }
  } catch (err) {
    console.warn('[remoteSwarm] shutdown worktree cleanup failed:', err)
  }
  host.rosterCache.invalidate(state.location.swarmDir)
  host.boardCache.invalidate(state.location.swarmDir)
  host.sessions.delete(cleanKey)
  return { preservedDirtyWorktrees }
}
