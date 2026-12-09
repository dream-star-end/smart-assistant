/**
 * Inbound leader stream event handler, WeChat live serialization channel, and
 * pending API error attempt buffering (OCV5-928).
 */
import type { ChannelAdapter } from '@openclaude/plugin-sdk'
import {
  isClientMessageId,
  isNonJournalDurableBillingEngine,
  type OutboundError,
  type OutboundMessage,
} from '@openclaude/protocol'
import type { GatewayStreamEvent } from '../ccbMessageParser.js'
import { buildContextObservationFrame } from '../contextObservationFrames.js'
import { classifyRunError } from '../errorClassify.js'
import { triggerLocalCatalogRefreshOnConfigChanged } from '../modelCatalogClient.js'
import {
  recordRemoteSwarmLeaderStreamEvent,
  type RemoteSwarmRuntime,
} from '../remoteSwarmLocal.js'
import type { RunLog } from '../runLog.js'
import type { AgentSession } from '../sessionTypes.js'
import { readFrameUserId } from './precheck.js'
import type {
  ExtendedInboundMessage,
  InboundDispatchHost,
  OutboundFrameBuilders,
} from './types.js'

const WECHAT_FINAL_EMPTY_TEXT =
  '✅ 任务已完成，但这轮没有生成可直接发送到微信的文本结果。请打开实时过程链接查看详细过程。'

type OutboundBlock = OutboundMessage['blocks'][number]
type RunLogEntry = ReturnType<RunLog['start']>

export interface LiveWechatChannel {
  aggregatedBlocks: OutboundMessage['blocks']
  addAggregatedBlock: (block: OutboundBlock) => void
  enqueueLiveWechatMessage: (
    blocks: OutboundMessage['blocks'],
    isFinal: boolean,
    kind: string,
    meta?: OutboundMessage['meta'],
  ) => boolean
  flushQueue: () => Promise<void>
}

export function createLiveWechatChannel(
  host: InboundDispatchHost,
  adapter: ChannelAdapter | undefined,
  out: OutboundMessage & { _userId?: string },
  turnTraceId: string,
): LiveWechatChannel {
  const aggregatedBlocks: OutboundMessage['blocks'] = []
  let liveWechatSendQueue: Promise<void> = Promise.resolve()
  let liveWechatSeq = 0
  const liveOutboundBase =
    turnTraceId.replace(/[^A-Za-z0-9._:-]/g, '').slice(0, 80) ||
    `wechat${Date.now().toString(36)}`

  const addAggregatedBlock = (block: OutboundBlock) => {
    const blockId = (block as { blockId?: unknown }).blockId
    if (blockId) {
      const idx = aggregatedBlocks.findIndex((x) => (x as { blockId?: unknown }).blockId === blockId)
      if (idx >= 0) aggregatedBlocks[idx] = block
      else aggregatedBlocks.push(block)
    } else {
      aggregatedBlocks.push(block)
    }
  }

  const nextLiveWechatOutboundId = (kind: string): string => {
    const safeKind = kind.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 24) || 'msg'
    return `${liveOutboundBase}.wxlive.${(++liveWechatSeq).toString(36)}.${safeKind}`
  }

  const enqueueLiveWechatMessage = (
    blocks: OutboundMessage['blocks'],
    isFinal: boolean,
    kind: string,
    meta?: OutboundMessage['meta'],
  ): boolean => {
    if (!adapter || blocks.length === 0) return false
    const msg: OutboundMessage & { outboundId: string; _userId?: string } = {
      ...out,
      blocks: blocks.slice(),
      isFinal,
      ...(meta !== undefined ? { meta } : {}),
      outboundId: nextLiveWechatOutboundId(kind),
    }
    liveWechatSendQueue = liveWechatSendQueue.then(async () => {
      try {
        await host._sendAdapterOutboundMessage(msg, adapter)
      } catch (err) {
        host.log.error('adapter send failed', { channel: adapter.name }, err)
      }
    })
    return true
  }

  return {
    aggregatedBlocks,
    addAggregatedBlock,
    enqueueLiveWechatMessage,
    flushQueue: () => liveWechatSendQueue,
  }
}

