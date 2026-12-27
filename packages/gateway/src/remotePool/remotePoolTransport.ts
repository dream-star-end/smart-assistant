/**
 * Control-plane AF_UNIX HTTP transport and `RemotePoolRelayClient` for `remote-driver-v4`.
 *
 * Layering: depends only on `remoteLeaseManager` (mount/lane path resolution & binding reload),
 * `types`, `toolCatalog` (types), and `execEnv/remoteNodeMemory`. Zero upward imports.
 */
import { requestRelay } from '../transport/relayHttp.js'
import type { RemotePendingToolRequest } from '@openclaude/protocol'
import {
  REMOTE_NODE_PROFILE_CAPACITY_EXHAUSTED,
  isRemoteResourceCode,
  nodeMemoryError,
  nodeProfileCapacityError,
} from '../execEnv/remoteNodeMemory.js'
import {
  readRemotePoolBinding,
  remotePoolLanePaths,
} from './remoteLeaseManager.js'
import {
  buildRemotePoolHttpRequestOptions,
  buildRemoteRelayHttpTarget,
  fetchRemotePoolBindingAndKeyringHttp,
  isRemotePoolHttpTarget,
  parseRemoteRelayHttpBaseUrl,
  resolveRemoteRelayHttpConfig,
  type RemotePoolHttpTarget,
  type RemotePoolTransportTarget,
  type RemoteRelayHttpConfig,
} from './remotePoolHttpRelay.js'
import type { Cc5ToolResult } from './toolCatalog.js'
import {
  assertRemotePoolBinding,
  remotePoolNeed,
  type RemotePoolBinding,
  type RemoteRelayedFrame,
} from './types.js'

export { remotePoolLanePaths, remotePoolMount } from './remoteLeaseManager.js'
export {
  buildRemoteRelayHttpTarget,
  fetchRemotePoolBindingAndKeyringHttp,
  isRemotePoolHttpTarget,
  parseRemoteRelayHttpBaseUrl,
  resolveRemoteRelayHttpConfig,
  type RemotePoolHttpTarget,
  type RemotePoolTransportTarget,
  type RemoteRelayHttpConfig,
}

const MAX_FRAME_BYTES = 32 * 1024 * 1024
const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 60_000

export class RemoteStreamUnsupportedError extends Error {
  readonly code = 'REMOTE_STREAM_UNSUPPORTED'
  readonly statusCode?: number

  constructor(statusCode?: number, detail?: string) {
    super(detail ?? 'REMOTE_STREAM_UNSUPPORTED')
    this.name = 'RemoteStreamUnsupportedError'
    this.statusCode = statusCode
  }
}

export type RemotePoolStreamEvent =
  | { readonly kind: 'frame'; readonly seq: number; readonly frame: RemoteRelayedFrame }
  | { readonly kind: 'tool_ready'; readonly callId?: string; readonly pending: number }
  | { readonly kind: 'heartbeat'; readonly seq: number }
  | { readonly kind: 'end'; readonly seq: number }
  | { readonly kind: 'error'; readonly code: string }

export interface RemotePoolStreamOptions {
  readonly signal: AbortSignal
  readonly onEvent: (event: RemotePoolStreamEvent) => void
  readonly onOpen?: () => void
  readonly heartbeatMs?: number
  readonly idleTimeoutMs?: number
}

export type RemotePoolStreamOpener = (
  path: string,
  body: Readonly<Record<string, unknown>>,
  options: RemotePoolStreamOptions,
) => Promise<void>

export function pauseRemoteTransport(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms).unref())
}

function parseControlErrorBody(text: string): Error | null {
  try {
    const parsedErr = JSON.parse(text) as {
      error?: unknown
      activeSessions?: unknown
      cap?: unknown
      capDrift?: unknown
    }
    if (isRemoteResourceCode(parsedErr.error)) {
      return nodeMemoryError(
        typeof parsedErr.activeSessions === 'number' ? parsedErr.activeSessions : 0,
        parsedErr.error,
      )
    }
    if (parsedErr.error === REMOTE_NODE_PROFILE_CAPACITY_EXHAUSTED) {
      return nodeProfileCapacityError(parsedErr.cap, parsedErr.capDrift)
    }
    if (typeof parsedErr.error === 'string' && /^[A-Z][A-Z0-9_]+$/.test(parsedErr.error)) {
      return new Error(parsedErr.error)
    }
    if (parsedErr.error && typeof parsedErr.error === 'object' && !Array.isArray(parsedErr.error)) {
      const nestedCode = (parsedErr.error as { code?: unknown }).code
      if (typeof nestedCode === 'string' && /^[A-Z][A-Z0-9_]+$/.test(nestedCode)) {
        return new Error(nestedCode)
      }
    }
    return null
  } catch (err) {
    void err
    return null
  }
}

