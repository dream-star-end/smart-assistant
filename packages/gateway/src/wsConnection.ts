/**
 * Gateway WebSocket connection facade: connection lifecycle, inbound frame routing,
 * session compaction control, and re-exports of cohesive WS submodules
 * (`wsHandshake.ts`, `wsAutoResume.ts`, `wsFrameDelivery.ts`).
 *
 * Keeps 100% of historical exports (`WsConnectionHost`, `handleWsConnection`,
 * `AutoResumeFromHelloPeers`, `autoResumeFromHello`, `HandleStopFrame`, `handleStop`,
 * `DeliverOut`, `deliver`, `_sendStatusFrame`, `_sendStampedSessionFrame`,
 * `_consumeFrameAuthority`, `handleControlSessionCompactFrame`).
 */
import type { IncomingMessage } from 'node:http'
import { getUserError, idleRecoveryPendingMessage, isClientMessageId, parseIdleRecoveryPending, SESSION_COMPACT_IN_PROGRESS, takeSystemHelpBootstrap, type TurnErrorCode, withUserError } from '@openclaude/protocol'
import { isReservedToolBrokerFrame, isToolBrokerWireFrame } from '@openclaude/protocol/exec-env'
import { WebSocket } from 'ws'
import { outboundRingSizeBytes } from './metrics.js'
import type { SessionRegistryPort } from './contracts/sessionRegistryPort.js'
import type { AgentSession } from './sessionTypes.js'
import { type AutoResumeFromHelloPeers, autoResumeFromHello } from './wsAutoResume.js'
import {
  type DeliverOut,
  type HandleStopFrame,
  type WsConnectionHost,
  _consumeFrameAuthority,
  _sendStampedSessionFrame,
  _sendStatusFrame,
  deliver,
  handleStop,
  makeWsPeerKey,
} from './wsFrameDelivery.js'
import {
  handleWsGoalControlFrame,
  handleWsHelloFrame,
  handleWsInboundMessageFrame,
  handleWsPermissionResponseFrame,
  handleWsPromptQueueDispatchResultFrame,
  handleWsPromptQueueMutationFrame,
  handleWsRepoBindFrame,
  handleWsRepoUnbindFrame,
  handleWsStopControlFrame,
  initializeWsConnection,
  isCancelModelSwitchFrame,
  isControlSessionCompactFrame,
  isInboundControlGoalFrame,
  isInboundControlResetFrame,
  isInboundControlStopWireFrame,
  isInboundGoalSyncWireFrame,
  isInboundMessageWireFrame,
  isInboundPermissionResponseWireFrame,
  isPrepareModelSwitchFrame,
  isPromptQueueDispatchResultFrame,
  isRecord,
  isWsBridgeBrowserPresenceFrame,
  isWsInboundHelloFrame,
  isWsPingFrame,
} from './wsHandshake.js'

// Preserve the admission reason separately: OutboundError.code is the shared
// TurnErrorCode enum, not the (larger) HTTP/admission error catalog.
const admissionErrors = new Map<string, TurnErrorCode>([
  [SESSION_COMPACT_IN_PROGRESS, 'session_compact_in_progress'],
  ['SYSTEM_INTERRUPT', 'system_interrupt'],
  ['DURABLE_DISPATCH_UNAVAILABLE', 'durable_dispatch_unavailable'],
  ['RUNTIME_RECYCLE_DRAINING', 'admission_restart_unexecuted'],
  ['MODEL_SWITCH_IN_PROGRESS', 'model_config_changed_retry_turn'],
  ['MODEL_SWITCH_EXPIRED', 'model_not_available'],
  ['COMPAT_CONFIG_CONFLICT', 'model_config_changed_retry_turn'],
  ['CODEX_PERSISTENT_UNAVAILABLE', 'model_not_available'],
  ['CC5_BACKEND_SCOPE_CHANGED', 'new_session_required'],
])