export interface ToolResultBlockView {
  kind?: string
  text?: string
  toolUseBlockId?: string
  toolName?: string
  output?: string
  parentToolUseId?: string
}

export interface LeaderStreamDeps {
  host: InboundDispatchHost
  frame: ExtendedInboundMessage
  adapter?: ChannelAdapter
  liveWechatAdapter: boolean
  session: AgentSession
  sessionKey: string
  out: OutboundMessage & { _userId?: string }
  liveWechat: LiveWechatChannel
  activeRemoteSwarmRuntime: RemoteSwarmRuntime | null
  currentRun: RunLogEntry
  frameBuilders: OutboundFrameBuilders
  onToolResultBlock: (block: ToolResultBlockView) => void
  makePeerKey: (userId: string, channel: string, peerId: string) => string
  isBlockingUserInputTool: (toolName: string) => boolean
  permissionRequestExpiresAt: (blockingUserInput: boolean) => number
  scheduleDisconnectedAskUserDetach: (host: InboundDispatchHost, requestId: string) => boolean
  emptyCompletedTurnNotice: string
  hasPlatedAssistantOutput: (input: { blocks: OutboundMessage['blocks']; extraText?: string }) => boolean
}

interface StreamMutableState {
  turnErrored: boolean
  terminalErrorCode: OutboundError['code'] | undefined
  leaderFinalCount: number
  autoDreamAssistantText: string
  autoDreamHasCanonicalApiError: boolean
  apiErrorIntercepted: boolean
  apiErrorText: string
  pendingApiErrorFrame: (OutboundError & { _userId?: string }) | null
  pendingApiErrorFinalized: boolean
}

function discardPendingApiErrorAttempt(state: StreamMutableState): void {
  state.apiErrorIntercepted = false
  state.apiErrorText = ''
  state.pendingApiErrorFrame = null
  state.pendingApiErrorFinalized = false
  state.autoDreamHasCanonicalApiError = false
}

function settleIdempotencyOnFailure(host: InboundDispatchHost, frame: ExtendedInboundMessage): void {
  const preReserved = frame._idempotencyPreReserved === true
  if (frame.idempotencyKey && preReserved) {
    host._updateWechatIdempotency(frame.idempotencyKey, { completed: true })
  }
  if (frame.idempotencyKey && !preReserved) {
    host._seenIdempotencyKeys.delete(frame.idempotencyKey)
  }
}

function deliverCompatErrorFinal(deps: LeaderStreamDeps, compatText: string): void {
  const blocks: OutboundMessage['blocks'] = [{ kind: 'text', text: compatText }]
  if (deps.liveWechatAdapter) {
    deps.host.deliver({ ...deps.out, blocks, isFinal: true }, undefined)
    deps.liveWechat.enqueueLiveWechatMessage(blocks, true, 'error')
  } else {
    deps.host.deliver({ ...deps.out, blocks, isFinal: true }, deps.adapter)
  }
}

function deliverPendingApiErrorTerminal(deps: LeaderStreamDeps, state: StreamMutableState): boolean {
  if (!state.pendingApiErrorFrame || !state.pendingApiErrorFinalized) return false
  deps.activeRemoteSwarmRuntime?.recordCoordinatorTelemetry(deps.sessionKey, {
    type: 'ERROR',
    status: 'ERROR',
    error: state.apiErrorText || 'api_error',
  })
  state.turnErrored = true
  state.terminalErrorCode = state.pendingApiErrorFrame.code
  deps.session.currentTurnStatus = null
  deps.host._runLog.complete(deps.currentRun, { status: 'failed', error: state.apiErrorText })
  settleIdempotencyOnFailure(deps.host, deps.frame)
  const compatApiErrorText = `[error] ${state.pendingApiErrorFrame.message}`
  deps.host.deliver(state.pendingApiErrorFrame, deps.liveWechatAdapter ? undefined : deps.adapter)
  deliverCompatErrorFinal(deps, compatApiErrorText)
  deps.out.blocks.length = 0
  deps.liveWechat.aggregatedBlocks.length = 0
  discardPendingApiErrorAttempt(state)
  return true
}

