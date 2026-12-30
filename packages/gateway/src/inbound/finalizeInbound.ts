/**
 * Inbound leader submit options assembly, ImageEdit deterministic delivery,
 * post-turn telemetry / Auto-Dream scheduling, and external queue finalization (OCV5-928).
 */
import type { ChannelAdapter } from '@openclaude/plugin-sdk'
import {
  AUTOMATIC_TURN_RETRY_LIMIT,
  type freezeGrokExecutionDescriptor,
  type OutboundMessage,
} from '@openclaude/protocol'
import { sha256Hex } from '@openclaude/kernel'
import { classifyMemoryTurnPolicy, recordAutoDreamSuccessfulSession, type AgentDef } from '@openclaude/storage'
import { isTopLevelCollabAgent, isTopLevelInteractiveSessionKey } from '../agentVisibility.js'
import type { GatewayStreamEvent } from '../ccbMessageParser.js'
import { parseCreditBudgetFen } from '../creditExhaustion.js'
import type { TurnExecutionDescriptor } from '../modelAuthority.js'
import type { PromptQueueTurnLifecycle } from '../promptQueueCoordinator.js'
import type { ExternalTurnGuard, PromptQueueExecutionFence } from '../session/types.js'
import type { AgentSession } from '../sessionTypes.js'
import { projectCcbExecutionDescriptor } from '../subprocessRunner.js'
import { PromptPrivacyUnavailableError } from '../promptPrivacyPolicy.js'
import { notePrivacyRejection } from '../contracts/routeDispatchFrames.js'
import { getSystemHelpBootstrap } from '../systemHelpFrames.js'
import { admittedBuildMode } from './buildModeAdmission.js'
import { bindSkillWriteIntent } from '../contracts/skillWriteIntent.js'
import type {
  ExtendedInboundMessage,
  ExternalImageEditQueueState,
  ExtractedTurnOptions,
  InboundDispatchHost,
} from './types.js'

type InboundRecovery = ExtendedInboundMessage['content']['recovery']

function buildAutomaticRetryState(
  inboundRecovery: InboundRecovery,
  safeClientMessageId: string | undefined,
) {
  if (inboundRecovery?.automatic === true) {
    return {
      rootClientMessageId:
        'rootClientMessageId' in inboundRecovery
          ? inboundRecovery.rootClientMessageId
          : inboundRecovery.sourceClientMessageId,
      attempt: 'attempt' in inboundRecovery ? inboundRecovery.attempt : 1,
      max: AUTOMATIC_TURN_RETRY_LIMIT,
    }
  }
  if (safeClientMessageId) {
    return {
      rootClientMessageId: safeClientMessageId,
      attempt: 0,
      max: AUTOMATIC_TURN_RETRY_LIMIT,
    }
  }
  return undefined
}

export interface FailoverReplayControl {
  shouldDeferUnhandledError: (unhandledError: unknown) => boolean
  getActiveSession?: () => AgentSession
  onController?: (ctrl: { flushDeferredFailure: (unhandledError: unknown) => void }) => void
}

