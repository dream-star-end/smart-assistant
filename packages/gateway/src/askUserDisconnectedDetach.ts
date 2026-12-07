import { createHash } from 'node:crypto'
import { sanitizeEngineAskUserQuestions } from './askUserSanitize.js'
import { DETACHED_ASK_USER_TTL_MS, agentIdFromAskUserSessionKey } from './detachedAskUser.js'
import type { GatewayHostPort as Gateway } from './contracts/gatewayHostPort.js'

export const DISCONNECTED_ASK_USER_DETACH_MS = 15_000

export const DISCONNECTED_ASK_USER_OFFLINE_DENY_MESSAGE =
  '用户当前离线，问题选择卡已持久化发送到对话界面（用户上线点选后会自动作为下一条消息发回本会话）。请勿在正文中重复罗列选项，用一两句话简短收尾本轮并保留已完成产物，等待用户下一轮回复后再执行后续操作。'

export const DISCONNECTED_ASK_USER_INVALID_QUESTIONS_DENY_MESSAGE =
  '用户当前离线且问题选项结构无效，无法生成离线选择卡。请直接在回复正文中向用户简短说明待确认的问题并结束本轮，等待用户下一轮回复。'

const DETACHED_ASK_USER_HEX_ID_RE = /^ask-user:[0-9a-f]{32}$/

let detachMsTestOverride: number | null = null

export function __setDisconnectedAskUserDetachMsForTests(ms: number | null): void {
  detachMsTestOverride = ms
}

export interface DisconnectedAskUserSessionLike {
  agentId?: string
  runner: {
    capabilities?: { supportsDisconnectedAskUserDetach?: boolean }
    supportsDisconnectedAskUserDetach?: boolean
    sendPermissionResponse(requestId: string, response: unknown): boolean
  }
}

export interface DisconnectedAskUserHost {
  _disconnectedAskUserDetachMs?: number
  _pendingPermissions?: Gateway['_pendingPermissions']
  _persistDetachedAskUserCard?: (
    ...args: Parameters<Gateway['_persistDetachedAskUserCard']>
  ) => Promise<unknown>
  _patchDetachedAskUserResolved?: Gateway['_patchDetachedAskUserResolved']
  _recordSettlement?: Gateway['_recordSettlement']
  _broadcastPermissionSettled?: Gateway['_broadcastPermissionSettled']
  _sendStampedSessionFrame?: Gateway['_sendStampedSessionFrame']
  _settlePendingPermissionsForStop?: (sessionKey: string, clientMessageId?: string) => number
  clientsByPeer?: ReadonlyMap<string, ReadonlySet<unknown>>
  sessions?: {
    getByKey(sessionKey: string): DisconnectedAskUserSessionLike | undefined
  }
  log?: Pick<Gateway['log'], 'info' | 'warn' | 'error'>
}

interface DisconnectTimerEntry {
  timer: ReturnType<typeof setTimeout>
  sessionKey: string
  peerKey: string
}

interface SocketBrowserPresenceState {
  allDetached: boolean
  detachedPeers: Set<string>
}

const timersByHost = new WeakMap<object, Map<string, DisconnectTimerEntry>>()
const socketPresence = new WeakMap<object, SocketBrowserPresenceState>()

function getHostTimerMap(
  host: object,
  create: boolean,
): Map<string, DisconnectTimerEntry> | undefined {
  let map = timersByHost.get(host)
  if (!map && create) {
    map = new Map()
    timersByHost.set(host, map)
  }
  return map
}

function canDetachDisconnectedAskUser(
  session: DisconnectedAskUserSessionLike | undefined,
): boolean {
  if (!session) return false
  if (typeof session.runner.supportsDisconnectedAskUserDetach === 'boolean') {
    return session.runner.supportsDisconnectedAskUserDetach
  }
  if (session.runner.capabilities) {
    return session.runner.capabilities.supportsDisconnectedAskUserDetach === true
  }
  return true
}