function handleApiErrorTextBlock(
  deps: LeaderStreamDeps,
  state: StreamMutableState,
  text: string,
): void {
  state.autoDreamHasCanonicalApiError = true
  const cls = classifyRunError(text)
  if (cls.code === 'model_config_changed_retry_turn') {
    triggerLocalCatalogRefreshOnConfigChanged('inbound_api_error_block')
  }
  state.apiErrorIntercepted = true
  state.apiErrorText = text
  state.pendingApiErrorFrame = deps.frameBuilders.buildApiErrorBlockFrame({
    code: cls.code === 'unknown' ? 'upstream_failed' : cls.code,
    message: cls.code === 'unknown' ? '任务执行暂时中断，请直接重试本条消息' : cls.message,
    detail: text,
  })
  if (cls.code === 'insufficient_credits') {
    try {
      deps.session.runner.interrupt()
    } catch (err) {
      void err
    }
  }
}

function handleLeaderBlockEvent(
  deps: LeaderStreamDeps,
  state: StreamMutableState,
  block: OutboundBlock,
): void {
  const b = block as ToolResultBlockView
  if (b.kind === 'tool_result') {
    deps.onToolResultBlock(b)
  }
  if (b.kind === 'tool_output_tail' || b.kind === 'swarm_snapshot') {
    if (deps.liveWechatAdapter || !deps.adapter) {
      deps.host.deliver({ ...deps.out, blocks: [block], isFinal: false }, undefined)
    }
    return
  }
  if (state.apiErrorIntercepted) return
  if (b.kind === 'text' && typeof b.text === 'string' && b.text.startsWith('API Error:')) {
    handleApiErrorTextBlock(deps, state, b.text)
    return
  }
  if (b.kind === 'text' && typeof b.text === 'string') {
    state.autoDreamAssistantText += b.text
  }
  const { liveWechatAdapter, adapter } = deps
  if (liveWechatAdapter) {
    if (b.kind === 'text') deps.liveWechat.addAggregatedBlock(block)
    deps.host.deliver({ ...deps.out, blocks: [block], isFinal: false }, undefined)
  } else if (adapter) {
    deps.liveWechat.addAggregatedBlock(block)
  } else {
    deps.out.blocks.push(block)
    deps.host.deliver({ ...deps.out, blocks: [block], isFinal: false }, undefined)
  }
}

function emitEmptyTurnNoticeIfUnplated(deps: LeaderStreamDeps, state: StreamMutableState): void {
  const plated = deps.hasPlatedAssistantOutput({
    blocks: [...deps.liveWechat.aggregatedBlocks, ...deps.out.blocks],
    extraText: state.autoDreamAssistantText,
  })
  if (!plated) {
    deps.host.deliver(
      { ...deps.out, blocks: [{ kind: 'text', text: deps.emptyCompletedTurnNotice }], isFinal: false },
      undefined,
    )
  }
}

