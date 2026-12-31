import { onSocketFailure } from '../socket/asyncFailure'
import {
  type CollaborationMode,
  collabModeToSwarmMode,
  collabModeToTeamMode,
} from '@openclaude/protocol/collaboration'
import type { ExpertTeamPayload } from '@openclaude/protocol/expertTeamTypes'
import {
  type MessageReplyQuote,
  formatMessageReplyPrompt,
} from '@openclaude/protocol/messageReplyTypes'
import type { RoundtableHandoffPayload } from '@openclaude/protocol/roundtableTypes'
import type { InboundMessage } from '../frames'
import {
  type ChatMessage,
  type ChatRoutingSnapshot,
  type ChatSession,
  addMessage,
  mintMsgId,
  replaceMessageSlice,
} from '../model'
import { isModelSwitchConfirmationReason } from '../recoveryNotices'
import { isDispatchLostCode, isDispatchTerminalRow } from '../render'
import {
  canBypassSameModelSwitchAuthorization,
  exactUserReplayPayload,
  messageAttemptIdempotencyKey,
  normalizeRetiredRouting,
  routingWireFields,
} from '../socket/pureHelpers'
import { tryEnqueueOfflineItem } from './offlineDispatchQueue'
import { claimQueuedMessageForSteer, sendQueuedMessageNow } from './steerDispatchOwnership'
import type { ClientDeviceClass, SocketCoreCtx, SwitchAuthorizationLike } from './types'

export { claimQueuedMessageForSteer, sendQueuedMessageNow }
export type { ClientDeviceClass }

export type SendMessageParams = {
  switchAuthorization?: SwitchAuthorizationLike
  draftChatProjectId?: string
  sessId: string
  agentId: string
  text: string
  displayText?: string
  media?: InboundMessage['content']['media']
  imageEdit?: NonNullable<InboundMessage['content']>['imageEdit']
  replyTo?: MessageReplyQuote
  model?: string
  effortLevel?: InboundMessage['effortLevel']
  teamMode?: boolean
  swarmMode?: boolean
  swarmAllowCrossFamily?: boolean
  collabMode?: CollaborationMode
  advisorModel?: string
  collabConfigVersion?: string
  expertTeam?: ExpertTeamPayload
  roundtableHandoff?: RoundtableHandoffPayload
  contextTier?: InboundMessage['contextTier']
  serviceTier?: InboundMessage['serviceTier']
}

export function ensureServerSessionOnceFlow(
  ctx: SocketCoreCtx,
  sess: ChatSession,
  agentId: string,
): Promise<boolean> {
  if (ctx.serverSessionEnsured.has(sess.id)) return Promise.resolve(true)
  const existing = ctx.serverSessionInflight.get(sess.id)
  if (existing) return existing
  const sid = sess.id
  const epoch = ctx.deps.getAuthEpoch()
  const current = () => ctx.sessions.get(sid) === sess && ctx.deps.getAuthEpoch() === epoch
  let submitted: string | undefined
  const pending: Promise<boolean> = Promise.resolve()
    .then(() => {
      if (!current()) return false
      submitted = sess._selectedModelId
      return ctx.deps.ensureServerSession?.(sid, agentId, sess.title, submitted)
    })
    .then((result) => {
      if (!result || !current()) return false
      ctx.serverSessionEnsured.add(sid)
      // Admission can insert the row before the draft PUT. Only its creator
      // has a pending write; a restored device must never echo its stale model.
      const intent = sess._pendingDraftModelId
      sess._pendingDraftModelId = undefined
      if (intent && intent === sess._selectedModelId && (result !== 'created' || intent !== submitted)) {
        void ctx.deps.persistSessionModel?.(sid, intent)
      }
      return true
    })
    .catch(() => false)
    .finally(() => {
      if (ctx.serverSessionInflight.get(sid) === pending) ctx.serverSessionInflight.delete(sid)
    })
  ctx.serverSessionInflight.set(sid, pending)
  return pending
}

