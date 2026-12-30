/**
 * Gateway inbound dispatch facade (`dispatchInbound`), orchestrating the staged pipeline in
 * `./inbound/{precheck,sessionStart,mediaPrepare,imageEdit,turnPreamble,leaderStream,finalizeInbound}.ts`
 * while preserving trace-stamping, routing-inheritance, and authority-stripping contracts (OCV5-928).
 */
import type { ChannelAdapter } from '@openclaude/plugin-sdk'
import { ROUNDTABLE_EXECUTION_PREFIX, ROUNDTABLE_REVIEW_PREFIX } from '@openclaude/protocol/roundtableTypes'
import {
  formatMessageReplyPrompt,
  MAX_INLINE_TEXT_BYTES,
  MAX_UPLOAD_FILE_BYTES,
  MAX_UPLOAD_SINGLE_BYTES,
  MAX_UPLOAD_TOTAL_BYTES,
  normalizeMessageReplyQuote,
  stripDispatchAuthorityField,
  takeSystemHelpBootstrap,
  type InboundFrame,
  type OutboundCallUsage,
  type OutboundCodexBilling,
  type OutboundError,
  type OutboundExternalEngineBilling,
  type OutboundMessage,
  type OutboundTurnUsage,
} from '@openclaude/protocol'
import {
  advisorPreamble,
  ADVISOR_CONSULT_PARENT_REASON,
  detectAdvisorNoWrite,
  isAdvisorConsultParentEngine,
  stripAdvisorPreambleFromInjected,
} from './advisorMode.js'
import {
  scheduleDisconnectedAskUserDetach,
  settleInboundTurnEndPermissions,
} from './askUserDisconnectedDetach.js'
import { isAutoDreamSuccessfulTurn } from './autoDream.js'
import { noteForegroundBashToolResult } from './ccbLocalAgentCallback.js'
import { listCollaboratorAgents } from './contracts/visibleCollaborators.js'
import { ALLOWED_INBOUND_MODELS } from './localExecution.js'
import {
  formatAntigravityFailoverNotice,
  getGatewayAntigravityFailover,
  isAntigravityFailoverEnabled,
  isRecoverableFailoverError,
} from './antigravityFailoverRuntime.js'
import { getLocalCatalogView } from './modelCatalogClient.js'
import { EMPTY_COMPLETED_TURN_NOTICE, hasPlatedAssistantOutput } from './contracts/completionOutput.js'
import { mimeFor } from './files/mediaAccess.js'
import { freezeInboundGrokDescriptor, admitsNativeSwarm } from './engine/turnAdmission.js'
import * as finalizeStage from './inbound/finalizeInbound.js'
import { runInboundImageEdit } from './inbound/imageEdit.js'
import { createLeaderStreamController, createLiveWechatChannel } from './inbound/leaderStream.js'
import { prepareAssistantMedia } from './inbound/assistantMedia.js'
import { officialSvgContext } from './inbound/officialSvg.js'
import { prepareCodexAudio } from './inbound/codexAudio.js'
import { formatSavedMediaPrompt, prepareInboundMedia } from './inbound/mediaPrepare.js'
import * as precheckStage from './inbound/precheck.js'
import { resolveLocalExecutionForTurn, startInboundSession } from './inbound/sessionStart.js'
import * as preambleStage from './inbound/turnPreamble.js'
import type {
  ExtendedInboundMessage,
  ExternalImageEditQueueState,
  InboundDispatchHost,
  OutboundFrameBuilders,
} from './inbound/types.js'
import { contextRebuildsTotal } from './metrics.js'
import { getTurnAuthority, isEngineLocalTurnExempt, stripModelAuthorityField } from './modelAuthority.js'
import { _isBlockingUserInputTool, _permissionRequestExpiresAt } from './contracts/permissionPrompt.js'
import { collectSessionInputAssets } from './projectAssetCollector.js'
import { resolveChatRunWorkspace } from './projectWorkspace.js'
import {
  executeRoundtableInboundTurn,
  shouldInterceptRoundtableTurn,
} from './roundtable/inboundBridge.js'
import { requestLeaderReview } from './roundtable/leaderExecution.js'
import { createRunContextDescriptor, webchatRunId } from './runContextPersist.js'
import { isUploadMimeAllowed, uploadExtForMime } from './files/mediaAccess.js'
import {
  V3_QQBOT_OUTBOUND_ADAPTER_ID,
  V3_WECHAT_OUTBOUND_ADAPTER_ID,
  makePeerKey,
} from './gatewayTypes.js'
import {
  liveSessionReuseSkipReason,
  localExecutionOverride,
  readLiveRunnerModel,
  resolveLocalExecutionIfEnforced,
} from './localExecution.js'
import {
  _buildSafeAntigravityRouteOverride,
  _buildSafeCodexRouteOverride,
  _buildSafeGrokRouteOverride,
  _buildSafeZcodeRouteOverride,
} from './routeOverrides.js'
import { markSelfClientTurnForAutoCompact } from './sessionAutoCompact.js'
import { savePendingCheckpointWithGeneration } from './sessionCheckpointStore.js'
import { bindAdmittedClientTurnSessionKey } from './turnDispatch.js'
import { extractTurnFailureCode } from './turnFailureCodeExtractor.js'
import { lookupRecentTerminalEntry, recordRecentTerminal } from './session/sessionUtils.js'
import { forwardDispatchReceiptSender, getDispatchContext } from './turnDispatchInbox.js'
import {
  _buildContextRebuiltFrame,
  _buildEngineErrorFrame,
  _buildTurnStatusFrame,
  _buildTurnTraceContext,
  _earlyRejectErrorFrames,
  _inheritOutboundRouting,
  sessionStartFailureCode,
  sessionStartFailureErrorCode,
  sessionStartFailureMessage,
  userSentTurnFrames,
} from './turnFrames.js'
import { readV3CodexRelayConfig } from './v3CodexRelay.js'