/** Single HTTP request over AF_UNIX `relay.sock` or loopback HTTP relay — never retries unknown deliveries. */
export function remotePoolControlRequest(
  path: string,
  body: Readonly<Record<string, unknown>>,
  target: RemotePoolTransportTarget,
  timeoutMs = 120_000,
): Promise<Record<string, unknown>> {
  const payload = JSON.stringify(body)
  const reqOpts = buildRemotePoolHttpRequestOptions(target, path, 'POST', {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(payload),
  })
  return new Promise((resolve, reject) => {
    const req = requestRelay(
      reqOpts,
      (res) => {
        const chunks: Buffer[] = []
        let size = 0
        res.on('data', (chunk: Buffer) => {
          size += chunk.length
          if (size > MAX_FRAME_BYTES) req.destroy(new Error('REMOTE_CONTROL_RESPONSE_LIMIT'))
          else chunks.push(chunk)
        })
        res.on('error', reject)
        res.on('aborted', () => reject(new Error('REMOTE_CONTROL_RESPONSE_UNKNOWN')))
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8')
          if (res.statusCode !== 200) {
            const parsed = parseControlErrorBody(text)
            return reject(parsed ?? new Error('REMOTE_CONTROL_REJECTED'))
          }
          try {
            const value = JSON.parse(text) as Record<string, unknown>
            if (!value || value.ok !== true) {
              throw new Error('REMOTE_CONTROL_REJECTED')
            }
            resolve(value)
          } catch {
            reject(new Error('REMOTE_CONTROL_RESPONSE_INVALID'))
          }
        })
      },
    )
    const timer = setTimeout(
      () => req.destroy(new Error('REMOTE_CONTROL_DELIVERY_UNKNOWN')),
      timeoutMs,
    )
    timer.unref()
    req.once('close', () => clearTimeout(timer))
    req.once('error', reject)
    req.end(payload)
  })
}

function parseSseEventBlock(block: string): RemotePoolStreamEvent | null {
  let eventName = 'message'
  const dataLines: string[] = []
  for (const rawLine of block.split(/\r?\n/)) {
    if (rawLine.length === 0 || rawLine.startsWith(':')) continue
    const sep = rawLine.indexOf(':')
    const field = sep >= 0 ? rawLine.slice(0, sep) : rawLine
    let value = sep >= 0 ? rawLine.slice(sep + 1) : ''
    if (value.startsWith(' ')) value = value.slice(1)
    if (field === 'event') eventName = value
    else if (field === 'data') dataLines.push(value)
  }
  if (dataLines.length === 0) return null
  const parsed = JSON.parse(dataLines.join('\n')) as Record<string, unknown>
  if (eventName === 'frame') {
    remotePoolNeed(
      typeof parsed.seq === 'number' &&
        Number.isSafeInteger(parsed.seq) &&
        parsed.seq > 0 &&
        parsed.frame !== undefined,
      'REMOTE_POLL_INVALID',
    )
    return {
      kind: 'frame',
      seq: parsed.seq,
      frame: parsed.frame as RemoteRelayedFrame,
    }
  }
  if (eventName === 'tool_ready') {
    const pending =
      typeof parsed.pending === 'number' && Number.isFinite(parsed.pending)
        ? Math.max(0, Math.trunc(parsed.pending))
        : 1
    return {
      kind: 'tool_ready',
      pending,
      ...(typeof parsed.callId === 'string' && parsed.callId.length > 0
        ? { callId: parsed.callId }
        : {}),
    }
  }
  if (eventName === 'heartbeat') {
    const seq =
      typeof parsed.seq === 'number' && Number.isSafeInteger(parsed.seq) && parsed.seq >= 0
        ? parsed.seq
        : 0
    return { kind: 'heartbeat', seq }
  }
  if (eventName === 'end') {
    const seq =
      typeof parsed.seq === 'number' && Number.isSafeInteger(parsed.seq) && parsed.seq >= 0
        ? parsed.seq
        : 0
    return { kind: 'end', seq }
  }
  if (eventName === 'error') {
    const code =
      typeof parsed.code === 'string' && /^[A-Z][A-Z0-9_]+$/.test(parsed.code)
        ? parsed.code
        : 'REMOTE_RELAY_FENCED'
    return { kind: 'error', code }
  }
  return null
}

