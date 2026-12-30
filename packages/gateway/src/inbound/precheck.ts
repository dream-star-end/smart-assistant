/**
 * Inbound precheck stage: duplicate idempotency handling, agent/model routing,
 * defensive turn-option sanitization, and workspace availability gating (OCV5-928).
 */
import { isRemoteCodexEffortBackend, supportsLocalNativeEffortTarget, supportsNativeEffortEngine } from '../engine/engineAdapter.js'
import type { ChannelAdapter } from '@openclaude/plugin-sdk'
import {
  PLATFORM_REASONING_EFFORTS,
  assertIdentityCompatReady,
  collabModeToSwarmMode,
  isClientMessageId,
  isServiceTier,
  remoteCodexBaseId,
  normalizeCollabMode,
  parsePersistentLimits,
  parseSessionWorkspaceMode,
  resolveIdentityCompat,
  sanitizeExpertTeamPayload,
  sanitizeRoundtableHandoffPayload,
  type ModelAuthorityEngine,
  type OutboundMessage,
  type ServiceTier,
} from '@openclaude/protocol'
import {
  fetchIdentityCompatProjection,
  resolveRuntimeExecutionAgent,
  syncMarketplaceHub,
  type AgentDef,
  type AgentsConfig,
} from '@openclaude/storage'
import { isHiddenSystemAgentId, isTopLevelCollabAgent, isTopLevelInteractiveSessionKey } from '../agentVisibility.js'
import { supportsLocalPersistent, supportsLocalUltra, unavailableNativeEffort } from '../engine/nativeAdmission.js'
import { inferAgentForModel } from '../inferAgentForModel.js'
import type { TurnExecutionDescriptor } from '../modelAuthority.js'
import type { CodexProviderConfigOverride } from '../engine/codexShared.js'
import { isRegisteredAssistantOrchestrator } from '../engine/assistantOrchestratorHook.js'
import { capMarketplaceToolsets, mergeOnDemandToolsets } from '../toolsetIntent.js'
import type {
  ExtendedInboundMessage,
  ExtractedTurnOptions,
  InboundDispatchHost,
} from './types.js'

const ALLOWED_REASONING_EFFORTS = new Set<string>(PLATFORM_REASONING_EFFORTS)

export function readFrameUserId(frame: ExtendedInboundMessage): string {
  return typeof frame._userId === 'string' ? frame._userId : 'default'
}

export function handleDuplicateIdempotency(
  host: InboundDispatchHost,
  frame: ExtendedInboundMessage,
  makePeerKey: (userId: string, channel: string, peerId: string) => string,
): boolean {
  const idempotencyPreReserved = frame._idempotencyPreReserved === true
  if (
    !frame.idempotencyKey ||
    idempotencyPreReserved ||
    !host._isIdempotencyDuplicate(frame.idempotencyKey)
  ) {
    return false
  }
  host.log.debug('duplicate idempotencyKey', { key: frame.idempotencyKey })
  const peerKey = makePeerKey(readFrameUserId(frame), frame.channel, frame.peer.id)
  const clients = host.clientsByPeer.get(peerKey)
  if (clients) {
    const ack = JSON.stringify({
      type: 'outbound.ack',
      idempotencyKey: frame.idempotencyKey,
      deduplicated: true,
      peer: frame.peer,
      ...(isClientMessageId(frame.clientMessageId) ? { clientMessageId: frame.clientMessageId } : {}),
    })
    for (const ws of clients) {
      try {
        ws.send(ack)
      } catch (err) {
        void err
      }
    }
  }
  return true
}

export interface ResolveAgentRouteDeps {
  allowedInboundModels: ReadonlySet<string>
  bindAdmittedSessionKey: (sessionKey: string) => void
  deliverHiddenAgentError: (sessionKey: string, userId: string) => void
  deliverEarlyReject: (args: {
    sessionKey: string
    userId: string
    code: 'upstream_failed'
    message: string
    legacyErrorText: string
  }) => void
}