function buildReplayLifecycle(opts: {
  frame: ExtendedInboundMessage
  host: InboundDispatchHost
  session: AgentSession
  sessionKey: string
  safeClientMessageId: string
  onLeaderEvent: (e: GatewayStreamEvent) => void
  getTurnOutcome: () => { turnErrored: boolean; leaderFinalCount: number }
  markReplayTerminalized: () => void
  settleInboundTurnEndPermissions: (
    host: InboundDispatchHost,
    waitingForUserInput: boolean | undefined,
    sessionKey: string,
    clientMessageId: string,
  ) => void
  failoverReplay?: FailoverReplayControl
}) {
  let ringOpen = false
  let deferred = false
  const emitUnhandledError = (unhandledError: unknown | undefined) => {
    const outcome = opts.getTurnOutcome()
    if (unhandledError === undefined || outcome.turnErrored || outcome.leaderFinalCount > 0) {
      return
    }
    const detail =
      unhandledError instanceof Error ? unhandledError.message : String(unhandledError)
    if (unhandledError instanceof PromptPrivacyUnavailableError) {
      notePrivacyRejection(opts.frame)
      opts.onLeaderEvent({ kind: 'error', error: detail, errorCode: 'prompt_privacy_unavailable' })
    } else {
      opts.onLeaderEvent({ kind: 'error', error: detail })
    }
    opts.markReplayTerminalized()
  }
  const closeRing = () => {
    if (!ringOpen) return
    ringOpen = false
    const activeSession = opts.failoverReplay?.getActiveSession?.() ?? opts.session
    opts.settleInboundTurnEndPermissions(
      opts.host,
      activeSession.runner.waitingForUserInput,
      opts.sessionKey,
      opts.safeClientMessageId,
    )
    opts.host._recordRingEvictions(
      opts.host._outboundRing.endActiveTurn(opts.sessionKey, opts.safeClientMessageId),
    )
  }
  opts.failoverReplay?.onController?.({
    flushDeferredFailure: (unhandledError: unknown) => {
      if (!deferred && !ringOpen) return
      deferred = false
      try {
        emitUnhandledError(unhandledError)
      } finally {
        closeRing()
      }
    },
  })
  return {
    clientMessageId: opts.safeClientMessageId,
    onStart: () => {
      deferred = false
      bindSkillWriteIntent(opts.failoverReplay?.getActiveSession?.() ?? opts.session, opts.frame, opts.safeClientMessageId)
      if (!ringOpen) {
        opts.host._outboundRing.beginActiveTurn(opts.sessionKey, opts.safeClientMessageId)
        ringOpen = true
      }
    },
    onBeforeRelease: (unhandledError: unknown | undefined) => {
      if (
        unhandledError !== undefined &&
        opts.failoverReplay?.shouldDeferUnhandledError(unhandledError) === true
      ) {
        deferred = true
        return
      }
      deferred = false
      emitUnhandledError(unhandledError)
    },
    onEnd: () => {
      if (deferred) return
      closeRing()
    },
  }
}

function buildModelAuthorityOption(turnAuthority: TurnExecutionDescriptor | undefined) {
  if (turnAuthority === undefined) return {}
  return {
    modelAuthority: {
      authorityEnvelope: turnAuthority.authorityEnvelope,
      leaseEnvelope: turnAuthority.leaseEnvelope,
      executionDescriptor: projectCcbExecutionDescriptor({
        canonicalModel: turnAuthority.canonicalModel,
        contextWindow: turnAuthority.contextWindow,
        supportsVision: turnAuthority.supportsVision,
        supportedEfforts: turnAuthority.supportedEfforts,
        capabilityProfile: turnAuthority.capabilityProfile,
        executionBackend: turnAuthority.executionBackend,
      }),
    },
  }
}

function buildOptionalSubmitExtras(opts: {
  frame: ExtendedInboundMessage
  adapter?: ChannelAdapter
  agent: AgentDef
  sessionKey: string
  turnOpts: ExtractedTurnOptions
  teamMode: boolean
  antigravitySwarmCompactionCtx?: unknown
  chatProjectId?: string | null
  grokExecutionDescriptor?: ReturnType<typeof freezeGrokExecutionDescriptor>
  dispatchContext?: {
    userId: string
    sessionId: string
    clientMessageId: string
    dispatchId: string
    attemptNo: number
  }
  promptQueueLifecycle?: PromptQueueTurnLifecycle
  promptQueueExecutionFence?: PromptQueueExecutionFence
}) {
  const { frame, turnOpts } = opts
  const creditBudgetFen = parseCreditBudgetFen(frame._creditBudget)
  const team = opts.teamMode && !opts.adapter && isTopLevelCollabAgent(opts.agent.id) &&
    isTopLevelInteractiveSessionKey(opts.sessionKey)
  // Never promote per-request native controls into cached runner settings.
  const policy = frame.effortLevel === 'persistent'
    ? { collabAgentPolicy: { effort: 'persistent', team } as const }
    : frame.effortLevel === 'ultra'
      ? { collabAgentPolicy: { effort: 'ultra', team } as const }
      : team ? { collabAgentPolicy: 'team-mode-prefer-delegate' as const } : {}
  return {
    ...(opts.antigravitySwarmCompactionCtx
      ? { antigravitySwarmCompaction: opts.antigravitySwarmCompactionCtx as never }
      : {}),
    ...(turnOpts.safeModelSwitchId ? { modelSwitchId: turnOpts.safeModelSwitchId } : {}),
    ...(opts.dispatchContext ? { dispatchContext: opts.dispatchContext } : {}),
    ...(Object.prototype.hasOwnProperty.call(frame, '_goalState')
      ? { platformGoal: (frame._goalState ?? null) as never }
      : {}),
    ...(opts.chatProjectId !== undefined ? { turnChatProjectId: opts.chatProjectId } : {}),
    ...(opts.grokExecutionDescriptor
      ? { grokExecutionDescriptor: opts.grokExecutionDescriptor }
      : {}),
    ...policy,
    ...(turnOpts.effectiveToolsets !== undefined ? { toolsets: turnOpts.effectiveToolsets } : {}),
    ...(creditBudgetFen !== undefined ? { creditBudgetFen } : {}),
    ...(opts.promptQueueLifecycle ? { queueLifecycle: opts.promptQueueLifecycle } : {}),
    ...(opts.promptQueueExecutionFence ? { queueExecutionFence: opts.promptQueueExecutionFence } : {}),
  }
}

