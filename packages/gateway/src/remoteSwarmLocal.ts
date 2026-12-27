/**
 * Container-local loopback HTTP endpoint (`/internal/v3/remote-swarm/*`) + production
 * worker executor for `RemoteSwarmRuntime` (OCV5-835).
 *
 * Security invariants:
 *   - Loopback-only (`127.0.0.1` / `::1`) + raw container gateway accessToken + HMAC-signed
 *     per-session/per-member caller token (`x-oc-remote-swarm-token`). Never routed via browser `/api/*`.
 *   - Rejects unregistered sessions (fail-closed; no auto-registration from arbitrary headers).
 *   - Workers inherit the parent coordinator agent's identity & toolset ceiling (NEVER escalate to `main`).
 *   - Workers forward parent billing attribution (`parentTurnKey`, `parentSessionId`, `delegateAgentId`)
 *     and use per-turn unique `sessionKey` / `peerId` so `turnKey` and freshness checks never collide.
 *   - Checks `AbortSignal` after every async preparation step before calling `sessions.submit()`, and
 *     releases lanes strictly scoped by `(operationId, generation)`.
 */
import { createHash } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { resolveCanonicalModelFamily, REMOTE_SWARM_LOCAL_PREFIX, type ExpertTeamPayload } from '@openclaude/protocol'
import type { AgentDef, AgentsConfig } from '@openclaude/storage'
import { listClientSessions } from '@openclaude/storage'
import type { GatewayStreamEvent } from './ccbMessageParser.js'
import { normalizeSwarmToolName } from './engine/antigravitySwarmWatcher.js'
import { resolveTurnPlaybookPolicy } from './engine/swarmPlaybookExpand.js'
import { checkToken } from './security/sessionToken.js'
import { probeEnvFacts } from './envProbe.js'
import { acquireDelegateRemoteLane, releaseDelegateRemoteLaneSession } from './remotePool/workerLaneLease.js'
import { getDefaultRoundtableManager } from './roundtable/roundtableManager.js'
import type { RemoteSwarmWarmSessionProof } from './remoteSwarm/types.js'
import {
  type ActiveLaneScopeStore,
  type WorkerTurnMetricsAccumulator,
  acquireContinuableOrRotatedWorkerLane,
  canEnforceReadOnlyWorkerSession,
  capWorkerToolsets,
  countActiveLaneScopes,
  finalizeWorkerTurnLease,
  handleWorkerSubmitEvent,
  isWorkerTurnAcceptedAndContinuable,
  releaseTrackedWorkerSessionScopes,
  removeActiveLaneScope,
} from './remoteSwarmWorkerLane.js'
import {
  REMOTE_SWARM_RECOVERY_FAILED,
  RemoteSwarmRuntime,
  type RemoteSwarmWorkerExecutor,
  type RemoteSwarmWorkerTurnInput,
  type RemoteSwarmWorkerTurnResult,
  disableRemoteSwarmCoordinatorMcp,
  lookupRemoteSwarmRuntimeForSession,
  reconcileRemoteSwarmOnBoot,
  setDefaultRemoteSwarmRuntimeFactory,
} from './remoteSwarmRuntime.js'
import type { SessionRegistryPort as SessionManager } from './contracts/sessionRegistryPort.js'
import { getSwarmPlaybook } from './swarmCommand.js'
import { isEngineLocalTurnExempt } from './modelAuthority.js'
import { resolveGuardMode } from './agentEfficiencyGuard.js'
import {
  GatewayToolBrokerRuntime,
  type GatewayToolBrokerRuntimeOptions,
  type ToolBrokerApprovalBridge,
  type ToolBrokerApprovalCardContext,
} from './toolBrokerRuntime.js'

export { REMOTE_SWARM_LOCAL_PREFIX, REMOTE_SWARM_RECOVERY_FAILED, setDefaultRemoteSwarmRuntimeFactory, GatewayToolBrokerRuntime }
export type {
  RemoteSwarmRuntime,
  GatewayToolBrokerRuntimeOptions,
  ToolBrokerApprovalBridge,
  ToolBrokerApprovalCardContext,
}

