/**
 * WebSocket handshake, authentication, keepalive, bridge attestation, and
 * strictly-typed inbound frame guards & message handlers.
 *
 * Extracted from `wsConnection.ts` to use `@openclaude/protocol` discriminated
 * unions and explicit runtime guards.
 */
import { containerInstanceId, gatewayBridgeIp } from './gatewayRuntimeSettings.js'
import type { IncomingMessage } from 'node:http'
import {
  CODEX_CONTEXT_TIER_CAPABILITY,
  CODEX_PERSISTENT_CAPABILITY,
  REMOTE_CODEX_OPTIONS_CAPABILITY,
  CODEX_SPEED_TIERS_CAPABILITY,
  type InboundControlStop,
  type InboundGoalSync,
  type InboundMessage,
  type InboundPermissionResponse,
  type Peer,
  type PromptQueueMutationFrame,
  SYSTEM_HELP_CAPABILITY,
  SYSTEM_HELP_CAPABILITY_V2,
  isClientMessageId,
  isHiddenSystemAgentId,
} from '@openclaude/protocol'
import { WebSocket } from 'ws'
import type { HandlePermissionResponseFrame } from './askUserPermissions.js'
import { checkLocalBridge } from './localBridgeAuth.js'
import { wsConnectionsTotal } from './metrics.js'
import { buildContainerAttestFrame } from './contracts/routeModelAuthority.js'
import type { PromptQueueDispatchControl } from './promptQueueCoordinator.js'
import type { PromptQueueExecutionFence } from './session/types.js'
import type { SessionRepoBindFrame } from './sessionRepoWorkspace.js'
import {
  PROMPT_QUEUE_DISPATCH_RESULT_TYPE,
  PROMPT_QUEUE_GRANT_FIELD,
  captureSystemHelpFrame,
  attachDispatchReceiptSender,
  durableTurnDispatchCapabilities,
  getDispatchContext,
  readUploadUserFailureCode,
  selectBridgeReceiptSocket,
} from './contracts/routeDispatchFrames.js'
import { _parseConnectionTraceIdFromUpgrade } from './contracts/routeWireFrames.js'
import type { AutoResumeFromHelloPeers } from './wsAutoResume.js'
import { type WsConnectionHost, _sendStatusFrame, makeWsPeerKey } from './wsFrameDelivery.js'

const CONTROL_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/

export interface GatewayWebSocket extends WebSocket {
  _userId?: string
  _connectionTraceId?: string
  _isAlive?: boolean
}

export interface WsConnectionInitResult {
  isFromBridge: boolean
  connectionTraceId: string
}

export interface WsPingFrame {
  type: 'ping'
  id?: unknown
}

export interface WsBridgeBrowserPresenceFrame {
  type: 'inbound.bridge_browser_presence'
  peerId?: unknown
  browserConnected?: unknown
}

export interface WsInboundHelloFrame {
  type: 'inbound.hello'
  peers?: AutoResumeFromHelloPeers
  recoveryOnly?: boolean
}

export interface WsPromptQueueDispatchResultFrame {
  type: typeof PROMPT_QUEUE_DISPATCH_RESULT_TYPE
  owner?: {
    clientSessionId?: unknown
    agentId?: unknown
  }
}

export interface WsInboundControlGoalFrame {
  type: 'inbound.control.goal'
  action?: unknown
  peer?: unknown
  channel?: unknown
  agentId?: unknown
  objective?: unknown
}

export interface WsInboundControlResetFrame {
  type: 'inbound.control.reset'
  agentId?: string
  channel: string
  peer: Peer
}

export interface WsCancelModelSwitchFrame {
  type: 'control.session.cancel_model_switch'
  sessionKey?: unknown
  requestId?: unknown
}

export interface WsPrepareModelSwitchFrame {
  type: 'control.session.prepare_model_switch'
  sessionKey?: unknown
  requestId?: unknown
  sourceModel?: unknown
  targetModel?: unknown
}

export type WsInboundMessageWithRuntimeMeta = InboundMessage & {
  _userId?: string
  _goalState?: unknown
  [PROMPT_QUEUE_GRANT_FIELD]?: unknown
  __oc_prompt_queue_preflight_rejection?: {
    disposition?: unknown
    reasonCode?: unknown
  }
}