export function ensureGenPlaceholderRow(
  sess: ChatSession,
  imageEdit: NonNullable<InboundMessage['content']>['imageEdit'] | undefined,
  reuse: boolean,
  anchorUserMsgId?: string,
): void {
  if (!imageEdit) return
  const aspect: number | string =
    imageEdit.targetAspect ??
    (imageEdit.width > 0 && imageEdit.height > 0 ? imageEdit.width / imageEdit.height : 1)
  const gp = {
    jobId: imageEdit.clientJobId,
    aspect,
    status: 'running' as const,
    startedAt: Date.now(),
    ...(anchorUserMsgId ? { afterUserMsgId: anchorUserMsgId } : {}),
  }
  if (reuse) {
    const existing = sess.messages.find((m) => m._genPlaceholder?.jobId === imageEdit.clientJobId)
    if (existing) {
      existing._genPlaceholder = gp
      return
    }
  }
  addMessage(sess, 'system', '', { _genPlaceholder: gp })
}

export function dispatchInboundPayload(
  ctx: SocketCoreCtx,
  sess: ChatSession,
  userMsg: ChatMessage,
  payload: InboundMessage,
  opts?: { localTabOrigin?: boolean; skipSwitchAuth?: boolean },
): void {
  tryEnqueueOfflineItem(ctx, {
    sessId: sess.id,
    payload,
    msgId: userMsg.id,
    enqueuedAt: payload.ts,
    state: 'queued',
    ...(opts?.localTabOrigin ? { localTabOrigin: true } : {}),
    ...(opts?.skipSwitchAuth ? { skipSwitchAuth: true } : {}),
  })
  if (userMsg.status !== 'queued') {
    replaceMessageSlice(sess, userMsg, (prev) => ({ ...prev, status: 'queued' }))
  }
  ctx.scheduleNotify()
  ctx.kickDispatchPump()
}

async function authorizeSendSwitchIfNeeded(
  ctx: SocketCoreCtx,
  p: SendMessageParams,
): Promise<SwitchAuthorizationLike | null> {
  if (p.switchAuthorization) return p.switchAuthorization
  if (!ctx.deps.authorizeSwitch || !p.model || p.imageEdit) return null
  const result = await ctx.deps.authorizeSwitch(
    {
      sessionId: p.sessId,
      requestId: mintMsgId(),
      targetModel: p.model,
      agentId: p.agentId,
      text: formatMessageReplyPrompt(p.text, p.replyTo),
      mediaCount: p.media?.length ?? 0,
      teamMode: p.teamMode,
      ...(p.collabMode ? { collabMode: p.collabMode } : {}),
      ...(p.advisorModel ? { advisorModel: p.advisorModel } : {}),
      ...(p.contextTier ? { contextTier: p.contextTier } : {}),
      ...(p.serviceTier ? { serviceTier: p.serviceTier } : {}),
    },
    { useCachedRequestId: true, allowOfflineQueue: true },
  )
  return result ?? null
}

function buildSendRoutingSnapshot(
  p: SendMessageParams,
  authorization: SwitchAuthorizationLike | undefined,
  preparedSwitchId: string | undefined,
): ChatRoutingSnapshot {
  const effectiveTeamMode =
    p.collabMode !== undefined ? collabModeToTeamMode(p.collabMode) : Boolean(p.teamMode)
  const effectiveSwarmMode =
    p.collabMode !== undefined ? collabModeToSwarmMode(p.collabMode) : Boolean(p.swarmMode)
  return {
    model: p.model,
    ...(authorization?.consent ? { modelSwitchConsent: authorization.consent } : {}),
    ...(preparedSwitchId ? { modelSwitchId: preparedSwitchId } : {}),
    teamMode: effectiveTeamMode,
    ...(effectiveSwarmMode ? { swarmMode: true } : {}),
    ...(effectiveSwarmMode && p.swarmAllowCrossFamily === true ? { swarmAllowCrossFamily: true } : {}),
    ...(p.collabMode ? { collabMode: p.collabMode } : {}),
    ...(p.advisorModel ? { advisorModel: p.advisorModel } : {}),
    ...(p.collabConfigVersion ? { collabConfigVersion: p.collabConfigVersion } : {}),
    ...(p.expertTeam ? { expertTeam: p.expertTeam } : {}),
    ...(p.roundtableHandoff ? { roundtableHandoff: p.roundtableHandoff } : {}),
    effortLevel: p.effortLevel ?? null,
    ...(p.contextTier ? { contextTier: p.contextTier } : {}),
    ...(p.serviceTier ? { serviceTier: p.serviceTier } : {}),
  }
}

