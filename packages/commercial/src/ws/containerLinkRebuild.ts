import { EventEmitter } from 'node:events'
import { randomUUID } from 'node:crypto'
import { createConnection } from 'node:net'
import { setTimeout as delay } from 'node:timers/promises'
import { WebSocket } from 'ws'
import { getContainerLinkHandle, type ContainerLinkRegistry } from './containerLink.js'
import { attachContainerTransport } from './containerLinkTransport.js'
import type { ResolveContainerEndpoint, UserChatBridgeDeps } from './bridge/publicTypes.js'
import type { LinkCarrier, LinkDispatch } from './containerLinkRecoveryStore.js'

/** Cold-start readiness budget covering typical container gateway boot (4.2-12.8s). */
export const DEFAULT_REBUILD_READINESS_BUDGET_MS = 15_000
/** WS open timeout during rebuild when deps.containerConnectTimeoutMs is unset. */
export const DEFAULT_REBUILD_OPEN_TIMEOUT_MS = 15_000
const DEFAULT_REBUILD_PROBE_TIMEOUT_MS = 1_000
const DEFAULT_REBUILD_PROBE_BACKOFF_MS: readonly number[] = [200, 350, 500, 750, 1_000]
const TRANSIENT_CONNECT_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EPIPE',
])

export type RebuildReadinessProbe = (host: string, port: number, timeoutMs: number, signal: AbortSignal) => Promise<void>

function isTransientConnectError(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code
  if (typeof code === 'string' && TRANSIENT_CONNECT_CODES.has(code)) return true
  const message = error instanceof Error ? error.message : String(error ?? '')
  return /\b(ECONNREFUSED|ECONNRESET|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|EPIPE)\b/.test(message)
}