export type WsInboundPermissionResponseFrame = HandlePermissionResponseFrame & {
  _userId?: string
  controlId?: unknown
}

const PROMPT_QUEUE_MUTATION_TYPES = new Set<PromptQueueMutationFrame['type']>([
  'inbound.prompt_queue.enqueue',
  'inbound.prompt_queue.edit',
  'inbound.prompt_queue.delete',
  'inbound.prompt_queue.reorder',
  'inbound.prompt_queue.interject',
])

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function isControlId(value: unknown): value is string {
  return typeof value === 'string' && CONTROL_ID_RE.test(value)
}

function isPeerLike(value: unknown): value is Peer {
  return (
    isRecord(value) &&
    typeof value.id === 'string' &&
    (value.kind === 'dm' || value.kind === 'group')
  )
}

export function isWsPingFrame(frame: Record<string, unknown>): frame is Record<string, unknown> & WsPingFrame {
  return frame.type === 'ping'
}

export function isWsBridgeBrowserPresenceFrame(
  frame: Record<string, unknown>,
): frame is Record<string, unknown> & WsBridgeBrowserPresenceFrame {
  return frame.type === 'inbound.bridge_browser_presence'
}

export function isWsInboundHelloFrame(
  frame: Record<string, unknown>,
): frame is Record<string, unknown> & WsInboundHelloFrame {
  return frame.type === 'inbound.hello'
}

export function isPromptQueueDispatchResultFrame(
  frame: Record<string, unknown>,
): frame is Record<string, unknown> & WsPromptQueueDispatchResultFrame {
  return frame.type === PROMPT_QUEUE_DISPATCH_RESULT_TYPE
}

export function isPromptQueueMutationWireFrame(
  frame: Record<string, unknown>,
): frame is Record<string, unknown> & PromptQueueMutationFrame {
  return (
    typeof frame.type === 'string' &&
    PROMPT_QUEUE_MUTATION_TYPES.has(frame.type as PromptQueueMutationFrame['type'])
  )
}

export function isInboundMessageWireFrame(
  frame: Record<string, unknown>,
): frame is Record<string, unknown> & WsInboundMessageWithRuntimeMeta {
  return frame.type === 'inbound.message'
}

export function isInboundGoalSyncWireFrame(
  frame: Record<string, unknown>,
): frame is Record<string, unknown> & InboundGoalSync {
  return frame.type === 'inbound.goal_sync'
}

export function isInboundControlGoalFrame(
  frame: Record<string, unknown>,
): frame is Record<string, unknown> & WsInboundControlGoalFrame {
  return frame.type === 'inbound.control.goal'
}

export function isInboundControlStopWireFrame(
  frame: Record<string, unknown>,
): frame is Record<string, unknown> & InboundControlStop {
  return frame.type === 'inbound.control.stop'
}

export function isInboundPermissionResponseWireFrame(
  frame: Record<string, unknown>,
): frame is Record<string, unknown> & InboundPermissionResponse & WsInboundPermissionResponseFrame {
  return frame.type === 'inbound.permission_response'
}

export function isInboundControlResetFrame(
  frame: Record<string, unknown>,
): frame is Record<string, unknown> & WsInboundControlResetFrame {
  return (
    frame.type === 'inbound.control.reset' &&
    typeof frame.channel === 'string' &&
    isPeerLike(frame.peer)
  )
}

export function isCancelModelSwitchFrame(
  frame: Record<string, unknown>,
): frame is Record<string, unknown> & WsCancelModelSwitchFrame {
  return frame.type === 'control.session.cancel_model_switch'
}

export function isPrepareModelSwitchFrame(
  frame: Record<string, unknown>,
): frame is Record<string, unknown> & WsPrepareModelSwitchFrame {
  return frame.type === 'control.session.prepare_model_switch'
}

export function isControlSessionCompactFrame(
  frame: Record<string, unknown>,
): frame is Record<string, unknown> & { type: 'control.session.compact' } {
  return frame.type === 'control.session.compact'
}

/**
 * Perform WebSocket handshake validation, bridge/local/HTTP authentication,
 * keepalive setup, client registration, bridge model-authority attestation,
 * and close-cleanup binding. Returns `null` if the socket was rejected/closed.
 */