function handleLeaderFinalEvent(
  deps: LeaderStreamDeps,
  state: StreamMutableState,
  e: Extract<GatewayStreamEvent, { kind: 'final' }>,
): void {
  deps.host.flushCcbLocalAgentPendingOnFinalize(deps.session)
  state.leaderFinalCount++
  deps.session.currentTurnStatus = null
  if (state.apiErrorIntercepted) {
    state.pendingApiErrorFinalized = true
    deps.out.blocks.length = 0
    deps.liveWechat.aggregatedBlocks.length = 0
    return
  }
  deps.host._runLog.complete(deps.currentRun, {
    status: 'completed',
    cost: e.meta?.cost,
    inputTokens: e.meta?.inputTokens,
    outputTokens: e.meta?.outputTokens,
    turn: e.meta?.turn,
  })
  if (deps.frame.idempotencyKey && deps.frame._idempotencyPreReserved === true) {
    deps.host._updateWechatIdempotency(deps.frame.idempotencyKey, { completed: true })
  }
  if (deps.liveWechatAdapter) {
    emitEmptyTurnNoticeIfUnplated(deps, state)
    deps.host.deliver({ ...deps.out, blocks: [], isFinal: true, meta: e.meta }, undefined)
    const wechatFinalBlocks: OutboundMessage['blocks'] =
      deps.liveWechat.aggregatedBlocks.length > 0
        ? deps.liveWechat.aggregatedBlocks.slice()
        : [{ kind: 'text', text: WECHAT_FINAL_EMPTY_TEXT }]
    deps.liveWechat.enqueueLiveWechatMessage(wechatFinalBlocks, true, 'final', e.meta)
  } else if (deps.adapter) {
    deps.host.deliver(
      { ...deps.out, blocks: deps.liveWechat.aggregatedBlocks.slice(), isFinal: true, meta: e.meta },
      deps.adapter,
    )
  } else {
    emitEmptyTurnNoticeIfUnplated(deps, state)
    deps.host.deliver({ ...deps.out, blocks: [], isFinal: true, meta: e.meta }, undefined)
  }
  deps.out.blocks.length = 0
  deps.liveWechat.aggregatedBlocks.length = 0
}

function handleLeaderPermissionEvent(
  deps: LeaderStreamDeps,
  e: Extract<GatewayStreamEvent, { kind: 'permission_request' }>,
): void {
  const dispatchUserId = readFrameUserId(deps.frame)
  const peerKey = deps.makePeerKey(dispatchUserId, deps.frame.channel, deps.frame.peer.id)
  const blockingUserInput =
    deps.isBlockingUserInputTool(e.request.toolName) &&
    deps.session.runner.waitingForUserInput === true
  const permissionExpiresAt = deps.permissionRequestExpiresAt(blockingUserInput)
  const permFrame = deps.frameBuilders.buildPermissionRequestFrame({
    requestId: e.request.requestId,
    toolName: e.request.toolName,
    toolUseId: e.request.toolUseId,
    inputPreview: JSON.stringify(e.request.input).slice(0, 400),
    inputJson: e.request.input,
    expiresAt: permissionExpiresAt,
  })
  if (deps.adapter && !deps.liveWechatAdapter) {
    deps.session.runner.sendPermissionResponse(e.request.requestId, {
      behavior: 'deny',
      message: 'Permission prompts not supported on this channel',
      toolUseID: e.request.toolUseId,
    })
    return
  }
  deps.host._pendingPermissions.set(e.request.requestId, {
    sessionKey: deps.sessionKey,
    toolName: e.request.toolName,
    input: e.request.input,
    toolUseId: e.request.toolUseId,
    ...(isClientMessageId(deps.out.clientMessageId)
      ? { clientMessageId: deps.out.clientMessageId }
      : {}),
    peerKey,
    userId: dispatchUserId,
    channel: deps.frame.channel,
    peer: deps.frame.peer,
    expiresAt: permissionExpiresAt,
    ...(blockingUserInput ? { blockingUserInput: true } : {}),
  })
  deps.host._sendStampedSessionFrame(deps.sessionKey, peerKey, permFrame)
  deps.scheduleDisconnectedAskUserDetach(deps.host, e.request.requestId)
}

function handleLeaderErrorEvent(
  deps: LeaderStreamDeps,
  state: StreamMutableState,
  e: Extract<GatewayStreamEvent, { kind: 'error' }>,
): void {
  deps.session.currentTurnStatus = null
  state.turnErrored = true
  deps.host._runLog.complete(deps.currentRun, { status: 'failed', error: e.error })
  settleIdempotencyOnFailure(deps.host, deps.frame)
  const errFrame = deps.frameBuilders.buildEngineErrorFrame(e)
  state.terminalErrorCode = errFrame.code
  if (errFrame.code === 'model_config_changed_retry_turn') {
    triggerLocalCatalogRefreshOnConfigChanged('inbound_engine_error')
  }
  deps.host.deliver(errFrame, deps.liveWechatAdapter ? undefined : deps.adapter)
  deps.host.log.warn('turn terminal error (raw detail logged here only)', {
    sessionKey: deps.out.sessionKey,
    code: errFrame.code,
    error: e.error,
    ...(deps.out.traceId ? { traceId: deps.out.traceId } : {}),
  })
  deliverCompatErrorFinal(deps, `[error] ${errFrame.message}`)
}

