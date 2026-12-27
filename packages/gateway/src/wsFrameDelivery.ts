/**
 * WebSocket outbound frame delivery, interrupt/stop semantics (`handleStop`),
 * status/stamped session frames, and model-authority consumption.
 *
 * Extracted from `wsConnection.ts` to keep transport delivery, interruption,
 * and authority verification cohesive and strictly typed.
 */
import type { ChannelAdapter } from '@openclaude/plugin-sdk'
import {
  type OutboundCallUsage,
  type OutboundCodexBilling,
  type OutboundError,
  type OutboundExternalEngineBilling,
  type OutboundMessage,
  type OutboundSessionCompactResult,
  type OutboundTurnStatus,
  type OutboundTurnUsage,
  type SessionContextPressure,
  type SysContextCompacted,
  type SysContextRebuilt,
  isClientMessageId,
  isHiddenSystemAgentId,
  withUserError,
} from '@openclaude/protocol'
import type { WebSocket } from 'ws'
import {
  AuthorityRejected,
  MODEL_AUTHORITY_FIELD,
  attachTurnAuthority,
} from './contracts/routeModelAuthority.js'
import type { GatewayHostPort as Gateway } from './contracts/gatewayHostPort.js'
import {
  PRE_ADMISSION_STOP_TTL_MS,
  preStartStopKey,
  stopControlSendAttempt,
} from './contracts/routeTurnControl.js'
import type { SessionRepoStatusOut } from './sessionRepoWorkspace.js'
import {
  _stripPrivateRoutingFields,
  rebindOutboundClientMessageId,
} from './contracts/routeWireFrames.js'
import { handlePreStartStop } from './wsStopHandlers.js'

export interface WsConnectionHost {
  _hasSystemHelpRelay(): boolean
  _runDurableDispatchAdmission: typeof import('./turnDispatchInbox.js').runDurableDispatchAdmission
  _activeTurnReplaysServed: Gateway['_activeTurnReplaysServed']
  _admittedClientTurns: Gateway['_admittedClientTurns']
  _admittedClientTurnMeta?: Gateway['_admittedClientTurnMeta']
  _authorityConns: Gateway['_authorityConns']
  _bridgeConnections: Gateway['_bridgeConnections']
  _consumeDispatchAuthority: Gateway['_consumeDispatchAuthority']
  _consumeFrameAuthority: Gateway['_consumeFrameAuthority']
  _dispatchAdmittedClientTurn: Gateway['_dispatchAdmittedClientTurn']
  _dispatchAuthority: Gateway['_dispatchAuthority']
  _durableTurnDispatchReady: Gateway['_durableTurnDispatchReady']
  _flushPendingRepoBinds: Gateway['_flushPendingRepoBinds']
  _getAgentsConfig: Gateway['_getAgentsConfig']
  _handleSessionRepoBind: Gateway['_handleSessionRepoBind']
  _handleSessionRepoUnbind: Gateway['_handleSessionRepoUnbind']
  _handlePeerBrowserPresence?: Gateway['_handlePeerBrowserPresence']
  _interruptDelegationsForParent: Gateway['_interruptDelegationsForParent']
  _interruptRemoteSwarmForSession?: Gateway['_interruptRemoteSwarmForSession']
  _handleToolBrokerBridgeFrame?: Gateway['_handleToolBrokerBridgeFrame']
  _detachToolBrokerBridgeSocket?: Gateway['_detachToolBrokerBridgeSocket']
  _cancelToolBrokerSession?: Gateway['_cancelToolBrokerSession']
  _localExecution?: Gateway['_localExecution']
  _modelAuthority: Gateway['_modelAuthority']
  _outboundRing: Gateway['_outboundRing']
  _pendingPermissions: Gateway['_pendingPermissions']
  _pendingRepoBinds: Gateway['_pendingRepoBinds']
  _promptQueueContext: Gateway['_promptQueueContext']
  _promptQueueCoordinator: Gateway['_promptQueueCoordinator']
  _promptQueueExecutionFenceByFrame: Gateway['_promptQueueExecutionFenceByFrame']
  _promptQueueLifecycleByFrame: Gateway['_promptQueueLifecycleByFrame']
  _recentHelloPeers: Gateway['_recentHelloPeers']
  _recordRingEvictions: Gateway['_recordRingEvictions']
  _registerPromptQueueClient: Gateway['_registerPromptQueueClient']
  _rejectAuthority: Gateway['_rejectAuthority']
  _sendPromptQueueGrantCancellation: Gateway['_sendPromptQueueGrantCancellation']
  _sendStampedSessionFrame: Gateway['_sendStampedSessionFrame']
  _sendTurnDispatchReceipt: Gateway['_sendTurnDispatchReceipt']
  _settlePendingPermissionsForStop: Gateway['_settlePendingPermissionsForStop']
  _shuttingDown: Gateway['_shuttingDown']
  autoResumeFromHello: Gateway['autoResumeFromHello']
  checkHttpAuth: Gateway['checkHttpAuth']
  clientsByPeer: Gateway['clientsByPeer']
  deps: Gateway['deps']
  getUserId: Gateway['getUserId']
  getWsUserId: Gateway['getWsUserId']
  handlePermissionResponse: Gateway['handlePermissionResponse']
  handleStop: Gateway['handleStop']
  lastActiveChannel: Gateway['lastActiveChannel']
  log: Gateway['log']
  router: Gateway['router']
  sessions: Gateway['sessions']
  trustedGoalFrames: Gateway['trustedGoalFrames']
  wsClients: Gateway['wsClients']
}