async function resolveInitialAgentAndSessionKey(
  host: InboundDispatchHost,
  frame: ExtendedInboundMessage,
  cfg: AgentsConfig,
  deps: ResolveAgentRouteDeps,
): Promise<{ agent: AgentDef; sessionKey: string } | null> {
  if (frame.agentId && isHiddenSystemAgentId(frame.agentId)) {
    const safePeerId = frame.peer.id.replace(/[^a-zA-Z0-9_-]/g, '_')
    deps.deliverHiddenAgentError(
      `agent:${frame.agentId}:${frame.channel}:${frame.peer.kind}:${safePeerId}`,
      readFrameUserId(frame),
    )
    return null
  }
  const projection = await fetchIdentityCompatProjection()
  const frameIdentity =
    frame.agentId && projection ? resolveIdentityCompat(frame.agentId, projection) : undefined
  if (frameIdentity) assertIdentityCompatReady(frameIdentity)
  if (frameIdentity?.profile && !cfg.agents.some((a) => a.id === frameIdentity.executionAgentId)) {
    throw new Error('COMPAT_CONFIG_CONFLICT: canonical agent missing')
  }
  let agent: AgentDef
  let sessionKey: string
  if (frame.agentId) {
    agent =
      cfg.agents.find((a) => a.id === (frameIdentity?.executionAgentId ?? frame.agentId)) ??
      cfg.agents.find((a) => a.id === cfg.default) ??
      cfg.agents.find((a) => a.id === 'main') ?? { id: 'main' }
    const safePeer = frame.peer.id.replace(/[^a-zA-Z0-9_-]/g, '_')
    sessionKey = `agent:${frame.agentId}:${frame.channel}:${frame.peer.kind}:${safePeer}`
  } else {
    const routed = host.router.route(frame)
    sessionKey = routed.sessionKey
    agent = routed.agent
  }
  deps.bindAdmittedSessionKey(sessionKey)
  agent = (await resolveRuntimeExecutionAgent(agent, cfg, projection)).agent
  if (isHiddenSystemAgentId(agent.id)) {
    deps.deliverHiddenAgentError(sessionKey, readFrameUserId(frame))
    return null
  }
  return { agent, sessionKey }
}

// Same resolved model and owner as an ordinary message. Nothing from the
// picker grants permission to spawn children or changes the stored effort.
export function allowsUltraTurn(frame: ExtendedInboundMessage, model: string | undefined,
    authority: TurnExecutionDescriptor | undefined, agentId: string, sessionKey: string): boolean {
  return frame.effortLevel === 'ultra' && supportsLocalUltra(remoteCodexBaseId(model) ?? model) &&
    allowsNativeRequest(frame, model, authority, agentId, sessionKey)
}

function allowsNativeRequest(frame: ExtendedInboundMessage, model: string | undefined,
    authority: TurnExecutionDescriptor | undefined, agentId: string, sessionKey: string): boolean {
  if (remoteCodexBaseId(model)) {
    const backend = authority?.executionBackend
    if (!authority || authority.canonicalModel !== model || !supportsNativeEffortEngine(authority.engine) ||
        !isRemoteCodexEffortBackend(backend) ||
        backend.sessionKey !== sessionKey || authority.capabilityProfile?.codexTurnEffort !== frame.effortLevel ||
        authority.capabilityProfile.codexServiceTier != null || frame.conversationMode === 'plan') return false
  } else if (authority && !supportsLocalNativeEffortTarget(authority.engine, authority.executionBackend)) {
    return false
  }
  return frame.model === model &&
    frame.channel === 'webchat' && frame.peer.kind === 'dm' && isClientMessageId(frame.clientMessageId) &&
    isTopLevelInteractiveSessionKey(sessionKey) && isTopLevelCollabAgent(agentId) &&
    frame.serviceTier == null && (frame.collabMode === 'solo' || frame.collabMode === 'team' || frame.collabMode === 'swarm')
}