export function initializeWsConnection(
  host: WsConnectionHost,
  ws: WebSocket,
  req: IncomingMessage,
): WsConnectionInitResult | null {
  const gws: GatewayWebSocket = ws

  // OCV5-825 B1: Always attach an error listener on the socket before any close/send
  // or receiver frame arrives. Otherwise ws Receiver `RangeError: Max payload size exceeded`
  // (ERR_WS_MSG_TOO_BIG) emits an unhandled 'error' event that triggers uncaughtException
  // and kills the entire gateway process instead of closing only the offending connection.
  ws.on('error', (err: Error & { code?: string }) => {
    const traceId = gws._connectionTraceId
    host.log.warn('ws.socket_error', {
      ...(traceId ? { connectionTraceId: traceId } : {}),
      code: err?.code,
      message: err?.message ?? String(err),
    })
  })

  if (host._shuttingDown) {
    try {
      ws.close(1001, 'shutting down')
    } catch {
      /* socket may already be closing */
    }
    return null
  }

  // Commercial container trusts docker bridge IP only when OPENCLAUDE_TRUST_BRIDGE_IP is set.
  // Desktop local mode authenticates the loopback mux via OPENCLAUDE_LOCAL_BRIDGE_TOKEN +
  // X-OpenClaude-Local-Bridge (timing-safe, loopback-only) and participates in bridge
  // attestation, model authority, and durable turn dispatch identically to docker bridges.
  const remoteIp = req.socket.remoteAddress || ''
  const TRUST_BRIDGE_IP = gatewayBridgeIp()
  const isDockerBridge =
    !!TRUST_BRIDGE_IP && (remoteIp === TRUST_BRIDGE_IP || remoteIp === `::ffff:${TRUST_BRIDGE_IP}`)
  const isLocalBridge = !isDockerBridge && checkLocalBridge(req)
  const isFromBridge = isDockerBridge || isLocalBridge
  if (!isFromBridge && !host.checkHttpAuth(req)) {
    ws.close(1008, 'unauthorized')
    return null
  }
  if (isFromBridge) host._bridgeConnections.add(ws)
  gws._userId = host.getUserId(req)
  const connectionTraceId = _parseConnectionTraceIdFromUpgrade(req.headers, host.log)
  gws._connectionTraceId = connectionTraceId
  wsConnectionsTotal.inc()
  host.log.info('ws.connect', { connectionTraceId })
  ws.once('close', () => host.log.debug('ws.disconnect', { connectionTraceId }))

  // Keepalive pong tracking
  gws._isAlive = true
  ws.on('pong', () => {
    gws._isAlive = true
  })

  host.wsClients.add(ws)
  ws.once('close', () => {
    host.wsClients.delete(ws)
    host._detachToolBrokerBridgeSocket?.(ws)
  })

  // Model authority attestation (bridge connections only).
  if (isFromBridge) {
    const authorityConn = host._modelAuthority.newConnection()
    host._authorityConns.set(ws, authorityConn)
    ws.once('close', () => host._modelAuthority.closeConnection(authorityConn))
    try {
      const attestFrame = buildContainerAttestFrame(
        host._modelAuthority,
        authorityConn,
        containerInstanceId(),
      )
      attestFrame.capabilities = [
        ...attestFrame.capabilities,
        CODEX_SPEED_TIERS_CAPABILITY,
        CODEX_CONTEXT_TIER_CAPABILITY,
        CODEX_PERSISTENT_CAPABILITY,
        REMOTE_CODEX_OPTIONS_CAPABILITY,
        ...durableTurnDispatchCapabilities(
          host._dispatchAuthority.enabled,
          host._durableTurnDispatchReady,
        ),
      ]
      if (
        host._dispatchAuthority.enabled &&
        host._durableTurnDispatchReady &&
        host._hasSystemHelpRelay()
      ) {
        attestFrame.capabilities.push(SYSTEM_HELP_CAPABILITY, SYSTEM_HELP_CAPABILITY_V2)
      }
      ws.send(JSON.stringify(attestFrame))
    } catch (err) {
      host.log.warn('model_authority.attest_send_failed', {
        err: err instanceof Error ? err.message : String(err),
      })
    }
  }

  ws.once('close', () => {
    for (const [key, entry] of host._pendingRepoBinds) {
      if (entry.ws === ws) {
        clearTimeout(entry.timer)
        host._pendingRepoBinds.delete(key)
      }
    }
  })

  return { isFromBridge, connectionTraceId }
}