export { installTurnAuthorityRuntime, type EngineCapsuleRuntime } from './turnCapsuleRuntime.js'
export type { InboundDispatchHost }

const ROUTE_OVERRIDE_BUILDERS = {
  buildCodex: (...args: Parameters<typeof _buildSafeCodexRouteOverride>) => _buildSafeCodexRouteOverride(...args),
  buildGrok: (...args: Parameters<typeof _buildSafeGrokRouteOverride>) => _buildSafeGrokRouteOverride(...args),
  buildZcode: (...args: Parameters<typeof _buildSafeZcodeRouteOverride>) => _buildSafeZcodeRouteOverride(...args),
  buildAntigravity: (...args: Parameters<typeof _buildSafeAntigravityRouteOverride>) => _buildSafeAntigravityRouteOverride(...args),
}

const MEDIA_PREPARE_LIMITS = {
  maxInlineTextBytes: MAX_INLINE_TEXT_BYTES,
  maxUploadSingle: MAX_UPLOAD_SINGLE_BYTES,
  maxUploadFile: MAX_UPLOAD_FILE_BYTES,
  maxUploadTotal: MAX_UPLOAD_TOTAL_BYTES,
  isUploadMimeAllowed: (...args: Parameters<typeof isUploadMimeAllowed>) => isUploadMimeAllowed(...args),
  uploadExtForMime: (...args: Parameters<typeof uploadExtForMime>) => uploadExtForMime(...args),
  mimeFor,
}

const SESSION_START_DEPS = {
  resolveChatRunWorkspace,
  createRunContextDescriptor,
  webchatRunId,
  localExecutionOverride: (...args: Parameters<typeof localExecutionOverride>) => localExecutionOverride(...args),
  userSentTurnFrames,
  sessionStartFailureCode,
  sessionStartFailureErrorCode,
  sessionStartFailureMessage,
  getDispatchContext,
  savePendingCheckpointWithGeneration,
}

function buildExternalBillingFrame(
  routing: ReturnType<typeof _inheritOutboundRouting>,
  e: Parameters<OutboundFrameBuilders['buildExternalBillingFrame']>[0],
): OutboundExternalEngineBilling & { _userId?: string } {
  const base = {
    type: 'outbound.external_engine_billing' as const,
    ...routing,
    requestId: e.requestId, engine: e.engine, status: e.status, durationMs: e.durationMs,
    ...(e.terminalCode ? { terminalCode: e.terminalCode } : {}),
    ...(e.usage ? { usage: e.usage } : {}),
    ...(e.cursorSlotResults?.length ? { cursorSlotResults: e.cursorSlotResults } : {}),
  }
  return e.cursorAccountId && e.cursorPoolGeneration && e.cursorKeyFingerprint
    ? {
        ...base,
        cursorAccountId: e.cursorAccountId,
        cursorPoolGeneration: e.cursorPoolGeneration,
        cursorKeyFingerprint: e.cursorKeyFingerprint,
      }
    : base
}