export function makeWsPeerKey(userId: string, channel: string, peerId: string): string {
  return `${userId}:${channel}:${peerId}`
}

export type HandleStopFrame = {
  type: 'inbound.control.stop'
  channel: string
  peer: { id: string; kind: 'dm' | 'group' }
  agentId?: string
  sessionKey?: string
  clientMessageId?: string
  controlId?: string
}

async function interruptRemoteSwarmForSession(
  host: WsConnectionHost,
  sessionKey: string,
  reason: string,
): Promise<boolean> {
  if (!host._interruptRemoteSwarmForSession) return false
  try {
    return await host._interruptRemoteSwarmForSession(sessionKey, reason)
  } catch {
    /* best-effort remote swarm stop */
    return false
  }
}

function cancelBrokerIfInterrupted(host: WsConnectionHost, sessionKey: string, hit: boolean): void {
  if (hit) host._cancelToolBrokerSession?.(sessionKey, 'user_stop')
}

function settlePermissionsIfInterrupted(
  host: WsConnectionHost,
  sessionKey: string,
  hit: boolean,
): void {
  if (hit) host._settlePendingPermissionsForStop(sessionKey)
}

async function handleUnmatchedClientMessageIdStop(
  host: WsConnectionHost,
  frame: HandleStopFrame,
  clientMessageId: string,
  safePeerId: string,
  suffix: string,
): Promise<boolean> {
  const admittedKey = preStartStopKey(frame.peer.id, clientMessageId)
  if (host._admittedClientTurns?.has(admittedKey)) {
    return handlePreStartStop(host, frame, clientMessageId, admittedKey, safePeerId, suffix, {
      preStartStopKey,
      isHiddenSystemAgentId,
      interruptRemoteSwarm: interruptRemoteSwarmForSession,
    })
  }
  host.sessions.fencePreStartStop(
    frame.peer.id,
    clientMessageId,
    PRE_ADMISSION_STOP_TTL_MS,
    stopControlSendAttempt(frame.controlId, clientMessageId),
  )
  host.log.info('interrupt', {
    sessionKey: `*${suffix}`,
    clientMessageId,
    ok: false,
  })
  return false
}