export async function handleWsHelloFrame(
  host: WsConnectionHost,
  ws: WebSocket,
  hello: WsInboundHelloFrame,
  isFromBridge: boolean,
): Promise<void> {
  const rawPeers: AutoResumeFromHelloPeers = Array.isArray(hello.peers) ? hello.peers : []
  const peers: AutoResumeFromHelloPeers = rawPeers.map((p) => {
    if (!p) return p
    const rec = Boolean(isFromBridge && (hello.recoveryOnly === true || p.recoveryOnly === true))
    return rec ? { ...p, recoveryOnly: true } : { ...p, recoveryOnly: false }
  })
  // Phase 4 — 按 peerId 合并记录最近 hello 时间戳，bind 帧用 5s grace window 校验，
  // 绝不因共享 ContainerLink 拆发独立 peer hello 而覆盖其他 peer 的宽限窗 (OCV5-819 B6)。
  const peerIdSet = new Set<string>()
  const nowHello = Date.now()
  let recentMap = host._recentHelloPeers.get(ws)
  if (!recentMap) {
    recentMap = new Map<string, number>()
    host._recentHelloPeers.set(ws, recentMap)
  }
  for (const [oldPeer, ts] of recentMap) {
    if (nowHello - ts > 60_000) recentMap.delete(oldPeer)
  }
  for (const p of peers) {
    if (typeof p?.peerId === 'string') {
      peerIdSet.add(p.peerId)
      recentMap.set(p.peerId, nowHello)
    }
  }
  if (host._promptQueueCoordinator && isFromBridge) {
    try {
      await host.autoResumeFromHello(peers, ws)
    } catch (err) {
      host.log.error('auto-resume failed', undefined, err as Error)
    }
    if (typeof ws.readyState === 'number' && ws.readyState !== WebSocket.OPEN) return
    const helloUserId = host.getWsUserId(ws)
    for (const peer of peers) {
      if (typeof ws.readyState === 'number' && ws.readyState !== WebSocket.OPEN) return
      const queueAgentId =
        typeof peer?.agentId === 'string' && peer.agentId ? peer.agentId : 'main'
      if (
        typeof peer?.peerId !== 'string' ||
        !peer.peerId ||
        isHiddenSystemAgentId(queueAgentId)
      ) {
        continue
      }
      const context = host._promptQueueContext(helloUserId, peer.peerId, queueAgentId)
      host._registerPromptQueueClient(ws, context, peer.recoveryOnly !== true)
      try {
        await host._promptQueueCoordinator.hello(context, ws)
      } catch (err) {
        host.log.error(
          'prompt queue hello failed',
          { sessionKey: context.owner.sessionKey },
          err as Error,
        )
      }
    }
    if (typeof ws.readyState === 'number' && ws.readyState !== WebSocket.OPEN) return
  } else {
    host.autoResumeFromHello(peers, ws).catch((err) =>
      host.log.error('auto-resume failed', undefined, err),
    )
  }
  host._flushPendingRepoBinds(ws, peerIdSet)
}

export async function handleWsPromptQueueDispatchResultFrame(
  host: WsConnectionHost,
  ws: WebSocket,
  frame: WsPromptQueueDispatchResultFrame,
  isFromBridge: boolean,
): Promise<void> {
  if (!host._promptQueueCoordinator || !isFromBridge) return
  const owner = frame.owner
  if (
    !owner ||
    typeof owner !== 'object' ||
    typeof owner.clientSessionId !== 'string' ||
    !owner.clientSessionId ||
    typeof owner.agentId !== 'string' ||
    !owner.agentId ||
    isHiddenSystemAgentId(owner.agentId)
  ) {
    return
  }
  const context = host._promptQueueContext(
    host.getWsUserId(ws),
    owner.clientSessionId,
    owner.agentId,
  )
  const accepted = await host._promptQueueCoordinator.rejectGrant(context, frame)
  if (!accepted) {
    host.log.warn('prompt queue late or mismatched rejection dropped', {
      sessionKey: context.owner.sessionKey,
    })
  }
}