/**
 * B05-P32 single-authority Gateway selfhost gate for ToolBroker assembly:
 * enabled ONLY when explicitly opted in via proven product identity (`explicit === true`)
 * or when selfhost exemption (`OC_SELFHOST_ENGINE_LOCAL_TURNS=1`) is set.
 * Commercial deployments (including Aurora v5) evaluate to `false` with zero side effects.
 */
export function isGatewayToolBrokerSelfhostEnabled(explicit?: boolean): boolean {
  if (typeof explicit === 'boolean') return explicit
  return isEngineLocalTurnExempt()
}

export function createGatewayToolBrokerRuntime(
  opts: GatewayToolBrokerRuntimeOptions = {},
): GatewayToolBrokerRuntime {
  const hostBin = opts.hostBin !== undefined ? opts.hostBin : probeEnvFacts().hostBin
  return new GatewayToolBrokerRuntime({
    shellHookGuardMode: resolveGuardMode(),
    hostBin,
    ...opts,
  })
}

export const REMOTE_SWARM_SESSION_HEADER = 'x-oc-remote-swarm-session'
export const REMOTE_SWARM_MEMBER_HEADER = 'x-oc-remote-swarm-member'
export const REMOTE_SWARM_TOKEN_HEADER = 'x-oc-remote-swarm-token'

const VALID_SWARM_TOOLS = new Set(['swarm', 'post_message', 'read_board', 'swarm_wait'] as const)
const SESSION_KEY_RE = /^agent:[A-Za-z0-9_-]{1,64}:[A-Za-z0-9_-]{1,32}:[A-Za-z0-9_-]{1,32}:[A-Za-z0-9_.:-]{1,180}$/
const MEMBER_HEADER_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/

function isLoopbackAddress(addr: string | undefined): boolean {
  if (!addr) return false
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1'
}

export { capWorkerToolsets }

export async function handleRemoteSwarmLocal(input: {
  method: string
  pathname: string
  remoteAddress: string | undefined
  authorized: boolean
  sessionHeader: string | undefined
  memberHeader: string | undefined
  tokenHeader: string | undefined
  bodyRaw: string
  runtime: RemoteSwarmRuntime
}): Promise<{ status: number; body: Record<string, unknown> }> {
  if (!isLoopbackAddress(input.remoteAddress)) {
    return { status: 403, body: { ok: false, error: 'loopback only' } }
  }
  if (!input.authorized) {
    return { status: 401, body: { ok: false, error: 'unauthorized' } }
  }
  if (input.method !== 'POST') {
    return { status: 405, body: { ok: false, error: 'POST required' } }
  }

  const prefixWithSlash = REMOTE_SWARM_LOCAL_PREFIX.endsWith('/')
    ? REMOTE_SWARM_LOCAL_PREFIX
    : `${REMOTE_SWARM_LOCAL_PREFIX}/`
  if (!input.pathname.startsWith(prefixWithSlash)) {
    return { status: 404, body: { ok: false, error: 'unknown remote-swarm route' } }
  }
  const toolRaw = input.pathname.slice(prefixWithSlash.length).trim()
  if (!VALID_SWARM_TOOLS.has(toolRaw as 'swarm' | 'post_message' | 'read_board' | 'swarm_wait')) {
    return { status: 404, body: { ok: false, error: `unknown remote-swarm tool: ${toolRaw}` } }
  }
  const tool = toolRaw as 'swarm' | 'post_message' | 'read_board' | 'swarm_wait'

  const sessionKey = (input.sessionHeader ?? '').trim()
  if (!SESSION_KEY_RE.test(sessionKey)) {
    return { status: 400, body: { ok: false, error: 'invalid remote swarm session header' } }
  }
  const callerMemberRaw = (input.memberHeader ?? 'coordinator').trim().toLowerCase() || 'coordinator'
  if (!MEMBER_HEADER_RE.test(callerMemberRaw)) {
    return { status: 400, body: { ok: false, error: 'invalid remote swarm member header' } }
  }
  if (!input.runtime.verifyCallerToken(input.tokenHeader, sessionKey, callerMemberRaw)) {
    return { status: 401, body: { ok: false, error: 'invalid or expired remote swarm caller token' } }
  }

  let args: Record<string, unknown> = {}
  if (input.bodyRaw.trim()) {
    try {
      const parsed = JSON.parse(input.bodyRaw) as unknown
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return { status: 400, body: { ok: false, error: 'JSON object body required' } }
      }
      args = parsed as Record<string, unknown>
    } catch {
      return { status: 400, body: { ok: false, error: 'invalid JSON body' } }
    }
  }

  try {
    const result = await input.runtime.handleToolCall({
      sessionKey,
      callerMember: callerMemberRaw,
      tool,
      args,
    })
    return { status: 200, body: result }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    const status = msg === 'REMOTE_SWARM_SESSION_NOT_REGISTERED' ? 404 : 400
    return { status, body: { ok: false, error: msg } }
  }
}