function stripLocalSrcFromOutboundMedia(
  media: InboundMessage['content']['media'],
): InboundMessage['content']['media'] {
  if (!media || media.length === 0) return undefined
  return media.map((m) => {
    if (!m.localSrc) return m
    const { localSrc: _localSrc, ...rest } = m
    void _localSrc
    return rest
  })
}

type InboundMessageWithDeviceClass = InboundMessage & {
  clientDeviceClass?: ClientDeviceClass
}

function buildSendInboundPayload(
  sessId: string,
  p: SendMessageParams,
  routing: ChatRoutingSnapshot,
  outboundMedia: InboundMessage['content']['media'],
  clientDeviceClass: ClientDeviceClass | undefined,
): InboundMessage {
  const hasDistinctDisplay = p.displayText !== undefined && p.displayText !== p.text
  const rawWire = routingWireFields(routing, true)
  const { effortLevel: _droppedEffort, ...wireWithoutEffort } = rawWire
  void _droppedEffort
  const wireFields = p.effortLevel === undefined ? wireWithoutEffort : rawWire
  const payload: InboundMessageWithDeviceClass = {
    type: 'inbound.message',
    idempotencyKey: 'web:pending:0',
    channel: 'webchat',
    peer: { id: sessId, kind: 'dm' },
    agentId: p.agentId,
    ...(p.draftChatProjectId ? { draftChatProjectId: p.draftChatProjectId } : {}),
    content: {
      text: p.text,
      ...(hasDistinctDisplay ? { displayText: p.displayText } : {}),
      ...(outboundMedia ? { media: outboundMedia } : {}),
      ...(p.imageEdit ? { imageEdit: p.imageEdit } : {}),
      ...(p.replyTo ? { replyTo: p.replyTo } : {}),
    },
    ...(p.replyTo ? { replyToId: p.replyTo.messageId } : {}),
    ...(clientDeviceClass ? { clientDeviceClass } : {}),
    ...wireFields,
    ts: Date.now(),
  }
  return payload
}