function admissionRefusal(err: unknown) {
  // Older submitters throw Error(CODE) or Error(CODE: diagnostic). Never
  // surface the suffix, and never infer a refusal from arbitrary prose.
  const reason = isRecord(err) && err.code !== undefined ? err.code
    : err instanceof Error ? err.message.split(':', 1)[0] : undefined
  if (typeof reason !== 'string') return
  // The durable rejection already carries this validated delay. Do not show
  // an INTERNAL_ERROR on the live socket or suggest retrying before it is safe.
  if (reason === 'IDLE_RECOVERY_PENDING' && err instanceof Error) {
    const minutes = parseIdleRecoveryPending(err.message)
    if (!minutes) return
    const code = 'session_compact_in_progress' as const
    const message = idleRecoveryPendingMessage(minutes)
    return { code, message, admissionCode: reason, idleRecoveryMinutes: minutes,
      userError: { ...getUserError(code), message, retryable: false, actions: ['wait'] as const } }
  }
  const code = admissionErrors.get(reason)
  if (!code) return
  const notice = reason === 'MODEL_SWITCH_IN_PROGRESS' || reason === 'MODEL_SWITCH_EXPIRED'
    ? getUserError(reason) : getUserError(code)
  const retryable = notice.retryable || reason === 'MODEL_SWITCH_IN_PROGRESS'
  return { code, message: notice.message, admissionCode: reason, userError: { ...notice, retryable } }
}

export type { AutoResumeFromHelloPeers, DeliverOut, HandleStopFrame, WsConnectionHost }
export {
  autoResumeFromHello,
  handleStop,
  deliver,
  _sendStatusFrame,
  _sendStampedSessionFrame,
  _consumeFrameAuthority,
}

const MODEL_SWITCH_MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:\/-]{0,127}$/

function compactFromSocket(host: WsConnectionHost, ws: WebSocket, frame: Record<string, unknown>) {
  const sessions = host.sessions
  return handleControlSessionCompactFrame({
    ws,
    userId: host.getWsUserId(ws),
    frame,
    sessions,
    compactImpl: (session, request) => sessions.compactManualSession(session, request),
    clientsByPeer: host.clientsByPeer,
    sendStampedSessionFrame: (sk, pk, f) => host._sendStampedSessionFrame(sk, pk, f),
    log: host.log,
  })
}