function buildWorkerUsageAttribution(
  workerName: string,
  parent: { peerId?: string | null; _currentTurnKey?: string | null } | undefined,
): {
  mode: 'delegate'
  delegateAgentId: string
  parentSessionId?: string
  parentTurnKey?: string
} {
  return {
    mode: 'delegate',
    delegateAgentId: `swarm:${workerName}`,
    ...(parent?.peerId ? { parentSessionId: parent.peerId } : {}),
    ...(parent?._currentTurnKey ? { parentTurnKey: parent._currentTurnKey } : {}),
  }
}

function buildCompletedWorkerTurnResult(input: {
  acc: WorkerTurnMetricsAccumulator
  keepWarm: boolean
  effectiveSessionKey: string
  canonicalModel: string
  readOnly: boolean | undefined
  workspaceCwd: string
  operationId: string
  generation: string | undefined
}): RemoteSwarmWorkerTurnResult {
  const { acc, keepWarm } = input
  const warmProof: RemoteSwarmWarmSessionProof | null = keepWarm
    ? {
        sessionKey: input.effectiveSessionKey,
        model: input.canonicalModel,
        readOnly: Boolean(input.readOnly),
        workspaceCwd: input.workspaceCwd,
        operationId: input.operationId,
        generation: input.generation,
      }
    : null
  return {
    text: acc.output,
    ...(acc.turnError ? { error: acc.turnError } : {}),
    warmSession: warmProof,
    inputTokens: acc.inputTokens,
    outputTokens: acc.outputTokens,
    ...(acc.cacheReadTokens > 0 ? { cacheReadTokens: acc.cacheReadTokens } : {}),
    ...(acc.thinkingTokens > 0 ? { thinkingTokens: acc.thinkingTokens } : {}),
  }
}