export function markSocketBrowserPresence(
  ws: object,
  peerKey: string | null,
  browserConnected: boolean,
): void {
  let state = socketPresence.get(ws)
  if (browserConnected) {
    if (!state) return
    if (peerKey === null) {
      state.allDetached = false
      state.detachedPeers.clear()
      return
    }
    state.allDetached = false
    state.detachedPeers.delete(peerKey)
    return
  }
  if (!state) {
    state = { allDetached: false, detachedPeers: new Set() }
    socketPresence.set(ws, state)
  }
  if (peerKey === null) {
    state.allDetached = true
  } else {
    state.detachedPeers.add(peerKey)
  }
}

export function isSocketBrowserActive(ws: unknown, peerKey: string): boolean {
  if (!ws || typeof ws !== 'object') return false
  const readyState = (ws as { readyState?: unknown }).readyState
  if (readyState !== undefined && readyState !== 1) return false
  const state = socketPresence.get(ws)
  if (!state) return true
  return !state.allDetached && !state.detachedPeers.has(peerKey)
}

export function deriveDetachedAskUserRequestId(requestId: string): string {
  if (DETACHED_ASK_USER_HEX_ID_RE.test(requestId)) return requestId
  return `ask-user:${createHash('sha256').update(requestId).digest('hex').slice(0, 32)}`
}

export function hasActivePeerClients(
  clientsByPeer: ReadonlyMap<string, ReadonlySet<unknown>> | undefined,
  peerKey: string,
): boolean {
  const set = clientsByPeer?.get(peerKey)
  if (!set || set.size === 0) return false
  for (const ws of set) {
    if (isSocketBrowserActive(ws, peerKey)) return true
  }
  return false
}

export function notifyPeerBrowserPresence(
  host: DisconnectedAskUserHost,
  ws: object,
  peerKey: string | null,
  browserConnected: boolean,
): void {
  markSocketBrowserPresence(ws, peerKey, browserConnected)
  if (browserConnected) {
    if (peerKey !== null) {
      cancelDisconnectedAskUserForPeer(host, peerKey)
      return
    }
    if (!host.clientsByPeer) return
    for (const [pk, set] of host.clientsByPeer) {
      if (set.has(ws)) cancelDisconnectedAskUserForPeer(host, pk)
    }
    return
  }
  if (peerKey !== null) {
    scheduleDisconnectedAskUserForPeer(host, peerKey)
    return
  }
  if (!host.clientsByPeer) return
  for (const [pk, set] of host.clientsByPeer) {
    if (set.has(ws)) scheduleDisconnectedAskUserForPeer(host, pk)
  }
}

function resolveDetachGraceMs(host: DisconnectedAskUserHost): number {
  if (
    typeof host._disconnectedAskUserDetachMs === 'number' &&
    Number.isFinite(host._disconnectedAskUserDetachMs)
  ) {
    return Math.max(0, host._disconnectedAskUserDetachMs)
  }
  if (detachMsTestOverride !== null && Number.isFinite(detachMsTestOverride)) {
    return Math.max(0, detachMsTestOverride)
  }
  return DISCONNECTED_ASK_USER_DETACH_MS
}

export function cancelDisconnectedAskUserDetach(host: object, requestId: string): boolean {
  const map = getHostTimerMap(host, false)
  const entry = map?.get(requestId)
  if (!entry) return false
  clearTimeout(entry.timer)
  map!.delete(requestId)
  return true
}

export function cancelDisconnectedAskUserForPeer(host: object, peerKey: string): void {
  const map = getHostTimerMap(host, false)
  if (!map) return
  for (const [requestId, entry] of map) {
    if (entry.peerKey === peerKey) {
      clearTimeout(entry.timer)
      map.delete(requestId)
    }
  }
}