async function interruptFallbackPeerSessions(
  host: WsConnectionHost,
  suffix: string,
): Promise<boolean> {
  let ok = false
  for (const live of host.sessions.list()) {
    if (!live.sessionKey.endsWith(suffix)) continue
    const fallbackSelf = host.sessions.interrupt(live.sessionKey, 'user')
    cancelBrokerIfInterrupted(host, live.sessionKey, fallbackSelf)
    settlePermissionsIfInterrupted(host, live.sessionKey, fallbackSelf)
    const fallbackDelegates = host._interruptDelegationsForParent(live.sessionKey)
    const fallbackSwarm = await interruptRemoteSwarmForSession(host, live.sessionKey, 'user_stop')
    ok = fallbackSelf || fallbackDelegates || fallbackSwarm || ok
  }
  return ok
}

export async function handleStop(
  this: WsConnectionHost,
  frame: HandleStopFrame,
): Promise<boolean> {
  let sessionKey = frame.sessionKey
  const explicitStopAgentId = sessionKey?.split(':')[1] ?? frame.agentId
  if (explicitStopAgentId && isHiddenSystemAgentId(explicitStopAgentId)) {
    this.log.warn('interrupt hidden system agent rejected', { agentId: explicitStopAgentId })
    return false
  }
  const safePeerId = frame.peer.id.replace(/[^a-zA-Z0-9_-]/g, '_')
  const suffix = `:${frame.channel}:${frame.peer.kind}:${safePeerId}`
  const clientMessageId = isClientMessageId(frame.clientMessageId)
    ? frame.clientMessageId
    : undefined

  // Exact browser identity is authoritative across assistant switches. Scan
  // the peer's live agent sessions and interrupt only the matching owner,
  // then cascade through the captain's delegate/reviewer/remote-swarm tree.
  if (clientMessageId) {
    // A delayed control for a previous send must not interrupt or pre-fence a
    // resend of the same message. Opaque/legacy IDs retain exact-message Stop.
    const admitted = this._admittedClientTurnMeta?.get(preStartStopKey(frame.peer.id, clientMessageId))
    const attempt = stopControlSendAttempt(frame.controlId, clientMessageId)
    if (attempt !== undefined && admitted?.sendAttempt !== undefined && attempt !== admitted.sendAttempt) return false
    for (const live of this.sessions.list()) {
      if (!live.sessionKey.endsWith(suffix)) continue
      const selfInterrupted = this.sessions.interruptClientTurn(live.sessionKey, clientMessageId)
      if (!selfInterrupted) continue
      cancelBrokerIfInterrupted(this, live.sessionKey, true)
      this._settlePendingPermissionsForStop(live.sessionKey, clientMessageId)
      const delegateInterrupted = this._interruptDelegationsForParent(live.sessionKey)
      const swarmInterrupted = await interruptRemoteSwarmForSession(
        this,
        live.sessionKey,
        'user_stop',
      )
      const ok = selfInterrupted || delegateInterrupted || swarmInterrupted
      this.log.info('interrupt', { sessionKey: live.sessionKey, clientMessageId, ok })
      return ok
    }
    return handleUnmatchedClientMessageIdStop(this, frame, clientMessageId, safePeerId, suffix)
  }
  if (!sessionKey) {
    if (frame.agentId) {
      sessionKey = `agent:${frame.agentId}:${frame.channel}:${frame.peer.kind}:${safePeerId}`
    } else {
      let interrupted = false
      for (const live of this.sessions.list()) {
        if (!live.sessionKey.endsWith(suffix)) continue
        const selfInterrupted = this.sessions.interrupt(live.sessionKey, 'user')
        cancelBrokerIfInterrupted(this, live.sessionKey, selfInterrupted)
        settlePermissionsIfInterrupted(this, live.sessionKey, selfInterrupted)
        const delegateInterrupted = this._interruptDelegationsForParent(live.sessionKey)
        const swarmInterrupted = await interruptRemoteSwarmForSession(
          this,
          live.sessionKey,
          'user_stop',
        )
        interrupted = selfInterrupted || delegateInterrupted || swarmInterrupted || interrupted
      }
      if (interrupted) {
        this.log.info('interrupt', { sessionKey: `*${suffix}`, ok: true })
        return true
      }
      const routed = this.router.route({
        type: 'inbound.message',
        idempotencyKey: '',
        channel: frame.channel,
        peer: frame.peer,
        content: { text: '' },
        ts: Date.now(),
      })
      sessionKey = routed.sessionKey
    }
  }
  const selfInterrupted = this.sessions.interrupt(sessionKey, 'user')
  cancelBrokerIfInterrupted(this, sessionKey, selfInterrupted)
  settlePermissionsIfInterrupted(this, sessionKey, selfInterrupted)
  const delegateInterrupted = this._interruptDelegationsForParent(sessionKey)
  const swarmInterrupted = await interruptRemoteSwarmForSession(this, sessionKey, 'user_stop')
  let ok = selfInterrupted || delegateInterrupted || swarmInterrupted
  if (!ok && frame.agentId) {
    ok = (await interruptFallbackPeerSessions(this, suffix)) || ok
  }
  this.log.info('interrupt', { sessionKey, ok })
  return ok
}

