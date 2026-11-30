/**
 * Interrupt, 3-phase kill, operator kill/steer, session shutdown, and MCP tool
 * dispatch for RemoteSwarmRuntime.
 */
import {
  type BoardPostRecord,
  type RosterMemberRecord,
  readRosterStrict,
} from '../remoteSwarmLocks.js'
import { removeWorkerGitWorktree } from '../remoteSwarmReconcile.js'
import {
  type RemoteSwarmToolHost,
  executePostMessageTool,
  executeReadBoardTool,
  executeSwarmAddAction,
  executeSwarmChannelAction,
  executeSwarmModelAction,
  executeSwarmModelsAction,
  executeSwarmStatusAction,
} from '../remoteSwarmTools.js'
import { executeSwarmWaitTool } from './boardWaiters.js'
import type {
  KillMemberResult,
  RemoteSwarmOpsHost,
  SwarmSessionState,
} from './types.js'

function unblockSessionWaiters(state: SwarmSessionState, reason: string): number {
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
    if (wasActive) {
      abortedWorkers.push(rt.name)
      abortedSet.add(rt.name)
    }
    rt.abortController?.abort(new Error(`SWARM_INTERRUPTED:${reason}`))
    if (rt.runPromise) {
      activeWaits.push(
        Promise.race([
          rt.runPromise.catch((err) => { void err }),
          new Promise<void>((r) => setTimeout(r, waitMs).unref?.()),
        ]),
      )
    }
  }
  await Promise.allSettled(activeWaits)

  const executor = host.getExecutor()
  const releases: Promise<unknown>[] = []
  for (const rt of state.workers.values()) {
    host.deleteMcpContext(rt.workerSessionKey)
    if (executor && (abortedSet.has(rt.name) || rt.turnSeq > 0)) {
      releases.push(executor.releaseWorkerSession(rt.workerSessionKey).catch((err) => { void err }))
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
      void err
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
        target: targetName.trim().toLowerCase(),
        killed: res.killed,
        ...(res.unconfirmed.length > 0 ? { unconfirmed: res.unconfirmed } : {}),
        state: confirmed ? 'confirmed' : 'pending',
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
): Promise<BoardPostRecord> {
  const state = host.sessions.get(sessionKey.trim())
  if (!state) throw new Error('REMOTE_SWARM_SESSION_NOT_REGISTERED')
  const cleanTarget = targetName.trim().toLowerCase()
  if (!cleanTarget) throw new Error('SWARM_MEMBER_NAME_REQUIRED')
  const post = await host.appendBoardPost(state, {
    agent: 'operator',
    channel,
    kind: 'control',
    control: { kind: 'steer', target: cleanTarget },
    text: `@${cleanTarget} ${directive.trim()}`,
  })
  return post!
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
      if (rec.killed) {
        alreadyKilled.push(name)
        continue
      }
      rec.killed = true
      rec.phase = 'KILLED'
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
  host.deleteMcpContext(rt.workerSessionKey)
  rt.pendingWake = false
  rt.abortController?.abort(new Error('SWARM_MEMBER_KILLED'))
  if (rt.runPromise) {
    let settled = false
    await Promise.race([
      rt.runPromise.catch((err) => { void err }).then(() => { settled = true }),
      new Promise<void>((r) => setTimeout(r, waitMs).unref?.()),
    ])
    if (!settled) stopConfirmed = false
  }
  const executor = host.getExecutor()
  if (executor) {
    try {
      const rel = await executor.releaseWorkerSession(rt.workerSessionKey)
      if (rel && rel.released === false && rel.state !== 'not_found') stopConfirmed = false
    } catch (err) {
      void err
      stopConfirmed = false
    }
  }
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
    const stopConfirmed = await stopSingleKilledMember(host, state, name, waitMs)
    if (!stopConfirmed) {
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

async function executeSwarmAction(
  host: RemoteSwarmOpsHost,
  toolHost: RemoteSwarmToolHost,
  state: SwarmSessionState,
  caller: string,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const action = typeof args.action === 'string' ? args.action.trim().toLowerCase() : ''
  if (action === 'title') {
    if (caller !== 'coordinator') throw new Error('SWARM_TITLE_COORDINATOR_ONLY')
    const title = typeof args.title === 'string' ? args.title.trim().slice(0, 120) : ''
    if (!title) throw new Error('SWARM_TITLE_REQUIRED')
    await host.mutateRoster(state, (roster) => { roster.title = title })
    return { ok: true, title }
  }
  if (action === 'status') return executeSwarmStatusAction(toolHost)
  if (action === 'models') return executeSwarmModelsAction(toolHost)
  if (action === 'channel') return executeSwarmChannelAction(toolHost, caller, args)
  if (action === 'add') return executeSwarmAddAction(toolHost, caller, args)
  if (action === 'model') return executeSwarmModelAction(toolHost, caller, args)
  if (action === 'kill') {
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
          rt.runPromise!.catch((err) => { void err }).then(() => { settled = true }),
          new Promise<void>((r) => setTimeout(r, 5_000).unref?.()),
        ])
        if (!settled || rt.running) unconfirmed.add(rt.name)
      })())
    }
  }
  await Promise.allSettled(activeWaits)
  const executor = host.getExecutor()
  const releases: Promise<unknown>[] = []
  for (const rt of state.workers.values()) {
    host.deleteMcpContext(rt.workerSessionKey)
    if (executor) {
      releases.push(
        executor.releaseWorkerSession(rt.workerSessionKey)
          .then((rel) => {
            if (rel && rel.released === false && rel.state !== 'not_found') unconfirmed.add(rt.name)
          })
          .catch((err) => {
            void err
            unconfirmed.add(rt.name)
          }),
      )
    }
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
    const roster = readRosterStrict(state.location)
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
    void err
  }
  host.sessions.delete(cleanKey)
  return { preservedDirtyWorktrees }
}