export function buildLeaderSubmitOptions(opts: {
  host: InboundDispatchHost
  frame: ExtendedInboundMessage
  adapter?: ChannelAdapter
  agent: AgentDef
  session: AgentSession
  sessionKey: string
  turnOpts: ExtractedTurnOptions
  teamMode: boolean
  turnReadOnly: boolean
  masterHistoricalMessages?: unknown[]
  antigravitySwarmCompactionCtx?: unknown
  chatProjectId?: string | null
  turnAuthority?: TurnExecutionDescriptor
  grokExecutionDescriptor?: ReturnType<typeof freezeGrokExecutionDescriptor>
  dispatchContext?: {
    userId: string
    sessionId: string
    clientMessageId: string
    dispatchId: string
    attemptNo: number
  }
  promptQueueLifecycle?: PromptQueueTurnLifecycle
  promptQueueExecutionFence?: PromptQueueExecutionFence
  emitContextRebuilt: (info: {
    messageCount: number
    reason?: 'engine-switch' | 'native-resume-loss'
  }) => void
  onLeaderEvent: (e: GatewayStreamEvent) => void
  getTurnOutcome: () => { turnErrored: boolean; leaderFinalCount: number }
  markReplayTerminalized: () => void
  settleInboundTurnEndPermissions: (
    host: InboundDispatchHost,
    waitingForUserInput: boolean | undefined,
    sessionKey: string,
    clientMessageId: string,
  ) => void
  failoverReplay?: FailoverReplayControl
}) {
  const { frame, turnOpts, turnAuthority } = opts
  const systemHelpBootstrap = getSystemHelpBootstrap(frame)
  const buildMode = !opts.adapter && !systemHelpBootstrap && turnOpts.safeClientMessageId
    ? admittedBuildMode(frame, opts.sessionKey, opts.agent.id) : undefined
  const inboundRecovery = frame.content.recovery
  const automaticRetryState = buildAutomaticRetryState(inboundRecovery, turnOpts.safeClientMessageId)
  const resetNativeSession =
    inboundRecovery?.automatic === true &&
    'resetNativeSession' in inboundRecovery &&
    inboundRecovery.resetNativeSession === true
  return {
    readOnly: opts.turnReadOnly,
    systemHelpBootstrap,
    ...(buildMode ? { buildMode } : {}),
    ...(!opts.adapter && !systemHelpBootstrap && frame._chatAppsContext &&
      opts.host.trustedGoalFrames?.has(frame)
      ? { personalChatContext: frame._chatAppsContext } : {}),
    historicalMessages: opts.masterHistoricalMessages,
    codexRoute: turnOpts.safeCodexRoute,
    grokRoute: turnOpts.safeGrokRoute,
    zcodeRoute: turnOpts.safeZcodeRoute,
    antigravityRoute: turnOpts.safeAntigravityRoute,
    serviceTier: opts.turnReadOnly ? null : turnOpts.safeServiceTier,
    ...(automaticRetryState ? { automaticRetryState } : {}),
    ...(resetNativeSession ? { resetNativeSession: true } : {}),
    ...buildOptionalSubmitExtras(opts),
    ...buildModelAuthorityOption(turnAuthority),
    emitContextRebuilt: opts.emitContextRebuilt,
    ...(turnOpts.safeClientMessageId
      ? {
          replayLifecycle: buildReplayLifecycle({
            frame,
            host: opts.host,
            session: opts.session,
            sessionKey: opts.sessionKey,
            safeClientMessageId: turnOpts.safeClientMessageId,
            onLeaderEvent: opts.onLeaderEvent,
            getTurnOutcome: opts.getTurnOutcome,
            markReplayTerminalized: opts.markReplayTerminalized,
            settleInboundTurnEndPermissions: opts.settleInboundTurnEndPermissions,
            failoverReplay: opts.failoverReplay,
          }),
        }
      : {}),
  }
}