/** Long-lived SSE event stream over AF_UNIX `relay.sock` or loopback HTTP relay with idle watchdog and graceful abort. */
export function remotePoolStreamRequest(
  path: string,
  body: Readonly<Record<string, unknown>>,
  target: RemotePoolTransportTarget,
  options: RemotePoolStreamOptions,
): Promise<void> {
  if (options.signal.aborted) return Promise.resolve()
  const payload = JSON.stringify(body)
  const reqOpts = buildRemotePoolHttpRequestOptions(target, path, 'POST', {
    'content-type': 'application/json',
    accept: 'text/event-stream',
    'content-length': Buffer.byteLength(payload),
  })
  const idleTimeoutMs = Math.max(
    1_000,
    options.idleTimeoutMs ??
      (options.heartbeatMs ? options.heartbeatMs * 3 : DEFAULT_STREAM_IDLE_TIMEOUT_MS),
  )

  return new Promise<void>((resolve, reject) => {
    let settled = false
    let idleTimer: ReturnType<typeof setTimeout> | undefined
    let reqRef: ReturnType<typeof requestRelay> | undefined

    const finishResolve = (): void => {
      if (settled) return
      settled = true
      cleanup()
      resolve()
    }

    const finishReject = (err: Error): void => {
      if (settled) return
      settled = true
      cleanup()
      if (options.signal.aborted) resolve()
      else reject(err)
    }

    const resetIdleTimer = (): void => {
      if (idleTimer) clearTimeout(idleTimer)
      idleTimer = setTimeout(() => {
        reqRef?.destroy(new Error('REMOTE_STREAM_IDLE_TIMEOUT'))
      }, idleTimeoutMs)
      idleTimer.unref()
    }

    const onAbort = (): void => {
      reqRef?.destroy()
      finishResolve()
    }

    const cleanup = (): void => {
      if (idleTimer) {
        clearTimeout(idleTimer)
        idleTimer = undefined
      }
      options.signal.removeEventListener('abort', onAbort)
    }

    options.signal.addEventListener('abort', onAbort, { once: true })

    const req = requestRelay(
      reqOpts,
      (res) => {
        const status = res.statusCode ?? 0
        if (status === 404 || status === 405 || status === 501) {
          res.resume()
          finishReject(new RemoteStreamUnsupportedError(status))
          return
        }
        if (status !== 200) {
          const errChunks: Buffer[] = []
          let errSize = 0
          res.on('data', (chunk: Buffer) => {
            errSize += chunk.length
            if (errSize <= 64 * 1024) errChunks.push(chunk)
          })
          res.on('end', () => {
            const text = Buffer.concat(errChunks).toString('utf8')
            const parsed = parseControlErrorBody(text)
            if (parsed?.message === 'REMOTE_CONTROL_PATH_UNKNOWN') {
              finishReject(new RemoteStreamUnsupportedError(status, parsed.message))
              return
            }
            finishReject(parsed ?? new Error('REMOTE_CONTROL_REJECTED'))
          })
          res.on('error', (err) => finishReject(err instanceof Error ? err : new Error(String(err))))
          return
        }

        const contentType = String(res.headers['content-type'] ?? '').toLowerCase()
        if (!contentType.includes('text/event-stream')) {
          res.resume()
          finishReject(new RemoteStreamUnsupportedError(status, 'REMOTE_STREAM_CONTENT_TYPE_UNSUPPORTED'))
          return
        }

        options.onOpen?.()
        resetIdleTimer()

        const decoder = new TextDecoder('utf-8')
        let buffer = ''

        const processBuffer = (): void => {
          while (true) {
            const lfIdx = buffer.indexOf('\n\n')
            const crlfIdx = buffer.indexOf('\r\n\r\n')
            let splitIdx = -1
            let sepLen = 0
            if (lfIdx >= 0 && (crlfIdx < 0 || lfIdx < crlfIdx)) {
              splitIdx = lfIdx
              sepLen = 2
            } else if (crlfIdx >= 0) {
              splitIdx = crlfIdx
              sepLen = 4
            }
            if (splitIdx < 0) break
            const block = buffer.slice(0, splitIdx)
            buffer = buffer.slice(splitIdx + sepLen)
            if (block.trim().length === 0) continue
            const ev = parseSseEventBlock(block)
            if (ev) options.onEvent(ev)
          }
        }

        res.on('data', (chunk: Buffer) => {
          if (settled) return
          resetIdleTimer()
          try {
            buffer += decoder.decode(chunk, { stream: true })
            if (Buffer.byteLength(buffer, 'utf8') > MAX_FRAME_BYTES) {
              req.destroy(new Error('REMOTE_CONTROL_RESPONSE_LIMIT'))
              return
            }
            processBuffer()
          } catch (err) {
            req.destroy(err instanceof Error ? err : new Error('REMOTE_STREAM_FRAME_INVALID'))
          }
        })

        res.on('error', (err) => {
          finishReject(err instanceof Error ? err : new Error(String(err)))
        })
        res.on('aborted', () => {
          finishReject(new Error('REMOTE_STREAM_DISCONNECTED'))
        })
        res.on('end', () => {
          try {
            buffer += decoder.decode()
            if (buffer.trim().length > 0) {
              const ev = parseSseEventBlock(buffer)
              if (ev) options.onEvent(ev)
            }
          } catch (err) {
            finishReject(err instanceof Error ? err : new Error('REMOTE_STREAM_FRAME_INVALID'))
            return
          }
          finishResolve()
        })
      },
    )

    reqRef = req
    resetIdleTimer()
    req.once('error', (err) => {
      finishReject(err instanceof Error ? err : new Error(String(err)))
    })
    req.end(payload)
  })
}