export async function handleWsPromptQueueMutationFrame(
  host: WsConnectionHost,
  ws: WebSocket,
  frame: Record<string, unknown>,
  isFromBridge: boolean,
): Promise<void> {
  if (!host._promptQueueCoordinator || !isFromBridge) return
  if (!isPromptQueueMutationWireFrame(frame)) return
  const peer = frame.peer
  const agentId = frame.agentId
  if (
    !isRecord(peer) ||
    typeof peer.id !== 'string' ||
    !peer.id ||
    peer.kind !== 'dm' ||
    typeof agentId !== 'string' ||
    !agentId ||
    isHiddenSystemAgentId(agentId)
  ) {
    return
  }
  const context = host._promptQueueContext(host.getWsUserId(ws), peer.id, agentId)
  host._registerPromptQueueClient(ws, context)
  await host._promptQueueCoordinator.mutate(context, frame, ws)
}

export async function handleWsRepoBindFrame(
  host: WsConnectionHost,
  ws: WebSocket,
  raw: Record<string, unknown>,
): Promise<void> {
  host.log.info('repo_bind_received', {
    sessionId: raw.sessionId,
    selectionVersion: raw.selectionVersion,
    userId: host.getWsUserId(ws),
  })
  const isSafePositiveInt =
    typeof raw.selectionVersion === 'number' &&
    Number.isSafeInteger(raw.selectionVersion) &&
    raw.selectionVersion > 0
  if (typeof raw.sessionId !== 'string') {
    _sendStatusFrame.call(host, ws, {
      type: 'outbound.control.session_repo_status',
      sessionId: String(raw.sessionId ?? ''),
      selectionVersion: isSafePositiveInt ? (raw.selectionVersion as number) : 0,
      status: 'failed',
      errorCode: 'INVALID_BIND_FRAME',
      errorMessage: 'bind frame schema invalid',
    })
    return
  }
  const peerRaw = isRecord(raw.peer) ? raw.peer : undefined
  const bindFrame: SessionRepoBindFrame = {
    type: 'inbound.control.session_repo_bind',
    sessionId: raw.sessionId,
    selectionVersion: typeof raw.selectionVersion === 'number' ? raw.selectionVersion : 0,
    peer: { id: typeof peerRaw?.id === 'string' ? peerRaw.id : '', kind: 'dm' },
    agentId: typeof raw.agentId === 'string' ? raw.agentId : '',
    channel: typeof raw.channel === 'string' ? raw.channel : '',
    owner: typeof raw.owner === 'string' ? raw.owner : '',
    repo: typeof raw.repo === 'string' ? raw.repo : '',
    branch: typeof raw.branch === 'string' ? raw.branch : '',
    defaultBranch: typeof raw.defaultBranch === 'string' ? raw.defaultBranch : null,
    headSha: typeof raw.headSha === 'string' ? raw.headSha : null,
    accessToken: typeof raw.accessToken === 'string' ? raw.accessToken : '',
    scopes: typeof raw.scopes === 'string' ? raw.scopes : '',
  }
  await host._handleSessionRepoBind(ws, bindFrame)
}

export async function handleWsRepoUnbindFrame(
  host: WsConnectionHost,
  ws: WebSocket,
  raw: Record<string, unknown>,
): Promise<void> {
  if (typeof raw.sessionId !== 'string') return
  await host._handleSessionRepoUnbind(ws, {
    sessionId: raw.sessionId,
    selectionVersion: typeof raw.selectionVersion === 'number' ? raw.selectionVersion : undefined,
  })
}

