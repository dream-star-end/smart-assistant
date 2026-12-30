/**
 * Inbound turn preamble stage: Antigravity swarm detection, Advisor freeze/preamble,
 * Team Mode deliberation preamble, remote multimodal payload, and per-turn session stashing (OCV5-928).
 */
import { readFile } from 'node:fs/promises'
import type { ChannelAdapter } from '@openclaude/plugin-sdk'
import {
  AGENT_MODEL_AUTO,
  collabConfigVersionOf,
  collabModeToSwarmMode,
  isAntigravityEngineModel,
  isCollaborationMode,
  isCursorEngineModel,
  isRemoteDriverExecutionBackend,
  parseSwarmSlashCommand,
  resolveCanonicalModelFamily,
  sanitizeRoundtableHandoffPayload,
  type CollaborationMode as CollabMode,
  type ExpertTeamPayload,
  type RoundtableHandoffPayload,
} from '@openclaude/protocol'
import { paths, type AgentDef, type AgentsConfig } from '@openclaude/storage'
import { isTopLevelCollabAgent, isTopLevelInteractiveSessionKey } from '../agentVisibility.js'
import {
  clearProjectedDelegatesForParent,
  markParentSessionSwarmActive,
} from '../delegate/swarmProjection.js'
import {
  hasLiveCoreAntigravitySwarmWorkers,
  prepareAntigravitySwarmInboundDirective,
} from '../engine/antigravitySwarmDirective.js'
import { resolveEngine } from '../engine/registry.js'
import { isModelAuthorityRequired, type TurnExecutionDescriptor } from '../modelAuthority.js'
import { getLocalCatalogView } from '../modelCatalogClient.js'
import { buildRemoteInboundTurnPayload } from '../remotePool/remoteInboundMultimodal.js'
import { prepareRemoteSwarmInboundTurn } from '../remoteSwarmLocal.js'
import { resolveSafeWorkspaceArtifactPath } from '../roundtable/artifactWriter.js'
import type { AgentSession } from '../sessionTypes.js'
import {
  buildExpertTeamPreamble,
  buildTeamPreamble,
  pickDeliberationPanel,
  type DeliberationPanelMember,
} from '../teamMode.js'
import type { CodexAudioBlock } from './codexAudio.js'
import type { AssistantImage } from './assistantMedia.js'
import { readFrameUserId } from './precheck.js'
import type { ExtendedInboundMessage, InboundDispatchHost, SavedMedia } from './types.js'

export interface SwarmTurnContext {
  effectiveModelForSwarm: string | undefined
  isAntigravityTurn: boolean
  isRemoteAntigravity: boolean
  boundSwarmConversationId: string | undefined
  topLevelCollabEligible?: boolean
  effectiveSwarmMode: boolean
  swarmRequested: boolean
  isAntigravitySwarmActive: boolean
  effectiveCollabMode: CollabMode
  teamMode: boolean
}

function isEligibleTopLevelCollabTurn(opts: {
  agentId: string
  sessionKey: string
  adapter?: ChannelAdapter
}): boolean {
  return (
    !opts.adapter &&
    isTopLevelCollabAgent(opts.agentId) &&
    isTopLevelInteractiveSessionKey(opts.sessionKey)
  )
}

function resolveBoundSwarmConversationId(
  host: InboundDispatchHost,
  frame: ExtendedInboundMessage,
  session: AgentSession,
  isAntigravityTurn: boolean,
  isRemoteAntigravity: boolean,
): string | undefined {
  if (!isAntigravityTurn || isRemoteAntigravity) return undefined
  return (
    session.ccbSessionId ??
    session.runner?.nativeSessionId ??
    host.sessions.resolveAntigravitySwarmTarget?.(frame.peer.id)?.conversationId ??
    undefined
  )
}

function resolveEffectiveSwarmMode(opts: {
  frame: ExtendedInboundMessage
  sessionKey: string
  inboundCollabMode: CollabMode
  swarmMode?: boolean
  isAntigravityTurn: boolean
  isRemoteAntigravity: boolean
  boundSwarmConversationId: string | undefined
}): boolean {
  if (collabModeToSwarmMode(opts.inboundCollabMode) || opts.swarmMode === true) return true
  const rawRecovery = (
    opts.frame.content as { recovery?: { automatic?: unknown; mode?: unknown } } | undefined
  )?.recovery
  const isLegacyCheckpoint =
    opts.isAntigravityTurn &&
    typeof opts.frame.swarmMode !== 'boolean' &&
    !isCollaborationMode(opts.frame.collabMode) &&
    rawRecovery?.automatic === true &&
    rawRecovery?.mode === 'checkpoint'
  if (!isLegacyCheckpoint) return false
  return hasLiveCoreAntigravitySwarmWorkers({
    sessionKey: opts.sessionKey,
    isRemote: opts.isRemoteAntigravity,
    conversationId: opts.boundSwarmConversationId,
  })
}