export function createGatewayRemoteSwarmExecutor(deps: {
  sessions: SessionManager
  resolveAgent: (agentId: string) => Promise<AgentDef | null> | AgentDef | null
  log: { warn: (msg: string, fields?: Record<string, unknown>) => void }
}): RemoteSwarmWorkerExecutor {
  /** Maps worker sessionKey -> all unreleased Master `(operationId, generation)` scopes. */
  const activeLaneScopes: ActiveLaneScopeStore = new Map()

  return {
    getActiveLaneScopeCount: () => countActiveLaneScopes(activeLaneScopes),
    async runWorkerTurn(input: RemoteSwarmWorkerTurnInput): Promise<RemoteSwarmWorkerTurnResult> {
      let emittedErrorTelemetry = false
      const reportErrorTelemetry = (errMsg: string): void => {
        if (emittedErrorTelemetry || !errMsg) return
        emittedErrorTelemetry = true
        input.onTelemetry({ type: 'ERROR', status: 'ERROR', error: errMsg })
      }
      const failEarly = (errMsg: string): RemoteSwarmWorkerTurnResult => {
        reportErrorTelemetry(errMsg)
        return { text: '', error: errMsg, warmSession: null }
      }

      if (input.signal.aborted) return failEarly('aborted before start')
      const parent = deps.sessions.getByKey(input.coordinatorSessionKey)
      // Also cover a worker restored from an earlier, less restrictive roster.
      const requiredFamily = parent?._swarmRequiredFamily
      if (requiredFamily && resolveCanonicalModelFamily(input.model) !== requiredFamily) {
        return failEarly('SWARM_CROSS_FAMILY_DISABLED: 该成员与协调者不同家族，请改用同家族模型')
      }
      const effectiveAgentId = (parent?.agentId ?? input.parentAgentId ?? '').trim()
      if (!effectiveAgentId) return failEarly('missing parent agent identity for swarm worker')
      const parentAgent = await deps.resolveAgent(effectiveAgentId)
      if (!parentAgent) return failEarly(`parent agent not found: ${effectiveAgentId}`)

      const cappedToolsets = capWorkerToolsets(parentAgent.toolsets, input.allowedToolsets, {
        readOnly: input.readOnly,
      })
      if (
        (parentAgent.toolsets !== undefined || input.allowedToolsets !== undefined) &&
        cappedToolsets !== undefined &&
        cappedToolsets.length === 0
      ) {
        return failEarly('worker toolset intersection with parent coordinator is empty')
      }
      if (input.signal.aborted) return failEarly('aborted during agent resolution')

      const laneRes = await acquireContinuableOrRotatedWorkerLane({
        sessions: deps.sessions, input, effectiveAgentId, parent, activeLaneScopes, acquireLane: acquireDelegateRemoteLane, log: deps.log,
      })
      if (!laneRes.ok) return failEarly(laneRes.error)
      const { lease, sessionKey: effectiveSessionKey, prompt: effectivePrompt } = laneRes
      if (input.signal.aborted) {
        const rel = await lease.release({ outcome: 'interrupted', releaseLane: true })
        if (rel.released || rel.state === 'mismatch' || rel.state === 'not_found') {
          removeActiveLaneScope(activeLaneScopes, effectiveSessionKey, { operationId: lease.operationId, generation: lease.generation })
        }
        return failEarly('aborted during lane acquisition')
      }

      const workerAgent: AgentDef = {
        ...parentAgent,
        model: lease.canonicalModel,
        ...(cappedToolsets !== undefined ? { toolsets: cappedToolsets } : {}),
      }
      const sessionSlug = createHash('sha256')
        .update(`${input.coordinatorSessionKey}\n${effectiveSessionKey}`, 'utf8')
        .digest('hex')
        .slice(0, 16)
      const workerPeerId = `rsw_${sessionSlug}_${input.workerName.replace(/[^A-Za-z0-9_-]/g, '_')}`
      const acc: WorkerTurnMetricsAccumulator = {
        output: '', inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, thinkingTokens: 0,
      }
      const hadPreExistingSession = Boolean(deps.sessions.getByKey(effectiveSessionKey))
      let turnsBeforeSubmit = 0
      let submitAttempted = false
      let submitResolvedCleanly = false

      try {
        const session = await deps.sessions.getOrCreate({
          sessionKey: effectiveSessionKey,
          agent: workerAgent,
          model: lease.canonicalModel,
          executionAuthority: {
            canonicalModel: lease.canonicalModel,
            engine: lease.engine,
            executionBackend: lease.executionBackend,
            supportsVision: lease.turnModelAuthority.executionDescriptor.supportsVision,
            source: 'bridge_signed',
          },
          channel: 'swarm',
          peerId: workerPeerId,
          repoSessionId: parent?.peerId ?? parent?.repoSessionId,
          workspaceMode: parent?.workspaceMode,
          workspaceCwd: input.workspaceCwd,
          projectId: parent?.projectId ?? undefined,
          parentSessionKey: input.coordinatorSessionKey,
          title: `[swarm:${input.workerName}]`,
          delegationDepth: 1,
          usageAttribution: buildWorkerUsageAttribution(input.workerName, parent),
        })
        session._swarmRequiredFamily = requiredFamily
        turnsBeforeSubmit = typeof session.turns === 'number' ? session.turns : 0

        if (input.readOnly && !canEnforceReadOnlyWorkerSession(session)) {
          acc.turnError = 'SWARM_READ_ONLY_ISOLATION_UNSUPPORTED: worker runner cannot enforce hard read-only isolation'
          reportErrorTelemetry(acc.turnError)
        } else if (input.signal.aborted) {
          acc.turnError = 'aborted before submit'
          reportErrorTelemetry(acc.turnError)
        } else {
          ;(session.runner as { setReadOnly?: (ro: boolean) => void }).setReadOnly?.(Boolean(input.readOnly))
          const onAbort = () => {
            try { session.runner.interrupt?.('user') } catch (err) { void err }
          }
          input.signal.addEventListener('abort', onAbort, { once: true })
          try {
            submitAttempted = true
            await deps.sessions.submit(
              session,
              effectivePrompt,
              (ev) => handleWorkerSubmitEvent(ev, acc, input, reportErrorTelemetry),
              input.effort,
              lease.canonicalModel,
              lease.billingRequestId,
              undefined,
              undefined,
              {
                modelAuthority: lease.turnModelAuthority,
                ...(input.readOnly ? { readOnly: true } : {}),
              },
            )
            submitResolvedCleanly = true
          } finally {
            input.signal.removeEventListener('abort', onAbort)
          }
        }
      } catch (err) {
        acc.turnError = acc.turnError ?? (err instanceof Error ? err.message : String(err))
        reportErrorTelemetry(acc.turnError)
      }

      const keepWarm = isWorkerTurnAcceptedAndContinuable({
        submitResolvedCleanly, aborted: input.signal.aborted, acc,
        sessions: deps.sessions, effectiveSessionKey, turnsBeforeSubmit,
      })
      await finalizeWorkerTurnLease({
        lease,
        sessions: deps.sessions,
        activeLaneScopes,
        workerSessionKey: effectiveSessionKey,
        keepWarm,
        aborted: input.signal.aborted,
        submitAttempted,
        shouldDestroySessionOnRelease: !hadPreExistingSession || Boolean(acc.sawExecutionActivity),
        turnError: acc.turnError,
      })

      if (acc.turnError) reportErrorTelemetry(acc.turnError)
      return buildCompletedWorkerTurnResult({
        acc,
        keepWarm,
        effectiveSessionKey,
        canonicalModel: lease.canonicalModel,
        readOnly: input.readOnly,
        workspaceCwd: input.workspaceCwd,
        operationId: lease.operationId,
        generation: lease.generation,
      })
    },

    releaseWorkerSession(workerSessionKey: string): Promise<{ released: boolean; state: string }> {
      return releaseTrackedWorkerSessionScopes({
        workerSessionKey,
        sessions: deps.sessions,
        activeLaneScopes,
        releaseRemoteScope: (scope) =>
          releaseDelegateRemoteLaneSession({
            sessionKey: workerSessionKey,
            operationId: scope.operationId,
            generation: scope.generation,
            log: deps.log,
          }),
      })
    },
  }
}