/** Same primary chat boundary as Ultra; no automatic renewal, cross-model fallback or goal loop. */
export function allowsPersistentTurn(frame: ExtendedInboundMessage, model: string | undefined,
    authority: TurnExecutionDescriptor | undefined, agentId: string, sessionKey: string): boolean {
  return frame.effortLevel === 'persistent' && supportsLocalPersistent(remoteCodexBaseId(model) ?? model) &&
    allowsNativeRequest(frame, model, authority, agentId, sessionKey) &&
    (frame.persistentLimits === undefined || !!parsePersistentLimits(frame.persistentLimits)) &&
    !frame.content?.recovery?.automatic && !frame.content?.imageEdit
}

export async function resolveAgentAndModelRoute(
  host: InboundDispatchHost,
  frame: ExtendedInboundMessage,
  turnAuthority: TurnExecutionDescriptor | undefined,
  deps: ResolveAgentRouteDeps,
): Promise<{ agent: AgentDef; sessionKey: string; safeModelForRouting: string | undefined } | null> {
  try {
    await syncMarketplaceHub({ timeoutMs: 4000, staleWhileRevalidate: true })
  } catch (err) {
    host.log.warn('syncMarketplaceHub failed in inbound precheck', { err: String(err) })
  }
  const cfg = await host._getAgentsConfig()
  const initial = await resolveInitialAgentAndSessionKey(host, frame, cfg, deps)
  if (!initial) return null
  let { agent, sessionKey } = initial
  const safeModelForRouting: string | undefined =
    turnAuthority !== undefined
      ? turnAuthority.canonicalModel
      : typeof frame.model === 'string' && deps.allowedInboundModels.has(frame.model)
        ? frame.model
        : undefined
  if ((frame.effortLevel === 'persistent' || frame.persistentLimits !== undefined) &&
      !allowsPersistentTurn(frame, safeModelForRouting, turnAuthority, agent.id, sessionKey)) {
    const message = '持续模式需要已支持该功能的标准速度 Astra 主对话，请重新选择后发送。'
    deps.deliverEarlyReject({ sessionKey, userId: readFrameUserId(frame), code: 'upstream_failed',
      message, legacyErrorText: `[error] ${message}` })
    return null
  }
  if (frame.effortLevel === 'ultra' && !allowsUltraTurn(frame, safeModelForRouting, turnAuthority, agent.id, sessionKey)) {
    const message = unavailableNativeEffort('ultra') ?? 'Ultra 仅支持标准速度的已就绪 Codex 主会话。'
    deps.deliverEarlyReject({ sessionKey, userId: readFrameUserId(frame), code: 'upstream_failed',
      message, legacyErrorText: '[error] ' + message })
    return null
  }
  if (!safeModelForRouting) {
    return { agent, sessionKey, safeModelForRouting }
  }
  const decision = inferAgentForModel({
    model: safeModelForRouting,
    requestedAgentId: agent.id,
    defaultAgentId: cfg.default,
    agents: cfg.agents,
  })
  if ('error' in decision) {
    host.log.warn('inferAgentForModel rejected', {
      model: safeModelForRouting,
      requestedAgentId: agent.id,
      error: decision.error,
      reason: decision.reason,
    })
    deps.deliverEarlyReject({
      sessionKey,
      userId: readFrameUserId(frame),
      code: 'upstream_failed',
      message: '模型服务暂时不可用，请稍后重试或切换模型',
      legacyErrorText: '[error] 模型服务暂时不可用，请稍后重试或切换模型',
    })
    return null
  }
  if (decision.agentId !== agent.id) {
    const overrideAgent = cfg.agents.find((a) => a.id === decision.agentId)
    if (overrideAgent) {
      agent = overrideAgent
      const safePeer = frame.peer.id.replace(/[^a-zA-Z0-9_-]/g, '_')
      sessionKey = `agent:${agent.id}:${frame.channel}:${frame.peer.kind}:${safePeer}`
    } else {
      host.log.error('inferAgentForModel returned unknown agentId', {
        decisionAgentId: decision.agentId,
      })
    }
  }
  return { agent, sessionKey, safeModelForRouting }
}