export const openRemotePoolStream = remotePoolStreamRequest

function parseAdmittedCountersBaseline(
  rawBaseline: unknown,
): Readonly<Record<string, number>> | undefined {
  if (!rawBaseline || typeof rawBaseline !== 'object' || Array.isArray(rawBaseline)) {
    return undefined
  }
  const parsed: Record<string, number> = {}
  let hasAny = false
  for (const [k, v] of Object.entries(rawBaseline as Record<string, unknown>)) {
    if (typeof v === 'number' && Number.isFinite(v) && v >= 0) {
      parsed[k] = Math.trunc(v)
      hasAny = true
    }
  }
  return hasAny ? Object.freeze(parsed) : undefined
}

export class RemotePoolRelayClient {
  private stopped = false
  private stopping?: Promise<void>
  private startSeq = 0
  private relayStreamSupported?: boolean
  private streamFallbackForced = false
  private readonly openStreamFn?: RemotePoolStreamOpener
  private readonly explicitStreamOpener: boolean

  constructor(
    private binding: Readonly<RemotePoolBinding>,
    private readonly call: (
      path: string,
      body: Readonly<Record<string, unknown>>,
    ) => Promise<Record<string, unknown>> = (path, body) =>
      remotePoolControlRequest(path, body, remotePoolLanePaths(binding.operationId).socket),
    private readonly reload: () => Readonly<RemotePoolBinding> = () =>
      readRemotePoolBinding(remotePoolLanePaths(binding.operationId).binding),
    openStream?: RemotePoolStreamOpener,
  ) {
    assertRemotePoolBinding(binding)
    this.explicitStreamOpener = openStream !== undefined
    this.openStreamFn =
      openStream ??
      (arguments.length <= 1
        ? (path, body, streamOpts) =>
            remotePoolStreamRequest(
              path,
              body,
              remotePoolLanePaths(binding.operationId).socket,
              streamOpts,
            )
        : undefined)
  }

  get currentBinding(): Readonly<RemotePoolBinding> {
    return this.binding
  }

  get closed(): boolean {
    return this.stopped
  }

  get admittedBaseline(): number {
    return this.startSeq
  }

  get supportsEventStream(): boolean {
    return (
      !this.stopped &&
      !this.streamFallbackForced &&
      this.openStreamFn !== undefined &&
      (this.relayStreamSupported === true || this.explicitStreamOpener)
    )
  }

  markStreamUnsupported(): void {
    this.streamFallbackForced = true
  }

  private scope(): Record<string, unknown> {
    const b = this.binding
    return {
      capability: b.capability,
      uid: b.uid,
      containerDbId: b.containerDbId,
      dockerId: b.dockerId,
      operationId: b.operationId,
      sessionKey: b.sessionKey,
      generation: b.generation,
      driverId: b.driverId,
      engineId: b.engineId,
    }
  }

  private adopt(): void {
    remotePoolNeed(!this.stopped, 'REMOTE_LANE_CLOSED')
    const next = this.reload()
    if (next.capability !== this.binding.capability) {
      this.binding = next
    }
  }