export function createGatewayRemoteSwarmRuntime(deps: {
  sessions: SessionManager
  getAgentsConfig: () => Promise<AgentsConfig>
  defaultModel: string
  log: { warn: (msg: string, fields?: Record<string, unknown>) => void }
}): RemoteSwarmRuntime {
  const executor = createGatewayRemoteSwarmExecutor({
    sessions: deps.sessions,
    resolveAgent: async (agentId) => {
      const cfg = await deps.getAgentsConfig()
      return cfg.agents.find((a) => a.id === agentId) ?? null
    },
    log: deps.log,
  })
  return new RemoteSwarmRuntime({ executor })
}

export async function handleGatewayRemoteSwarmHttp(deps: {
  req: IncomingMessage
  res: ServerResponse
  url: URL
  extractToken: (req: IncomingMessage) => string
  accessToken: string
  readBody: (req: IncomingMessage, maxBytes?: number) => Promise<string>
  sendJson: (res: ServerResponse, code: number, body: unknown) => void
  runtime: RemoteSwarmRuntime
  sessions: SessionManager
}): Promise<void> {
  void deps.sessions
  const authorized = checkToken(deps.extractToken(deps.req), deps.accessToken)
  const bodyRaw = deps.req.method === 'POST' ? await deps.readBody(deps.req, 512 * 1024) : ''
  const sessionHeader = deps.req.headers[REMOTE_SWARM_SESSION_HEADER]
  const memberHeader = deps.req.headers[REMOTE_SWARM_MEMBER_HEADER]
  const tokenHeader = deps.req.headers[REMOTE_SWARM_TOKEN_HEADER]
  const result = await handleRemoteSwarmLocal({
    method: deps.req.method ?? 'GET',
    pathname: deps.url.pathname,
    remoteAddress: deps.req.socket.remoteAddress,
    authorized,
    sessionHeader: Array.isArray(sessionHeader) ? sessionHeader[0] : sessionHeader,
    memberHeader: Array.isArray(memberHeader) ? memberHeader[0] : memberHeader,
    tokenHeader: Array.isArray(tokenHeader) ? tokenHeader[0] : tokenHeader,
    bodyRaw,
    runtime: deps.runtime,
  })
  deps.sendJson(deps.res, result.status, result.body)
}