export async function deliverCompletedImageEditTurn(opts: {
  host: InboundDispatchHost
  frame: ExtendedInboundMessage
  adapter?: ChannelAdapter
  session: AgentSession
  sessionKey: string
  activeUserId: string
  turnTraceId: string
  text: string
  rawImageEditMode?: string
  chatProjectId?: string | null
  queueState: ExternalImageEditQueueState
}): Promise<void> {
  const { host, frame, queueState } = opts
  const imageEditOutputPath = queueState.outputPath!
  const imageEditJobId = queueState.jobId!
  const responseText =
    opts.rawImageEditMode === 'outpaint'
      ? `已完成画面比例调整（Image 2 · 50 积分）。\n\n${imageEditOutputPath}`
      : `已完成圈选区域的精确修改（Image 2 · 50 积分）。\n\n${imageEditOutputPath}`
  queueState.terminalText = responseText
  queueState.persistAttempted = Boolean(queueState.reservation)
  const externalTurn = await host.sessions.recordExternalTurn(
    opts.session,
    {
      userText: opts.text,
      assistantText: responseText,
      requestId:
        typeof frame.requestId === 'string' && /^[0-9a-f]{32}$/.test(frame.requestId)
          ? frame.requestId
          : imageEditJobId,
      traceId: opts.turnTraceId,
      model: 'gpt-image-2',
      ...(opts.chatProjectId !== undefined ? { chatProjectId: opts.chatProjectId } : {}),
    },
    queueState.reservation,
  )
  const delivered: OutboundMessage & { imageEditJobId: string; _userId: string } = {
    type: 'outbound.message',
    sessionKey: opts.sessionKey,
    channel: frame.channel,
    peer: frame.peer,
    blocks: [{ kind: 'text', text: responseText, messageId: externalTurn.messageId }],
    isFinal: true,
    imageEditJobId,
    traceId: opts.turnTraceId,
    _userId: opts.activeUserId,
  }
  queueState.completed = true
  host.deliver(delivered, opts.adapter)
}

export function logTeamReviewTelemetry(
  host: InboundDispatchHost,
  session: AgentSession,
  sessionKey: string,
  turnErrored: boolean,
): void {
  if (!session._teamModeTurn || turnErrored) return
  const delegated = host._turnDelegatedNonHiddenByParent?.has(sessionKey) === true
  const reviewed = host._hiddenDelegateGuard.countFor(sessionKey) > 0
  if (delegated && !reviewed) {
    host.log.warn('team_review_skipped', { sessionKey, leaderModel: session.model })
  } else if (delegated) {
    host.log.info('team_review_done', {
      sessionKey,
      reviews: host._hiddenDelegateGuard.countFor(sessionKey),
    })
  }
}