export function cancelDisconnectedAskUserForSession(host: object, sessionKey: string): void {
  const map = getHostTimerMap(host, false)
  if (!map) return
  for (const [requestId, entry] of map) {
    if (entry.sessionKey === sessionKey) {
      clearTimeout(entry.timer)
      map.delete(requestId)
    }
  }
}

export function scheduleDisconnectedAskUserDetach(
  host: DisconnectedAskUserHost,
  requestId: string,
): boolean {
  if (typeof host._persistDetachedAskUserCard !== 'function') return false
  const pending = host._pendingPermissions?.get(requestId)
  if (!pending || pending.detachedAskUser || pending.toolName !== 'AskUserQuestion') return false
  const session = host.sessions?.getByKey(pending.sessionKey)
  if (!canDetachDisconnectedAskUser(session)) return false
  if (hasActivePeerClients(host.clientsByPeer, pending.peerKey)) return false
  const map = getHostTimerMap(host, true)!
  if (map.has(requestId)) return false
  const timer = setTimeout(() => {
    map.delete(requestId)
    void detachDisconnectedAskUserNow(host, requestId)
  }, resolveDetachGraceMs(host))
  timer.unref?.()
  map.set(requestId, {
    timer,
    sessionKey: pending.sessionKey,
    peerKey: pending.peerKey,
  })
  return true
}

export function scheduleDisconnectedAskUserForPeer(
  host: DisconnectedAskUserHost,
  peerKey: string,
): void {
  if (!host._pendingPermissions || hasActivePeerClients(host.clientsByPeer, peerKey)) return
  for (const [requestId, pending] of host._pendingPermissions) {
    if (pending.peerKey !== peerKey) continue
    if (pending.detachedAskUser || pending.toolName !== 'AskUserQuestion') continue
    scheduleDisconnectedAskUserDetach(host, requestId)
  }
}

type PendingPermissionEntry = NonNullable<
  ReturnType<NonNullable<DisconnectedAskUserHost['_pendingPermissions']>['get']>
>

function settleOriginalRequestOnDisconnect(
  host: DisconnectedAskUserHost,
  requestId: string,
  entry: PendingPermissionEntry,
): void {
  host._recordSettlement?.(requestId, {
    behavior: 'deny',
    channel: entry.channel,
    peer: entry.peer,
    sessionKey: entry.sessionKey,
    userId: entry.userId,
  })
  host._broadcastPermissionSettled?.(entry.peerKey, {
    sessionKey: entry.sessionKey,
    channel: entry.channel,
    peer: entry.peer,
    requestId,
    behavior: 'deny',
    reason: 'disconnect',
  })
}

function denyInvalidDisconnectedAskUser(
  host: DisconnectedAskUserHost,
  requestId: string,
  pending: PendingPermissionEntry,
  session: DisconnectedAskUserSessionLike,
): void {
  host._pendingPermissions?.delete(requestId)
  settleOriginalRequestOnDisconnect(host, requestId, pending)
  session.runner.sendPermissionResponse(requestId, {
    behavior: 'deny',
    message: DISCONNECTED_ASK_USER_INVALID_QUESTIONS_DENY_MESSAGE,
    toolUseID: pending.toolUseId,
  })
  host.log?.warn('disconnected AskUserQuestion had invalid questions; auto-denied', {
    requestId,
    sessionKey: pending.sessionKey,
  })
}