const REMOTE_SWARM_SELF_TOOLS = new Set([
  'swarm',
  'post_message',
  'read_board',
  'swarm_wait',
])

export async function interruptGatewayRemoteSwarmSession(
  runtime: RemoteSwarmRuntime | null | undefined,
  sessionKey: string,
  reason = 'user_stop',
): Promise<boolean> {
  let roundtableInterrupted = false
  try {
    roundtableInterrupted =
      (await getDefaultRoundtableManager()?.interruptSession(sessionKey, reason)) ?? false
  } catch {
    roundtableInterrupted = false
  }
  const rt = runtime ?? lookupRemoteSwarmRuntimeForSession(sessionKey)
  if (!rt) return roundtableInterrupted
  try {
    const res = await rt.interruptSessionWorkers(sessionKey, reason)
    return res.interrupted || roundtableInterrupted
  } catch {
    return roundtableInterrupted
  }
}

export async function reconcileGatewayRemoteSwarmOnBoot(deps: {
  agentsConfig?: AgentsConfig | null
  candidateUserIds?: string[]
  log: {
    info?: (msg: string, fields?: Record<string, unknown>) => void
    warn: (msg: string, fields?: Record<string, unknown>) => void
  }
}): Promise<void> {
  try {
    const workspaceRoots = [
      ...new Set(
        (deps.agentsConfig?.agents ?? [])
          .map((a) => a.cwd)
          .filter((cwd): cwd is string => typeof cwd === 'string' && cwd.trim().length > 0),
      ),
    ]
    let archivedIdsPromise: Promise<Set<string>> | null = null
    const getArchivedSessionIds = (): Promise<Set<string>> => {
      if (!archivedIdsPromise) {
        const probedUid = probeEnvFacts().uid
        const candidateUserIds = [
          ...new Set([
            'default',
            ...(probedUid ? [`c:${probedUid}`, probedUid] : []),
            ...(deps.candidateUserIds ?? []),
          ]),
        ]
        archivedIdsPromise = Promise.all(
          candidateUserIds.map((uid) =>
            listClientSessions(uid, { includeArchived: true }).catch(() => ({ sessions: [] })),
          ),
        ).then((results) => {
          const ids = new Set<string>()
          for (const res of results) {
            for (const meta of res.sessions) {
              if (meta.archived === true) ids.add(meta.id)
            }
          }
          return ids
        })
      }
      return archivedIdsPromise
    }
    await reconcileRemoteSwarmOnBoot({
      workspaceRoots,
      isSessionArchived: async ({ sessionKey }) => {
        if (!sessionKey) return false
        const peerId = sessionKey.split(':').slice(4).join(':')
        if (!peerId) return false
        const archivedIds = await getArchivedSessionIds()
        return archivedIds.has(peerId)
      },
      log: deps.log,
    })
  } catch (err) {
    deps.log.warn('remote swarm boot reconcile failed (continuing startup)', {
      error: err instanceof Error ? err.message : String(err),
    })
  }
}