  async admit(input: {
    authority: string
    lease: string
    turnKey: string
    catalog: {
      tools: Array<{ name: string; description: string; inputSchema: Record<string, unknown> }>
    }
    instructions?: string
    effort?: string
  }): Promise<{
    seq: number
    nativeSessionId: string
    streamSupported?: boolean
    warmSessionReused?: boolean
    countersBaseline?: Readonly<Record<string, number>>
  }> {
    this.adopt()
    const reply = await this.call('/admit', {
      ...this.scope(),
      authority: input.authority,
      lease: input.lease,
      turnKey: input.turnKey,
      catalog: input.catalog,
      ...(input.instructions !== undefined ? { instructions: input.instructions } : {}),
      ...(input.effort ? { effort: input.effort } : {}),
    })
    remotePoolNeed(
      reply.ready === true &&
        typeof reply.seq === 'number' &&
        Number.isSafeInteger(reply.seq) &&
        reply.seq >= 0 &&
        typeof reply.nativeSessionId === 'string' &&
        reply.nativeSessionId.length > 0,
      'REMOTE_ADMIT_UNKNOWN',
    )
    if (reply.streamSupported === true) {
      this.relayStreamSupported = true
    }
    const countersBaseline = parseAdmittedCountersBaseline(
      reply.countersBaseline ?? reply.threadUsageBaseline ?? reply.baselineUsage,
    )
    this.startSeq = reply.seq
    return {
      seq: reply.seq,
      nativeSessionId: reply.nativeSessionId,
      ...(reply.streamSupported === true ? { streamSupported: true } : {}),
      ...(reply.warmSessionReused === true ? { warmSessionReused: true } : {}),
      ...(countersBaseline !== undefined ? { countersBaseline } : {}),
    }
  }

  async command(command: Readonly<Record<string, unknown>>): Promise<Record<string, unknown>> {
    this.adopt()
    return await this.call('/command', { ...this.scope(), command })
  }

  async poll(afterSeq: number): Promise<Array<{ seq: number; frame: RemoteRelayedFrame }>> {
    remotePoolNeed(
      !this.stopped && Number.isSafeInteger(afterSeq) && afterSeq >= 0,
      'REMOTE_POLL_INVALID',
    )
    const reply = await this.call('/poll', { ...this.scope(), afterSeq })
    const frames = reply.frames
    remotePoolNeed(Array.isArray(frames) && frames.length <= 100_000, 'REMOTE_POLL_INVALID')
    for (const row of frames) {
      remotePoolNeed(
        row &&
          typeof row === 'object' &&
          typeof (row as { seq?: unknown }).seq === 'number' &&
          Number.isSafeInteger((row as { seq: number }).seq) &&
          (row as { seq: number }).seq > afterSeq &&
          (row as { frame?: unknown }).frame !== undefined,
        'REMOTE_POLL_INVALID',
      )
    }
    return frames as Array<{ seq: number; frame: RemoteRelayedFrame }>
  }

  async streamEvents(
    afterSeq: number,
    options: RemotePoolStreamOptions,
  ): Promise<void> {
    remotePoolNeed(
      !this.stopped && Number.isSafeInteger(afterSeq) && afterSeq >= 0,
      'REMOTE_POLL_INVALID',
    )
    if (!this.openStreamFn || this.streamFallbackForced) {
      throw new RemoteStreamUnsupportedError(undefined, 'REMOTE_STREAM_UNSUPPORTED')
    }
    try {
      await this.openStreamFn(
        '/stream',
        {
          ...this.scope(),
          afterSeq,
          ...(options.heartbeatMs !== undefined ? { heartbeatMs: options.heartbeatMs } : {}),
        },
        options,
      )
    } catch (err) {
      if (err instanceof RemoteStreamUnsupportedError) {
        this.streamFallbackForced = true
      }
      throw err
    }
  }

  async baseline(): Promise<number> {
    remotePoolNeed(!this.stopped, 'REMOTE_LANE_CLOSED')
    const reply = await this.call('/baseline', this.scope())
    remotePoolNeed(
      typeof reply.seq === 'number' && Number.isSafeInteger(reply.seq) && reply.seq >= 0,
      'REMOTE_BASELINE_INVALID',
    )
    if (reply.streamSupported === true) {
      this.relayStreamSupported = true
    }
    this.startSeq = Math.max(this.startSeq, reply.seq)
    return this.startSeq
  }