export type DeliverOut =
  | OutboundMessage
  | OutboundError
  | OutboundCodexBilling
  | OutboundExternalEngineBilling
  | OutboundTurnStatus
  | OutboundTurnUsage
  | OutboundCallUsage
  | OutboundSessionCompactResult
  | SysContextRebuilt
  | SessionContextPressure
  | SysContextCompacted

/**
 * Outbound frame egress — WS broadcast + outboundRing + optional adapter fan-out.
 *
 * 入参 union 反映协议演化:历史上只发 OutboundMessage,后续加了 OutboundError /
 * OutboundCodexBilling / OutboundTurnStatus(后两个是 sideband:不带 .blocks,
 * adapter (Telegram / 微信) 假设的 OutboundMessage 形状)。union 起来后:
 *   - sideband type literal 比较 (`wire.type === 'outbound.turn_status'`) 合法
 *   - caller 不再需要 `as unknown as OutboundMessage` 强转(那是协议演化债,
 *     现在统一清掉,deliver 类型签名直接承认所有合法 deliverable shape)
 *
 * 内部访问的只是 `.type / .channel / .peer / .sessionKey`,这些字段在 union 的
 * 四个成员上都有(交集字段),所以 narrowing 不需要,直接读即可。
 */
export function deliver(
  this: WsConnectionHost,
  out: DeliverOut,
  adapter?: ChannelAdapter,
): void {
  // V3 S12e CG6 — strip ALL private routing fields up-front (`_userId`,
  // `_traceId`, `_connectionTraceId`, `_peerId`) so BOTH adapter and WS
  // branches only ever see the clean wire shape.
  const { wire: strippedWire, userId: stampedUserId } = _stripPrivateRoutingFields(out)
  const wire = withUserError(strippedWire)
  const isCronSideband =
    wire.type === 'outbound.message' && Boolean((wire as { cronJob?: unknown }).cronJob)
  if (wire.type === 'outbound.message' || wire.type === 'outbound.error') {
    const sessionKey =
      typeof (wire as { sessionKey?: unknown }).sessionKey === 'string'
        ? (wire as { sessionKey: string }).sessionKey
        : undefined
    const current = (wire as { clientMessageId?: unknown }).clientMessageId
    const blocks = (wire as { blocks?: Array<{ kind?: unknown }> }).blocks
    const isUnboundDelegateProgressOnly =
      wire.type === 'outbound.message' &&
      !(wire as { isFinal?: boolean }).isFinal &&
      typeof current !== 'string' &&
      Array.isArray(blocks) &&
      blocks.length > 0 &&
      blocks.every(
        (b) =>
          b?.kind === 'delegate_progress' ||
          (b?.kind === 'swarm_snapshot' &&
            (b as { snapshot?: { boardMode?: unknown } })?.snapshot?.boardMode === 'roundtable'),
      )
    const rebound =
      isUnboundDelegateProgressOnly || isCronSideband
        ? undefined
        : rebindOutboundClientMessageId({
            clientMessageId: typeof current === 'string' ? current : undefined,
            sessionKey,
            isFenced: (sk, cmid) => this._outboundRing?.isTurnFenced(sk, cmid) === true,
            openTurnClientMessageId: sessionKey
              ? this._outboundRing?.activeTurnClientMessageId(sessionKey)
              : undefined,
          })
    if (rebound) (wire as { clientMessageId?: string }).clientMessageId = rebound
    else Reflect.deleteProperty(wire, 'clientMessageId')
  }
  // sideband = 无 .blocks 的帧,强发给 adapter(Telegram/微信,假设 OutboundMessage
  // 形状 for (b of out.blocks))会抛。sys.context_rebuilt 同 turn_status:webchat-only
  // UX 提示帧,跳过 adapter 只走 WS(非 webchat channel 找不到 ws client → noop)。
  const isSideband =
    wire.type === 'outbound.turn_status' ||
    wire.type === 'outbound.turn_usage' ||
    wire.type === 'outbound.call_usage' ||
    wire.type === 'outbound.session_compact_result' ||
    wire.type === 'sys.context_rebuilt' ||
    wire.type === 'session.context_pressure' ||
    wire.type === 'sys.context_compacted'
  if (adapter && !isSideband) {
    adapter
      .send(wire as OutboundMessage)
      .catch((err) => this.log.error('adapter send failed', { channel: adapter.name }, err))
    return
  }
  const deliverUserId: string = typeof stampedUserId === 'string' ? stampedUserId : 'default'
  const deliverChannel = wire.channel ?? 'webchat'
  const deliverPeerId =
    wire.peer?.id ??
    (wire as { sessionKey?: string }).sessionKey?.split(':').slice(4).join(':') ??
    ''
  const peerKey = makeWsPeerKey(deliverUserId, deliverChannel, deliverPeerId)
  // ── Phase 0.3: stamp frameSeq + push to ring buffer ──
  const now = Date.now()
  const sessionKey = (wire as { sessionKey?: string }).sessionKey
  let data: string
  if (sessionKey) {
    const frameSeq = this._outboundRing.nextSeq(sessionKey)
    data = JSON.stringify({ ...wire, ts: now, frameSeq })
    const blocks = (
      wire as {
        blocks?: Array<{
          kind?: string
          snapshot?: { postsMode?: string; posts?: unknown[] }
        }>
      }
    ).blocks
    const isProgressFrame =
      wire.type === 'session.context_pressure' ||
      wire.type === 'outbound.turn_status' ||
      wire.type === 'outbound.turn_usage' ||
      wire.type === 'outbound.call_usage' ||
      (wire.type === 'outbound.message' &&
        Array.isArray(blocks) &&
        blocks.length > 0 &&
        !(wire as { isFinal?: boolean }).isFinal &&
        blocks.every(
          (b) =>
            b?.kind === 'delegate_progress' ||
            // Only empty-post activity-only swarm deltas are evictable progress frames;
            // full keyframes and deltas carrying new board posts are durable content frames
            // so ring eviction can never punch silent post gaps (OCV5-819 B7).
            (b?.kind === 'swarm_snapshot' &&
              b.snapshot?.postsMode === 'delta' &&
              Array.isArray(b.snapshot.posts) &&
              b.snapshot.posts.length === 0),
        ))
    const evicted = this._outboundRing.store(
      sessionKey,
      frameSeq,
      now,
      data,
      isProgressFrame ? 'progress' : 'content',
      isCronSideband ? { cronSideband: true } : undefined,
    )
    this._recordRingEvictions(evicted)
  } else {
    data = JSON.stringify({ ...wire, ts: now })
  }
  const set = this.clientsByPeer.get(peerKey)
  if (!set) return
  for (const ws of set) {
    try {
      ws.send(data)
    } catch {
      /* ws may already be closed during fan-out */
    }
  }
}