export function resolveSwarmTurnContext(opts: {
  host: InboundDispatchHost
  frame: ExtendedInboundMessage
  agent: AgentDef
  session: AgentSession
  sessionKey: string
  safeModelForRouting: string | undefined
  turnAuthority: TurnExecutionDescriptor | undefined
  isAntigravityAuthority: boolean
  inboundCollabMode: CollabMode
  swarmMode?: boolean
  rawUserText: string
}): SwarmTurnContext {
  const { host, frame, agent, session, sessionKey, turnAuthority } = opts
  const effectiveModelForSwarm =
    opts.safeModelForRouting ?? agent.model ?? host.deps.config.defaults.model
  const isAntigravityTurn =
    opts.isAntigravityAuthority ||
    (typeof effectiveModelForSwarm === 'string' && isAntigravityEngineModel(effectiveModelForSwarm))
  const isRemoteAntigravity =
    isAntigravityTurn &&
    (isRemoteDriverExecutionBackend(turnAuthority?.executionBackend) ||
      (typeof effectiveModelForSwarm === 'string' && effectiveModelForSwarm.endsWith('-remote')))
  const boundSwarmConversationId = resolveBoundSwarmConversationId(
    host,
    frame,
    session,
    isAntigravityTurn,
    isRemoteAntigravity,
  )
  const topLevelCollabEligible =
    isTopLevelCollabAgent(agent.id) && isTopLevelInteractiveSessionKey(sessionKey)
  const effectiveSwarmMode = topLevelCollabEligible
    ? resolveEffectiveSwarmMode({
        frame,
        sessionKey,
        inboundCollabMode: opts.inboundCollabMode,
        swarmMode: opts.swarmMode,
        isAntigravityTurn,
        isRemoteAntigravity,
        boundSwarmConversationId,
      })
    : false
  const slashSwarmMatched =
    topLevelCollabEligible && Boolean(parseSwarmSlashCommand(opts.rawUserText)?.matched)
  const swarmRequested = effectiveSwarmMode || slashSwarmMatched
  const isAntigravitySwarmActive = isAntigravityTurn && swarmRequested
  const effectiveCollabMode: CollabMode = !topLevelCollabEligible
    ? 'solo'
    : isAntigravitySwarmActive
      ? 'swarm'
      : opts.inboundCollabMode
  const teamMode = effectiveCollabMode === 'team'
  return {
    effectiveModelForSwarm,
    isAntigravityTurn,
    isRemoteAntigravity,
    boundSwarmConversationId,
    topLevelCollabEligible,
    effectiveSwarmMode,
    swarmRequested,
    isAntigravitySwarmActive,
    effectiveCollabMode,
    teamMode,
  }
}

export async function applyAdvisorPreambleIfActive(opts: {
  host: InboundDispatchHost
  frame: ExtendedInboundMessage
  adapter?: ChannelAdapter
  agent: AgentDef
  sessionKey: string
  safeModelForRouting: string | undefined
  turnAuthority: TurnExecutionDescriptor | undefined
  inboundCollabMode: CollabMode
  isAntigravitySwarmActive: boolean
  finalText: string
  advisorPreamble: (mode: 'advisor') => string
  advisorConsultParentReason: string
  isAdvisorConsultParentEngine: (engine: string) => boolean
  deliverEarlyReject: (args: {
    sessionKey: string
    userId: string
    code: 'upstream_failed'
    message: string
    legacyErrorText: string
  }) => void
}): Promise<
  | { ok: false }
  | { ok: true; advisorTurnAllowed: boolean; frozenAdvisorModel: string; finalText: string }