export async function prepareRemoteSwarmInboundTurn(input: {
  sessionKey: string
  isRemoteAntigravity: boolean
  effectiveModel?: string
  swarmRequested: boolean
  rawUserText?: string
  expertTeam?: ExpertTeamPayload
  effort?: string
  workspaceCwd: string
  parentAgentId: string
  allowedToolsets?: readonly string[]
  ensureRuntime: () => RemoteSwarmRuntime
}): Promise<RemoteSwarmRuntime | null> {
  if (input.isRemoteAntigravity && input.effectiveModel && input.swarmRequested) {
    const rt = input.ensureRuntime()
    const playbookPolicy = resolveTurnPlaybookPolicy(
      input.rawUserText,
      input.expertTeam?.playbookId,
      getSwarmPlaybook,
    )
    if (!playbookPolicy) {
      const hydrated = rt.hydrateSessionFromDiskStrict({
        sessionKey: input.sessionKey,
        workspaceCwd: input.workspaceCwd,
        model: input.effectiveModel,
        parentAgentId: input.parentAgentId,
      })
      if (hydrated.status === 'failed') {
        disableRemoteSwarmCoordinatorMcp(input.sessionKey)
        throw new Error(`${REMOTE_SWARM_RECOVERY_FAILED}: ${hydrated.error}`)
      }
    }
    rt.registerSession({
      sessionKey: input.sessionKey,
      model: input.effectiveModel,
      effort: input.effort,
      workspaceCwd: input.workspaceCwd,
      parentAgentId: input.parentAgentId,
      allowedToolsets: input.allowedToolsets,
      ...(playbookPolicy ? { playbookPolicy } : {}),
    })
    if (playbookPolicy) {
      await rt.tightenPlaybookPolicyRoster(input.sessionKey)
    }
    rt.recordCoordinatorTelemetry(input.sessionKey, {
      type: 'USER_INPUT',
      status: 'DONE',
    })
    return rt
  }
  disableRemoteSwarmCoordinatorMcp(input.sessionKey)
  await interruptGatewayRemoteSwarmSession(null, input.sessionKey, 'swarm_disabled')
  return null
}

export function recordRemoteSwarmLeaderStreamEvent(
  runtime: RemoteSwarmRuntime | null,
  sessionKey: string,
  e: GatewayStreamEvent,
): void {
  if (!runtime) return
  if (e.kind === 'block') {
    const b = e.block as { kind?: unknown; toolName?: unknown; inputJson?: unknown }
    const normalizedTool = typeof b?.toolName === 'string' ? normalizeSwarmToolName(b.toolName) : ''
    if (
      b?.kind === 'tool_use' &&
      normalizedTool &&
      !REMOTE_SWARM_SELF_TOOLS.has(normalizedTool)
    ) {
      runtime.recordCoordinatorTelemetry(sessionKey, {
        type: 'TOOL_CALL',
        status: 'ACTIVE',
        toolName: normalizedTool,
        toolArgs:
          b.inputJson && typeof b.inputJson === 'object'
            ? (b.inputJson as Record<string, unknown>)
            : {},
      })
    }
  } else if (e.kind === 'usage') {
    const extraUsage = e.usage as { thinkingTokens?: unknown; thoughtsTokens?: unknown }
    const thinkingTokens =
      typeof extraUsage.thinkingTokens === 'number' && Number.isFinite(extraUsage.thinkingTokens)
        ? Math.max(0, Math.floor(extraUsage.thinkingTokens))
        : typeof extraUsage.thoughtsTokens === 'number' && Number.isFinite(extraUsage.thoughtsTokens)
          ? Math.max(0, Math.floor(extraUsage.thoughtsTokens))
          : undefined
    runtime.recordCoordinatorTelemetry(sessionKey, {
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      inputTokens: e.usage.inputTokens ?? 0,
      outputTokens: e.usage.outputTokens ?? 0,
      ...(e.usage.cacheReadTokens !== undefined ? { cacheReadTokens: e.usage.cacheReadTokens } : {}),
      ...(thinkingTokens !== undefined ? { thinkingTokens } : {}),
    })
  } else if (e.kind === 'error') {
    runtime.recordCoordinatorTelemetry(sessionKey, {
      type: 'ERROR',
      status: 'ERROR',
      error: e.error,
    })
  }
}