function probeTcpEndpoint(host: string, port: number, timeoutMs: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(new Error('container link recovery stopped'))
  return new Promise<void>((resolve, reject) => {
    const conn = createConnection({ host, port })
    let settled = false
    const finish = (err?: Error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
      conn.off('connect', onConnect)
      conn.off('error', onError)
      conn.destroy()
      if (err) reject(err)
      else resolve()
    }
    const onConnect = () => finish()
    const onError = (err: Error) => finish(err)
    const onAbort = () => finish(new Error('container link recovery stopped'))
    const timer = setTimeout(() => {
      finish(Object.assign(new Error(`container link readiness probe timeout ${host}:${port}`), { code: 'ETIMEDOUT' }))
    }, Math.max(1, timeoutMs))
    timer.unref?.()
    conn.once('connect', onConnect)
    conn.once('error', onError)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

async function waitForDirectEndpointReady(input: {
  uid: bigint
  carrier: LinkCarrier
  rows: LinkDispatch[]
  keepAlive?: boolean
  endpoint: Endpoint
  links: ContainerLinkRegistry
  deps: UserChatBridgeDeps
  signal: AbortSignal
  budgetMs: number
  probeTimeoutMs: number
  backoffMs: readonly number[]
  probe: RebuildReadinessProbe
}): Promise<{ status: 'ready'; endpoint: Endpoint } | { status: 'attached' | 'pending' | 'vanished' }> {
  const { uid, carrier, links, deps, signal, probe, backoffMs, probeTimeoutMs } = input
  const startedAt = Date.now()
  const deadline = startedAt + Math.max(0, input.budgetMs)
  let currentEndpoint = input.endpoint
  let attempt = 0
  let lastFailure: string | undefined

  while (true) {
    if (signal.aborted || links.stopping) throw new Error('container link recovery stopped')
    if (attempt > 0) {
      if (input.keepAlive && input.rows.length === 0 && links.retainKeepAliveConsumer(uid, carrier.containerId)) {
        return { status: 'attached' }
      }
      if (links.snapshots().some(link => link.uid === carrier.uid && link.containerId === carrier.containerId)) {
        return { status: 'ready', endpoint: currentEndpoint }
      }
      const refreshed = await deps.resolveContainerLinkEndpoint!(uid, carrier.containerId)
      if (signal.aborted || links.stopping) throw new Error('container link recovery stopped')
      if (refreshed === 'pending') return { status: 'pending' }
      if (!refreshed || refreshed.containerId !== carrier.containerId) return { status: 'vanished' }
      currentEndpoint = refreshed
      if (currentEndpoint.desktop || currentEndpoint.tunnel) {
        return { status: 'ready', endpoint: currentEndpoint }
      }
    }

    const remainingBeforeProbe = deadline - Date.now()
    // A backoff or endpoint lookup can exhaust the budget. A synthetic
    // 1 ms retry at that point would mask the last real connection failure.
    if (lastFailure !== undefined && remainingBeforeProbe <= 0) {
      throw new Error(`container link rebuild readiness timeout (${lastFailure})`)
    }
    const thisProbeTimeout = Math.min(probeTimeoutMs, Math.max(1, remainingBeforeProbe))
    try {
      await probe(currentEndpoint.host, currentEndpoint.port, thisProbeTimeout, signal)
      if (attempt > 0) {
        deps.logger?.info?.('container-link: container ready after cold-start wait', {
          uid: carrier.uid,
          containerId: carrier.containerId,
          host: currentEndpoint.host,
          port: currentEndpoint.port,
          waitedMs: Date.now() - startedAt,
          probes: attempt + 1,
        })
      }
      return { status: 'ready', endpoint: currentEndpoint }
    } catch (error) {
      if (signal.aborted || links.stopping) throw new Error('container link recovery stopped')
      if (!isTransientConnectError(error)) throw error
      const remainingAfterProbe = deadline - Date.now()
      lastFailure = (error as { code?: string } | null)?.code
        ?? (error instanceof Error ? error.message : String(error))
      if (remainingAfterProbe <= 0) {
        throw new Error(`container link rebuild readiness timeout (${lastFailure})`)
      }
      const step = backoffMs[Math.min(attempt, Math.max(0, backoffMs.length - 1))] ?? 200
      const sleepMs = Math.min(Math.max(1, step), remainingAfterProbe)
      try {
        await delay(sleepMs, undefined, { signal })
      } catch {
        if (signal.aborted || links.stopping) throw new Error('container link recovery stopped')
      }
      attempt += 1
    }
  }
}

/** No browser input, quota slot, keepalive or authorization context. */
class RecoverySubscriber extends EventEmitter {
  readyState: number = WebSocket.CLOSED
  bufferedAmount = 0
  send(): void {}
  ping(): void {}
  close(): void { this.emit('close', 1000, Buffer.alloc(0)) }
  terminate(): void { this.close() }
}
type Endpoint = Awaited<ReturnType<ResolveContainerEndpoint>>
export type StartRecoveryBridge = (user: WebSocket, uid: bigint, endpoint: Endpoint, socket: WebSocket, abort: AbortController, connId: string) => void | Promise<void>

export async function rebuildContainerLink(input: {
  carrier: LinkCarrier; rows: LinkDispatch[]; signal: AbortSignal
  keepAlive?: boolean
  links: ContainerLinkRegistry; deps: UserChatBridgeDeps; maxFrameBytes: number; start: StartRecoveryBridge
  readinessBudgetMs?: number
  openTimeoutMs?: number
  probeTimeoutMs?: number
  probeBackoffMs?: readonly number[]
  probeReady?: RebuildReadinessProbe
}): Promise<'rebuilt' | 'attached' | 'vanished' | 'pending'> {
  const { carrier, signal, links, deps } = input
  const uid = BigInt(carrier.uid)
  if (signal.aborted || links.stopping) throw new Error('container link recovery stopped')
  if (input.keepAlive && input.rows.length === 0 && links.retainKeepAliveConsumer(uid, carrier.containerId)) return 'attached'
  const initialEndpoint = await deps.resolveContainerLinkEndpoint!(uid, carrier.containerId)
  if (signal.aborted || links.stopping) throw new Error('container link recovery stopped')
  if (initialEndpoint === 'pending') return 'pending'
  if (!initialEndpoint || initialEndpoint.containerId !== carrier.containerId) return 'vanished'
  let endpoint = initialEndpoint
  let existed = links.snapshots().some(link => link.uid === carrier.uid && link.containerId === carrier.containerId)

  const shouldProbeReadiness = !existed
    && !endpoint.desktop
    && !endpoint.tunnel
    && (Boolean(input.probeReady) || (!deps.createContainerSocket && Boolean(endpoint.host) && endpoint.port > 0))
  if (shouldProbeReadiness) {
    const ready = await waitForDirectEndpointReady({
      uid,
      carrier,
      rows: input.rows,
      keepAlive: input.keepAlive,
      endpoint,
      links,
      deps,
      signal,
      budgetMs: input.readinessBudgetMs ?? deps.containerConnectTimeoutMs ?? DEFAULT_REBUILD_READINESS_BUDGET_MS,
      probeTimeoutMs: input.probeTimeoutMs ?? DEFAULT_REBUILD_PROBE_TIMEOUT_MS,
      backoffMs: input.probeBackoffMs ?? DEFAULT_REBUILD_PROBE_BACKOFF_MS,
      probe: input.probeReady ?? probeTcpEndpoint,
    })
    if (ready.status !== 'ready') return ready.status
    endpoint = ready.endpoint
    existed = links.snapshots().some(link => link.uid === carrier.uid && link.containerId === carrier.containerId)
  }

  const connId = randomUUID()
  const abort = new AbortController()
  const cancel = () => abort.abort()
  signal.addEventListener('abort', cancel, { once: true })
  let socket: WebSocket | undefined
  let earlyError: Error | null = null
  let earlyClosed = false
  const onEarlyError = (error: Error) => { earlyError ??= error }
  const onEarlyClose = () => { earlyClosed = true }
  const detachEarly = () => {
    socket?.off('error', onEarlyError)
    socket?.off('close', onEarlyClose)
  }
  try {
    socket = await attachContainerTransport({ uid, endpoint, links, deps, maxFrameBytes: input.maxFrameBytes, signal: abort.signal, connId })
    // Track transport error/close immediately so an ECONNREFUSED during async `input.start()`
    // never slips past listener registration and stalls until the open timeout fires.
    socket.once('error', onEarlyError)
    socket.once('close', onEarlyClose)
    if (signal.aborted || links.stopping) throw new Error('container link recovery stopped')
    const handle = getContainerLinkHandle(socket)!
    handle.recoveryOnly = true
    handle.keepAlive = input.keepAlive === true
    for (const row of input.rows) handle.restoreDispatch(row)
    if (!handle.hasOpenDispatches && !handle.keepAlive) { socket.terminate(); return 'attached' }
    const user = new RecoverySubscriber()
    await input.start(user as unknown as WebSocket, uid, endpoint, socket, abort, connId)
    if (signal.aborted || links.stopping) throw new Error('container link recovery stopped')
    // Existing cleanup detaches timers/executors while retaining open streams.
    user.close()
    detachEarly()
    if (earlyError) throw earlyError
    if (earlyClosed || handle.disposed || socket.readyState === WebSocket.CLOSED) {
      throw new Error('container link closed during rebuild')
    }
    if (!handle.opened && socket.readyState !== WebSocket.OPEN) {
      const openTimeoutMs = input.openTimeoutMs ?? deps.containerConnectTimeoutMs ?? DEFAULT_REBUILD_OPEN_TIMEOUT_MS
      const opened = new Promise<void>((resolve, reject) => {
        const cleanup = () => { clearTimeout(timer); socket!.off('open', onOpen); socket!.off('error', onError); socket!.off('close', onClose); signal.removeEventListener('abort', onAbort) }
        const onOpen = () => { cleanup(); resolve() }
        const onError = (error: Error) => { cleanup(); reject(error) }
        const onClose = () => onError(new Error('container link closed during rebuild'))
        const onAbort = () => onError(new Error('container link recovery stopped'))
        const timer = setTimeout(() => onError(new Error('container link rebuild timeout')), openTimeoutMs)
        socket!.once('open', onOpen); socket!.once('error', onError); socket!.once('close', onClose)
        signal.addEventListener('abort', onAbort, { once: true })
        handle.activate()
        if (handle.disposed && !handle.opened) onClose()
      })
      await opened
    }
    if (signal.aborted || links.stopping) throw new Error('container link recovery stopped')
    const peers = [...new Map(input.rows.map(row => [`${row.agentId}:${row.sessionId}`, { peerId: row.sessionId, agentId: row.agentId, recoveryOnly: true }])).values()]
    // Gateway hello accepts eight peers per frame. Link prepares PG cursors.
    for (let offset = 0; offset < peers.length; offset += 8) {
      await new Promise<void>((resolve, reject) => socket!.send(Buffer.from(JSON.stringify({ type: 'inbound.hello', recoveryOnly: true, peers: peers.slice(offset, offset + 8) })), {}, error => error ? reject(error) : resolve()))
    }
    return existed ? 'attached' : 'rebuilt'
  } catch (error) {
    detachEarly()
    socket?.terminate()
    throw error
  } finally {
    detachEarly()
    signal.removeEventListener('abort', cancel)
  }
}