> {
  const { host, frame, agent, sessionKey, turnAuthority } = opts
  const requestedAdvisorModel =
    typeof frame.advisorModel === 'string' ? frame.advisorModel.trim() : ''
  if (
    opts.inboundCollabMode !== 'advisor' ||
    opts.isAntigravitySwarmActive ||
    !isEligibleTopLevelCollabTurn({ agentId: agent.id, sessionKey, adapter: opts.adapter })
  ) {
    return {
      ok: true,
      advisorTurnAllowed: false,
      frozenAdvisorModel: requestedAdvisorModel,
      finalText: opts.finalText,
    }
  }
  const freeze = requestedAdvisorModel
    ? await host._freezeAdvisorTurn(requestedAdvisorModel)
    : { ok: false as const, error: 'advisorModel required' }
  if (!freeze.ok) {
    host.log.warn('advisor_model_rejected', {
      sessionKey,
      requested: requestedAdvisorModel,
      error: freeze.error,
    })
    const publicAdvisorReason =
      /[\u4e00-\u9fff]/.test(freeze.error) && freeze.error.length <= 160
        ? freeze.error
        : '当前顾问模型暂不可用，请稍后重试或切换模型'
    opts.deliverEarlyReject({
      sessionKey,
      userId: readFrameUserId(frame),
      code: 'upstream_failed',
      message: `顾问模式无法启动：${publicAdvisorReason}`,
      legacyErrorText: `[error] 顾问模式无法启动：${publicAdvisorReason}`,
    })
    return { ok: false }
  }
  const parentEngine = resolveEngine(
    opts.safeModelForRouting ?? agent.model,
    agent,
    turnAuthority !== undefined
      ? { canonicalModel: turnAuthority.canonicalModel, engine: turnAuthority.engine }
      : undefined,
  )
  if (!opts.isAdvisorConsultParentEngine(parentEngine)) {
    host.log.warn('advisor_parent_engine_unsupported', { sessionKey, parentEngine })
    opts.deliverEarlyReject({
      sessionKey,
      userId: readFrameUserId(frame),
      code: 'upstream_failed',
      message: opts.advisorConsultParentReason,
      legacyErrorText: `[error] ${opts.advisorConsultParentReason}`,
    })
    return { ok: false }
  }
  return {
    ok: true,
    advisorTurnAllowed: true,
    frozenAdvisorModel: freeze.advisorModel,
    finalText: opts.advisorPreamble('advisor') + opts.finalText,
  }
}

async function readSingleMemberCapabilityHint(agent: AgentDef): Promise<string> {
  let hint = ''
  try {
    const personaPath = agent.persona || paths.agentClaudeMd(agent.id)
    const content = await readFile(personaPath, 'utf8')
    hint =
      content
        .split('\n')
        .map((line) => line.trim())
        .find((line) => line && !line.startsWith('#')) ?? ''
  } catch (err) {
    void err
  }
  if (!hint && typeof agent.greeting === 'string') hint = agent.greeting
  hint = hint.replace(/\s+/g, ' ').trim()
  return hint ? ` — 能力: ${hint.slice(0, 100)}` : ''
}