export async function dispatchInbound(
  this: InboundDispatchHost,
  frame: InboundFrame,
  adapter?: ChannelAdapter,
): Promise<void> {
  takeSystemHelpBootstrap(frame)
  const gatewayReceivedAt = performance.now()
  const promptQueueLifecycle = this._promptQueueLifecycleByFrame?.get(frame as object)
  const promptQueueExecutionFence = this._promptQueueExecutionFenceByFrame?.get(frame as object)
  stripModelAuthorityField(frame as unknown as Record<string, unknown>)
  stripDispatchAuthorityField(frame as unknown as Record<string, unknown>)
  if (!this.trustedGoalFrames?.has(frame as object)) {
    Reflect.deleteProperty(frame as unknown as { _goalState?: unknown }, '_goalState')
  }
  if (this._shuttingDown || frame.type !== 'inbound.message') return

  const extFrame = frame as ExtendedInboundMessage
  const syntheticBarrierKey = `agent:${frame.agentId}:${frame.channel}:${frame.peer.kind}:${frame.peer.id.replace(/[^a-zA-Z0-9_-]/g, '_')}`
  const syntheticBarrier = this._syntheticTurnBarriers?.get(syntheticBarrierKey)
  if (syntheticBarrier && extFrame._syntheticBarrierOwner !== syntheticBarrier.owner) {
    await syntheticBarrier.done
  }
  if (this._runtimeRecycleDrainUntil > Date.now()) {
    this.log.info('runtime recycle drain rejected inbound turn')
    return
  }
  this._runtimeRecycleIngressActive += 1
  let admitCmid: string | undefined
  let admitSession: { _admittingClientMessageId?: string } | undefined
  try {
    if (precheckStage.handleDuplicateIdempotency(this, extFrame, makePeerKey)) return
    const masterHistoricalMessages = Array.isArray(extFrame._masterHistoricalMessages)
      ? (extFrame._masterHistoricalMessages as unknown[])
      : undefined
    const { traceId: turnTraceId } = _buildTurnTraceContext(
      (frame as any).traceId,
      (frame as any).clientTraceId,
      this.log,
    )
    const rateLimitChannel =
      typeof extFrame._rateLimitChannel === 'string' ? extFrame._rateLimitChannel : frame.channel
    if (!extFrame._skipRateLimit && !this.rateLimiter.check(frame.peer.id, rateLimitChannel)) {
      const rateLimitOut = {
        type: 'outbound.message' as const,
        sessionKey: '',
        channel: frame.channel,
        peer: frame.peer,
        blocks: [{ kind: 'text' as const, text: '请求过于频繁，请稍后再试。' }],
        isFinal: true,
        traceId: turnTraceId,
        _userId: precheckStage.readFrameUserId(extFrame),
      }
      this.deliver(rateLimitOut)
      precheckStage.deliverAdapterDirect(adapter, rateLimitOut)
      return
    }
    if (frame.idempotencyKey && extFrame._idempotencyPreReserved !== true) {
      this._markIdempotencyKey(frame.idempotencyKey)
    }

    const turnAuthority = getTurnAuthority(frame as object)
    const earlyRejectClientMessageId =
      typeof frame.clientMessageId === 'string' && frame.clientMessageId.trim().length > 0
        ? frame.clientMessageId.trim()
        : undefined
    const deliverEarlyReject = (args: {
      sessionKey: string
      userId: string
      code: OutboundError['code']
      message: string
      legacyErrorText: string
    }) => {
      const rejectFrames = _earlyRejectErrorFrames({
        ...args,
        channel: frame.channel,
        peer: frame.peer,
        traceId: turnTraceId,
        ...(earlyRejectClientMessageId ? { clientMessageId: earlyRejectClientMessageId } : {}),
      })
      for (const f of rejectFrames) this.deliver(f, adapter)
    }

    const routed = await precheckStage.resolveAgentAndModelRoute(this, extFrame, turnAuthority, {
      allowedInboundModels: ALLOWED_INBOUND_MODELS,
      bindAdmittedSessionKey: (sk) => bindAdmittedClientTurnSessionKey(this, frame, sk),
      deliverHiddenAgentError: (sk, userId) => {
        this.deliver(
          {
            type: 'outbound.message',
            sessionKey: sk,
            channel: frame.channel,
            peer: frame.peer,
            blocks: [{ kind: 'text', text: '[error] 该系统角色不可直接对话。' }],
            isFinal: true,
            traceId: turnTraceId,
            _userId: userId,
          } as OutboundMessage,
          adapter,
        )
      },
      deliverEarlyReject,
    })
    if (!routed) return
    const { agent, sessionKey, safeModelForRouting } = routed

    const turnOpts = precheckStage.extractTurnOptions(
      this, extFrame, agent, sessionKey, safeModelForRouting, turnAuthority, ROUTE_OVERRIDE_BUILDERS,
    )
    const cronBoardOverride =
      typeof extFrame._cronBoardProjectId === 'string' ? extFrame._cronBoardProjectId : undefined
    // Start read-only chat workspace lookup concurrently with local execution resolution.
    // Attach a noop rejection handler in case `resolveLocalExecutionForTurn` rejects/returns early.
    const prefetchedChatWorkspace = resolveChatRunWorkspace({
      sessionId: frame.peer.id,
      ...(cronBoardOverride ? { boardProjectId: cronBoardOverride } : {}),
      ...(typeof extFrame._chatProjectId === 'string' ? { chatProjectId: extFrame._chatProjectId } : {}),
    })
    prefetchedChatWorkspace.catch(() => {})
    const localExecRes = await resolveLocalExecutionForTurn({
      host: this, sessionKey, turnOpts, turnAuthority, deliverEarlyReject,
      resolveLocalExecutionIfEnforced, readLiveRunnerModel, liveSessionReuseSkipReason,
    })
    if (!localExecRes.ok) return
    const turnExecutionModel: string | undefined = localExecRes.localExec?.canonicalModel ?? turnOpts.safeModel

    const persistent = extFrame.effortLevel === 'persistent'
    const reviewTurn = turnOpts.safeClientMessageId?.startsWith(ROUNDTABLE_REVIEW_PREFIX)
    const executionTurn = turnOpts.safeClientMessageId?.startsWith(ROUNDTABLE_EXECUTION_PREFIX)
    const pinModel = persistent || reviewTurn || executionTurn
    if (pinModel && (turnExecutionModel !== extFrame.model || localExecRes.localExec?.failover)) {
      const message = persistent ? '持续模式不能自动切换模型，请确认本地 Astra 可用后重新发送。'
        : '圆桌交接不能自动切换主模型，请核对当前模型后再继续。'
      deliverEarlyReject({ sessionKey, userId: turnOpts.activeUserId, code: 'upstream_failed',
        message, legacyErrorText: `[error] ${message}` })
      return
    }
    const started = await startInboundSession({
      host: this, frame: extFrame, sessionKey, turnTraceId, turnOpts, turnAuthority,
      localExec: localExecRes.localExec, promptQueueExecutionFence, deliverEarlyReject,
      deps: { ...SESSION_START_DEPS, resolveChatRunWorkspace: () => prefetchedChatWorkspace },
    })
    if (!started.ok) return
    const { session, chatWorkspace } = started

    admitCmid = turnOpts.safeClientMessageId || undefined
    admitSession = session
    if (admitCmid) session._admittingClientMessageId = admitCmid
    const { effectiveAgent } = turnOpts
    if (typeof extFrame._wechatDispatchStarted === 'function') {
      try {
        extFrame._wechatDispatchStarted({
          traceId: turnTraceId,
          sessionKey,
          agentId: effectiveAgent.id,
        })
      } catch (err) {
        void err
      }
      Reflect.deleteProperty(extFrame, '_wechatDispatchStarted')
    }

    const out: OutboundMessage & { _userId?: string } = {
      type: 'outbound.message',
      sessionKey,
      channel: frame.channel,
      peer: frame.peer,
      ...(turnOpts.safeClientMessageId ? { clientMessageId: turnOpts.safeClientMessageId } : {}),
      blocks: [],
      isFinal: false,
      traceId: turnTraceId,
      _userId: turnOpts.activeUserId,
    }
    const frameBuilders: OutboundFrameBuilders = {
      buildImageErrorFrame: (input): OutboundError & { _userId?: string } => ({
        type: 'outbound.error', ..._inheritOutboundRouting(out),
        code: input.code, message: input.message, ...(input.detail ? { detail: input.detail } : {}), isFinal: false,
      }),
      buildApiErrorBlockFrame: (input): OutboundError & { _userId?: string } => ({
        type: 'outbound.error', ..._inheritOutboundRouting(out),
        code: input.code, message: input.message, detail: input.detail, isFinal: false,
      }),
      buildTurnUsageFrame: (clientMessageId, usage): OutboundTurnUsage & { _userId?: string } => ({
        type: 'outbound.turn_usage', ..._inheritOutboundRouting(out), clientMessageId, usage,
      }),
      buildCallUsageFrame: (clientMessageId, call): OutboundCallUsage & { _userId?: string } => ({
        type: 'outbound.call_usage', ..._inheritOutboundRouting(out), clientMessageId, call,
      }),
      buildPermissionRequestFrame: (input) => ({
        type: 'outbound.permission_request' as const, ..._inheritOutboundRouting(out),
        requestId: input.requestId, toolName: input.toolName, toolUseId: input.toolUseId,
        inputPreview: input.inputPreview, inputJson: input.inputJson, expiresAt: input.expiresAt,
      }),
      buildTurnStatusFrame: (status) => _buildTurnStatusFrame(_inheritOutboundRouting(out), status),
      buildCodexBillingFrame: (e): OutboundCodexBilling & { _userId?: string; authRotatedInTurn?: boolean } => ({
        type: 'outbound.codex_billing', ..._inheritOutboundRouting(out),
        requestId: e.requestId, engineSessionId: e.engineSessionId, status: e.status, durationMs: e.durationMs,
        ...(e.turnKey ? { turnKey: e.turnKey } : {}), ...(e.parentTurnKey ? { parentTurnKey: e.parentTurnKey } : {}),
        ...(e.parentSessionId ? { parentSessionId: e.parentSessionId } : {}),
        ...(e.delegateAgentId ? { delegateAgentId: e.delegateAgentId } : {}),
        ...(e.terminalCode ? { terminalCode: e.terminalCode === 'USER_CANCELLED' ? 'USER_CANCELLED' : 'CODEX_ERROR' } : {}),
        ...(e.usage ? { usage: e.usage } : {}), ...(e.rateLimits ? { rateLimits: e.rateLimits } : {}),
        ...(e.authRotatedInTurn === true ? { authRotatedInTurn: true } : {}),
      }),
      buildExternalBillingFrame: (e) => buildExternalBillingFrame(_inheritOutboundRouting(out), e),
      buildEngineErrorFrame: (e) => _buildEngineErrorFrame(_inheritOutboundRouting(out), e),
    }

    const liveWechatAdapter =
      adapter?.id === V3_WECHAT_OUTBOUND_ADAPTER_ID || adapter?.id === V3_QQBOT_OUTBOUND_ADAPTER_ID
    const liveWechat = createLiveWechatChannel(this, adapter, out, turnTraceId)
    const rawUserText = frame.content.text ?? ''
    const text = formatMessageReplyPrompt(rawUserText, normalizeMessageReplyQuote(frame.content.replyTo))
    const media = frame.content.media ?? []
    const rawImageEdit = frame.content.imageEdit
    const externalTurnGuard = rawImageEdit
      ? await this.sessions.beginExternalTurn(session, {
          queueTurn: Boolean(promptQueueLifecycle),
          ...(promptQueueExecutionFence ? { queueExecutionFence: promptQueueExecutionFence } : {}),
          ...(turnOpts.safeClientMessageId ? { clientMessageId: turnOpts.safeClientMessageId } : {}),
        })
      : null
    const queueState: ExternalImageEditQueueState = {
      completed: false, lifecycleOwned: false, persistAttempted: false, jobId: null, outputPath: null,
    }

    try {
      const rejectUpload = (reason: string, reasonCode: 'CONTENT_TOO_LARGE' | 'ATTACHMENT_INVALID', ctx?: Record<string, unknown>) => {
        if (promptQueueLifecycle) {
          extFrame.__oc_prompt_queue_preflight_rejection = { disposition: 'user_action_required', reasonCode }
        }
        this.log.warn(reasonCode === 'CONTENT_TOO_LARGE' ? 'upload rejected: text too large' : 'upload rejected', {
          reason, sessionKey, ...ctx,
        })
        this.deliver(
          {
            type: 'outbound.message', sessionKey, channel: frame.channel, peer: frame.peer,
            blocks: [{ kind: 'text', text: `⚠️ 上传失败: ${reason}` }], isFinal: true, traceId: turnTraceId,
          },
          adapter,
        )
      }
      const textByteLen = Buffer.byteLength(text, 'utf8')
      if (textByteLen > MAX_INLINE_TEXT_BYTES) {
        rejectUpload(
          `消息文本超过 ${MAX_INLINE_TEXT_BYTES / 1024 / 1024}MB 限制 (${(textByteLen / 1024 / 1024).toFixed(1)}MB)`,
          'CONTENT_TOO_LARGE',
          { textByteLen },
        )
        return
      }
      const rejectFrame = (reason: string, ctx?: Record<string, unknown>) =>
        rejectUpload(reason, 'ATTACHMENT_INVALID', ctx)
      const mediaPrep =
        media.length === 0
          ? ({ ok: true as const, savedMedia: [] as Array<import('./inbound/types.js').SavedMedia> })
          : await prepareInboundMedia({ host: this, frame: extFrame, media, limits: MEDIA_PREPARE_LIMITS, rejectFrame })
      if (!mediaPrep.ok) return
      if (mediaPrep.savedMedia.length > 0 && turnOpts.activeUserId) {
        void collectSessionInputAssets({
          userId: turnOpts.activeUserId,
          sessionId: frame.peer.id,
          savedMedia: mediaPrep.savedMedia,
          ...(chatWorkspace.chatProjectId !== undefined ? { chatProjectId: chatWorkspace.chatProjectId } : {}),
        }).catch((err) => {
          this.log.warn('collectSessionInputAssets failed', { sessionKey, traceId: turnTraceId }, err)
        })
      }

      if (rawImageEdit !== undefined) {
        const editOk = await runInboundImageEdit({
          host: this, frame: extFrame, adapter, session, sessionKey, activeUserId: turnOpts.activeUserId,
          turnTraceId, text, mediaLength: media.length, savedMedia: mediaPrep.savedMedia, rawImageEdit,
          safeModel: turnOpts.safeModel, effectiveAgent: turnOpts.effectiveAgent, chatProjectId: chatWorkspace.chatProjectId,
          out, externalTurnGuard, promptQueueLifecycle, queueState, frameBuilders, rejectFrame,
          readRelayConfig: () => readV3CodexRelayConfig(),
        })
        if (!editOk) return
      }
      if (queueState.outputPath && queueState.jobId) {
        await finalizeStage.deliverCompletedImageEditTurn({
          host: this, frame: extFrame, adapter, session, sessionKey, activeUserId: turnOpts.activeUserId,
          turnTraceId, text, rawImageEditMode: rawImageEdit?.mode, chatProjectId: chatWorkspace.chatProjectId, queueState,
        })
        return
      }

      const assistantMedia = prepareAssistantMedia(sessionKey, mediaPrep.savedMedia, session.runner, turnAuthority)
      const codexAudio = !adapter && !assistantMedia && mediaPrep.savedMedia.length
        ? await prepareCodexAudio({
            frame: extFrame, saved: mediaPrep.savedMedia, session, turnOpts,
            authority: turnAuthority, model: turnExecutionModel,
          })
        : undefined
      let finalText =
        mediaPrep.savedMedia.length === 0
          ? text
          : await formatSavedMediaPrompt({
              text, savedMedia: mediaPrep.savedMedia, sessionKey, peerId: frame.peer.id,
              assistantMedia, turnAuthority, runnerEngineId: session.runner.engineId, audioHints: codexAudio?.hints,
            })
      const swarmCtx = preambleStage.resolveSwarmTurnContext({
        host: this, frame: extFrame, agent, session, sessionKey, safeModelForRouting, turnAuthority,
        isAntigravityAuthority: admitsNativeSwarm(turnAuthority),
        inboundCollabMode: turnOpts.inboundCollabMode, swarmMode: turnOpts.swarmMode, rawUserText,
      })
      const roundtable = shouldInterceptRoundtableTurn({ swarmCtx, safeExpertTeam: turnOpts.safeExpertTeam, adapter })
      if ((reviewTurn && !roundtable) || (executionTurn && (roundtable || swarmCtx.effectiveCollabMode !== 'solo'))) {
        const message = '圆桌交接模式已改变，本次未自动继续。'
        deliverEarlyReject({ sessionKey, userId: turnOpts.activeUserId, code: 'upstream_failed',
          message, legacyErrorText: `[error] ${message}` })
        return
      }
      if (roundtable) {
        if (promptQueueLifecycle?.signal.aborted) {
          extFrame.__oc_prompt_queue_preflight_rejection = { disposition: 'retryable', reasonCode: 'LEASE_LOST' }
          return
        }
        await executeRoundtableInboundTurn({
          host: this,
          frame: extFrame,
          agent,
          session,
          sessionKey,
          finalText,
          turnOpts,
          turnExecutionModel,
          chatProjectId: chatWorkspace.chatProjectId,
          boardProjectId: chatWorkspace.projectId ?? session.projectId ?? null,
          out,
          promptQueueLifecycle,
          promptQueueExecutionFence,
        })
        return
      }
      const advisorRes =
        swarmCtx.effectiveCollabMode === 'advisor'
          ? await preambleStage.applyAdvisorPreambleIfActive({
              host: this, frame: extFrame, adapter, agent, sessionKey, safeModelForRouting, turnAuthority,
              inboundCollabMode: swarmCtx.effectiveCollabMode, isAntigravitySwarmActive: swarmCtx.isAntigravitySwarmActive,
              finalText, advisorPreamble, advisorConsultParentReason: ADVISOR_CONSULT_PARENT_REASON,
              isAdvisorConsultParentEngine, deliverEarlyReject,
            })
          : {
              ok: true as const,
              advisorTurnAllowed: false,
              frozenAdvisorModel: typeof extFrame.advisorModel === 'string' ? extFrame.advisorModel.trim() : '',
              finalText,
            }
      if (!advisorRes.ok) return
      finalText =
        swarmCtx.teamMode || turnOpts.safeExpertTeam
          ? await preambleStage.applyTeamModePreambleIfActive({
              host: this, adapter, agent, sessionKey, safeModelForRouting, teamMode: swarmCtx.teamMode,
              expertTeam: turnOpts.safeExpertTeam, isAntigravitySwarmActive: swarmCtx.isAntigravitySwarmActive,
              finalText: advisorRes.finalText, requireLocalEngines: !isEngineLocalTurnExempt(),
              listCollaboratorAgents,
            })
          : advisorRes.finalText
      finalText = preambleStage.appendRoundtableHandoffTailIfActive({
        finalText,
        roundtableHandoff: turnOpts.safeRoundtableHandoff,
        workspaceDir: session.workspaceCwd || agent.cwd || process.cwd(),
        log: this.log,
      })
      const swarmPayload = await preambleStage.prepareSwarmAndTurnPayload({
        host: this, frame: extFrame, agent, session, sessionKey, finalText, rawUserText,
        safeEffortLevel: turnOpts.safeEffortLevel, savedMedia: mediaPrep.savedMedia, turnAuthority, swarmCtx,
        assistantImages: assistantMedia?.images, codexAudio: codexAudio?.blocks,
        expertTeam: turnOpts.safeExpertTeam,
      })
      // An explicitly tagged, read-only guide belongs to this request, not
      // finalText, the transcript snapshot or the shared system prompt.
      if (!adapter && !assistantMedia && !swarmPayload.remoteCoordinatorReadOnly && rawUserText.trimStart().startsWith('@')) {
        const guide = await officialSvgContext({ frame: extFrame, session, turnOpts, authority: turnAuthority })
        if (guide) {
          const input = swarmPayload.payload
          swarmPayload.payload = typeof input === 'string' ? input + '\n\n' + guide : [...input, { type: 'text', text: guide }]
        }
      }
      const taskType = preambleStage.stashSessionTurnState({
        host: this, session, sessionKey, agent, effectiveAgent: turnOpts.effectiveAgent, adapter,
        teamMode: swarmCtx.teamMode, inboundCollabMode: swarmCtx.effectiveCollabMode,
        expertTeam: turnOpts.safeExpertTeam,
        isAntigravitySwarmActive: swarmCtx.isAntigravitySwarmActive,
        advisorTurnAllowed: advisorRes.advisorTurnAllowed, frozenAdvisorModel: advisorRes.frozenAdvisorModel,
        rawUserText, text, finalText: swarmPayload.finalText, turnTraceId, stripAdvisorPreambleFromInjected,
      })

      const currentRun = this._runLog.start({ agentId: session.agentId, sessionKey, taskType })
      let replayTerminalizedUnhandledError = false
      const stream = createLeaderStreamController({
        host: this, frame: extFrame, adapter, liveWechatAdapter, session, sessionKey, out, liveWechat,
        activeRemoteSwarmRuntime: swarmPayload.activeRemoteSwarmRuntime, currentRun, frameBuilders,
        onToolResultBlock: (b) => {
          noteForegroundBashToolResult({
            sessionKey,
            toolUseId: typeof b.toolUseBlockId === 'string' ? b.toolUseBlockId : '',
            toolName: typeof b.toolName === 'string' ? b.toolName : undefined,
            output: typeof b.output === 'string' ? b.output : '',
            parentToolUseId: typeof b.parentToolUseId === 'string' ? b.parentToolUseId : undefined,
          })
        },
        makePeerKey, isBlockingUserInputTool: _isBlockingUserInputTool,
        permissionRequestExpiresAt: _permissionRequestExpiresAt,
        scheduleDisconnectedAskUserDetach,
        emptyCompletedTurnNotice: EMPTY_COMPLETED_TURN_NOTICE, hasPlatedAssistantOutput,
      })

      const turnDispatchContext = getDispatchContext(frame as object)
      const dispatchContext = turnDispatchContext
        ? (() => {
            const ctx = {
              userId: turnDispatchContext.uid, sessionId: turnDispatchContext.sessionId,
              clientMessageId: turnDispatchContext.clientMessageId,
              dispatchId: turnDispatchContext.dispatchId, attemptNo: turnDispatchContext.attemptNo,
            }
            forwardDispatchReceiptSender(turnDispatchContext, ctx)
            return ctx
          })()
        : undefined
      const grokExecutionDescriptor = freezeInboundGrokDescriptor(turnAuthority)
      let activeSubmitModel = turnExecutionModel
      let activeSession = session
      let runtimeFailoverAttempted = false
      let failoverReplayCtrl: { flushDeferredFailure: (unhandledError: unknown) => void } | undefined

      const leaderSubmitOpts = finalizeStage.buildLeaderSubmitOptions({
        host: this, frame: extFrame, adapter, agent, session, sessionKey, turnOpts, teamMode: swarmCtx.teamMode,
        turnReadOnly:
          (advisorRes.advisorTurnAllowed && detectAdvisorNoWrite(rawUserText)) ||
          swarmPayload.remoteCoordinatorReadOnly === true,
        masterHistoricalMessages, antigravitySwarmCompactionCtx: swarmPayload.antigravitySwarmCompactionCtx,
        chatProjectId: chatWorkspace.chatProjectId, turnAuthority, grokExecutionDescriptor,
        dispatchContext, promptQueueLifecycle, promptQueueExecutionFence,
        emitContextRebuilt: (info) => {
          contextRebuildsTotal.inc({ reason: info.reason ?? 'native-resume-loss' })
          this.deliver(_buildContextRebuiltFrame(out, agent.id, info.messageCount, info.reason, turnOpts.safeClientMessageId), adapter)
        },
        onLeaderEvent: stream.onLeaderEvent, getTurnOutcome: stream.getTurnOutcome,
        markReplayTerminalized: () => { replayTerminalizedUnhandledError = true },
        settleInboundTurnEndPermissions,
        failoverReplay: {
          shouldDeferUnhandledError: (unhandledErr) => {
            const pre = stream.getTurnOutcome()
            const zeroOut =
              !pre.turnErrored &&
              pre.leaderFinalCount === 0 &&
              !pre.autoDreamAssistantText
            return (
              !pinModel && !runtimeFailoverAttempted &&
              zeroOut &&
              Boolean(activeSubmitModel) &&
              isAntigravityFailoverEnabled() &&
              isRecoverableFailoverError(unhandledErr).recoverable
            )
          },
          getActiveSession: () => activeSession,
          onController: (ctrl) => { failoverReplayCtrl = ctrl },
        },
      })

      if (promptQueueLifecycle?.signal.aborted) {
        extFrame.__oc_prompt_queue_preflight_rejection = { disposition: 'retryable', reasonCode: 'LEASE_LOST' }
        return
      }
      if (promptQueueLifecycle) {
        this._promptQueueLifecycleByFrame.delete(frame as object)
        this._promptQueueExecutionFenceByFrame.delete(frame as object)
      }
      this.sessions.beginClientTurn(session)
      markSelfClientTurnForAutoCompact(session, promptQueueExecutionFence)
      const clientTurnStartedAt = Date.now()
      let clientTurnThrew = false
      let clientTurnError: unknown | undefined
      try {
        this.log.info('turn_pipeline_timing', {
          traceId: turnTraceId, stage: 'gateway_to_submit', elapsedMs: performance.now() - gatewayReceivedAt,
        })
        while (true) {
          try {
            const submitPromise = this.sessions.submit(
              activeSession, swarmPayload.payload, stream.onLeaderEvent, turnOpts.safeEffortLevel,
              activeSubmitModel, turnOpts.safeRequestId, turnTraceId, {
                ...leaderSubmitOpts,
                taskMediaInput: { text: rawUserText, files: mediaPrep.savedMedia.map(({ path, mimeType }) => ({ path, mime: mimeType })) },
              },
            )
            try { if (typeof extFrame._onSyntheticQueued === 'function') extFrame._onSyntheticQueued() } catch (err) { void err }
            await submitPromise
            stream.deliverPendingApiErrorTerminal()
            if (isAntigravityFailoverEnabled() && activeSubmitModel) {
              getGatewayAntigravityFailover().recordSuccess(activeSubmitModel)
            }
            break
          } catch (submitErr) {
            const preOutcome = stream.getTurnOutcome()
            const zeroOutput =
              !preOutcome.turnErrored &&
              preOutcome.leaderFinalCount === 0 &&
              !preOutcome.autoDreamAssistantText
            const cls = isRecoverableFailoverError(submitErr)
            if (
              !pinModel && !runtimeFailoverAttempted &&
              zeroOutput &&
              cls.recoverable &&
              activeSubmitModel &&
              isAntigravityFailoverEnabled()
            ) {
              runtimeFailoverAttempted = true
              let backupModel: string | null = null
              let backupReason = cls.reason
              try {
                const view = await getLocalCatalogView()
                const sel = getGatewayAntigravityFailover().selectRuntimeFailover({
                  sessionKey,
                  failedModel: activeSubmitModel,
                  reason: cls.reason,
                  immediateTrip: cls.immediateTrip,
                  isRoutable: (c) => view.isRoutable(view.canonicalize(c)),
                })
                if (sel) {
                  const backupCanonical = view.canonicalize(sel.toModel)
                  const backupDesc = view.resolve(backupCanonical)
                  if (backupDesc) {
                    backupModel = backupCanonical
                    backupReason = sel.reason
                    const failoverExec = {
                      canonicalModel: backupCanonical,
                      engine: backupDesc.engine,
                      supportsVision: backupDesc.supportsVision,
                      failover: sel,
                    }
                    activeSession = await this.sessions.getOrCreate({
                      sessionKey,
                      agent: turnOpts.effectiveAgent,
                      channel: frame.channel,
                      peerId: frame.peer.id,
                      userId: turnOpts.activeUserId,
                      workspaceMode: turnOpts.safeWorkspaceMode ?? undefined,
                      ...(chatWorkspace.workspaceCwd ? { workspaceCwd: chatWorkspace.workspaceCwd } : {}),
                      projectId: chatWorkspace.projectId,
                      contextFingerprint: chatWorkspace.contextFingerprint,
                      assetsRevision: chatWorkspace.assetsRevision,
                      effortLevel: turnOpts.safeEffortLevel,
                      ...localExecutionOverride(failoverExec),
                    })
                  }
                }
              } catch (failoverPrepErr) {
                this.log.warn('antigravity_runtime_failover_prep_failed', {
                  sessionKey,
                  fromModel: activeSubmitModel,
                  error: failoverPrepErr instanceof Error ? failoverPrepErr.message : String(failoverPrepErr),
                })
              }
              if (backupModel) {
                stream.discardPendingApiError()
                const notice = formatAntigravityFailoverNotice({
                  fromModel: activeSubmitModel,
                  toModel: backupModel,
                  reason: backupReason,
                  isAudit: agent.id === 'auditor',
                })
                this.log.warn('antigravity_runtime_failover', {
                  sessionKey,
                  fromModel: activeSubmitModel,
                  toModel: backupModel,
                  reason: backupReason,
                  sticky: true,
                })
                this.deliver(
                  _buildTurnStatusFrame(_inheritOutboundRouting(out), {
                    status: 'working',
                    detail: notice,
                  }),
                  adapter,
                )
                activeSubmitModel = backupModel
                continue
              }
            }
            failoverReplayCtrl?.flushDeferredFailure(submitErr)
            throw submitErr
          }
        }
      } catch (err) {
        clientTurnThrew = true
        clientTurnError = err
        failoverReplayCtrl?.flushDeferredFailure(err)
        if (stream.deliverPendingApiErrorTerminal()) replayTerminalizedUnhandledError = true
        if (!replayTerminalizedUnhandledError) throw err
        this.log.warn('accepted turn failed after replay-safe terminal delivery', { sessionKey, clientMessageId: turnOpts.safeClientMessageId }, err as Error)
      } finally {
        failoverReplayCtrl?.flushDeferredFailure(undefined)
        const outcome = stream.getTurnOutcome()
        const failed = outcome.turnErrored || clientTurnThrew
        const errCode = failed
          ? (outcome.terminalErrorCode ??
            (clientTurnError ? extractTurnFailureCode(clientTurnError, { fallbackForCrash: true }) : undefined))
          : undefined
        this.sessions.endClientTurn(session, failed ? 'errored' : 'completed', turnOpts.safeClientMessageId, errCode)
        if (activeSession !== session && turnOpts.safeClientMessageId) {
          const entry = lookupRecentTerminalEntry(session, turnOpts.safeClientMessageId)
          if (entry) recordRecentTerminal(activeSession, entry.clientMessageId, entry.outcome, entry.errorCode)
        }
        this._adoptOrphanedStdoutWaitDelegates(sessionKey, { userId: turnOpts.activeUserId, turnStartedAt: clientTurnStartedAt })
        if (promptQueueLifecycle) {
          try { await promptQueueLifecycle.onSettled(clientTurnError) } catch (err) {
            this.log.error('prompt queue settlement failed', { sessionKey }, err as Error)
          } finally { promptQueueExecutionFence?.release() }
        }
      }

      const outcome = stream.getTurnOutcome()
      finalizeStage.logTeamReviewTelemetry(this, session, sessionKey, outcome.turnErrored)
      if (executionTurn && turnOpts.safeClientMessageId &&
          !outcome.turnErrored && !clientTurnThrew && !outcome.autoDreamHasCanonicalApiError &&
          outcome.leaderFinalCount > 0 && lookupRecentTerminalEntry(session, turnOpts.safeClientMessageId)?.outcome === 'completed') {
        const review = await requestLeaderReview(this, session, turnOpts.safeClientMessageId, rawUserText, activeSubmitModel, outcome.autoDreamAssistantText)
        if (review === false && !session._activeClientTurnCount) {
          const notice: OutboundMessage & { _userId: string } = {
            type: 'outbound.message', sessionKey, channel: frame.channel, peer: frame.peer,
            blocks: [{ kind: 'text', text: '未能确认圆桌复议已启动，请核对对话进度后再决定是否继续。' }], isFinal: true,
            traceId: turnTraceId,
            _userId: turnOpts.activeUserId,
          }
          this.deliver(notice, adapter)
        }
      }
      await finalizeStage.schedulePostTurnAutoDream({
        host: this, channel: frame.channel, agentId: agent.id, activeUserId: turnOpts.activeUserId,
        sessionKey, session, text, signed: turnAuthority !== undefined, turnErrored: outcome.turnErrored,
        clientTurnThrew, leaderFinalCount: outcome.leaderFinalCount,
        autoDreamAssistantText: outcome.autoDreamAssistantText,
        autoDreamHasCanonicalApiError: outcome.autoDreamHasCanonicalApiError,
        isAutoDreamSuccessfulTurn,
      })
      if (liveWechatAdapter) await liveWechat.flushQueue()
    } finally {
      await finalizeStage.finalizeExternalImageEditQueue({
        host: this, frame: extFrame, session, sessionKey, turnTraceId, text,
        chatProjectId: chatWorkspace.chatProjectId, queueState, externalTurnGuard,
        promptQueueLifecycle, promptQueueExecutionFence,
      })
    }
  } finally {
    this._runtimeRecycleIngressActive = Math.max(0, this._runtimeRecycleIngressActive - 1)
    if (admitCmid && admitSession && admitSession._admittingClientMessageId === admitCmid) {
      admitSession._admittingClientMessageId = undefined
    }
  }
}