export async function sendUserMessageFlow(
  ctx: SocketCoreCtx,
  p: SendMessageParams,
): Promise<boolean> {
  const authorizationEpoch = ctx.deps.getAuthEpoch()
  let authorization = p.switchAuthorization
  const existingSess = ctx.sessions.get(p.sessId)
  const bypassSwitchAuth =
    !authorization &&
    Boolean(p.model) &&
    !p.imageEdit &&
    canBypassSameModelSwitchAuthorization(existingSess, {
      model: p.model,
      agentId: p.agentId,
      teamMode: p.teamMode,
      swarmMode: p.swarmMode,
      collabMode: p.collabMode,
      advisorModel: p.advisorModel,
      contextTier: p.contextTier,
      serviceTier: p.serviceTier,
    })
  if (!authorization && !bypassSwitchAuth && ctx.deps.authorizeSwitch && p.model && !p.imageEdit) {
    authorization = (await authorizeSendSwitchIfNeeded(ctx, p)) ?? undefined
    if (!authorization) return false
  }
  if (ctx.deps.getAuthEpoch() !== authorizationEpoch) return false

  const sess = ctx.ensureSession(p.sessId, p.agentId)
  if (sess._recoveryStatus?.kind === 'completed' || sess._recoveryStatus?.kind === 'resumed') {
    sess._recoveryStatus = undefined
  }
  sess._dispatchPaused = false
  // Per-turn routing may be a local desktop projection or an availability
  // fallback. It is not an explicit model selection for the shared session.
  if (p.model && !sess._selectedModelId && !sess.messages.length) sess._selectedModelId = p.model
  void ctx.ensureServerSessionOnce(sess, p.agentId)

  const preparedSwitch =
    p.model && sess._preparedModelSwitch?.targetModel === p.model
      ? sess._preparedModelSwitch
      : undefined
  const routing = buildSendRoutingSnapshot(p, authorization, preparedSwitch?.id)
  sess._lastRouting = routing

  const media = p.media && p.media.length > 0 ? p.media : undefined
  const outboundMedia = stripLocalSrcFromOutboundMedia(media)
  const clientDeviceClass = ctx.host?.detectClientDeviceClass?.()
  const payload = buildSendInboundPayload(sess.id, p, routing, outboundMedia, clientDeviceClass)
  const hasDistinctDisplay = p.displayText !== undefined && p.displayText !== p.text
  // A fresh local echo enters the queue. Only the pump can promote it to
  // sending; avoid copying the entire history for a transient pre-queue status.
  const userMsg = addMessage(sess, 'user', p.displayText ?? p.text, {
    ...(authorization ? { id: authorization.requestId } : {}),
    status: 'queued',
    ...(p.draftChatProjectId ? { _draftChatProjectId: p.draftChatProjectId } : {}),
    ...(clientDeviceClass ? { _clientDeviceClass: clientDeviceClass } : {}),
    _media: media?.filter((m) => m.hidden !== true),
    _retryMedia: p.imageEdit ? outboundMedia : undefined,
    _imageEdit: p.imageEdit,
    _modelText: hasDistinctDisplay ? p.text : undefined,
    _replyTo: p.replyTo,
    _routing: { ...routing },
    _sendAttempt: 0,
  })
  ctx.host?.onUserMessageAdded?.(userMsg.ts)
  payload.clientMessageId = userMsg.id
  payload.idempotencyKey = messageAttemptIdempotencyKey(userMsg.id, 0)
  ensureGenPlaceholderRow(sess, p.imageEdit, false, userMsg.id)
  dispatchInboundPayload(ctx, sess, userMsg, payload, {
    localTabOrigin: true,
    ...(bypassSwitchAuth ? { skipSwitchAuth: true } : {}),
  })
  // The pump journals only its head. Save the exact intent of a waiting user
  // prompt too, without claiming a transport or bypassing switch consent.
  const waiting = ctx.offlineQueue.find(item =>
    item.sessId === sess.id && item.msgId === userMsg.id && item.state === 'queued',
  )
  if (waiting && ctx.deps.persistPendingDispatch) {
    const activeId = sess._activeClientMessageId ?? ctx.dispatchSlots.get(sess.id)
    const write = ctx.deps.persistPendingDispatch(sess.id, {
      msgId: waiting.msgId, payload: waiting.payload, enqueuedAt: waiting.enqueuedAt,
      _queueWait: activeId && activeId !== waiting.msgId ? { activeId, agentId: sess._activeAgentId } : {},
    })
    ctx.deps.persistSession?.(sess.id)
    void write.then(
      () => { waiting.localTabOrigin = false },
      () => {
        if (ctx.sessions.get(sess.id) === sess && ctx.offlineQueue.includes(waiting)) {
          ctx.setTransientNotice(sess.id, '待发送消息暂时只保存在本页，请勿刷新或关闭页面')
        }
      },
    )
  }
  return true
}

function isDispatchTerminalFailure(sess: ChatSession, userMsg: ChatMessage): boolean {
  if (userMsg._dispatchTerminal === true || isDispatchLostCode(userMsg._errorCode)) return true
  const cmid = userMsg.id
  return sess.messages.some(
    (m) => m != null && m._clientMessageId === cmid && isDispatchTerminalRow(m),
  )
}

function needsRetrySwitchAuth(
  ctx: SocketCoreCtx,
  routing: ChatRoutingSnapshot | undefined,
  replay: ReturnType<typeof exactUserReplayPayload>,
): boolean {
  return Boolean(ctx.deps.authorizeSwitch && routing?.model && !replay.imageEdit)
}

