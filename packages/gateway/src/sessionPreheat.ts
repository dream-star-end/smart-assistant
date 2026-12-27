import { hasDirectMaster, standbyToolHostSettings } from './gatewayRuntimeSettings.js'
import { preheatRequiresRoute, isRemoteChatModel } from './contracts/enginePreheat.js'
import {
  isCanonicalSessionId,
  isHiddenSystemAgentId,
  parseSessionWorkspaceMode,
  type SessionWorkspaceMode,
} from '@openclaude/protocol'
import type { AgentDef } from '@openclaude/storage'
import { resolveGatewayPort } from './gatewayTypes.js'
import type { getSharedStandbyToolHostPool } from './execEnv/remoteToolHostPool.js'
import type { LocalExecutionPort } from './contracts/gatewayPorts.js'
import { resolveEngine } from './engine/registry.js'
import type { _buildSafeCodexRouteOverride } from './routeOverrides.js'
import type { PreheatPreparation } from './engine/preheatReservations.js'

const ENGINE_PREHEAT_AGENT_ID_RE = /^[A-Za-z0-9._:-]{1,64}$/
const ENGINE_PREHEAT_REASON_RE = /^[a-zA-Z0-9._:-]{1,64}$/
const DEFAULT_REMOTE_TOOLHOST_ROOT = '/home/agent/.openclaude/.cc5-native-tools'

export type EnginePreheatBody = {
  sessionId: string
  agentId: string
  modelId?: string
  effortLevel?: string | null
  workspaceMode?: SessionWorkspaceMode
  codexRouteHint?: { kind: 'official_oauth' }
  reason?: string
}

export type EnginePreheatValidation =
  | { ok: true; payload: EnginePreheatBody }
  | { ok: false; error: string }

export function validateEnginePreheatBody(parsed: unknown): EnginePreheatValidation {
  if (!parsed || typeof parsed !== 'object') {
    return { ok: false, error: 'body must be a JSON object' }
  }
  const body = parsed as Record<string, unknown>
  const sessionId = body.sessionId
  if (!isCanonicalSessionId(sessionId)) {
    return { ok: false, error: 'sessionId required' }
  }
  const agentId = body.agentId
  if (typeof agentId !== 'string' || !ENGINE_PREHEAT_AGENT_ID_RE.test(agentId)) {
    return { ok: false, error: 'agentId required' }
  }
  if (isHiddenSystemAgentId(agentId)) {
    return { ok: false, error: 'agentId required' }
  }
  let modelId: string | undefined
  if (body.modelId !== undefined) {
    if (typeof body.modelId !== 'string' || body.modelId.length === 0 || body.modelId.length > 128) {
      return { ok: false, error: 'modelId invalid' }
    }
    modelId = body.modelId
  }
  if (body.effortLevel !== undefined && body.effortLevel !== null &&
    (typeof body.effortLevel !== 'string' || !/^[a-z]{1,16}$/.test(body.effortLevel))) {
    return { ok: false, error: 'effortLevel invalid' }
  }
  if (body.workspaceMode !== undefined && parseSessionWorkspaceMode(body.workspaceMode) === null) {
    return { ok: false, error: 'workspaceMode invalid' }
  }
  let codexRouteHint: { kind: 'official_oauth' } | undefined
  if (body.codexRouteHint !== undefined) {
    const hint = body.codexRouteHint
    if (!hint || typeof hint !== 'object' || Array.isArray(hint) ||
      Object.keys(hint).length !== 1 || (hint as { kind?: unknown }).kind !== 'official_oauth') {
      return { ok: false, error: 'codexRouteHint invalid' }
    }
    codexRouteHint = { kind: 'official_oauth' }
  }
  let reason: string | undefined
  if (typeof body.reason === 'string' && ENGINE_PREHEAT_REASON_RE.test(body.reason.trim())) {
    reason = body.reason.trim()
  }
  return { ok: true, payload: { sessionId, agentId, ...(modelId ? { modelId } : {}),
    ...(codexRouteHint ? { codexRouteHint } : {}),
    ...(reason ? { reason } : {}),
    ...(body.effortLevel !== undefined ? { effortLevel: body.effortLevel as string | null } : {}),
    ...(body.workspaceMode !== undefined ? { workspaceMode: body.workspaceMode as SessionWorkspaceMode } : {}) } }
}

export type SessionPreheatHost = {
  _localExecution?: Pick<LocalExecutionPort, 'localExecutionOverride' | 'resolveLocalExecutionIfEnforced'>
  buildPreheatCodexRoute?: typeof _buildSafeCodexRouteOverride
  log: { info: (msg: string, fields?: unknown) => void; warn: (msg: string, fields?: unknown, err?: unknown) => void }
  sessions: {
    getByKey: (key: string) => unknown
    getOrCreate: (opts: Record<string, unknown>) => Promise<unknown>
    preheatRunner: (session: unknown, preparation?: PreheatPreparation) => Promise<string>
    hasRemoteBoundResume?: (key: string) => boolean
  }
  _getAgentsConfig: () => Promise<{ agents: AgentDef[] }>
  deps: { config: { defaults: { model: string }; gateway?: { port: number } } }
  preheatRemoteStandbyToolHost?: (opts: { sessionKey: string; modelId?: string }) => Promise<boolean>
}