export async function handleWsInboundMessageFrame(
  host: WsConnectionHost,
  ws: WebSocket,
  frame: Record<string, unknown> & WsInboundMessageWithRuntimeMeta,
  isFromBridge: boolean,
  systemHelpBootstrap: string | undefined,
): Promise<void> {
  const queueGrant = frame[PROMPT_QUEUE_GRANT_FIELD]
  // 顺序铁律:先消费(需要读 wire 字段),再 strip。
  if (!host._consumeFrameAuthority(ws, frame, isFromBridge)) {
    if (queueGrant !== undefined && host._promptQueueCoordinator && isFromBridge) {
      const queueAgentId =
        typeof frame.agentId === 'string' && frame.agentId ? frame.agentId : 'main'
      const context = host._promptQueueContext(host.getWsUserId(ws), frame.peer.id, queueAgentId)
      host._sendPromptQueueGrantCancellation(ws, context, queueGrant, 'AUTHORITY_REJECTED')
    }
    return
  }
  if (!host._consumeDispatchAuthority(ws, frame, isFromBridge)) return
  captureSystemHelpFrame(frame, systemHelpBootstrap, isFromBridge)
  if (isFromBridge) (host.trustedGoalFrames ??= new WeakSet()).add(frame)
  else Reflect.deleteProperty(frame, '_goalState')

  Reflect.deleteProperty(frame, PROMPT_QUEUE_GRANT_FIELD)
  if (queueGrant !== undefined) {
    if (!host._promptQueueCoordinator || !isFromBridge) return
    const queueAgentId =
      typeof frame.agentId === 'string' && frame.agentId ? frame.agentId : 'main'
    const context = host._promptQueueContext(host.getWsUserId(ws), frame.peer.id, queueAgentId)
    const lifecycle = host._promptQueueCoordinator.acceptGrant(
      context,
      queueGrant,
      (control: PromptQueueDispatchControl) => {
        if (!host._bridgeConnections.has(ws) || ws.readyState !== WebSocket.OPEN) return false
        try {
          ws.send(JSON.stringify(control))
          return true
        } catch {
          /* bridge socket closed while sending prompt queue control */
          return false
        }
      },
    )
    if (!lifecycle) {
      host._sendPromptQueueGrantCancellation(ws, context, queueGrant, 'GRANT_NOT_ACCEPTED')
      host.log.warn('prompt queue late or mismatched grant dropped', {
        sessionKey: context.owner.sessionKey,
      })
      return
    }
    let executionFence: PromptQueueExecutionFence
    try {
      executionFence = host.sessions.beginPromptQueueExecutionFence(context.owner.sessionKey)
    } catch (err) {
      await lifecycle.onPreflightRejected('retryable', 'EXECUTION_OWNER_BUSY')
      host.log.info('prompt queue grant deferred by live runtime owner', {
        sessionKey: context.owner.sessionKey,
        error: err instanceof Error ? err.message : String(err),
      })
      return
    }
    host._promptQueueLifecycleByFrame.set(frame, lifecycle)
    host._promptQueueExecutionFenceByFrame.set(frame, executionFence)
  }

  // Private routing field (leading _), stripped before wire egress.
  frame._userId = host.getWsUserId(ws)
  const peerKey = makeWsPeerKey(host.getWsUserId(ws), frame.channel, frame.peer.id)
  let set = host.clientsByPeer.get(peerKey)
  if (!set) host.clientsByPeer.set(peerKey, (set = new Set()))
  if (!set.has(ws)) {
    set.add(ws)
    ws.once('close', () => {
      set?.delete(ws)
      if (set?.size === 0) host.clientsByPeer.delete(peerKey)
      host._handlePeerBrowserPresence?.(ws, peerKey, false)
    })
  }
  host._handlePeerBrowserPresence?.(ws, peerKey, true)

  const dctx = getDispatchContext(frame)
  if (dctx) {
    const wsUserId = host.getWsUserId(ws)
    attachDispatchReceiptSender(dctx, (row) => {
      const targetWs = selectBridgeReceiptSocket(
        ws,
        host.clientsByPeer.get(peerKey),
        (candidate) => host._bridgeConnections.has(candidate),
        wsUserId,
        (candidate) => host.getWsUserId(candidate),
        WebSocket.OPEN,
      )
      if (targetWs) host._sendTurnDispatchReceipt(targetWs, dctx, row)
    })
    await host._runDurableDispatchAdmission({
      ctx: dctx,
      sendReceipt: (row) => host._sendTurnDispatchReceipt(ws, dctx, row),
      dispatch: () => host._dispatchAdmittedClientTurn(frame),
      userFailureCode: () => readUploadUserFailureCode(frame),
      onAdmitError: (err) => {
        host.log.error('turn dispatch admit failed', { dispatchId: dctx.dispatchId }, err as Error)
      },
      onOrphanRejectError: (err) => {
        host.log.warn('turn dispatch orphan reject failed', { dispatchId: dctx.dispatchId }, err)
      },
    })
    return
  }

  try {
    await host._dispatchAdmittedClientTurn(frame)
  } finally {
    const unusedQueueLifecycle = host._promptQueueLifecycleByFrame.get(frame)
    const unusedQueueFence = host._promptQueueExecutionFenceByFrame.get(frame)
    if (unusedQueueLifecycle) {
      host._promptQueueLifecycleByFrame.delete(frame)
      host._promptQueueExecutionFenceByFrame.delete(frame)
      const rejection = frame.__oc_prompt_queue_preflight_rejection
      const disposition =
        rejection?.disposition === 'user_action_required' ? 'user_action_required' : 'retryable'
      const reasonCode =
        typeof rejection?.reasonCode === 'string' ? rejection.reasonCode : 'PREPROCESS_REJECTED'
      try {
        await unusedQueueLifecycle.onPreflightRejected(disposition, reasonCode)
      } finally {
        unusedQueueFence?.release()
      }
    }
  }
}

