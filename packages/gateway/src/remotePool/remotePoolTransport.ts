/**
 * Control-plane AF_UNIX HTTP transport and `RemotePoolRelayClient` for `remote-driver-v4`.
 *
 * Layering: depends only on `remoteLeaseManager` (mount/lane path resolution & binding reload),
 * `types`, `toolCatalog` (types), and `execEnv/remoteNodeMemory`. Zero upward imports.
 */
import { request as httpRequest } from 'node:http'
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
import type { Cc5ToolResult } from './toolCatalog.js'
import {
  assertRemotePoolBinding,
  remotePoolNeed,
  type RemotePoolBinding,
  type RemoteRelayedFrame,
} from './types.js'

export { remotePoolLanePaths, remotePoolMount } from './remoteLeaseManager.js'

const MAX_FRAME_BYTES = 32 * 1024 * 1024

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
    return null
  } catch (err) {
    void err
    return null
  }
}

/** Single HTTP request over AF_UNIX `relay.sock` — never retries unknown deliveries. */
export function remotePoolControlRequest(
  path: string,
  body: Readonly<Record<string, unknown>>,
  socketPath: string,
  timeoutMs = 120_000,
): Promise<Record<string, unknown>> {
  const payload = JSON.stringify(body)
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        socketPath,
        agent: false,
        path,
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(payload),
        },
      },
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

  constructor(
    private binding: Readonly<RemotePoolBinding>,
    private readonly call: (
      path: string,
      body: Readonly<Record<string, unknown>>,
    ) => Promise<Record<string, unknown>> = (path, body) =>
      remotePoolControlRequest(path, body, remotePoolLanePaths(binding.operationId).socket),
    private readonly reload: () => Readonly<RemotePoolBinding> = () =>
      readRemotePoolBinding(remotePoolLanePaths(binding.operationId).binding),
  ) {
    assertRemotePoolBinding(binding)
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
    const countersBaseline = parseAdmittedCountersBaseline(
      reply.countersBaseline ?? reply.threadUsageBaseline ?? reply.baselineUsage,
    )
    this.startSeq = reply.seq
    return {
      seq: reply.seq,
      nativeSessionId: reply.nativeSessionId,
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

  async baseline(): Promise<number> {
    remotePoolNeed(!this.stopped, 'REMOTE_LANE_CLOSED')
    const reply = await this.call('/baseline', this.scope())
    remotePoolNeed(
      typeof reply.seq === 'number' && Number.isSafeInteger(reply.seq) && reply.seq >= 0,
      'REMOTE_BASELINE_INVALID',
    )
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