function handleLeaderAuxiliaryEvent(
  deps: LeaderStreamDeps,
  state: StreamMutableState,
  e: GatewayStreamEvent,
): void {
  if (e.kind === 'usage') {
    if (deps.out.clientMessageId) {
      deps.host.deliver(deps.frameBuilders.buildTurnUsageFrame(deps.out.clientMessageId, e.usage), deps.adapter)
    }
  } else if (e.kind === 'call_usage') {
    if (deps.out.clientMessageId) {
      deps.host.deliver(deps.frameBuilders.buildCallUsageFrame(deps.out.clientMessageId, e.call), deps.adapter)
    }
  } else if (e.kind === 'task_notification') {
    void deps.host.handleCcbLocalAgentNotification(deps.session, {
      taskId: e.taskId, status: e.status, outputFile: e.outputFile, summary: e.summary, toolUseId: e.toolUseId,
    })
  } else if (e.kind === 'task_notification_delivered') {
    deps.host.handleCcbLocalAgentDelivered(deps.session.sessionKey, e.taskId)
  } else if (e.kind === 'context_pressure' || e.kind === 'context_compacted') {
    deps.host.deliver(buildContextObservationFrame(deps.out, deps.session.agentId, e), deps.adapter)
  } else if (e.kind === 'turn_status') {
    if (
      e.status &&
      typeof e.status === 'object' &&
      (e.status.status === 'retrying' ||
        (e.status.status === 'working' &&
          typeof e.status.detail === 'string' &&
          e.status.detail.includes('已自动无缝切换至')))
    ) {
      discardPendingApiErrorAttempt(state)
    }
    deps.session.currentTurnStatus = e.status
    deps.host.deliver(deps.frameBuilders.buildTurnStatusFrame(e.status), deps.adapter)
  } else if (e.kind === 'codex_billing' && !isNonJournalDurableBillingEngine(e.engine)) {
    deps.host.deliver(deps.frameBuilders.buildCodexBillingFrame(e), deps.adapter)
  } else if (e.kind === 'external_billing') {
    deps.host.deliver(deps.frameBuilders.buildExternalBillingFrame(e), deps.adapter)
  }
}

export function createLeaderStreamController(deps: LeaderStreamDeps) {
  const state: StreamMutableState = {
    turnErrored: false,
    terminalErrorCode: undefined,
    leaderFinalCount: 0,
    autoDreamAssistantText: '',
    autoDreamHasCanonicalApiError: false,
    apiErrorIntercepted: false,
    apiErrorText: '',
    pendingApiErrorFrame: null,
    pendingApiErrorFinalized: false,
  }
  const onLeaderEvent = (e: GatewayStreamEvent): void => {
    recordRemoteSwarmLeaderStreamEvent(deps.activeRemoteSwarmRuntime, deps.sessionKey, e)
    if (e.kind === 'block') handleLeaderBlockEvent(deps, state, e.block)
    else if (e.kind === 'final') handleLeaderFinalEvent(deps, state, e)
    else if (e.kind === 'permission_request') handleLeaderPermissionEvent(deps, e)
    else if (e.kind === 'error') handleLeaderErrorEvent(deps, state, e)
    else handleLeaderAuxiliaryEvent(deps, state, e)
  }
  return {
    onLeaderEvent,
    discardPendingApiError: () => discardPendingApiErrorAttempt(state),
    deliverPendingApiErrorTerminal: () => deliverPendingApiErrorTerminal(deps, state),
    getTurnOutcome: () => ({
      turnErrored: state.turnErrored,
      terminalErrorCode: state.terminalErrorCode,
      leaderFinalCount: state.leaderFinalCount,
      autoDreamAssistantText: state.autoDreamAssistantText,
      autoDreamHasCanonicalApiError: state.autoDreamHasCanonicalApiError,
    }),
  }
}