export async function handleWsGoalControlFrame(
  host: WsConnectionHost,
  ws: WebSocket,
  goalFrame: WsInboundControlGoalFrame,
): Promise<void> {
  const goalAction = goalFrame.action
  if (
    goalAction !== 'set' &&
    goalAction !== 'pause' &&
    goalAction !== 'resume' &&
    goalAction !== 'clear'
  ) {
    return
  }
  const goalPeer = isRecord(goalFrame.peer) ? goalFrame.peer : null
  if (!goalPeer || typeof goalPeer.id !== 'string' || typeof goalFrame.channel !== 'string') {
    return
  }
  const goalAgentId =
    typeof goalFrame.agentId === 'string' && goalFrame.agentId ? goalFrame.agentId : 'main'
  const goalKind = typeof goalPeer.kind === 'string' && goalPeer.kind ? goalPeer.kind : 'dm'
  const goalSessionKey = `agent:${goalAgentId}:${goalFrame.channel}:${goalKind}:${goalPeer.id.replace(/[^a-zA-Z0-9_-]/g, '_')}`
  const goalSession = host.sessions.getByKey(goalSessionKey)
  if (!goalSession || goalSession.userId !== host.getWsUserId(ws)) return
  const goalObjective =
    typeof goalFrame.objective === 'string' ? goalFrame.objective : undefined
  await host.sessions.applyUserGoalAction(goalSessionKey, goalAction, goalObjective)
}

export async function handleWsPermissionResponseFrame(
  host: WsConnectionHost,
  ws: WebSocket,
  frame: WsInboundPermissionResponseFrame,
): Promise<void> {
  frame._userId = host.getWsUserId(ws)
  await host.handlePermissionResponse(frame)
  const controlId = frame.controlId
  if (isControlId(controlId)) {
    try {
      ws.send(
        JSON.stringify({
          type: 'outbound.control.receipt',
          controlId,
          controlKind: 'permission',
          status: 'terminal',
          peer: frame.peer,
          requestId: frame.requestId,
        }),
      )
    } catch {
      /* socket closed before permission receipt could be sent */
    }
  }
}

export async function handleWsStopControlFrame(
  host: WsConnectionHost,
  ws: WebSocket,
  frame: InboundControlStop,
): Promise<void> {
  const applied = await host.handleStop(frame)
  const controlId = frame.controlId
  if (isControlId(controlId)) {
    try {
      ws.send(
        JSON.stringify({
          type: 'outbound.control.receipt',
          controlId,
          controlKind: 'stop',
          status: applied ? 'applied' : 'terminal',
          peer: frame.peer,
          ...(isClientMessageId(frame.clientMessageId)
            ? { clientMessageId: frame.clientMessageId }
            : {}),
          ...(applied ? {} : { errorCode: 'TURN_NOT_ACTIVE' }),
        }),
      )
    } catch {
      /* socket closed before stop receipt could be sent */
    }
  }
}