async function warmRemoteStandbyToolHostIfAvailable(
  host: SessionPreheatHost,
  sessionKey: string,
  modelId: string | undefined,
): Promise<boolean> {
  if (typeof host.preheatRemoteStandbyToolHost === 'function') {
    return await host.preheatRemoteStandbyToolHost({ sessionKey, modelId }).catch(() => false)
  }
  const inContainer = hasDirectMaster()
  const rawStandby = standbyToolHostSettings().OC_CC5_TOOLHOST_STANDBY?.trim().toLowerCase()
  if (!inContainer || rawStandby === '0' || rawStandby === 'false' || rawStandby === 'off') {
    return false
  }
  return await resolveGatewayPort<typeof getSharedStandbyToolHostPool>('standbyToolHostPool')()
    .prewarm(DEFAULT_REMOTE_TOOLHOST_ROOT)
    .catch(() => false)
}

/** 容器内真实预热:投影授权 → getOrCreate → preheatRunner。供 internal 口与容器 GET 钩子共用。 */
export async function runSessionPreheat(
  host: SessionPreheatHost,
  sessId: string,
  userId: string,
  row: {
    agentId?: string
    modelId?: string
    effortLevel?: string | null
    workspaceMode?: SessionWorkspaceMode
    codexRouteHint?: { kind: 'official_oauth' }
    reason?: string
  },
): Promise<void> {
  const aid = row.agentId || 'main'
  if (isHiddenSystemAgentId(aid)) return
  const sessionKey = `agent:${aid}:webchat:dm:${sessId}`
  const existingSession = host.sessions.getByKey(sessionKey)
  const isRemoteLaneRequest =
    (row.modelId && isRemoteChatModel(row.modelId)) ||
    Boolean(host.sessions.hasRemoteBoundResume?.(sessionKey))

  if (isRemoteLaneRequest) {
    // Existing in-memory remote session: run non-destructive preheatRunner (warms ToolHost + catalog).
    if (existingSession) {
      const remotePrep: PreheatPreparation = {
        ...(row.modelId ? { model: row.modelId } : {}),
        ...(row.effortLevel !== undefined ? { effortLevel: row.effortLevel ?? undefined } : {}),
        ...(row.reason ? { reason: row.reason } : {}),
      }
      const outcome = await host.sessions.preheatRunner(existingSession, remotePrep)
      if (outcome !== 'started' && outcome !== 'already_running') {
        host.log.info('engine_preheat_skipped', { sessionKey, outcome })
      }
      return
    }
    // Cold remote session without an in-memory RemoteEngineAdapter: NEVER spawn a local runner
    // (preserves fail-closed remote restore), but warm the container's standby ToolHost pool!
    const standbyWarmed = await warmRemoteStandbyToolHostIfAvailable(host, sessionKey, row.modelId)
    if (standbyWarmed) {
      host.log.info('engine_preheat', {
        sessionKey,
        outcome: 'standby_toolhost_warmed',
        ...(row.modelId ? { modelId: row.modelId } : {}),
      })
      return
    }
    host.log.info('engine_preheat_skipped', { sessionKey, outcome: 'skipped_remote_lane' })
    return
  }

  const cfg = await host._getAgentsConfig()
  const agent = cfg.agents.find((a) => a.id === aid) ?? ({ id: aid } as AgentDef)
  const { resolveLocalExecutionIfEnforced, localExecutionOverride } =
    host._localExecution ?? resolveGatewayPort<LocalExecutionPort>('localExecution')
  const preExec = await resolveLocalExecutionIfEnforced({
    agent,
    kind: 'prewarm',
    ...(row.modelId ? { model: row.modelId } : {}),
    defaultModel: host.deps.config.defaults.model,
  })
  const effectiveModel = preExec?.canonicalModel ?? row.modelId ?? agent.model ?? host.deps.config.defaults.model
  const engine = preExec?.engine ?? resolveEngine(effectiveModel, agent)
  let preparation: PreheatPreparation | undefined
  if (preheatRequiresRoute(engine)) {
    if (!preExec || !row.codexRouteHint) {
      host.log.info('engine_preheat_skipped', { sessionKey, outcome: 'skipped_route_unknown' })
      return
    }
    const buildRoute = host.buildPreheatCodexRoute ??
      resolveGatewayPort<typeof _buildSafeCodexRouteOverride>('preheatCodexRoute')
    const route = buildRoute({
      agent, model: preExec.canonicalModel, authority: preExec,
      rawRoute: row.codexRouteHint, officialRelayPort: host.deps.config.gateway?.port ?? 0,
    })
    if (!route) return
    preparation = {
      model: preExec.canonicalModel,
      codexRoute: route,
      ...(row.effortLevel !== undefined ? { effortLevel: row.effortLevel ?? undefined } : {}),
      ...(row.reason ? { reason: row.reason } : {}),
    }
  } else if (row.modelId || row.effortLevel !== undefined || row.reason) {
    preparation = {
      ...(effectiveModel ? { model: effectiveModel } : {}),
      ...(row.effortLevel !== undefined ? { effortLevel: row.effortLevel ?? undefined } : {}),
      ...(row.reason ? { reason: row.reason } : {}),
    }
  }

  let session = existingSession
  if (!session) {
    const override = localExecutionOverride(preExec)
    session = await host.sessions.getOrCreate({
      sessionKey,
      agent,
      ...override,
      ...(override.model === undefined && row.modelId ? { model: row.modelId } : {}),
      channel: 'webchat',
      peerId: sessId,
      userId,
      preheatOnly: true,
      ...(row.effortLevel !== undefined ? { effortLevel: row.effortLevel } : {}),
      ...(row.workspaceMode ? { workspaceMode: row.workspaceMode } : {}),
    })
  }
  const outcome = await host.sessions.preheatRunner(session, preparation)
  if (outcome !== 'started' && outcome !== 'already_running') {
    host.log.info('engine_preheat_skipped', { sessionKey, outcome })
  }
}