/** Phase 4 — send outbound.control.session_repo_status to a single ws,容错 closed/error。 */
export function _sendStatusFrame(
  this: WsConnectionHost,
  ws: WebSocket,
  frame: SessionRepoStatusOut,
): void {
  try {
    if (ws.readyState !== ws.OPEN) {
      this.log.warn('repo_status_send_swallowed_ws_closed', {
        sessionId: frame.sessionId,
        selectionVersion: frame.selectionVersion,
        status: frame.status,
        readyState: ws.readyState,
      })
      return
    }
    ws.send(JSON.stringify(frame))
    this.log.info('repo_status_sent', {
      sessionId: frame.sessionId,
      selectionVersion: frame.selectionVersion,
      status: frame.status,
      readyState: ws.readyState,
    })
  } catch (err) {
    this.log.warn('send_repo_status_failed', {
      sessionId: frame.sessionId,
      selectionVersion: frame.selectionVersion,
      status: frame.status,
      err: err instanceof Error ? err.message : String(err),
    })
  }
}

/** Send a session-scoped wire frame to all WS clients at a peerKey, stamping
 *  it with `frameSeq` + `ts` and storing it in `_outboundRing` so a later
 *  `autoResumeFromHello` reconnect can replay it. WS-only equivalent of
 *  `deliver()` for non-message frames (permission_request / permission_settled).
 *  Adapter dispatch is not applicable — these frames are interactive-only.
 *
 *  When `sessionKey` is empty (legacy fallback path with no server-side
 *  pending entry to look up), we skip ring storage and only broadcast — the
 *  same `else` branch deliver() uses for frames without a sessionKey. */