export interface RouteOverrideBuilders {
  buildCodex: (args: {
    agent: AgentDef
    model?: string
    rawRoute: unknown
    officialRelayPort: number
    authority?: { canonicalModel: string; engine: ModelAuthorityEngine }
  }) => CodexProviderConfigOverride | null
  buildGrok: (args: {
    agent: AgentDef
    model?: string
    rawRoute: unknown
    officialRelayPort: number
    authority?: { canonicalModel: string; engine: ModelAuthorityEngine }
  }) => ReturnType<typeof import('../routeOverrides.js')._buildSafeGrokRouteOverride>
  buildZcode: (args: {
    agent: AgentDef
    model?: string
    rawRoute: unknown
    officialRelayPort: number
    authority?: { canonicalModel: string; engine: ModelAuthorityEngine }
  }) => ReturnType<typeof import('../routeOverrides.js')._buildSafeZcodeRouteOverride>
  buildAntigravity: (args: {
    agent: AgentDef
    model?: string
    rawRoute: unknown
    officialRelayPort: number
    authority?: { canonicalModel: string; engine: ModelAuthorityEngine }
  }) => ReturnType<typeof import('../routeOverrides.js')._buildSafeAntigravityRouteOverride>
}

function resolveSafeEffortLevel(
  rawEffort: unknown,
  turnAuthority: TurnExecutionDescriptor | undefined,
): string | null | undefined {
  const allowedEfforts: ReadonlySet<string> =
    turnAuthority !== undefined ? new Set(turnAuthority.supportedEfforts) : ALLOWED_REASONING_EFFORTS
  if (rawEffort === null) return null
  if (typeof rawEffort === 'string' && allowedEfforts.has(rawEffort)) return rawEffort
  if (rawEffort === undefined && turnAuthority?.codexDefaultEffort !== undefined) {
    return turnAuthority.codexDefaultEffort
  }
  return undefined
}