  async toolNext(): Promise<{
    authority?: string
    lease?: string
    turnKey?: string
    request?: RemotePendingToolRequest
    cancelled?: boolean
    cancelReason?: string
  }> {
    this.adopt()
    const reply = await this.call('/tool/next', this.scope())
    if (reply.request === undefined) {
      return {}
    }
    remotePoolNeed(
      typeof reply.authority === 'string' &&
        typeof reply.lease === 'string' &&
        typeof reply.turnKey === 'string' &&
        reply.request !== null &&
        typeof reply.request === 'object',
      'REMOTE_TOOL_DELIVERY_INVALID',
    )
    return {
      authority: reply.authority,
      lease: reply.lease,
      turnKey: reply.turnKey,
      request: reply.request as RemotePendingToolRequest,
      ...(reply.cancelled === true
        ? {
            cancelled: true,
            ...(typeof reply.cancelReason === 'string' ? { cancelReason: reply.cancelReason } : {}),
          }
        : {}),
    }
  }

  async toolResult(callId: string, result: Cc5ToolResult): Promise<void> {
    const reply = await this.call('/tool/result', { ...this.scope(), callId, result })
    remotePoolNeed(reply.callId === callId, 'REMOTE_TOOL_RESULT_UNKNOWN')
  }

  async toolAck(callId: string): Promise<void> {
    await this.call('/tool/ack', { ...this.scope(), callId })
  }

  async toolStopped(admitted: { authorityTurnId?: string; turnKey?: string }): Promise<void> {
    await this.call('/tool/stopped', {
      ...this.scope(),
      authorityTurnId: admitted.authorityTurnId,
      turnKey: admitted.turnKey,
    })
  }

  async renew(lease: string): Promise<void> {
    await this.call('/renew', { ...this.scope(), lease })
  }

  async abandon(turnKey: string): Promise<void> {
    const reply = await this.call('/abandon', { ...this.scope(), turnKey })
    remotePoolNeed(reply.abandoned === true, 'REMOTE_ABANDON_UNKNOWN')
  }

  async recycle(): Promise<{ appStopped: true; noHostEffect?: boolean }> {
    remotePoolNeed(!this.stopped, 'REMOTE_LANE_CLOSED')
    const reply = await this.call('/recycle', this.scope())
    remotePoolNeed(reply.appStopped === true, 'REMOTE_APP_STOP_UNPROVEN')
    return {
      appStopped: true,
      ...(reply.noHostEffect === true ? { noHostEffect: true } : {}),
    }
  }

  async stop(): Promise<void> {
    this.stopped = true
    return (this.stopping ??= (async () => {
      const reply = await this.call('/stop', this.scope())
      remotePoolNeed(reply.remoteStopped === true, 'REMOTE_STOP_UNPROVEN')
    })().catch((err) => {
      this.stopping = undefined
      throw err
    }))
  }

  /**
   * Mark this client closed without calling `/stop` on the shared `relay.sock`
   * when a strictly newer sticky generation has already taken over the path.
   */
  markClosed(): void {
    this.stopped = true
    this.stopping ??= Promise.resolve()
  }
}

export function createRemotePoolHttpRelayClient(
  binding: Readonly<RemotePoolBinding>,
  target: RemotePoolHttpTarget,
  overrides?: {
    readonly call?: (
      path: string,
      body: Readonly<Record<string, unknown>>,
    ) => Promise<Record<string, unknown>>
    readonly openStream?: RemotePoolStreamOpener
  },
): RemotePoolRelayClient {
  return new RemotePoolRelayClient(
    binding,
    overrides?.call ?? ((path, body) => remotePoolControlRequest(path, body, target)),
    () => binding,
    overrides?.openStream ??
      ((path, body, streamOpts) => remotePoolStreamRequest(path, body, target, streamOpts)),
  )
}

export async function proveLocalToolStop(
  client: RemotePoolRelayClient,
  admitted: { readonly authorityTurnId?: string; readonly turnKey?: string },
  stopping: Promise<void>,
): Promise<boolean> {
  let settled = false
  void stopping.then(
    () => {
      settled = true
    },
    () => {
      settled = true
    },
  )
  const payload = admitted.authorityTurnId
    ? { authorityTurnId: admitted.authorityTurnId, turnKey: admitted.turnKey }
    : { authorityTurnId: undefined, turnKey: undefined }
  for (let attempt = 0; attempt < 200 && !settled; attempt++) {
    try {
      await client.toolStopped(payload)
      return true
    } catch (err) {
      void err
    }
    await pauseRemoteTransport(10)
  }
  return client.toolStopped(payload).then(
    () => true,
    () => false,
  )
}
