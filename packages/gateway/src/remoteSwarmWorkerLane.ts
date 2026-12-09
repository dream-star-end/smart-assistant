/**
 * Worker lane acquisition, warm-session continuation/rotation (OCV5-945 B07),
 * read-only capability enforcement (B05), and stream telemetry accumulation
 * extracted from `remoteSwarmLocal.ts`.
 */
import { normalizeSwarmToolName } from './engine/antigravitySwarmWatcher.js'
import { parseRemoteV4ResumeId } from './execEnv/remoteResumeId.js'
import type { acquireDelegateRemoteLane } from './delegateRemoteLane.js'
import type { RemoteSwarmWarmSessionProof } from './remoteSwarm/types.js'
import type { RemoteSwarmWorkerTurnInput } from './remoteSwarmRuntime.js'
import type { SessionRegistryPort as SessionManager } from './contracts/sessionRegistryPort.js'
import type { AgentSession } from './sessionTypes.js'

const UNSAFE_WRITE_TOOLSET_IDS = new Set([
  'write',
  'edit',
  'bash',
  'shell',
  'exec',
  'terminal',
  'computer',
  'filesystem_write',
  'git_write',
  'mutation',
])

/** Intersect optional toolset ceilings (and strip write/exec toolsets on `readOnly`) so a worker never exceeds its coordinator's scope. */
export function capWorkerToolsets(
  parentAgentToolsets: readonly string[] | undefined,
  sessionAllowedToolsets: readonly string[] | undefined,
  opts?: { readonly readOnly?: boolean },
): string[] | undefined {
  let intersected: string[] | undefined
  if (parentAgentToolsets === undefined && sessionAllowedToolsets === undefined) {
    intersected = undefined
  } else if (parentAgentToolsets === undefined) {
    intersected = [...sessionAllowedToolsets!]
  } else if (sessionAllowedToolsets === undefined) {
    intersected = [...parentAgentToolsets]
  } else {
    const allowedSet = new Set(sessionAllowedToolsets)
    intersected = parentAgentToolsets.filter((t) => allowedSet.has(t))
  }
  if (!opts?.readOnly || intersected === undefined) return intersected
  return intersected.filter((t) => !UNSAFE_WRITE_TOOLSET_IDS.has(t.trim().toLowerCase()))
}

export function canEnforceReadOnlyWorkerSession(session: AgentSession): boolean {
  const runnerRec = session.runner as {
    supportsReadOnly?: unknown
    setReadOnly?: unknown
    executionBackend?: unknown
  }
  if (runnerRec.supportsReadOnly === false) return false
  return (
    runnerRec.supportsReadOnly === true ||
    Boolean(runnerRec.executionBackend) ||
    typeof runnerRec.setReadOnly === 'function'
  )
}

export interface TrackedLaneScope {
  readonly operationId: string
  readonly generation?: string
}

export type ActiveLaneScopeStore = Map<string, TrackedLaneScope[]>

export function recordActiveLaneScope(
  store: ActiveLaneScopeStore,
  sessionKey: string,
  scope: TrackedLaneScope,
): void {
  const list = store.get(sessionKey) ?? []
  const exists = list.some(
    (s) => s.operationId === scope.operationId && s.generation === scope.generation,
  )
  if (!exists) list.push({ operationId: scope.operationId, generation: scope.generation })
  store.set(sessionKey, list)
}

export function removeActiveLaneScope(
  store: ActiveLaneScopeStore,
  sessionKey: string,
  scope?: TrackedLaneScope,
): void {
  if (!scope) {
    store.delete(sessionKey)
    return
  }
  const list = store.get(sessionKey)
  if (!list) return
  const next = list.filter(
    (s) => !(s.operationId === scope.operationId && s.generation === scope.generation),
  )
  if (next.length === 0) store.delete(sessionKey)
  else store.set(sessionKey, next)
}

export function countActiveLaneScopes(store: ActiveLaneScopeStore): number {
  let total = 0
  for (const list of store.values()) total += list.length
  return total
}

export interface WorkerTurnMetricsAccumulator {
  output: string
  turnError?: string
  sawExecutionActivity?: boolean
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  thinkingTokens: number
}

function readStoredResumeId(sessions: SessionManager, sessionKey: string): string | undefined {
  return sessions.getResumeStore?.()?.ids.get(sessionKey)
}

function isWarmContinuationBrokenForLease(
  sessions: SessionManager,
  workerSessionKey: string,
  expectedWarm: RemoteSwarmWarmSessionProof,
  lease: { operationId: string; generation?: string; executionBackend?: unknown },
  nextWorkspaceCwd: string,
): boolean {
  if (
    expectedWarm.operationId !== undefined &&
    (expectedWarm.operationId !== lease.operationId || expectedWarm.generation !== lease.generation)
  ) {
    return true
  }
  const existingWarm = sessions.getByKey(workerSessionKey)
  if (existingWarm) {
    const prevBackend = existingWarm.runner?.executionBackend as
      | { operationId?: string; generation?: string }
      | undefined
    if (
      prevBackend &&
      (prevBackend.operationId !== lease.operationId || prevBackend.generation !== lease.generation)
    ) {
      return true
    }
    return typeof existingWarm.workspaceCwd === 'string' && existingWarm.workspaceCwd !== nextWorkspaceCwd
  }
  const storedResume = readStoredResumeId(sessions, workerSessionKey)
  const parsedResume = storedResume ? parseRemoteV4ResumeId(storedResume) : null
  return !parsedResume || parsedResume.bindingId !== lease.operationId
}