async function authorizeRetrySwitchIfNeeded(
  ctx: SocketCoreCtx,
  sess: ChatSession,
  userMsg: ChatMessage,
  replay: ReturnType<typeof exactUserReplayPayload>,
  routing: ChatRoutingSnapshot | undefined,
  nextId: string,
  agentId: string,
): Promise<boolean> {
  if (!ctx.deps.authorizeSwitch || !routing?.model || replay.imageEdit) return true
  const dropStaleConsent =
    isModelSwitchConfirmationReason(userMsg._errorCode) ||
    sess.messages.some(
      (m) =>
        m.role === 'assistant' &&
        m._clientMessageId === userMsg.id &&
        isModelSwitchConfirmationReason(m._errorCode),
    )
  const permit = await ctx.deps.authorizeSwitch(
    {
      sessionId: sess.id,
      requestId: nextId,
      targetModel: routing.model,
      agentId,
      text: formatMessageReplyPrompt(replay.text, replay.replyTo),
      mediaCount: replay.media?.length ?? 0,
      teamMode: routing.teamMode,
      ...(routing.collabMode ? { collabMode: routing.collabMode } : {}),
      ...(routing.advisorModel ? { advisorModel: routing.advisorModel } : {}),
      ...(routing.contextTier ? { contextTier: routing.contextTier } : {}),
      ...(routing.serviceTier ? { serviceTier: routing.serviceTier } : {}),
    },
    { consent: dropStaleConsent ? undefined : routing.modelSwitchConsent },
  )
  if (!permit || ctx.sessions.get(sess.id) !== sess || userMsg.status !== 'error') return false
  routing.modelSwitchConsent = permit.consent
  return true
}

function buildRetryInboundPayload(
  sessId: string,
  agentId: string,
  replay: ReturnType<typeof exactUserReplayPayload>,
  routing: ChatRoutingSnapshot | undefined,
  clientDeviceClass: ClientDeviceClass | undefined,
): InboundMessage {
  const payload: InboundMessageWithDeviceClass = {
    type: 'inbound.message',
    idempotencyKey: 'web:pending:retry',
    channel: 'webchat',
    peer: { id: sessId, kind: 'dm' },
    agentId,
    content: {
      text: replay.text,
      ...(replay.displayText !== undefined ? { displayText: replay.displayText } : {}),
      ...(replay.media ? { media: replay.media } : {}),
      ...(replay.imageEdit ? { imageEdit: replay.imageEdit } : {}),
      ...(replay.replyTo ? { replyTo: replay.replyTo } : {}),
    },
    ...(replay.replyTo ? { replyToId: replay.replyTo.messageId } : {}),
    ...(clientDeviceClass ? { clientDeviceClass } : {}),
    ...routingWireFields(routing, true),
    ts: Date.now(),
  }
  return payload
}

function applyRetryIdentityAndIdempotency(
  sess: ChatSession,
  userMsg: ChatMessage,
  payload: InboundMessage,
  terminal: boolean,
  nextId: string,
): void {
  if (terminal) {
    const staleCmid = userMsg.id
    sess.messages = sess.messages.filter(
      (m) => !(m && m._clientMessageId === staleCmid && isDispatchTerminalRow(m)),
    )
    if (userMsg._userPayloadDeferred === true && !userMsg._userPayloadId) {
      userMsg._userPayloadId = staleCmid
    }
    userMsg.id = nextId
    userMsg._errorCode = undefined
    userMsg._errorDetail = undefined
    userMsg._sendAttempt = 0
    payload.clientMessageId = nextId
    payload.idempotencyKey = messageAttemptIdempotencyKey(nextId, 0)
    return
  }
  payload.clientMessageId = userMsg.id
  userMsg._errorCode = undefined
  userMsg._errorDetail = undefined
  const validPrev = Number.isSafeInteger(userMsg._sendAttempt) && (userMsg._sendAttempt ?? 0) >= 0
  const nextAttempt = (validPrev ? userMsg._sendAttempt! : 0) + 1
  userMsg._sendAttempt = nextAttempt
  payload.idempotencyKey = messageAttemptIdempotencyKey(userMsg.id, nextAttempt)
}