// ───────── WS ─────────
export function handleWsConnection(
  this: WsConnectionHost,
  ws: WebSocket,
  req: IncomingMessage,
): void {
  const init = initializeWsConnection(this, ws, req)
  if (!init) return
  const { isFromBridge } = init

  ws.on('message', async (raw) => {
    let inboundMessageFrame: Record<string, unknown> | undefined
    try {
      let parsed: unknown
      try {
        parsed = JSON.parse(raw.toString())
      } catch {
        ws.send(JSON.stringify(withUserError({ type: 'error', error: 'invalid json' })))
        return
      }
      if (isReservedToolBrokerFrame(parsed)) {
        if (!isFromBridge) {
          const rec = isRecord(parsed) ? parsed : {}
          ws.send(
            JSON.stringify({
              type: 'broker.error',
              channelId: typeof rec.channelId === 'string' ? rec.channelId : '',
              requestId: typeof rec.requestId === 'string' ? rec.requestId : '',
              code: 'BROKER_WS_BRIDGE_ONLY',
              message: 'ToolBroker WS frames require a trusted bridge connection',
            }),
          )
          return
        }
        if (isToolBrokerWireFrame(parsed)) this._handleToolBrokerBridgeFrame?.(ws, parsed)
        return
      }
      if (!isRecord(parsed)) {
        if (parsed === null || parsed === undefined) {
          throw new TypeError('invalid ws frame payload')
        }
        return
      }
      const rawFrame = parsed
      const systemHelpBootstrap = takeSystemHelpBootstrap(rawFrame)

      // Client-side application-level ping. Echo a pong (preserving optional id).
      if (isWsPingFrame(rawFrame)) {
        try {
          const pingId = rawFrame.id
          ws.send(
            JSON.stringify({
              type: 'pong',
              ...(pingId !== undefined ? { id: pingId } : {}),
              ts: Date.now(),
            }),
          )
        } catch {
          /* socket closed before pong could be sent */
        }
        return
      }

      if (isWsBridgeBrowserPresenceFrame(rawFrame)) {
        if (!isFromBridge) return
        const pid = typeof rawFrame.peerId === 'string' && rawFrame.peerId ? rawFrame.peerId : null
        const pk = pid ? makeWsPeerKey(this.getWsUserId(ws), 'webchat', pid) : null
        this._handlePeerBrowserPresence?.(ws, pk, rawFrame.browserConnected === true)
        return
      }

      if (isWsInboundHelloFrame(rawFrame)) {
        await handleWsHelloFrame(this, ws, rawFrame, isFromBridge)
        return
      }

      if (isPromptQueueDispatchResultFrame(rawFrame)) {
        await handleWsPromptQueueDispatchResultFrame(this, ws, rawFrame, isFromBridge)
        return
      }

      if (
        typeof rawFrame.type === 'string' &&
        rawFrame.type.startsWith('inbound.prompt_queue.')
      ) {
        await handleWsPromptQueueMutationFrame(this, ws, rawFrame, isFromBridge)
        return
      }

      if (rawFrame.type === 'inbound.control.session_repo_bind') {
        await handleWsRepoBindFrame(this, ws, rawFrame)
        return
      }
      if (rawFrame.type === 'inbound.control.session_repo_unbind') {
        await handleWsRepoUnbindFrame(this, ws, rawFrame)
        return
      }

      if (isInboundMessageWireFrame(rawFrame)) {
        inboundMessageFrame = rawFrame
        await handleWsInboundMessageFrame(this, ws, rawFrame, isFromBridge, systemHelpBootstrap)
      } else if (isInboundGoalSyncWireFrame(rawFrame)) {
        if (!isFromBridge) return
        await this.sessions.syncGoalState(rawFrame.goal.sessionId, rawFrame.goal)
      } else if (isInboundControlGoalFrame(rawFrame)) {
        await handleWsGoalControlFrame(this, ws, rawFrame)
      } else if (isInboundControlStopWireFrame(rawFrame)) {
        await handleWsStopControlFrame(this, ws, rawFrame)
      } else if (isInboundPermissionResponseWireFrame(rawFrame)) {
        await handleWsPermissionResponseFrame(this, ws, rawFrame)
      } else if (isInboundControlResetFrame(rawFrame)) {
        const agentId =
          rawFrame.agentId ||
          this.router.route({
            type: 'inbound.message',
            idempotencyKey: '',
            channel: rawFrame.channel,
            peer: rawFrame.peer,
            content: { text: '' },
            ts: Date.now(),
          }).agent.id
        const sessionKey = `agent:${agentId}:${rawFrame.channel}:${rawFrame.peer.kind}:${rawFrame.peer.id.replace(/[^a-zA-Z0-9_-]/g, '_')}`
        await this.sessions.destroySession(sessionKey)
        this._outboundRing.clear(sessionKey)
        outboundRingSizeBytes.value = this._outboundRing.totalBytes()
        this.log.info('reset destroyed session', { sessionKey })
      } else if (isCancelModelSwitchFrame(rawFrame)) {
        const sessionKey = rawFrame.sessionKey
        const requestId = rawFrame.requestId
        if (
          typeof sessionKey !== 'string' ||
          typeof requestId !== 'string' ||
          !/^[A-Za-z0-9:_-]{8,128}$/.test(requestId)
        )
          return
        const session = this.sessions.getByKey(sessionKey)
        if (!session || session.userId !== this.getWsUserId(ws)) return
        this.sessions.cancelModelSwitch(session, requestId)
      } else if (isPrepareModelSwitchFrame(rawFrame)) {
        const sessionKey = rawFrame.sessionKey
        const requestId = rawFrame.requestId
        const sourceModel = rawFrame.sourceModel
        const targetModel = rawFrame.targetModel
        if (
          typeof sessionKey !== 'string' ||
          typeof requestId !== 'string' ||
          typeof sourceModel !== 'string' ||
          typeof targetModel !== 'string' ||
          !MODEL_SWITCH_MODEL_ID_RE.test(sourceModel) ||
          !MODEL_SWITCH_MODEL_ID_RE.test(targetModel)
        )
          return
        const session = this.sessions.getByKey(sessionKey)
        const userId = this.getWsUserId(ws)
        const ownsSession = session?.userId === userId
        const peerId = sessionKey.split(':').slice(4).join(':')
        const peerKey = makeWsPeerKey(userId, 'webchat', peerId)
        const reply = (payload: Record<string, unknown>) => {
          const frame = {
            type: 'outbound.model_switch.prepared',
            requestId,
            sessionKey,
            targetModel,
            ...payload,
          }
          this._sendStampedSessionFrame(sessionKey, peerKey, frame)
          if (ws.readyState === WebSocket.OPEN) {
            const live = this.clientsByPeer.get(peerKey)
            if (!live?.has(ws)) {
              try {
                ws.send(JSON.stringify({ ...frame, ts: Date.now() }))
              } catch {
                /* originating transport already gone */
              }
            }
          }
        }
        if (!session || !ownsSession) {
          reply({
            sourceModel: '',
            status: 'failed',
            errorCode: 'SESSION_NOT_FOUND',
            message: '会话尚未运行，无法压缩',
          })
          return
        }
        try {
          const prepared = await this.sessions.prepareModelSwitch(
            session,
            sourceModel,
            targetModel,
            requestId,
          )
          reply({ ...prepared, status: 'completed' })
        } catch (err) {
          const rawCode = err instanceof Error ? err.message : ''
          const code = /^[A-Z][A-Z0-9_]{2,64}$/.test(rawCode)
            ? rawCode
            : 'MODEL_SWITCH_PREPARE_FAILED'
          if (code === 'MODEL_SWITCH_PREPARE_FAILED') {
            this.log.error('model switch prepare failed', { sessionKey }, err as Error)
          }
          const failure = {
            sourceModel: session.model ?? session.runner.model ?? '',
            errorCode: code,
            message:
              code === 'MODEL_SWITCH_SESSION_BUSY'
                ? '当前回复尚未结束，请稍后再切换模型'
                : code === 'MODEL_SWITCH_SOURCE_CHANGED'
                  ? '会话当前模型已变化，请刷新后重试'
                  : '上下文压缩失败，仍保留原模型',
          }
          session._modelSwitchFailure = { id: requestId, targetModel, at: Date.now(), ...failure }
          reply({ ...failure, status: 'failed' })
        }
      } else if (isControlSessionCompactFrame(rawFrame)) {
        await compactFromSocket(this, ws, rawFrame)
      }
    } catch (err: unknown) {
      // Only structured, known pre-start rejections are safe to publish.
      const refusal = inboundMessageFrame ? admissionRefusal(err) : undefined
      if (refusal) this.log.info('ws-message admission interrupted', { code: refusal.code })
      else this.log.error('ws-message unhandled error', undefined, err)
      const message = refusal?.message ?? '服务内部错误，请稍后重试'
      try {
        const peer = isRecord(inboundMessageFrame?.peer) ? inboundMessageFrame.peer : undefined
        const peerId = typeof peer?.id === 'string' && peer.id ? peer.id : undefined
        const clientMessageId = isClientMessageId(inboundMessageFrame?.clientMessageId)
          ? inboundMessageFrame.clientMessageId
          : undefined
        if (peerId && clientMessageId) {
          const peerKind: 'dm' | 'group' = peer?.kind === 'group' ? 'group' : 'dm'
          const channel = typeof inboundMessageFrame?.channel === 'string' && inboundMessageFrame.channel
            ? inboundMessageFrame.channel
            : 'webchat'
          const agentId = typeof inboundMessageFrame?.agentId === 'string' && inboundMessageFrame.agentId
            ? inboundMessageFrame.agentId
            : 'main'
          const sessionKey = `agent:${agentId}:${channel}:${peerKind}:${peerId.replace(/[^a-zA-Z0-9_-]/g, '_')}`
          if (!this._outboundRing?.isTurnFenced?.(sessionKey, clientMessageId)) {
            ws.send(
              JSON.stringify({
                type: 'outbound.error',
                sessionKey,
                channel,
                peer: { id: peerId, kind: peerKind },
                clientMessageId,
                code: refusal?.code ?? 'internal_error',
                ...(refusal ? { admissionCode: refusal.admissionCode } : {}),
                ...(refusal?.idleRecoveryMinutes ? { idleRecoveryMinutes: refusal.idleRecoveryMinutes } : {}),
                userError: refusal?.userError ?? getUserError('internal_error'),
                recoveryDisposition: refusal?.userError.retryable ? 'retryable' : 'terminal',
                message,
                isFinal: false,
              }),
            )
          }
        } else {
          ws.send(
            JSON.stringify(refusal
              ? { type: 'error', error: message, code: refusal.code, admissionCode: refusal.admissionCode, userError: refusal.userError }
              : withUserError({ type: 'error', error: message })),
          )
        }
      } catch {
        /* ws may already be closed */
      }
    }
  })
}