type AcquiredDelegateLane = Extract<Awaited<ReturnType<typeof acquireDelegateRemoteLane>>, { ok: true }>['lease']

export async function acquireContinuableOrRotatedWorkerLane(opts: {
  sessions: SessionManager
  input: RemoteSwarmWorkerTurnInput
  effectiveAgentId: string
  parent: AgentSession | undefined
  activeLaneScopes: ActiveLaneScopeStore
  acquireLane: typeof acquireDelegateRemoteLane
  log: { warn: (msg: string, fields?: Record<string, unknown>) => void }
}): Promise<
  | { ok: true; lease: AcquiredDelegateLane; sessionKey: string; prompt: string }
  | { ok: false; error: string }
> {
  const { sessions, input, effectiveAgentId, parent, activeLaneScopes, acquireLane, log } = opts
  let sessionKey = input.workerSessionKey
  let prompt = input.prompt
  let expectedWarm = input.expectedWarmSession ?? null

  const rotateToFreshColdSession = () => {
    const rotated = input.allocateRotatedSession?.()
    if (rotated) sessionKey = rotated.workerSessionKey
    if (input.coldFallbackPrompt) prompt = input.coldFallbackPrompt()
    expectedWarm = null
  }

  // B07: If warm runner & resume mapping are both gone before lane acquisition, rotate immediately
  // to a fresh sessionKey + cold prompt (with initial brief) so we never hit persisted history fence.
  if (
    expectedWarm &&
    input.allocateRotatedSession &&
    !sessions.getByKey(sessionKey) &&
    !readStoredResumeId(sessions, sessionKey)
  ) {
    rotateToFreshColdSession()
  }

  const acquireForKey = (key: string) =>
    acquireLane({
      sessionKey: key,
      model: input.model,
      agentId: effectiveAgentId,
      delegateAgentId: `swarm:${input.workerName}`,
      ...(parent?._currentTurnKey ? { parentTurnKey: parent._currentTurnKey } : {}),
      ...(parent?.peerId ? { parentSessionId: parent.peerId } : {}),
      ...(input.coordinatorSessionKey ? { slotGroupSessionKey: input.coordinatorSessionKey } : {}),
      log,
    })

  let acquired = await acquireForKey(sessionKey)
  if (!acquired.ok) {
    return { ok: false, error: `远端蜂群成员车道申请失败（${acquired.code}）: ${acquired.reason}` }
  }
  let lease = acquired.lease
  recordActiveLaneScope(activeLaneScopes, sessionKey, {
    operationId: lease.operationId,
    generation: lease.generation,
  })
  if (
    expectedWarm &&
    input.allocateRotatedSession &&
    isWarmContinuationBrokenForLease(sessions, sessionKey, expectedWarm, lease, input.workspaceCwd)
  ) {
    const staleKey = sessionKey
    await sessions.destroySession(staleKey).catch(() => null)
    const rel = await lease.release({ outcome: 'interrupted', releaseLane: true }).catch(() => null)
    if (rel && (rel.released || rel.state === 'mismatch' || rel.state === 'not_found')) {
      removeActiveLaneScope(activeLaneScopes, staleKey, {
        operationId: lease.operationId,
        generation: lease.generation,
      })
    }
    rotateToFreshColdSession()
    acquired = await acquireForKey(sessionKey)
    if (!acquired.ok) {
      return { ok: false, error: `远端蜂群成员车道轮换申请失败（${acquired.code}）: ${acquired.reason}` }
    }
    lease = acquired.lease
    recordActiveLaneScope(activeLaneScopes, sessionKey, {
      operationId: lease.operationId,
      generation: lease.generation,
    })
  }
  return { ok: true, lease, sessionKey, prompt }
}

function extractThinkingTokensFromUsage(usage: unknown): number {
  const extra = usage as { thinkingTokens?: unknown; thoughtsTokens?: unknown }
  if (typeof extra.thinkingTokens === 'number' && Number.isFinite(extra.thinkingTokens)) {
    return Math.max(0, Math.floor(extra.thinkingTokens))
  }
  if (typeof extra.thoughtsTokens === 'number' && Number.isFinite(extra.thoughtsTokens)) {
    return Math.max(0, Math.floor(extra.thoughtsTokens))
  }
  return 0
}

