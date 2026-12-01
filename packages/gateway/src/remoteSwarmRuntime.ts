/**
 * Container-side Remote Swarm Runtime for remote Antigravity (`remote-driver-v4`) sessions (OCV5-835).
 *
 * Thin facade over `packages/gateway/src/remoteSwarm/{types,boardWaiters,workerScheduler,operatorControl}.ts`,
 * preserving 100% of named exports, HMAC caller-token authority, and on-disk lock/roster semantics.
 */
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { appendFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import type { SwarmMemoryGateOptions } from './cgroupMemoryGuard.js'
import { antigravityRoot } from './engine/antigravityPlatform.js'
import type { TrustedSwarmPlaybookPolicy } from './engine/swarmPlaybookExpand.js'
import { createLogger } from './logger.js'
import { RemoteSwarmBoardCache, RemoteSwarmRosterCache } from './remoteSwarmCache.js'
import {
  type BoardPostRecord, type RemoteSwarmLocation, type RosterChannelRecord,
  type RosterFile, type RosterMemberRecord, atomicWriteJson, ensurePrivateDir,
  readOrInitRosterStrict, withAsyncSwarmFileLock,
} from './remoteSwarmLocks.js'
import { reconcileRemoteSwarmOnBoot } from './remoteSwarmReconcile.js'
import { DEFAULT_READ_BOARD_MAX_BYTES, MAX_READ_BOARD_MAX_BYTES, MAX_SWARM_POST_CHARS } from './remoteSwarmTools.js'
import {
  extractRouteAllowedRemoteSwarmModels, filterAvailableRemoteSwarmModels,
  formatAvailableRemoteSwarmModelsHint, formatRemoteSwarmModelsResponse, resolveRemoteSwarmMemberModel,
} from './remoteSwarmModelPolicy.js'
import {
  DEFAULT_CALLER_TOKEN_TTL_MS, DEFAULT_MAX_PARALLEL_WORKERS, DEFAULT_WAIT_TIMEOUT_MS,
  deterministicSwarmUuid, hydrateRosterPlaybookPolicy, isMemberForcedReadOnlyByPolicy,
  isPolicyAllWorkersReadOnly, isPolicyCoordinatorReadOnly, serializeRosterPlaybookPolicy,
  isSwarmMemberEffectiveReadOnly,
  remoteSwarmLocationForSession,
  type KillMemberResult,
  type RemoteSwarmMcpContext,
  type RemoteSwarmOpsHost,
  type RemoteSwarmTelemetryEvent,
  type RemoteSwarmWorkerExecutor,
  type RemoteSwarmWorkerTurnInput,
  type RemoteSwarmWorkerTurnResult,
  type SwarmSessionState,
} from './remoteSwarm/types.js'
import {
  appendBoardPostOp,
  checkIdleWaitersOp,
  notifyAfterBoardPostOp,
  onExternalBoardWriteOp,
  postGatewayStallAlertOp,
} from './remoteSwarm/boardWaiters.js'
import { drainWorkerPendingReleases, scheduleWorkerRunOp } from './remoteSwarm/workerScheduler.js'
import { POLICY_TIGHTENED_READ_ONLY_ABORT } from './remoteSwarm/workerPolicyTightenRecovery.js'
import {
  registerTrustedSwarmLeaseScopeResolver,
  type TrustedSwarmLeaseMemberScope,
} from './remotePool/swarmReadOnlyLeasePolicy.js'
import {
  executeOperatorKillOp,
  executeOperatorSteerOp,
  handleToolCallOp,
  interruptSessionWorkersOp,
  killMemberInternalOp,
  shutdownSessionOp,
} from './remoteSwarm/operatorControl.js'

export type {
  BoardPostRecord,
  RemoteSwarmLocation,
  RemoteSwarmMcpContext,
  RemoteSwarmTelemetryEvent,
  RemoteSwarmWorkerExecutor,
  RemoteSwarmWorkerTurnInput,
  RemoteSwarmWorkerTurnResult,
  RosterChannelRecord,
  RosterFile,
  RosterMemberRecord,
}
export const REMOTE_SWARM_RECOVERY_FAILED = 'REMOTE_SWARM_RECOVERY_FAILED'
export {
  DEFAULT_MAX_PARALLEL_WORKERS,
  DEFAULT_READ_BOARD_MAX_BYTES,
  DEFAULT_WAIT_TIMEOUT_MS,
  MAX_READ_BOARD_MAX_BYTES,
  MAX_SWARM_POST_CHARS,
  deterministicSwarmUuid,
  extractRouteAllowedRemoteSwarmModels,
  filterAvailableRemoteSwarmModels,
  formatAvailableRemoteSwarmModelsHint,
  formatRemoteSwarmModelsResponse,
  reconcileRemoteSwarmOnBoot,
  remoteSwarmLocationForSession,
  resolveRemoteSwarmMemberModel,
}

/** Process-local registry binding active coordinator & worker sessions to their
 *  HMAC-signed RemoteSwarm caller tokens for MCP subprocess env injection. */
const activeMcpContexts = new Map<string, RemoteSwarmMcpContext>()
const activeRuntimeBySession = new Map<string, RemoteSwarmRuntime>()
let defaultRuntimeFactory: (() => RemoteSwarmRuntime) | null = null

export function setDefaultRemoteSwarmRuntimeFactory(
  factory: (() => RemoteSwarmRuntime) | null,
): void {
  defaultRuntimeFactory = factory
}

export function resolveDefaultRemoteSwarmRuntime(): RemoteSwarmRuntime | null {
  return defaultRuntimeFactory ? defaultRuntimeFactory() : null
}

export function lookupRemoteSwarmMcpContext(sessionKey: string): RemoteSwarmMcpContext | undefined {
  return activeMcpContexts.get(sessionKey.trim())
}

/**
 * Revoke the coordinator's MCP swarm context when the user turns OFF the Swarm
 * toggle on a follow-up turn (OCV5-842). Leaves worker MCP contexts and session
 * state intact so existing SwarmBoard views and later re-enabling still work.
 */
export function disableRemoteSwarmCoordinatorMcp(sessionKey: string): void {
  const key = sessionKey.trim()
  const existing = activeMcpContexts.get(key)
  if (existing && existing.memberName === 'coordinator') {
    activeMcpContexts.delete(key)
  }
}

export function lookupRemoteSwarmRuntimeForSession(
  sessionKey: string,
): RemoteSwarmRuntime | undefined {
  return activeRuntimeBySession.get(sessionKey.trim())
}

registerTrustedSwarmLeaseScopeResolver((sessionKey) => {
  const ctx = activeMcpContexts.get(sessionKey.trim())
  if (!ctx) return null
  const runtime = activeRuntimeBySession.get(ctx.coordinatorSessionKey)
  if (!runtime) return null
  return runtime.resolveTrustedMemberLeaseScope(ctx.coordinatorSessionKey, ctx.memberName, ctx.callerToken)
})

function decodeCallerTokenPayload(
  payloadB64: string,
  expectedSession: string,
  expectedMember: string,
  now: number,
): boolean {
  let decoded: string
  try {
    decoded = Buffer.from(payloadB64, 'base64url').toString('utf8')
  } catch (err) {
    void err
    return false
  }
  const lines = decoded.split('\n')
  if (lines.length !== 3) return false
  const [tokSession, tokMember, expStr] = lines
  const exp = Number.parseInt(expStr ?? '', 10)
  if (!Number.isFinite(exp) || exp <= now) return false
  return tokSession === expectedSession && tokMember === expectedMember
}

const runtimeLog = createLogger({ module: 'remoteSwarmRuntime' })

function isCallerTokenLiveInState(
  state: SwarmSessionState | undefined,
  rosterCache: RemoteSwarmRosterCache,
  cleanSession: string,
  cleanMember: string,
  token: string,
): boolean {
  if (!state || state.shuttingDown) return false
  if (cleanMember === 'coordinator') {
    return activeMcpContexts.get(cleanSession)?.callerToken === token
  }
  const rt = state.workers.get(cleanMember)
  if (!rt || !rt.running) return false
  let roster: RosterFile | null = null
  try {
    roster = rosterCache.read(state.location)
  } catch (err) {
    void err
    return false
  }
  const memberRec = roster?.members[cleanMember]
  if (!memberRec || memberRec.killed) return false
  return (
    activeMcpContexts.get(rt.workerSessionKey)?.callerToken === token ||
    (Boolean(rt.warmSessionKey) && activeMcpContexts.get(rt.warmSessionKey)?.callerToken === token)
  )
}

export class RemoteSwarmRuntime {
  private readonly sessions = new Map<string, SwarmSessionState>()
  private readonly maxParallelWorkers: number
  private readonly rootBase: string
  private readonly hmacSecret: Buffer
  private readonly rosterCache = new RemoteSwarmRosterCache()
  private readonly boardCache = new RemoteSwarmBoardCache()
  private readonly memoryGateOpts?: SwarmMemoryGateOptions
  private readonly logWarn: (msg: string, fields?: Record<string, unknown>) => void
  private activeWorkerSlots = 0
  private readonly slotQueue: Array<() => void> = []
  private executor?: RemoteSwarmWorkerExecutor

  constructor(opts?: {
    rootBase?: string
    maxParallelWorkers?: number
    executor?: RemoteSwarmWorkerExecutor
    hmacSecret?: Buffer
    memoryGate?: SwarmMemoryGateOptions
    log?: { warn?: (msg: string, fields?: Record<string, unknown>) => void }
  }) {
    this.rootBase = opts?.rootBase ?? antigravityRoot()
    const envRaw = (process.env.OC_REMOTE_SWARM_MAX_WORKERS ?? '').trim().toLowerCase()
    const envCap =
      !envRaw || envRaw === '0' || envRaw === 'unlimited' || envRaw === 'inf' || envRaw === 'infinity'
        ? 0
        : Number.parseInt(envRaw, 10)
    const configured =
      opts?.maxParallelWorkers !== undefined
        ? opts.maxParallelWorkers
        : Number.isFinite(envCap)
          ? envCap
          : DEFAULT_MAX_PARALLEL_WORKERS
    this.maxParallelWorkers =
      Number.isFinite(configured) && configured >= 1
        ? Math.floor(configured)
        : Number.POSITIVE_INFINITY
    this.executor = opts?.executor
    this.hmacSecret = opts?.hmacSecret ?? randomBytes(32)
    this.memoryGateOpts = opts?.memoryGate
    this.logWarn = (msg, fields) => {
      opts?.log?.warn?.(msg, fields)
      runtimeLog.warn(msg, fields)
    }
  }

  cacheStats(): {
    roster: ReturnType<RemoteSwarmRosterCache['stats']>
    board: ReturnType<RemoteSwarmBoardCache['stats']>
    briefIndexSize?: (swarmDir: string) => number
  } {
    return {
      roster: this.rosterCache.stats(),
      board: this.boardCache.stats(),
      briefIndexSize: (dir: string) => this.boardCache.briefIndexSize(dir),
    }
  }

  private opsHost(): RemoteSwarmOpsHost {
    return {
      sessions: this.sessions,
      maxParallelWorkers: this.maxParallelWorkers,
      slotQueue: this.slotQueue,
      rosterCache: this.rosterCache,
      boardCache: this.boardCache,
      memoryGateOpts: this.memoryGateOpts,
      logWarn: this.logWarn,
      getActiveWorkerSlots: () => this.activeWorkerSlots,
      setActiveWorkerSlots: (n) => { this.activeWorkerSlots = n },
      getExecutor: () => this.executor,
      setMcpContext: (k, ctx) => { activeMcpContexts.set(k, ctx) },
      deleteMcpContext: (k) => { activeMcpContexts.delete(k) },
      deleteRuntimeIfOwner: (k) => {
        if (activeRuntimeBySession.get(k) === this) activeRuntimeBySession.delete(k)
      },
      mintCallerToken: (s, m, ttl) => this.mintCallerToken(s, m, ttl),
      pathExists: (p) => existsSync(p),
      mutateRoster: (state, fn, opts) => this.mutateRoster(state, fn, opts),
      readRoster: (state) => this.readRoster(state),
      appendTranscriptStep: (state, convId, step, ev) =>
        this.appendTranscriptStep(state, convId, step, ev),
      recordCoordinatorTelemetry: (sk, ev) => this.recordCoordinatorTelemetry(sk, ev),
      appendBoardPost: (state, input) => this.appendBoardPost(state, input),
      notifyAfterBoardPost: (state, post, preloaded, gen) =>
        this.notifyAfterBoardPost(state, post, preloaded, gen),
      scheduleWorkerRun: (state, name, gen, triggerSeq) =>
        this.scheduleWorkerRun(state, name, gen, triggerSeq),
      checkIdleWaiters: (state) => checkIdleWaitersOp(this.opsHost(), state),
      killMemberInternal: (state, target, reason, opts) =>
        this.killMemberInternal(state, target, reason, opts),
    }
  }

  /** Mint an HMAC-signed caller token strictly binding (sessionKey, memberName, expiresAt). */
  mintCallerToken(
    sessionKey: string,
    memberName: string,
    ttlMs: number = DEFAULT_CALLER_TOKEN_TTL_MS,
  ): string {
    const cleanSession = sessionKey.trim()
    const cleanMember = memberName.trim().toLowerCase()
    const exp = Date.now() + Math.max(1_000, Math.floor(ttlMs))
    const payload = Buffer.from(`${cleanSession}\n${cleanMember}\n${exp}`, 'utf8').toString('base64url')
    const sig = createHmac('sha256', this.hmacSecret).update(payload, 'utf8').digest('base64url')
    return `rsw1.${payload}.${sig}`
  }

  /** Verify caller token (constant-time) and check live session/member turn ownership. */
  verifyCallerToken(
    token: string | undefined,
    expectedSessionKey: string,
    expectedMemberName: string,
    now: number = Date.now(),
  ): boolean {
    if (typeof token !== 'string' || !token.startsWith('rsw1.')) return false
    const parts = token.split('.')
    if (parts.length !== 3 || !parts[1] || !parts[2]) return false
    const expectedSig = createHmac('sha256', this.hmacSecret)
      .update(parts[1], 'utf8')
      .digest('base64url')
    const sigBuf = Buffer.from(parts[2], 'utf8')
    const expBuf = Buffer.from(expectedSig, 'utf8')
    if (sigBuf.length !== expBuf.length || !timingSafeEqual(sigBuf, expBuf)) return false
    const cleanSession = expectedSessionKey.trim()
    const cleanMember = expectedMemberName.trim().toLowerCase()
    if (!decodeCallerTokenPayload(parts[1], cleanSession, cleanMember, now)) return false
    return isCallerTokenLiveInState(
      this.sessions.get(cleanSession),
      this.rosterCache,
      cleanSession,
      cleanMember,
      token,
    )
  }

  setExecutor(executor: RemoteSwarmWorkerExecutor): void {
    this.executor = executor
  }

  resolveTrustedMemberLeaseScope(
    coordinatorSessionKey: string,
    memberName: string,
    callerToken: string,
  ): TrustedSwarmLeaseMemberScope | null {
    const cleanSession = coordinatorSessionKey.trim()
    const cleanMember = memberName.trim().toLowerCase()
    if (!this.verifyCallerToken(callerToken, cleanSession, cleanMember)) return null
    const state = this.sessions.get(cleanSession)
    if (!state || state.shuttingDown) return null
    let roster: RosterFile | null = null
    let rosterReadFailed = false
    try {
      roster = this.rosterCache.read(state.location)
    } catch (err) {
      void err
      rosterReadFailed = true
    }
    const policy = state.playbookPolicy ?? roster?.playbook_policy
    const playbookAllWorkersReadOnly = rosterReadFailed || isPolicyAllWorkersReadOnly(policy)
    if (cleanMember === 'coordinator') {
      return {
        coordinatorSessionKey: cleanSession,
        memberName: 'coordinator',
        role: 'coordinator',
        memberReadOnly:
          rosterReadFailed || isSwarmMemberEffectiveReadOnly('coordinator', roster?.members.coordinator, policy),
        playbookAllWorkersReadOnly: playbookAllWorkersReadOnly || isPolicyCoordinatorReadOnly(policy),
      }
    }
    if (rosterReadFailed) return null
    const rec = roster?.members[cleanMember]
    if (!rec || rec.killed) return null
    return {
      coordinatorSessionKey: cleanSession,
      memberName: cleanMember,
      role: rec.role,
      memberReadOnly: isSwarmMemberEffectiveReadOnly(cleanMember, rec, policy),
      playbookAllWorkersReadOnly,
    }
  }

  private isolateExistingWorkersForPolicyTightening(state: SwarmSessionState): void {
    if (!state.playbookPolicy) return
    const host = this.opsHost()
    for (const [workerName, rt] of state.workers.entries()) {
      if (!isMemberForcedReadOnlyByPolicy(workerName, state.playbookPolicy)) continue
      const warmIncompatible =
        (rt.warmSession !== null && !rt.warmSession.readOnly) ||
        (Boolean(rt.warmSessionKey) && !rt.warmSessionKey.includes('_ro_'))
      if (warmIncompatible) {
        if (rt.warmSessionKey) {
          rt.pendingReleaseSessionKeys.add(rt.warmSessionKey)
          activeMcpContexts.delete(rt.warmSessionKey)
        }
        rt.warmSession = null
        rt.warmSessionKey = ''
        rt.warmModel = ''
        void drainWorkerPendingReleases(host, rt)
      }
      if (rt.running && !rt.activeTurnReadOnly) {
        activeMcpContexts.delete(rt.workerSessionKey)
        rt.pendingWake = true
        rt.abortController?.abort(new Error(POLICY_TIGHTENED_READ_ONLY_ABORT))
      }
    }
  }

  isCoordinatorReadOnly(sessionKey: string): boolean {
    const clean = sessionKey.trim()
    const state = this.sessions.get(clean)
    let roster: RosterFile | null = null
    try {
      roster = this.rosterCache.read(state?.location ?? this.locationFor(clean))
    } catch (err) {
      void err
      return true
    }
    return isSwarmMemberEffectiveReadOnly('coordinator', roster?.members.coordinator, state?.playbookPolicy ?? roster?.playbook_policy)
  }

  async tightenPlaybookPolicyRoster(sessionKey: string): Promise<void> {
    const state = this.sessions.get(sessionKey.trim())
    if (!state || state.shuttingDown || !state.playbookPolicy) return
    this.isolateExistingWorkersForPolicyTightening(state)
    let existing: RosterFile | null = null
    try { existing = this.rosterCache.read(state.location) } catch { existing = null }
    const hasPolicyConstraint =
      isPolicyCoordinatorReadOnly(state.playbookPolicy) ||
      isPolicyAllWorkersReadOnly(state.playbookPolicy) ||
      state.playbookPolicy.readOnlyRoles.length > 0
    if (!existing && !hasPolicyConstraint) return
    await this.mutateRoster(state, (roster) => {
      if (isPolicyCoordinatorReadOnly(state.playbookPolicy) && roster.members.coordinator) {
        roster.members.coordinator.read_only = true
      }
      for (const [name, member] of Object.entries(roster.members)) {
        if (name === 'coordinator' || member.killed) continue
        if (isMemberForcedReadOnlyByPolicy(name, state.playbookPolicy)) member.read_only = true
      }
    })
  }

  locationFor(sessionKey: string): RemoteSwarmLocation {
    return remoteSwarmLocationForSession(sessionKey, this.rootBase)
  }

  /** Register/update coordinator metadata for an active remote Antigravity session. */
  registerSession(input: {
    sessionKey: string
    model: string
    effort?: string
    allowedModels?: readonly string[]
    workspaceCwd: string
    parentAgentId?: string
    allowedToolsets?: readonly string[]
    playbookPolicy?: TrustedSwarmPlaybookPolicy
  }): SwarmSessionState {
    const key = input.sessionKey.trim()
    const inferredAgent = /^agent:([A-Za-z0-9_-]{1,64}):/.exec(key)?.[1] ?? 'main'
    const parentAgentId = (input.parentAgentId ?? inferredAgent).trim() || 'main'
    let state = this.sessions.get(key)
    if (!state) {
      state = {
        sessionKey: key,
        location: this.locationFor(key),
        model: input.model,
        effort: input.effort,
        allowedModels: input.allowedModels !== undefined ? [...input.allowedModels] : undefined,
        workspaceCwd: input.workspaceCwd,
        parentAgentId,
        allowedToolsets: input.allowedToolsets ? [...input.allowedToolsets] : undefined,
        ...(input.playbookPolicy ? { playbookPolicy: input.playbookPolicy } : {}),
        workers: new Map(),
        waiters: new Set(),
        recentWakeReceipts: new Map(),
        shuttingDown: false,
        interruptGeneration: 0,
        boardSeqKnown: 0,
        coordinatorStepCounter: 0,
      }
      this.sessions.set(key, state)
    } else {
      state.model = input.model
      if (input.effort !== undefined) state.effort = input.effort
      if (input.allowedModels !== undefined) state.allowedModels = [...input.allowedModels]
      if (input.workspaceCwd) state.workspaceCwd = input.workspaceCwd
      if (input.parentAgentId) state.parentAgentId = parentAgentId
      if (input.allowedToolsets !== undefined) state.allowedToolsets = [...input.allowedToolsets]
      if (input.playbookPolicy !== undefined) state.playbookPolicy = input.playbookPolicy
      state.shuttingDown = false
    }
    if (state.playbookPolicy) {
      this.isolateExistingWorkersForPolicyTightening(state)
      void this.tightenPlaybookPolicyRoster(key).catch((err) => { void err })
    }
    const existingCtx = activeMcpContexts.get(key)
    const reuseExisting =
      existingCtx !== undefined &&
      existingCtx.memberName === 'coordinator' &&
      this.verifyCallerToken(existingCtx.callerToken, key, 'coordinator', Date.now() + 60 * 60_000)
    if (!reuseExisting) {
      activeMcpContexts.set(key, {
        coordinatorSessionKey: key,
        memberName: 'coordinator',
        callerToken: this.mintCallerToken(key, 'coordinator'),
      })
    }
    activeRuntimeBySession.set(key, this)
    return state
  }

  hydrateSessionFromDiskStrict(input: {
    sessionKey: string
    workspaceCwd?: string
    model?: string
    parentAgentId?: string
  }): { status: 'fresh' } | { status: 'hydrated'; state: SwarmSessionState } | { status: 'failed'; error: string } {
    const key = input.sessionKey.trim()
    if (!key) return { status: 'fresh' }
    const existing = this.sessions.get(key)
    if (existing && !existing.shuttingDown) {
      activeRuntimeBySession.set(key, this)
      return { status: 'hydrated', state: existing }
    }
    const location = this.locationFor(key)
    let roster: RosterFile | null = null
    try {
      roster = this.rosterCache.read(location)
    } catch (err) {
      return { status: 'failed', error: err instanceof Error ? err.message : String(err) }
    }
    if (!roster) return { status: 'fresh' }
    const inferredAgent = /^agent:([A-Za-z0-9_-]{1,64}):/.exec(key)?.[1] ?? 'main'
    const parentAgentId = (input.parentAgentId ?? inferredAgent).trim() || 'main'
    const resolvedModel =
      input.model?.trim() || roster.members.coordinator?.model?.trim() || 'antigravity-gemini-4-neon-remote'
    const resolvedCwd = input.workspaceCwd?.trim() || roster.workspace_cwd?.trim() || process.cwd()
    let headSeq = 0
    try { headSeq = this.boardCache.sync(location.swarmDir).headSeq } catch (err) { void err }
    const hydratedPolicy = hydrateRosterPlaybookPolicy(roster.playbook_policy)
    const state: SwarmSessionState = {
      sessionKey: key, location, model: resolvedModel, workspaceCwd: resolvedCwd, parentAgentId,
      ...(hydratedPolicy ? { playbookPolicy: hydratedPolicy } : {}),
      workers: new Map(), waiters: new Set(), recentWakeReceipts: new Map(),
      shuttingDown: false, interruptGeneration: 0, boardSeqKnown: headSeq, coordinatorStepCounter: 0,
    }
    this.sessions.set(key, state)
    activeRuntimeBySession.set(key, this)
    return { status: 'hydrated', state }
  }

  hydrateSessionFromDisk(input: {
    sessionKey: string
    workspaceCwd?: string
    model?: string
    parentAgentId?: string
  }): SwarmSessionState | null {
    const res = this.hydrateSessionFromDiskStrict(input)
    return res.status === 'hydrated' ? res.state : null
  }

  setSessionAllowedModels(
    sessionKey: string,
    allowedModels: readonly string[] | undefined,
    defaultEffort?: string,
  ): void {
    const state = this.sessions.get(sessionKey.trim())
    if (!state || state.shuttingDown) return
    if (allowedModels !== undefined) state.allowedModels = [...allowedModels]
    if (defaultEffort !== undefined) state.effort = defaultEffort
  }

  disableCoordinatorMcp(sessionKey: string): void {
    disableRemoteSwarmCoordinatorMcp(sessionKey)
  }

  getActiveSwarmLocation(sessionKey: string): RemoteSwarmLocation | null {
    const loc = this.locationFor(sessionKey)
    return existsSync(join(loc.swarmDir, 'members.json')) ? loc : null
  }

  private mutateRoster<T>(
    state: SwarmSessionState,
    fn: (roster: RosterFile) => T,
    opts?: { persist?: boolean },
  ): Promise<T> {
    const persist = opts?.persist !== false
    return withAsyncSwarmFileLock(state.location, '.roster.lock', () => {
      const { roster, initialized } = readOrInitRosterStrict(state.location, {
        model: state.model,
        sessionKey: state.sessionKey,
        workspaceCwd: state.workspaceCwd,
      })
      const result = fn(roster)
      if (persist) {
        roster.runtime = 'remote'
        roster.session_key = state.sessionKey
        if (state.workspaceCwd) roster.workspace_cwd = state.workspaceCwd
        if (state.playbookPolicy) {
          roster.playbook_policy = serializeRosterPlaybookPolicy(state.playbookPolicy)
          if (isPolicyCoordinatorReadOnly(state.playbookPolicy) && roster.members.coordinator) {
            roster.members.coordinator.read_only = true
          }
          for (const [name, member] of Object.entries(roster.members)) {
            if (name === 'coordinator' || member.killed) continue
            if (isMemberForcedReadOnlyByPolicy(name, state.playbookPolicy)) member.read_only = true
          }
        }
        atomicWriteJson(join(state.location.swarmDir, 'members.json'), roster)
        this.rosterCache.recordWritten(state.location, roster)
      } else if (initialized) {
        this.rosterCache.recordWritten(state.location, roster)
      }
      return result
    })
  }

  private async readRoster(state: SwarmSessionState): Promise<RosterFile> {
    const cached = this.rosterCache.read(state.location, {
      defaultModel: state.model,
      sessionKey: state.sessionKey,
      workspaceCwd: state.workspaceCwd,
    })
    if (cached) return cached
    return this.mutateRoster(state, (roster) => roster, { persist: false })
  }

  private appendTranscriptStep(
    state: SwarmSessionState,
    memberConvId: string,
    stepIndex: number,
    ev: RemoteSwarmTelemetryEvent,
  ): void {
    try {
      const logsDir = join(state.location.brainDir, memberConvId, '.system_generated', 'logs')
      ensurePrivateDir(logsDir)
      const transcriptPath = join(logsDir, 'transcript.jsonl')
      const record: Record<string, unknown> = {
        step_index: stepIndex,
        type: ev.type,
        status: ev.status,
        created_at: new Date().toISOString(),
      }
      if (ev.toolName) {
        record.tool_calls = [{ name: ev.toolName, arguments: ev.toolArgs ?? {} }]
      }
      if (
        ev.inputTokens !== undefined ||
        ev.outputTokens !== undefined ||
        ev.cacheReadTokens !== undefined ||
        ev.thinkingTokens !== undefined
      ) {
        record.usage = {
          input_tokens: Math.max(0, Math.floor(ev.inputTokens ?? 0)),
          output_tokens: Math.max(0, Math.floor(ev.outputTokens ?? 0)),
          ...(ev.cacheReadTokens !== undefined
            ? { cache_read_tokens: Math.max(0, Math.floor(ev.cacheReadTokens)) }
            : {}),
          ...(ev.thinkingTokens !== undefined
            ? { thinking_tokens: Math.max(0, Math.floor(ev.thinkingTokens)) }
            : {}),
        }
      }
      if (ev.error) record.content = ev.error
      appendFileSync(transcriptPath, `${JSON.stringify(record)}\n`, { mode: 0o600 })
    } catch (err) {
      void err
    }
  }

  recordCoordinatorTelemetry(sessionKey: string, ev: RemoteSwarmTelemetryEvent): void {
    const state = this.sessions.get(sessionKey.trim())
    if (!state) return
    state.coordinatorStepCounter += 1
    this.appendTranscriptStep(state, state.location.swarmId, state.coordinatorStepCounter, ev)
  }

  private appendBoardPost(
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
    return appendBoardPostOp(this.opsHost(), state, input)
  }

  async interruptSessionWorkers(
    sessionKey: string,
    reason = 'user_stop',
    opts?: { stopWaitTimeoutMs?: number },
  ): Promise<{ interrupted: boolean; abortedWorkers: string[]; unblockedWaiters: number }> {
    return interruptSessionWorkersOp(this.opsHost(), sessionKey, reason, opts)
  }

  async executeOperatorKill(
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
    return executeOperatorKillOp(this.opsHost(), sessionKey, targetName, reason)
  }

  async executeOperatorSteer(
    sessionKey: string,
    targetName: string,
    directive: string,
    channel = 'main',
    requestId?: string,
  ): Promise<BoardPostRecord> {
    return executeOperatorSteerOp(this.opsHost(), sessionKey, targetName, directive, channel, requestId)
  }

  postGatewayStallAlert(
    sessionKey: string,
    alert: { target: string; channel?: string; message: string; reason?: string; attempt?: number },
  ): Promise<BoardPostRecord | null> {
    return postGatewayStallAlertOp(this.opsHost(), sessionKey, alert)
  }

  onExternalBoardWrite(
    sessionKey: string,
    opts?: { seq?: number; target?: string },
  ): { woke: boolean; wokenMembers: string[] } {
    return onExternalBoardWriteOp(this.opsHost(), sessionKey, opts)
  }

  private notifyAfterBoardPost(
    state: SwarmSessionState,
    post: BoardPostRecord,
    preloadedPosts?: BoardPostRecord[],
    expectedGeneration?: number,
  ): string[] {
    return notifyAfterBoardPostOp(this.opsHost(), state, post, preloadedPosts, expectedGeneration)
  }

  private scheduleWorkerRun(
    state: SwarmSessionState,
    workerName: string,
    expectedGeneration?: number,
    triggerSeq?: number,
  ): boolean {
    return scheduleWorkerRunOp(this.opsHost(), state, workerName, expectedGeneration, triggerSeq)
  }

  private killMemberInternal(
    state: SwarmSessionState,
    targetName: string,
    reason: string,
    opts?: { forceDirtyWorktree?: boolean; stopWaitTimeoutMs?: number; caller?: string },
  ): Promise<KillMemberResult> {
    return killMemberInternalOp(this.opsHost(), state, targetName, reason, opts)
  }

  async handleToolCall(input: {
    sessionKey: string
    callerMember?: string
    tool: 'swarm' | 'post_message' | 'read_board' | 'swarm_wait'
    args: Record<string, unknown>
  }): Promise<Record<string, unknown>> {
    return handleToolCallOp(this.opsHost(), input)
  }

  async shutdownSession(sessionKey: string): Promise<{ preservedDirtyWorktrees: string[] }> {
    return shutdownSessionOp(this.opsHost(), sessionKey)
  }

  async shutdownAll(): Promise<{ preservedDirtyWorktrees: string[] }> {
    const results = await Promise.allSettled(
      [...this.sessions.keys()].map((k) => this.shutdownSession(k)),
    )
    const preservedDirtyWorktrees: string[] = []
    for (const r of results) {
      if (r.status === 'fulfilled') {
        preservedDirtyWorktrees.push(...r.value.preservedDirtyWorktrees)
      }
    }
    return { preservedDirtyWorktrees }
  }
}

export { getSwarmPlaybook, listSwarmPlaybooks } from './swarmCommand.js'
export { isClonedCoordinatorMismatch, isForkedWorkerGhostSwarm } from './swarmDirDiscovery.js'