/**
 * OCV5-840 (B5/B6): Authenticated, target-consistent, side-effect-free `control.session.compact` handler.
 * - Explicit `sessionKey` MUST match directly (never falls back to another agent sharing `peerId`).
 * - Conflicting `sessionKey` vs `sessionId`/`peer.id` is rejected with `SESSION_TARGET_MISMATCH`.
 * - Missing `sessionKey` with multiple live sessions for `(userId, sessionId)` is rejected with `SESSION_AMBIGUOUS`.
 * - All pre-execution rejections are sent directly to the requesting socket without writing to any
 *   session's outbound replay ring or advancing any session's `frameSeq`.
 */
export async function handleControlSessionCompactFrame(deps: {
  ws: { readyState: number; send(data: string): void }
  userId: string
  frame: Record<string, unknown>
  sessions: {
    getByKey(sessionKey: string): AgentSession | undefined
    list(): Array<{ sessionKey: string }>
  }
  clientsByPeer: Map<string, Set<unknown>>
  sendStampedSessionFrame: (sessionKey: string, peerKey: string, frame: Record<string, unknown>) => void
  log: {
    info(msg: string, meta?: Record<string, unknown>): void
    error(msg: string, meta?: Record<string, unknown>, err?: unknown): void
  }
  compactImpl: SessionRegistryPort['compactManualSession']
}): Promise<void> {
  const { ws, userId, frame, sessions, clientsByPeer, sendStampedSessionFrame, log } = deps
  const rawSessionKey = typeof frame.sessionKey === 'string' ? frame.sessionKey.trim() : ''
  const rawSessionId = typeof frame.sessionId === 'string' ? frame.sessionId.trim() : ''
  const rawPeerObj = isRecord(frame.peer) ? frame.peer : undefined
  const rawPeerId = typeof rawPeerObj?.id === 'string' ? rawPeerObj.id.trim() : ''
  const rawInstructions = typeof frame.instructions === 'string' ? frame.instructions.trim() : undefined
  const rawRequestId = typeof frame.requestId === 'string' ? frame.requestId.trim() : undefined

  const sendDirectToRequester = (payload: {
    sessionKey: string
    peerId: string
    ok: boolean
    supported: boolean
    error: string
  }) => {
    if (ws.readyState !== WebSocket.OPEN) return
    try {
      ws.send(
        JSON.stringify({
          type: 'outbound.session_compact_result',
          sessionKey: payload.sessionKey,
          channel: 'webchat',
          ...(payload.peerId ? { peer: { id: payload.peerId, kind: 'dm' } } : {}),
          ...(rawRequestId ? { requestId: rawRequestId } : {}),
          ok: payload.ok,
          supported: payload.supported,
          error: payload.error,
          ts: Date.now(),
        }),
      )
    } catch {
      /* originating transport already gone */
    }
  }

  let session: AgentSession | undefined
  if (rawSessionKey) {
    session = sessions.getByKey(rawSessionKey)
    const fallbackPeer = rawSessionId || rawPeerId || rawSessionKey.split(':').slice(4).join(':')
    if (!session) {
      sendDirectToRequester({
        sessionKey: rawSessionKey,
        peerId: fallbackPeer,
        ok: false,
        supported: false,
        error: 'SESSION_NOT_FOUND',
      })
      return
    }
    if (session.userId !== userId) {
      sendDirectToRequester({
        sessionKey: rawSessionKey,
        peerId: fallbackPeer,
        ok: false,
        supported: false,
        error: 'SESSION_FORBIDDEN',
      })
      return
    }
    if (
      (rawSessionId && session.peerId !== rawSessionId) ||
      (rawPeerId && session.peerId !== rawPeerId)
    ) {
      sendDirectToRequester({
        sessionKey: rawSessionKey,
        peerId: fallbackPeer,
        ok: false,
        supported: false,
        error: 'SESSION_TARGET_MISMATCH',
      })
      return
    }
  } else if (rawSessionId || rawPeerId) {
    const targetPeer = rawSessionId || rawPeerId
    if (rawSessionId && rawPeerId && rawSessionId !== rawPeerId) {
      sendDirectToRequester({
        sessionKey: '',
        peerId: targetPeer,
        ok: false,
        supported: false,
        error: 'SESSION_TARGET_MISMATCH',
      })
      return
    }
    const matches: AgentSession[] = []
    for (const entry of sessions.list()) {
      const candidate = sessions.getByKey(entry.sessionKey)
      if (candidate && candidate.peerId === targetPeer && candidate.userId === userId) {
        matches.push(candidate)
      }
    }
    if (matches.length === 0) {
      sendDirectToRequester({
        sessionKey: '',
        peerId: targetPeer,
        ok: false,
        supported: false,
        error: 'SESSION_NOT_FOUND',
      })
      return
    }
    if (matches.length > 1) {
      sendDirectToRequester({
        sessionKey: '',
        peerId: targetPeer,
        ok: false,
        supported: false,
        error: 'SESSION_AMBIGUOUS',
      })
      return
    }
    session = matches[0]
  } else {
    return
  }

  const sessionKey = session.sessionKey
  const peerId = session.peerId
  const peerKey = makeWsPeerKey(userId, 'webchat', peerId)
  const sendCompactResult = (payload: {
    ok: boolean
    supported: boolean
    strategy?: string
    beforeTokens?: number
    afterTokens?: number
    beforeBytes?: number
    afterBytes?: number
    summaryPreview?: string
    error?: string
  }) => {
    const resultFrame = {
      type: 'outbound.session_compact_result' as const,
      sessionKey,
      channel: 'webchat',
      peer: { id: peerId, kind: 'dm' as const },
      ...(rawRequestId ? { requestId: rawRequestId } : {}),
      ...payload,
    }
    sendStampedSessionFrame(sessionKey, peerKey, resultFrame)
    if (ws.readyState === WebSocket.OPEN) {
      const live = clientsByPeer.get(peerKey)
      if (!live?.has(ws)) {
        try {
          ws.send(JSON.stringify({ ...resultFrame, ts: Date.now() }))
        } catch {
          /* originating transport already gone */
        }
      }
    }
  }

  log.info('compact session', { sessionKey, engine: session.providerTag, requestId: rawRequestId })
  try {
    const outcome = await deps.compactImpl(session, { instructions: rawInstructions, requestId: rawRequestId })
    if (outcome.ok && outcome.strategy) {
      const compactedFrame = {
        type: 'sys.context_compacted' as const,
        sessionKey,
        channel: 'webchat',
        peer: { id: peerId, kind: 'dm' as const },
        agentId: session.agentId,
        engine: outcome.engine,
        scope: 'native_context' as const,
        strategy: outcome.strategy,
        ...(outcome.beforeBytes !== undefined ? { beforeBytes: outcome.beforeBytes } : {}),
        ...(outcome.afterBytes !== undefined ? { afterBytes: outcome.afterBytes } : {}),
        ...(outcome.droppedEntries !== undefined ? { droppedEntries: outcome.droppedEntries } : {}),
        ...(outcome.beforeTokens !== undefined ? { beforeTokens: outcome.beforeTokens } : {}),
        ...(outcome.afterTokens !== undefined ? { afterTokens: outcome.afterTokens } : {}),
        ...(outcome.summaryPreview ? { summaryPreview: outcome.summaryPreview } : {}),
        sessionId: session.peerId,
        ...(rawRequestId ? { requestId: rawRequestId } : {}),
      }
      sendStampedSessionFrame(sessionKey, peerKey, compactedFrame)
    }
    sendCompactResult({
      ok: outcome.ok,
      supported: outcome.supported,
      ...(outcome.strategy ? { strategy: outcome.strategy } : {}),
      ...(outcome.beforeTokens !== undefined ? { beforeTokens: outcome.beforeTokens } : {}),
      ...(outcome.afterTokens !== undefined ? { afterTokens: outcome.afterTokens } : {}),
      ...(outcome.beforeBytes !== undefined ? { beforeBytes: outcome.beforeBytes } : {}),
      ...(outcome.afterBytes !== undefined ? { afterBytes: outcome.afterBytes } : {}),
      ...(outcome.summaryPreview ? { summaryPreview: outcome.summaryPreview } : {}),
      ...(outcome.error ? { error: outcome.error } : {}),
    })
  } catch (err: unknown) {
    log.error('compact session failed', { sessionKey }, err)
    sendCompactResult({
      ok: false,
      supported: true,
      error: 'SESSION_COMPACT_FAILED',
    })
  }
}