export async function schedulePostTurnAutoDream(opts: {
  host: InboundDispatchHost
  channel: string
  agentId: string
  activeUserId: string
  sessionKey: string
  session: AgentSession
  text: string
  signed: boolean
  turnErrored: boolean
  clientTurnThrew: boolean
  leaderFinalCount: number
  autoDreamAssistantText: string
  autoDreamHasCanonicalApiError: boolean
  isAutoDreamSuccessfulTurn: (input: {
    signed: boolean
    turnErrored: boolean
    clientTurnThrew: boolean
    leaderFinalCount: number
    assistantText: string
    hasCanonicalApiError: boolean
  }) => boolean
}): Promise<void> {
  const { host, channel, agentId, activeUserId, sessionKey } = opts
  if (channel !== 'webchat' && channel !== 'wechat' && channel !== 'telegram') return
  if (
    !opts.isAutoDreamSuccessfulTurn({
      signed: opts.signed,
      turnErrored: opts.turnErrored,
      clientTurnThrew: opts.clientTurnThrew,
      leaderFinalCount: opts.leaderFinalCount,
      assistantText: opts.autoDreamAssistantText,
      hasCanonicalApiError: opts.autoDreamHasCanonicalApiError,
    })
  ) {
    return
  }
  if (!classifyMemoryTurnPolicy(opts.text ?? '', channel).allowed) return
  const projectId = opts.session.projectId ?? undefined
  const userText = opts.session.currentUserText ?? opts.text ?? ''
  let markerSeq: number
  try {
    markerSeq = await recordAutoDreamSuccessfulSession({
      agentId,
      sessionId: sessionKey,
      channel,
      completedAt: Date.now(),
      source: {
        userId: activeUserId,
        projectId: projectId ?? null,
        turnIdx: opts.session.turns,
        peerId: channel === 'webchat' ? opts.session.peerId : undefined,
        userHash: sha256Hex(userText),
        awaitPolicy: true,
      },
    })
  } catch (err) {
    host.log.warn('auto_dream_background_failed', { agentId }, err)
    return
  }
  void host.autoDream
    .maybeSchedule({
      agentId,
      userId: activeUserId,
      sessionKey,
      channel,
      userText,
      markerSeq,
      assistantText: opts.autoDreamAssistantText,
      ...(opts.session.turnChatProjectId ? { mediaChat: opts.session.turnChatProjectId } : {}),
      projectId,
    })
    .catch((err) => host.log.warn('auto_dream_background_failed', { agentId }, err))
  void host.autoDreamOptimizer
    .maybeSchedule({ agentId, userId: activeUserId, sessionKey, channel })
    .catch((err) => host.log.warn('auto_dream_optimizer_background_failed', { agentId }, err))
}

export async function finalizeExternalImageEditQueue(opts: {
  host: InboundDispatchHost
  frame: ExtendedInboundMessage
  session: AgentSession
  sessionKey: string
  turnTraceId: string
  text: string
  chatProjectId?: string | null
  queueState: ExternalImageEditQueueState
  externalTurnGuard: ExternalTurnGuard | null
  promptQueueLifecycle?: PromptQueueTurnLifecycle
  promptQueueExecutionFence?: PromptQueueExecutionFence
}): Promise<void> {
  const { host, frame, queueState, sessionKey } = opts
  if (queueState.lifecycleOwned && queueState.reservation && !queueState.persistAttempted) {
    queueState.persistAttempted = true
    try {
      await host.sessions.recordExternalTurn(
        opts.session,
        {
          userText: opts.text,
          assistantText: queueState.terminalText ?? '[error] 图片任务执行失败。',
          requestId:
            typeof frame.requestId === 'string' && /^[0-9a-f]{32}$/.test(frame.requestId)
              ? frame.requestId
              : (queueState.jobId ?? queueState.reservation.turnKey.slice(0, 32)),
          traceId: opts.turnTraceId,
          model: 'gpt-image-2',
          ...(opts.chatProjectId !== undefined ? { chatProjectId: opts.chatProjectId } : {}),
        },
        queueState.reservation,
      )
    } catch (err) {
      queueState.error ??= err
      host.log.warn(
        'prompt queue ImageEdit tape is awaiting durable ACK',
        { sessionKey, turnKey: queueState.reservation.turnKey },
        err as Error,
      )
    }
  }
  opts.externalTurnGuard?.finish(queueState.completed ? 'completed' : 'errored')
  if (queueState.lifecycleOwned && opts.promptQueueLifecycle) {
    try {
      await opts.promptQueueLifecycle.onSettled(queueState.error)
    } catch (err) {
      host.log.error('prompt queue ImageEdit settlement failed', { sessionKey }, err as Error)
    } finally {
      opts.promptQueueExecutionFence?.release()
    }
  }
}