export async function applyTeamModePreambleIfActive(opts: {
  host: InboundDispatchHost
  adapter?: ChannelAdapter
  agent: AgentDef
  sessionKey: string
  safeModelForRouting: string | undefined
  teamMode: boolean
  expertTeam?: ExpertTeamPayload
  isAntigravitySwarmActive?: boolean
  finalText: string
  requireLocalEngines: boolean
  listCollaboratorAgents: (
    cfg: AgentsConfig,
    opts: { selfId: string; includeMain: boolean },
  ) => AgentDef[]
}): Promise<string> {
  const { host, agent, sessionKey, teamMode, expertTeam, listCollaboratorAgents } = opts
  const leaderModelForTeam =
    opts.safeModelForRouting ?? agent.model ?? host.deps.config.defaults.model
  const cursorEngine =
    typeof leaderModelForTeam === 'string' && isCursorEngineModel(leaderModelForTeam)
  if (
    teamMode &&
    isEligibleTopLevelCollabTurn({ agentId: agent.id, sessionKey, adapter: opts.adapter })
  ) {
    const teamCfg = await host._getAgentsConfig()
    const members = listCollaboratorAgents(teamCfg, {
      selfId: agent.id,
      includeMain: agent.id !== 'main',
    })
    let panel: DeliberationPanelMember[] = []
    if (isModelAuthorityRequired()) {
      try {
        const view = await getLocalCatalogView()
        panel = pickDeliberationPanel(view, {
          excludeModel: leaderModelForTeam,
          requireLocalEngines: opts.requireLocalEngines,
        })
      } catch (err) {
        host.log.warn('team_panel_catalog_unavailable', {
          sessionKey,
          error: err instanceof Error ? err.message : String(err),
        })
      }
    }
    const hintEntries = await Promise.all(
      members.map(async (m) => [m.id, await readSingleMemberCapabilityHint(m)] as const),
    )
    const hintById = new Map<string, string>(hintEntries)
    const teamPreamble = buildTeamPreamble({
      members,
      memberHint: (a) => hintById.get(a.id) ?? '',
      autoModelToken: AGENT_MODEL_AUTO,
      panel,
      leaderModel: leaderModelForTeam,
      cursorEngine,
    })
    const expertTeamPreamble = expertTeam
      ? buildExpertTeamPreamble({
          expertTeam,
          leadAgentId: agent.id,
          availableCollaborators: members,
          memberHint: (a) => hintById.get(a.id) ?? '',
          autoModelToken: AGENT_MODEL_AUTO,
          cursorEngine,
          teamDelegationActive: true,
          isAntigravitySwarmActive: Boolean(opts.isAntigravitySwarmActive),
        })
      : ''
    host.log.info('team_mode_turn', {
      sessionKey,
      leaderModel: leaderModelForTeam,
      panel: panel.map((p) => p.modelId),
      members: members.map((m) => m.id),
      ...(expertTeam ? { expertTeamId: expertTeam.id } : {}),
    })
    return expertTeamPreamble + teamPreamble + opts.finalText
  }

  if (
    expertTeam &&
    isEligibleTopLevelCollabTurn({ agentId: agent.id, sessionKey, adapter: opts.adapter })
  ) {
    const teamCfg = await host._getAgentsConfig()
    const collaborators = listCollaboratorAgents(teamCfg, {
      selfId: agent.id,
      includeMain: agent.id !== 'main',
    })
    const hintEntries = await Promise.all(
      collaborators.map(async (m) => [m.id, await readSingleMemberCapabilityHint(m)] as const),
    )
    const hintById = new Map<string, string>(hintEntries)
    const isAntigravitySwarmActive = Boolean(opts.isAntigravitySwarmActive)
    const teamDelegationActive =
      (teamMode || Boolean(expertTeam.playbookId)) && !isAntigravitySwarmActive
    const expertTeamPreamble = buildExpertTeamPreamble({
      expertTeam,
      leadAgentId: agent.id,
      availableCollaborators: collaborators,
      memberHint: (a) => hintById.get(a.id) ?? '',
      autoModelToken: AGENT_MODEL_AUTO,
      cursorEngine,
      teamDelegationActive,
      isAntigravitySwarmActive,
    })
    host.log.info('expert_team_turn', {
      sessionKey,
      expertTeamId: expertTeam.id,
      leadAgentId: agent.id,
      leaderModel: leaderModelForTeam,
      collabMode: expertTeam.collabMode,
      teamDelegationActive,
      members: collaborators.map((m) => m.id),
    })
    return expertTeamPreamble + opts.finalText
  }

  return opts.finalText
}