export async function retryUserMessageFlow(
  ctx: SocketCoreCtx,
  p: {
    sessId: string
    msgId: string
    agentId: string
    sourceOverride?: ChatMessage
  },
): Promise<void> {
  const sess = ctx.sessions.get(p.sessId)
  if (!sess) return
  const userMsg = sess.messages.find((m) => m.id === p.msgId && m.role === 'user')
  if (!userMsg || userMsg.status !== 'error') return
  const source =
    p.sourceOverride?.id === userMsg.id && p.sourceOverride.role === 'user'
      ? p.sourceOverride
      : userMsg
  const agentId = sess.agentId || p.agentId
  const replay = exactUserReplayPayload(source)
  const rawRouting = normalizeRetiredRouting(
    source._routing ?? userMsg._routing ?? sess._lastRouting,
  )
  const routing = rawRouting ? { ...rawRouting } : undefined
  const terminal = isDispatchTerminalFailure(sess, userMsg)
  const nextId = terminal ? mintMsgId() : userMsg.id

  if (needsRetrySwitchAuth(ctx, routing, replay)) {
    const authorized = await authorizeRetrySwitchIfNeeded(
      ctx,
      sess,
      userMsg,
      replay,
      routing,
      nextId,
      agentId,
    )
    if (!authorized) return
  }

  const prevCmid = userMsg.id
  sess.messages = sess.messages.filter(
    (m) =>
      !(
        m &&
        m.role === 'assistant' &&
        m._clientMessageId === prevCmid &&
        isModelSwitchConfirmationReason(m._errorCode)
      ),
  )
  sess._dispatchPaused = false
  ctx.clearTransientNotice(sess.id)
  void ctx.ensureServerSessionOnce(sess, agentId)
  if (routing) {
    userMsg._routing = { ...routing }
    sess._lastRouting = { ...routing }
  }
  const clientDeviceClass = ctx.host?.detectClientDeviceClass?.()
  const payload = buildRetryInboundPayload(sess.id, agentId, replay, routing, clientDeviceClass)
  const draft = userMsg._draftChatProjectId ?? source._draftChatProjectId
  if (draft) payload.draftChatProjectId = draft
  applyRetryIdentityAndIdempotency(sess, userMsg, payload, terminal, nextId)
  if (clientDeviceClass) userMsg._clientDeviceClass = clientDeviceClass
  userMsg.status = 'sending'
  ensureGenPlaceholderRow(sess, replay.imageEdit, true, userMsg.id)
  dispatchInboundPayload(ctx, sess, userMsg, payload, { localTabOrigin: terminal })
}

export function editQueuedMessageInSession(
  ctx: SocketCoreCtx,
  sessId: string,
  msgId: string,
): string | undefined {
  const sess = ctx.sessions.get(sessId)
  if (!sess) return undefined
  const user = sess.messages.find((message) => message.role === 'user' && message.id === msgId)
  if (!user || user.status !== 'queued' || user._steerClaimed) return undefined
  const queuedItem = ctx.offlineQueue.find(
    (item) => item.sessId === sessId && item.msgId === msgId,
  )
  if (queuedItem && queuedItem.state !== 'queued') return undefined
  const text = user._modelText || user.text || ''
  if (!ctx.clearPendingDispatch(sessId, msgId, { terminal: true })) {
    void ctx.deps.deletePendingDispatch?.(sessId, msgId, { terminal: true })?.catch(onSocketFailure(ctx, 'clear dispatch'))
  }
  sess.messages = sess.messages.filter((message) => message.id !== msgId)
  const stillQueued = ctx.offlineQueue.some(
    (item) => item.sessId === sessId && item.state === 'queued',
  )
  if (!stillQueued) sess._dispatchPaused = false
  ctx.deps.persistSession?.(sessId)
  ctx.scheduleNotify()
  return text
}