export function _sendStampedSessionFrame(
  this: WsConnectionHost,
  sessionKey: string,
  peerKey: string,
  wireFrame: Record<string, unknown>,
): void {
  const { wire } = _stripPrivateRoutingFields(wireFrame)
  const now = Date.now()
  let data: string
  if (sessionKey) {
    const frameSeq = this._outboundRing.nextSeq(sessionKey)
    data = JSON.stringify({ ...wire, ts: now, frameSeq })
    const evicted = this._outboundRing.store(sessionKey, frameSeq, now, data)
    this._recordRingEvictions(evicted)
  } else {
    data = JSON.stringify({ ...wire, ts: now })
  }
  const set = this.clientsByPeer.get(peerKey)
  if (!set) return
  for (const ws of set) {
    try {
      ws.send(data)
    } catch {
      /* ws may already be closed during fan-out */
    }
  }
}

/**
 * 消费一条 bridge inbound.message 上的模型执行权威(方案 §2)。
 *
 * @returns true = 放行(descriptor 已挂载 / 本地路径无需 authority);
 *          false = **拒帧**(已回 error 帧,调用方必须 return,不得 dispatch)
 */
export function _consumeFrameAuthority(
  this: WsConnectionHost,
  ws: WebSocket,
  frame: Record<string, unknown>,
  isFromBridge: boolean,
): boolean {
  if (!isFromBridge) return true

  const hasEnvelope =
    frame[MODEL_AUTHORITY_FIELD] !== undefined && frame[MODEL_AUTHORITY_FIELD] !== null
  const conn = this._authorityConns.get(ws)

  if (!hasEnvelope) {
    if (this._modelAuthority.required) {
      this._rejectAuthority(ws, 'missing', 'inbound frame carries no model authority', frame)
      return false
    }
    return true
  }

  try {
    if (!conn) {
      throw new AuthorityRejected('not_configured', 'no authority context for this connection')
    }
    const descriptor = this._modelAuthority.consume(frame, conn)
    attachTurnAuthority(frame, descriptor)
    return true
  } catch (err) {
    const rejection =
      err instanceof AuthorityRejected
        ? err
        : new AuthorityRejected('bad_shape', (err as Error)?.message ?? String(err))
    this._rejectAuthority(ws, rejection.code, rejection.message, frame)
    return false
  }
}