function commitDetachedUpgrade(
  host: DisconnectedAskUserHost,
  requestId: string,
  detachedRequestId: string,
  current: PendingPermissionEntry,
  questions: NonNullable<ReturnType<typeof sanitizeEngineAskUserQuestions>>,
  expiresAt: number,
): void {
  host._pendingPermissions?.delete(requestId)
  if (detachedRequestId !== requestId) {
    settleOriginalRequestOnDisconnect(host, requestId, current)
  }
  const sanitizedInput = { questions }
  host._pendingPermissions?.set(detachedRequestId, {
    sessionKey: current.sessionKey,
    toolName: 'AskUserQuestion',
    input: sanitizedInput,
    peerKey: current.peerKey,
    userId: current.userId,
    channel: current.channel,
    peer: current.peer,
    expiresAt,
    detachedAskUser: true,
  })
  host._sendStampedSessionFrame?.(current.sessionKey, current.peerKey, {
    type: 'outbound.permission_request',
    sessionKey: current.sessionKey,
    channel: current.channel,
    peer: current.peer,
    requestId: detachedRequestId,
    toolName: 'AskUserQuestion',
    inputPreview: JSON.stringify(sanitizedInput).slice(0, 400),
    inputJson: sanitizedInput,
    expiresAt,
    detachedAskUser: true,
  })
  const liveSession = host.sessions?.getByKey(current.sessionKey)
  const runnerAccepted =
    liveSession?.runner.sendPermissionResponse(requestId, {
      behavior: 'deny',
      message: DISCONNECTED_ASK_USER_OFFLINE_DENY_MESSAGE,
      toolUseID: current.toolUseId,
    }) ?? false
  host.log?.info('upgraded disconnected AskUserQuestion to durable detached card', {
    requestId,
    detachedRequestId,
    sessionKey: current.sessionKey,
    runnerAccepted,
  })
}

async function detachDisconnectedAskUserNow(
  host: DisconnectedAskUserHost,
  requestId: string,
): Promise<void> {
  const pending = host._pendingPermissions?.get(requestId)
  if (!pending || pending.detachedAskUser || pending.toolName !== 'AskUserQuestion') return
  if (hasActivePeerClients(host.clientsByPeer, pending.peerKey)) return
  const session = host.sessions?.getByKey(pending.sessionKey)
  if (!canDetachDisconnectedAskUser(session) || !session) return

  const questions = sanitizeEngineAskUserQuestions(
    (pending.input as Record<string, unknown> | undefined)?.questions,
  )
  if (!questions) {
    denyInvalidDisconnectedAskUser(host, requestId, pending, session)
    return
  }

  const detachedRequestId = deriveDetachedAskUserRequestId(requestId)
  const expiresAt = Date.now() + DETACHED_ASK_USER_TTL_MS
  const agentId = session.agentId || agentIdFromAskUserSessionKey(pending.sessionKey)
  const persisted = await host._persistDetachedAskUserCard!({
    requestId: detachedRequestId,
    questions,
    sessionKey: pending.sessionKey,
    userId: pending.userId,
    channel: pending.channel,
    peer: pending.peer,
    expiresAt,
    agentId,
  })
  // P1-4 + R2-P1-3: Only upgrade when PG or durable spool confirmed it; otherwise keep
  // pending prompt and re-arm the grace timer so transient sink failures self-heal offline.
  if (persisted === false) {
    host.log?.error('disconnected AskUserQuestion persist unconfirmed; keeping pending prompt', {
      requestId,
      detachedRequestId,
      sessionKey: pending.sessionKey,
    })
    scheduleDisconnectedAskUserDetach(host, requestId)
    return
  }

  const current = host._pendingPermissions?.get(requestId)
  if (!current || current.detachedAskUser) {
    void host._patchDetachedAskUserResolved?.(
      {
        peer: pending.peer,
        userId: pending.userId,
        sessionKey: pending.sessionKey,
        channel: pending.channel,
      },
      detachedRequestId,
      { _resolved: true, _behavior: 'deny', _settledReason: 'already_settled' },
    )
    return
  }
  commitDetachedUpgrade(host, requestId, detachedRequestId, current, questions, expiresAt)
}

export function settleInboundTurnEndPermissions(
  host: DisconnectedAskUserHost,
  waitingForUserInput: boolean | undefined,
  sessionKey: string,
  clientMessageId: string,
): void {
  if (!waitingForUserInput) {
    host._settlePendingPermissionsForStop?.(sessionKey, clientMessageId)
  }
}