function escapeHandoffXmlAttr(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

/**
 * Validates `roundtableHandoff` (defense-in-depth sanitize + strict containment of
 * `resolutionPath` and optional `transcriptPath` inside `workspaceDir`) and appends
 * `<roundtable_resolution_handoff>` strictly to the TAIL of the user message
 * (never prepended to the system prompt prefix, preserving KV cache).
 */
export function appendRoundtableHandoffTailIfActive(opts: {
  finalText: string
  roundtableHandoff?: RoundtableHandoffPayload
  workspaceDir: string
  log?: { warn(msg: string, fields?: Record<string, unknown>): void }
}): string {
  const safe = sanitizeRoundtableHandoffPayload(opts.roundtableHandoff)
  if (!safe) return opts.finalText

  const safeResolutionPath = resolveSafeWorkspaceArtifactPath(safe.resolutionPath, opts.workspaceDir)
  if (!safeResolutionPath) {
    opts.log?.warn('roundtable_handoff_path_rejected', {
      roundtableId: safe.roundtableId,
      resolutionPath: safe.resolutionPath,
      workspaceDir: opts.workspaceDir,
    })
    return opts.finalText
  }

  let safeTranscriptPath: string | null = null
  if (safe.transcriptPath) {
    safeTranscriptPath = resolveSafeWorkspaceArtifactPath(safe.transcriptPath, opts.workspaceDir)
    if (!safeTranscriptPath) {
      opts.log?.warn('roundtable_handoff_transcript_path_rejected', {
        roundtableId: safe.roundtableId,
        transcriptPath: safe.transcriptPath,
        workspaceDir: opts.workspaceDir,
      })
      return opts.finalText
    }
  }

  const lines: string[] = [
    `<roundtable_resolution_handoff id="${escapeHandoffXmlAttr(safe.roundtableId)}" title="${escapeHandoffXmlAttr(safe.title)}" target_mode="${escapeHandoffXmlAttr(safe.targetMode)}">`,
    `本轮执行承接圆桌讨论「${safe.title}」的最终决议：`,
    `- 决议书路径（请先读取）：${safeResolutionPath}`,
  ]
  if (safeTranscriptPath) {
    lines.push(`- 完整讨论纪要路径（按需查阅）：${safeTranscriptPath}`)
  }
  if (safe.summary) {
    lines.push(`- 决议摘要：${safe.summary}`)
  }
  lines.push('</roundtable_resolution_handoff>')

  return `${opts.finalText}\n\n${lines.join('\n')}`
}

export async function prepareSwarmAndTurnPayload(opts: {
  host: InboundDispatchHost
  frame: ExtendedInboundMessage
  agent: AgentDef
  session: AgentSession
  sessionKey: string
  finalText: string
  rawUserText: string
  safeEffortLevel: string | null | undefined
  savedMedia: readonly SavedMedia[]
  assistantImages?: readonly AssistantImage[]
  codexAudio?: readonly CodexAudioBlock[]
  turnAuthority: TurnExecutionDescriptor | undefined
  swarmCtx: SwarmTurnContext
  expertTeam?: ExpertTeamPayload
}) {
  const { host, frame, agent, session, sessionKey, swarmCtx } = opts
  // Recompute on every turn, including slash activation and warm-session reuse.
  session._swarmRequiredFamily = swarmCtx.isAntigravitySwarmActive && frame.swarmAllowCrossFamily !== true
    ? resolveCanonicalModelFamily(opts.turnAuthority?.canonicalModel ?? swarmCtx.effectiveModelForSwarm ?? '')
    : undefined
  const activeRemoteSwarmRuntime = await prepareRemoteSwarmInboundTurn({
    sessionKey,
    isRemoteAntigravity: swarmCtx.isRemoteAntigravity,
    effectiveModel: swarmCtx.effectiveModelForSwarm,
    swarmRequested: swarmCtx.swarmRequested,
    rawUserText: opts.rawUserText,
    ...(opts.expertTeam ? { expertTeam: opts.expertTeam } : {}),
    effort: opts.safeEffortLevel ?? undefined,
    workspaceCwd: session.workspaceCwd || agent.cwd || process.cwd(),
    parentAgentId: agent.id,
    allowedToolsets: agent.toolsets,
    ensureRuntime: () => host._ensureRemoteSwarmRuntime(),
  })
  const { result: swarmDirectiveResult, compactionCtx: antigravitySwarmCompactionCtx } =
    await prepareAntigravitySwarmInboundDirective({
      finalText: opts.finalText,
      rawUserText: opts.rawUserText,
      sessionKey,
      isAntigravityTurn: swarmCtx.isAntigravityTurn,
      isRemoteAntigravity: swarmCtx.isRemoteAntigravity,
      swarmMode: swarmCtx.effectiveSwarmMode,
      swarmRequested: swarmCtx.swarmRequested,
      boundSwarmConversationId: swarmCtx.boundSwarmConversationId,
      expectedPlaybookId: session._localSwarmPlaybookId,
      ...(opts.expertTeam ? { expertTeam: opts.expertTeam } : {}),
      requiredFamily: session._swarmRequiredFamily,
      routeAllowedModelsRaw: frame._antigravitySwarmAllowedModels,
      loadLocalCatalogModels: async () => (await getLocalCatalogView()).models,
    })
  session._localSwarmPlaybookId = swarmCtx.swarmRequested
    ? antigravitySwarmCompactionCtx?.playbookPolicy?.playbookId
    : undefined
  const isSwarmActive =
    Boolean(swarmCtx.isAntigravitySwarmActive) || swarmDirectiveResult.mode === 'on'
  if (sessionKey) {
    markParentSessionSwarmActive(sessionKey, isSwarmActive)
    if (!isSwarmActive) {
      clearProjectedDelegatesForParent(sessionKey)
    }
  }
  const remoteCoordinatorReadOnly = Boolean(activeRemoteSwarmRuntime?.isCoordinatorReadOnly(sessionKey))
  const finalText = swarmDirectiveResult.text
  if (swarmDirectiveResult.mode === 'on') {
    host.log.info('antigravity_swarm_mode_turn', {
      sessionKey,
      model: swarmCtx.effectiveModelForSwarm,
      remote: swarmCtx.isRemoteAntigravity,
      viaSlash: swarmDirectiveResult.viaSlash,
      viaToggle: swarmDirectiveResult.viaToggle,
    })
  } else if (swarmDirectiveResult.mode === 'off_with_history') {
    host.log.info('antigravity_swarm_mode_suppressed', {
      sessionKey,
      model: swarmCtx.effectiveModelForSwarm,
      remote: swarmCtx.isRemoteAntigravity,
    })
  }
  const codexAudio = remoteCoordinatorReadOnly || opts.turnAuthority?.executionBackend ? undefined : opts.codexAudio
  const nativeMedia = opts.assistantImages?.length ? opts.assistantImages : codexAudio
  const payload = nativeMedia?.length
    ? [{ type: 'text', text: finalText }, ...nativeMedia]
    : buildRemoteInboundTurnPayload({
        finalText,
        savedMedia: opts.savedMedia,
        executionBackend: opts.turnAuthority?.executionBackend,
      })
  return { finalText, payload, activeRemoteSwarmRuntime, antigravitySwarmCompactionCtx, remoteCoordinatorReadOnly }
}

export function stashSessionTurnState(opts: {
  host: InboundDispatchHost
  session: AgentSession
  sessionKey: string
  agent: AgentDef
  effectiveAgent: AgentDef
  adapter?: ChannelAdapter
  teamMode: boolean
  inboundCollabMode: CollabMode
  expertTeam?: ExpertTeamPayload
  isAntigravitySwarmActive: boolean
  advisorTurnAllowed: boolean
  frozenAdvisorModel: string
  rawUserText: string
  text: string
  finalText: string
  turnTraceId: string
  stripAdvisorPreambleFromInjected: (injected: string) => string
}): 'cron' | 'delegate' | 'inter-agent' | 'chat' {
  const { host, session, sessionKey, agent } = opts
  host._hiddenDelegateGuard.resetForParent(sessionKey)
  host._memberDelegateGuard?.resetForParent(sessionKey)
  ;(host._turnDelegatedNonHiddenByParent ??= new Set()).delete(sessionKey)
  const collabEligible = isEligibleTopLevelCollabTurn({
    agentId: agent.id,
    sessionKey,
    adapter: opts.adapter,
  })
  const effectiveCollabMode: CollabMode =
    opts.isAntigravitySwarmActive ? 'swarm' : opts.inboundCollabMode
  session._teamModeTurn = opts.teamMode && collabEligible
  session._collabModeTurn = collabEligible ? effectiveCollabMode : 'solo'
  const inboundConfigVersion = collabConfigVersionOf({
    mode: opts.advisorTurnAllowed ? 'advisor' : (session._collabModeTurn ?? 'solo'),
    advisorModel: opts.frozenAdvisorModel,
  })
  session._advisorTurn = opts.advisorTurnAllowed
    ? { advisorModel: opts.frozenAdvisorModel, configVersion: inboundConfigVersion }
    : undefined
  session._currentTurnUserText = opts.rawUserText
  const userText = opts.text ?? ''
  let injected = opts.finalText
  if (userText && opts.finalText.endsWith(userText)) {
    injected = opts.finalText.slice(0, opts.finalText.length - userText.length)
  } else if (opts.finalText === userText) {
    injected = ''
  }
  session._injectedTurnConstraints =
    opts.stripAdvisorPreambleFromInjected(injected).trim() || undefined
  host._skillShadowReporter?.observeTurn({
    traceId: opts.turnTraceId,
    sessionKey,
    agentId: opts.effectiveAgent.id,
    userMessage: opts.text ?? '',
  })
  if (sessionKey.includes(':cron:')) return 'cron'
  if (sessionKey.includes(':delegate:')) return 'delegate'
  if (sessionKey.includes(':inter:')) return 'inter-agent'
  return 'chat'
}