export function extractTurnOptions(
  host: InboundDispatchHost,
  frame: ExtendedInboundMessage,
  agent: AgentDef,
  sessionKey: string,
  safeModelForRouting: string | undefined,
  turnAuthority: TurnExecutionDescriptor | undefined,
  routeBuilders: RouteOverrideBuilders,
): ExtractedTurnOptions {
  const activeUserId = readFrameUserId(frame)
  const lastActiveChannel =
    typeof frame._lastActiveChannel === 'string' ? frame._lastActiveChannel : frame.channel
  host.lastActiveChannel.set(agent.id, {
    channel: lastActiveChannel,
    peerId: typeof frame._lastActivePeerId === 'string' ? frame._lastActivePeerId : frame.peer.id,
    sessionKey,
    userId: activeUserId,
    at: Date.now(),
  })
  const safeServiceTier: ServiceTier | null = isServiceTier(frame.serviceTier)
    ? frame.serviceTier
    : null
  const safeEffortLevel = resolveSafeEffortLevel(frame.effortLevel, turnAuthority)
  const safeModelSwitchId =
    typeof frame.modelSwitchId === 'string' && /^[A-Za-z0-9:_-]{8,128}$/.test(frame.modelSwitchId)
      ? frame.modelSwitchId
      : undefined
  const safeRequestId =
    typeof frame.requestId === 'string' && frame.requestId.length > 0 ? frame.requestId : undefined
  const safeClientMessageId =
    frame.channel === 'webchat' && isClientMessageId(frame.clientMessageId)
      ? frame.clientMessageId
      : undefined
  const safeWorkspaceMode = parseSessionWorkspaceMode(frame._workspaceMode) ?? undefined
  const safeExpertTeam = sanitizeExpertTeamPayload(frame.expertTeam)
  const safeRoundtableHandoff = sanitizeRoundtableHandoffPayload(frame.roundtableHandoff)
  const normalizedCollabMode = normalizeCollabMode({
    collabMode: frame.collabMode,
    teamMode: frame.teamMode === true,
    swarmMode: frame.swarmMode === true,
  })
  const inboundCollabMode =
    safeExpertTeam && normalizedCollabMode === 'solo' && frame.swarmMode !== true
      ? 'team'
      : normalizedCollabMode
  const authorityRef =
    turnAuthority !== undefined
      ? { canonicalModel: turnAuthority.canonicalModel, engine: turnAuthority.engine }
      : undefined
  const baseRouteArgs = {
    agent,
    model: safeModelForRouting,
    officialRelayPort: host.deps.config.gateway.port,
    ...(authorityRef ? { authority: authorityRef } : {}),
  }
  const baseToolsets = agent.toolsets ?? host.deps.config.defaults.toolsets
  let effectiveToolsets = isRegisteredAssistantOrchestrator(sessionKey)
    ? baseToolsets
    : mergeOnDemandToolsets(baseToolsets, host.deps.config, frame.content.text ?? '')
  effectiveToolsets = capMarketplaceToolsets(agent.source, agent.toolsets, effectiveToolsets)
  const effectiveAgent =
    effectiveToolsets === undefined ? agent : { ...agent, toolsets: effectiveToolsets }
  return {
    activeUserId,
    safeServiceTier,
    safeEffortLevel,
    safeModel: safeModelForRouting,
    safeModelSwitchId,
    safeRequestId,
    safeClientMessageId,
    safeWorkspaceMode,
    inboundCollabMode,
    swarmMode: collabModeToSwarmMode(inboundCollabMode),
    safeExpertTeam,
    safeRoundtableHandoff,
    safeCodexRoute: routeBuilders.buildCodex({ ...baseRouteArgs, rawRoute: frame.__oc_codex_route }),
    safeGrokRoute: routeBuilders.buildGrok({ ...baseRouteArgs, rawRoute: frame.__oc_grok_route }),
    safeZcodeRoute: routeBuilders.buildZcode({ ...baseRouteArgs, rawRoute: frame.__oc_zcode_route }),
    safeAntigravityRoute: routeBuilders.buildAntigravity({
      ...baseRouteArgs,
      rawRoute: frame.__oc_antigravity_route,
    }),
    effectiveToolsets,
    effectiveAgent,
  }
}

export function buildProjectUnavailableMessage(chatWorkspace: {
  unavailable?: string
  unavailableCode?: string
}): { message: string; legacyErrorText: string } {
  const storage = chatWorkspace.unavailable === 'project_storage_unavailable'
  const message = !storage
    ? '项目信息暂时没有加载出来，这一轮还没有开始，也不会计费。请稍后用下方按钮重新发送。'
    : chatWorkspace.unavailableCode === 'EACCES' || chatWorkspace.unavailableCode === 'EPERM'
      ? '这个项目在容器里的文件没有读取权限，这一轮还没有开始，也不会计费。重试不会好转，需要先修复项目目录的权限。'
      : '这个项目在容器里的文件读取出错，这一轮还没有开始，也不会计费。可以稍后重新发送；反复出现需要检查容器存储。'
  return {
    message,
    legacyErrorText: storage
      ? '[error] 项目文件暂时无法读取，这一轮尚未开始。'
      : '[error] 项目信息暂时没有加载出来，这一轮尚未开始。',
  }
}

export function deliverAdapterDirect(
  adapter: ChannelAdapter | undefined,
  out: OutboundMessage & { _userId?: string },
): void {
  if (!adapter) return
  const { _userId: _strip, ...adapterOut } = out
  void _strip
  adapter.send(adapterOut).catch((err) => {
    void err
  })
}