export function handleWorkerSubmitEvent(
  ev: Parameters<Parameters<SessionManager['submit']>[2]>[0],
  acc: WorkerTurnMetricsAccumulator,
  input: RemoteSwarmWorkerTurnInput,
  reportErrorTelemetry: (msg: string) => void,
): void {
  if (ev.kind === 'block') {
    acc.sawExecutionActivity = true
    if (ev.block.kind === 'text') {
      acc.output += ev.block.text
      return
    }
    if (ev.block.kind === 'tool_use') {
      input.onTelemetry({
        type: 'TOOL_CALL',
        status: 'ACTIVE',
        toolName: normalizeSwarmToolName(ev.block.toolName),
        toolArgs:
          ev.block.inputJson && typeof ev.block.inputJson === 'object'
            ? (ev.block.inputJson as Record<string, unknown>)
            : {},
      })
    }
    return
  }
  if (ev.kind === 'usage') {
    acc.sawExecutionActivity = true
    const inTok = ev.usage.inputTokens ?? 0
    const outTok = ev.usage.outputTokens ?? 0
    const cacheReadTok = ev.usage.cacheReadTokens ?? 0
    const thinkingTok = extractThinkingTokensFromUsage(ev.usage)
    acc.inputTokens += inTok
    acc.outputTokens += outTok
    acc.cacheReadTokens += cacheReadTok
    acc.thinkingTokens += thinkingTok
    input.onTelemetry({
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      inputTokens: inTok,
      outputTokens: outTok,
      ...(cacheReadTok > 0 ? { cacheReadTokens: cacheReadTok } : {}),
      ...(thinkingTok > 0 ? { thinkingTokens: thinkingTok } : {}),
    })
    return
  }
  if (ev.kind === 'final') {
    acc.sawExecutionActivity = true
    return
  }
  if (ev.kind === 'error') {
    acc.turnError = ev.error
    reportErrorTelemetry(ev.error)
  }
}

export function isWorkerTurnAcceptedAndContinuable(opts: {
  submitResolvedCleanly: boolean
  aborted: boolean
  acc: WorkerTurnMetricsAccumulator
  sessions: SessionManager
  effectiveSessionKey: string
  turnsBeforeSubmit: number
}): boolean {
  if (!opts.submitResolvedCleanly || opts.aborted || Boolean(opts.acc.turnError)) return false
  const postSession = opts.sessions.getByKey(opts.effectiveSessionKey)
  if (!postSession) return false
  const turnsAfter = typeof postSession.turns === 'number' ? postSession.turns : 0
  return Boolean(opts.acc.sawExecutionActivity) || turnsAfter > opts.turnsBeforeSubmit
}

export async function releaseTrackedWorkerSessionScopes(opts: {
  workerSessionKey: string
  sessions: SessionManager
  activeLaneScopes: ActiveLaneScopeStore
  releaseRemoteScope: (scope: TrackedLaneScope) => Promise<{ released: boolean; state: string }>
}): Promise<{ released: boolean; state: string }> {
  await opts.sessions.destroySession(opts.workerSessionKey).catch(() => null)
  const scopes = [...(opts.activeLaneScopes.get(opts.workerSessionKey) ?? [])]
  if (scopes.length === 0) return { released: true, state: 'not_found' }
  let allConfirmed = true
  let lastState = 'released'
  for (const scope of scopes) {
    try {
      const rel = await opts.releaseRemoteScope(scope)
      lastState = rel.state
      if (rel.released || rel.state === 'mismatch' || rel.state === 'not_found') {
        removeActiveLaneScope(opts.activeLaneScopes, opts.workerSessionKey, scope)
      } else {
        allConfirmed = false
      }
    } catch (err) {
      void err
      allConfirmed = false
      lastState = 'error'
    }
  }
  return { released: allConfirmed, state: allConfirmed ? lastState : 'transient_failure' }
}

export async function finalizeWorkerTurnLease(opts: {
  lease: {
    operationId: string
    generation?: string
    release: (arg: {
      outcome: 'interrupted' | 'executed_error' | 'completed'
      releaseLane: boolean
    }) => Promise<{ released: boolean; state: string }>
  }
  sessions: SessionManager
  activeLaneScopes: ActiveLaneScopeStore
  workerSessionKey: string
  keepWarm: boolean
  aborted: boolean
  submitAttempted: boolean
  shouldDestroySessionOnRelease: boolean
  turnError: string | undefined
}): Promise<void> {
  const outcome =
    opts.aborted || !opts.submitAttempted
      ? 'interrupted'
      : opts.turnError
        ? 'executed_error'
        : opts.keepWarm
          ? 'completed'
          : 'interrupted'
  const rel = await opts.lease.release({ outcome, releaseLane: !opts.keepWarm })
  if (!opts.keepWarm) {
    if (rel.released || rel.state === 'mismatch' || rel.state === 'not_found') {
      removeActiveLaneScope(opts.activeLaneScopes, opts.workerSessionKey, {
        operationId: opts.lease.operationId,
        generation: opts.lease.generation,
      })
    }
    if (opts.shouldDestroySessionOnRelease) {
      await opts.sessions.destroySession(opts.workerSessionKey).catch(() => null)
    }
  }
}
