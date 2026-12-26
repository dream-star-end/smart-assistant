/**
 * Privileged master relay (`remote-driver-v4`) shared across all remote-pool drivers.
 * Gates every tool call through `RemoteObservationGate` (never executes model tools on master),
 * maintains per-turn `rawEvidenceDigest`, normalizes usage into `RemoteReceiptV4`, and exposes `idle`.
 */
import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { createHash, timingSafeEqual } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { closeSync, constants, fsyncSync, mkdirSync, openSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { isRecord, readBoundedJson } from '@openclaude/kernel'
import {
  GENESIS_RAW_EVIDENCE_DIGEST,
  advanceRawEvidenceDigest,
  assertLeaseMatchesAuthority,
  buildRemoteReceiptV4,
  normalizeUsageWithPolicy,
  remoteCanonicalJson,
  remoteCanonicalSha256,
  sameRemoteExecutionBackend,
  verifyAuthority,
  verifyTurnLease,
  type AuthorityKeyring,
  type ModelAuthorityPayload,
  type RemoteControlReply,
  type RemoteDriverCommand,
  type RemoteDriverTurnContentBlock,
  type RemoteDriverUsagePolicy,
  type RemotePendingToolRequest,
  type RemoteReceiptV4,
} from '@openclaude/protocol'
import { REMOTE_V4_TOOL_RESULT_MAX_BYTES, assertCc5ToolResult, type Cc5ToolResult } from './toolCatalog.js'
import {
  REMOTE_NODE_PROFILE_CAPACITY_EXHAUSTED,
  capacityRejection,
  extractRemoteAdmissionErrorCode,
  isRemoteResourceCode,
  memoryRejection,
  nodeMemoryError,
  nodeProfileCapacityError,
  type RemoteNodeAdmissionReason,
} from '../execEnv/remoteNodeMemory.js'
import {
  REMOTE_DRIVER_CONTRACT,
  isVisionTransportSupportedForDriver,
  normalizeRemoteEffort,
  normalizeRemoteServiceTierFromContract,
  validateRemoteCodexTurn,
} from './driverContract.js'
import { DriverWorkerClient, type DriverWorkerInfo } from './driverWorkerClient.js'
import { RemoteObservationGate, type RemoteObservationFenceDetail } from './observationGate.js'
import { readJsonLines } from './sshTransport.js'
import {
  applyRelayToolCancel, assertToolInflightCapacity, decodeValidatedToolRequestWireBody,
  formatToolNextReply, parseToolCancelFrame, reconcilePendingToolCancel, verifyObservedToolCompleted,
  verifyObservedToolsAtTerminal, waitRelayToolAcknowledgements,
  type PendingToolCancel, type PendingToolState,
} from './relayToolCancel.js'
import {
  assertRemotePoolBinding,
  remotePoolBackendOf,
  remotePoolNeed,
  type RemotePoolBinding,
  type RemotePoolFinancePort,
  type RemotePoolFinanceTurn,
  type RemotePoolHostPort,
  type RemotePoolLaneSpec,
  type RemoteRelayedFrame,
} from './types.js'

const MAX_BODY_BYTES = 16 * 1024 * 1024
const MAX_OUTPUT_BYTES = 32 * 1024 * 1024
const MAX_TOOL_BODY_BYTES = 6 * 1024 * 1024
const INITIAL_PREFLIGHT_REUSE_TTL_MS = 60_000
const PEER_STRUCTURED_ERROR_GRACE_MS = 400
const CONTENT_BLOB_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/
const CONTENT_MIME_RE = /^[a-z0-9][a-z0-9.+-]*\/[a-z0-9][a-z0-9.+-]*$/i

function relayErrorCode(err: unknown): string {
  const admissionCode = extractRemoteAdmissionErrorCode(err)
  if (admissionCode) return admissionCode
  return err instanceof Error ? err.message : 'REMOTE_RELAY_FENCED'
}

function isStructuredRemoteAdmissionError(err: unknown): boolean {
  return extractRemoteAdmissionErrorCode(err) !== undefined
}

function pickParallelOpenFailure(
  socketOutcome: PromiseSettledResult<void>,
  appOutcome: PromiseSettledResult<void>,
): unknown {
  const sockErr = socketOutcome.status === 'rejected' ? socketOutcome.reason : undefined
  const appErr = appOutcome.status === 'rejected' ? appOutcome.reason : undefined
  if (sockErr === undefined && appErr === undefined) return undefined
  if (sockErr === undefined) return appErr
  if (appErr === undefined) return sockErr
  if (isStructuredRemoteAdmissionError(appErr) && !isStructuredRemoteAdmissionError(sockErr)) {
    return appErr
  }
  if (isStructuredRemoteAdmissionError(sockErr) && !isStructuredRemoteAdmissionError(appErr)) {
    return sockErr
  }
  if (
    sockErr instanceof Error &&
    sockErr.message === 'REMOTE_TOOL_SOCKET_EXIT_UNKNOWN' &&
    !(appErr instanceof Error && appErr.message === 'REMOTE_TOOL_SOCKET_EXIT_UNKNOWN')
  ) {
    return appErr
  }
  return sockErr
}

export function validateRemoteTurnContentBlocks(raw: unknown): RemoteDriverTurnContentBlock[] {
  remotePoolNeed(
    Array.isArray(raw) &&
      raw.length > 0 &&
      raw.length <= REMOTE_DRIVER_CONTRACT.wire.maxContentBlocksPerTurn,
    'REMOTE_CONTENT_BLOCK_INVALID',
  )
  const out: RemoteDriverTurnContentBlock[] = []
  for (const item of raw) {
    remotePoolNeed(item !== null && typeof item === 'object' && !Array.isArray(item), 'REMOTE_CONTENT_BLOCK_INVALID')
    const b = item as Record<string, unknown>
    if (b.type === 'text') {
      remotePoolNeed(
        Object.keys(b).every((k) => k === 'type' || k === 'text') &&
          typeof b.text === 'string' &&
          !b.text.includes('\u0000'),
        'REMOTE_CONTENT_BLOCK_INVALID',
      )
      out.push({ type: 'text', text: b.text })
    } else if (b.type === 'image') {
      // B02 defense-in-depth: remote drivers cannot access the source container filesystem, so
      // raw `path` blocks must never cross the relay boundary (must be materialized before dispatch).
      // Reject malformed/traversal paths as REMOTE_CONTENT_BLOCK_INVALID first, and valid raw paths
      // as REMOTE_IMAGE_PATH_UNSUPPORTED.
      if (b.path !== undefined) {
        remotePoolNeed(
          typeof b.path === 'string' &&
            b.path.length > 0 &&
            b.path.startsWith('/') &&
            !b.path.includes('\u0000') &&
            !b.path.split('/').includes('..'),
          'REMOTE_CONTENT_BLOCK_INVALID',
        )
        throw new Error('REMOTE_IMAGE_PATH_UNSUPPORTED')
      }
      remotePoolNeed(
        Object.keys(b).every(
          (k) => k === 'type' || k === 'mimeType' || k === 'data' || k === 'blobId',
        ) &&
          typeof b.mimeType === 'string' &&
          b.mimeType.length <= 128 &&
          CONTENT_MIME_RE.test(b.mimeType) &&
          (b.data === undefined || (typeof b.data === 'string' && b.data.length > 0 && !b.data.includes('\u0000'))) &&
          (b.blobId === undefined || (typeof b.blobId === 'string' && CONTENT_BLOB_ID_RE.test(b.blobId))),
        'REMOTE_CONTENT_BLOCK_INVALID',
      )
      if (b.data === undefined) {
        throw new Error(
          b.blobId !== undefined ? 'REMOTE_IMAGE_BLOB_UNRESOLVED' : 'REMOTE_CONTENT_BLOCK_INVALID',
        )
      }
      out.push({
        type: 'image',
        mimeType: b.mimeType,
        data: b.data,
        ...(typeof b.blobId === 'string' ? { blobId: b.blobId } : {}),
      })
    } else {
      throw new Error('REMOTE_CONTENT_BLOCK_INVALID')
    }
  }
  return out
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  remotePoolNeed(req.method === 'POST' && !req.headers['transfer-encoding'], 'REMOTE_HTTP_INVALID')
  let parsed: unknown
  try {
    parsed = await readBoundedJson(req, MAX_BODY_BYTES, { fatalUtf8: true })
  } catch (err) {
    if ((err as { code?: string } | null)?.code === 'PAYLOAD_TOO_LARGE') {
      remotePoolNeed(false, 'REMOTE_HTTP_BODY_OVERFLOW')
    }
    throw err
  }
  remotePoolNeed(isRecord(parsed), 'REMOTE_HTTP_BODY_INVALID')
  return parsed as Record<string, unknown>
}

interface PendingControlWaiter {
  readonly resolve: (reply: RemoteControlReply) => void
  readonly reject: (error: Error) => void
  readonly timer: ReturnType<typeof setTimeout>
}

interface SettledTerminalRecord {
  readonly canonicalHash: string
  readonly countersFinal: Readonly<Record<string, number>>
}

export interface RemotePoolRelayOptions {
  readonly binding: RemotePoolBinding
  readonly keys: AuthorityKeyring
  readonly host: RemotePoolHostPort
  readonly spec: RemotePoolLaneSpec
  readonly journalDir: string
  readonly finance: RemotePoolFinancePort
  readonly worker?: DriverWorkerClient
  /** Epoch ms when `host.preflight()` already passed during lane creation; avoids duplicate cold SSH RTT. */
  readonly initialPreflightPassedAt?: number
  readonly onNativeSession?: (nativeSessionId: string) => Promise<void>
  readonly onRemoteStart?: () => Promise<void>
  readonly observeFrame?: (channel: 'app' | 'tool', frame: unknown) => void
  readonly toolAckTimeoutMs?: number
  readonly streamHeartbeatMs?: number
  readonly observationOptions?: {
    readonly testFaultBypassObservation?: boolean
    readonly testFaultAllowDuplicateClaim?: boolean
    readonly allowTestBypassInTmp?: boolean
    readonly authorizeTimeoutMs?: number
    readonly toolInputSchemas?: ReadonlyMap<string, Record<string, unknown>>
  }
}

export class RemotePoolRelay {
  readonly binding: Readonly<RemotePoolBinding>
  readonly controlServer = createServer((req, res) => {
    void this.serveHttp(req, res).catch((err) => {
      const code = relayErrorCode(err)
      this.fence(code)
      if (!res.headersSent) {
        res.writeHead(403, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            ok: false,
            ...(memoryRejection(err) ??
              capacityRejection(err) ?? {
                error: /^[A-Z][A-Z0-9_]+$/.test(code) ? code : 'REMOTE_CONTROL_REJECTED',
              }),
          }),
        )
      } else {
        res.destroy()
      }
    })
  })

  private readonly keys: AuthorityKeyring
  private readonly host: RemotePoolHostPort
  private readonly spec: RemotePoolLaneSpec
  private readonly journalDir: string
  private readonly finance: RemotePoolFinancePort
  private readonly worker: DriverWorkerClient
  private readonly ownsWorker: boolean
  private readonly onNativeSession: (nativeSessionId: string) => Promise<void>
  private readonly onRemoteStart: () => Promise<void>
  private readonly observeFrame?: (channel: 'app' | 'tool', frame: unknown) => void
  private readonly toolAckTimeoutMs?: number
  private readonly streamHeartbeatMs: number
  private readonly observationOptions?: RemotePoolRelayOptions['observationOptions']
  private readonly sandboxDuplicateFaultMode: boolean

  private revoked = false
  private firstCause?: string
  private stopping?: Promise<{ remoteStopped: true }>
  private localStopped = true
  private readonly localStops = new EventEmitter()
  private readonly stateEvents = new EventEmitter()
  private readonly acknowledgements = new EventEmitter()
  private readonly streamEvents = new EventEmitter()
  private readonly activeStreams = new Set<ServerResponse>()

  private launched = false
  private recyclingApp = false
  private appRecycled = false
  private warmSessionReady = false
  private launchedInstructions?: string
  private launchedEffort?: string
  private dispatchedTurnsCount = 0
  private nodeAdmissionRefused?: RemoteNodeAdmissionReason
  private turnHostAttempted = false
  private starting = false
  private admitting?: Promise<void>
  private active = false
  private dispatching = false
  private newTurnAcked = false
  private activeNativeTurnId?: string
  private dispatchSeq = 0
  private epoch = 0

  private app?: ChildProcessWithoutNullStreams
  private socket?: ChildProcessWithoutNullStreams
  private appSeq = 0
  private socketSeq = 0
  private outputSeq = 0
  private servedSeq = 0
  private settledTailSeq?: number
  private recordSeq = 0
  private securityEventSeq = 0
  private output: Array<{ seq: number; frame: RemoteRelayedFrame }> = []
  private outputBytes = 0
  private stateQueue: Promise<void> = Promise.resolve()

  private readonly usedAuthorities = new Set<string>()
  private readonly usedCommandIds = new Set<string>()
  private readonly tools = new Map<string, PendingToolState>()
  private readonly pendingCancels = new Map<string, PendingToolCancel>()
  private readonly observedTurnCallIds = new Set<string>()
  private pendingToolSocketRequests = 0
  private readonly pendingControlReplies = new Map<string, PendingControlWaiter>()
  private readonly settledTerminals = new Map<string, SettledTerminalRecord>()

  private driverInfo?: DriverWorkerInfo
  private usagePolicy?: RemoteDriverUsagePolicy
  private masterNativeState: Record<string, unknown> = {}
  private nativeSessionId?: string
  private boundSession?: { id: string; baseline: Readonly<Record<string, number>> | null }
  private countersBaseline: Readonly<Record<string, number>> | null = null
  private latestUsageCounters?: Readonly<Record<string, number>>
  private usageSampleCount = 0
  private rawEvidenceDigest = GENESIS_RAW_EVIDENCE_DIGEST
  private evidenceSeq = 0

  private observation?: RemoteObservationGate
  private catalogHash?: string
  private initialPreflightPassedAt?: number
  private admitted?: { authority: string; lease: string; payload: ModelAuthorityPayload; turnKey: string }
  private financeTurn?: RemotePoolFinanceTurn
  private expiry?: ReturnType<typeof setTimeout>

  constructor(options: RemotePoolRelayOptions) {
    assertRemotePoolBinding(options.binding)
    this.binding = Object.freeze({ ...options.binding })
    this.keys = options.keys
    this.host = options.host
    this.spec = options.spec
    this.journalDir = options.journalDir
    this.finance = options.finance
    this.initialPreflightPassedAt = options.initialPreflightPassedAt
    this.ownsWorker = !options.worker
    this.worker = options.worker ?? new DriverWorkerClient({ registryPath: options.spec.registryPath })
    this.onNativeSession = options.onNativeSession ?? (async () => {})
    this.onRemoteStart = options.onRemoteStart ?? (async () => {})
    this.observeFrame = options.observeFrame
    this.toolAckTimeoutMs = options.toolAckTimeoutMs
    this.streamHeartbeatMs =
      typeof options.streamHeartbeatMs === 'number' &&
      Number.isFinite(options.streamHeartbeatMs) &&
      options.streamHeartbeatMs >= 50
        ? Math.floor(options.streamHeartbeatMs)
        : 15_000
    this.observationOptions = options.observationOptions
    this.sandboxDuplicateFaultMode =
      options.observationOptions?.testFaultAllowDuplicateClaim === true &&
      options.observationOptions?.allowTestBypassInTmp === true &&
      options.spec.manifest.root.startsWith('/tmp/oc-drvtest-')
    const initialUuid =
      typeof options.spec.driverContext?.initialSessionUuid === 'string'
        ? options.spec.driverContext.initialSessionUuid
        : undefined
    const probedCliVersion =
      typeof options.spec.verifiedProbe?.cliVersion === 'string' &&
      options.spec.verifiedProbe.cliVersion.length > 0
        ? options.spec.verifiedProbe.cliVersion
        : undefined
    this.masterNativeState = {
      expectedModel: options.spec.manifest.model,
      operationId: options.binding.operationId,
      ...(probedCliVersion ? { cliVersion: probedCliVersion } : {}),
      ...(initialUuid ? { sessionId: initialUuid } : {}),
      ...(options.spec.manifest.nativeSessionId ? { sessionId: options.spec.manifest.nativeSessionId } : {}),
    }
    this.stateEvents.setMaxListeners(64)
    this.acknowledgements.setMaxListeners(64)
    this.streamEvents.setMaxListeners(64)
    mkdirSync(this.journalDir, { recursive: true, mode: 0o700 })
    this.record('binding', { binding: this.binding, spec: this.spec })
  }

  get stopped(): boolean {
    return this.revoked
  }

  get fenceReason(): string | undefined {
    return this.firstCause
  }

  /**
   * SSE closes at turn_settled. A delayed interrupt reply is still available to /poll,
   * but must not pin a settled lane to the old slot after its terminal was served.
   */
  get idle(): boolean {
    const requiredSeq = this.settledTailSeq ?? this.outputSeq
    return !this.revoked && !this.starting && !this.active && !this.recyclingApp && this.servedSeq >= requiredSeq
  }

  private record(kind: string, value: unknown): void {
    const file = join(this.journalDir, `${String(++this.recordSeq).padStart(8, '0')}-${kind}.json`)
    const fd = openSync(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600)
    try {
      writeFileSync(fd, JSON.stringify(value))
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    const dirFd = openSync(this.journalDir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
    try {
      fsyncSync(dirFd)
    } finally {
      closeSync(dirFd)
    }
  }

  private appendEvidence(channel: 'native_stdout' | 'native_stdin' | 'fixed_mcp', rawBytes: Uint8Array | string): void {
    this.rawEvidenceDigest = advanceRawEvidenceDigest(this.rawEvidenceDigest, {
      channel,
      seq: ++this.evidenceSeq,
      rawBytes,
    })
  }

  private enqueueStateOp<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.stateQueue.then(fn)
    this.stateQueue = next.then(
      () => {},
      () => {},
    )
    return next
  }

  private fence(reason: string, detail?: RemoteObservationFenceDetail): void {
    if (this.revoked) return
    const codeMatch = /^([A-Z][A-Z0-9_]+)(?::([A-Za-z0-9_:-]{1,128}))?$/.exec(reason)
    const normalized = codeMatch ? codeMatch[1]! : 'REMOTE_RELAY_FENCED'
    const subReason = codeMatch?.[2]
    const effectiveDetail =
      detail ?? (this.observation?.fenceCode === normalized ? this.observation.fenceDetail : undefined)
    this.firstCause = normalized
    try {
      this.record('fence', {
        code: normalized,
        detail: reason,
        ...(subReason ? { subReason } : {}),
        ...(effectiveDetail?.itemType ? { disallowedItemType: effectiveDetail.itemType } : {}),
        ...(effectiveDetail?.itemReason ? { disallowedItemReason: effectiveDetail.itemReason } : {}),
      })
    } catch {
      // Preserve revoked flag even if disk fails.
    }
    this.revoked = true
    this.observation?.revoke(normalized, effectiveDetail)
    for (const [cmdId, waiter] of this.pendingControlReplies) {
      clearTimeout(waiter.timer)
      this.pendingControlReplies.delete(cmdId)
      waiter.reject(new Error(normalized))
    }
    this.stateEvents.emit('change')
    this.acknowledgements.emit('change')
    void this.stop().catch(() => {})
  }

  private assertScope(v: Record<string, unknown>, allowExpired = false): void {
    const b = this.binding
    remotePoolNeed(
      typeof v.capability === 'string' &&
        /^[a-f0-9]{64}$/.test(v.capability) &&
        timingSafeEqual(Buffer.from(v.capability), Buffer.from(b.capability)) &&
        v.operationId === b.operationId &&
        v.sessionKey === b.sessionKey &&
        v.uid === b.uid &&
        v.containerDbId === b.containerDbId &&
        v.dockerId === b.dockerId &&
        v.generation === b.generation &&
        v.driverId === b.driverId &&
        v.engineId === b.engineId &&
        (allowExpired || b.expiresAt > Date.now()),
      'REMOTE_SCOPE_REJECTED',
    )
    if (!allowExpired && this.revoked) {
      throw new Error(this.firstCause ?? 'REMOTE_RELAY_FENCED')
    }
  }

  private verifyAuthorityAndLease(authority: string, lease: string, allowExpiredAuthority = false): ModelAuthorityPayload {
    const a = verifyAuthority(authority, this.keys, Date.now(), { allowExpired: allowExpiredAuthority })
    assertLeaseMatchesAuthority(verifyTurnLease(lease, this.keys, Date.now()), a)
    remotePoolNeed(
      a.engine === this.binding.authorityEngine &&
        a.canonicalModel === this.binding.canonicalModel &&
        String(a.uid) === this.binding.uid &&
        String(a.containerId) === this.binding.containerDbId &&
        sameRemoteExecutionBackend(a.executionBackend, remotePoolBackendOf(this.binding)),
      'REMOTE_AUTHORITY_SCOPE_MISMATCH',
    )
    return a
  }

  private armLeaseTimer(lease: string): void {
    clearTimeout(this.expiry)
    const expiresAt = verifyTurnLease(lease, this.keys, Date.now()).expiresAt
    const ms = Math.max(0, Math.min(expiresAt, this.binding.expiresAt) - Date.now())
    this.expiry = setTimeout(() => this.fence('REMOTE_LEASE_EXPIRED'), ms)
    this.expiry.unref()
  }

  private publish(frame: RemoteRelayedFrame): void {
    const bytes = Buffer.byteLength(JSON.stringify(frame), 'utf8')
    this.outputBytes += bytes
    remotePoolNeed(this.outputBytes <= MAX_OUTPUT_BYTES, 'REMOTE_OUTPUT_BACKPRESSURE')
    const row = { seq: ++this.outputSeq, frame }
    // Only a contiguous tail of interrupt replies can follow the drain boundary.
    if (frame.kind === 'turn_settled') {
      this.settledTailSeq = row.seq
    } else if (frame.kind !== 'control_reply' || frame.reply.commandKind !== 'interrupt') {
      this.settledTailSeq = undefined
    }
    this.output.push(row)
    this.streamEvents.emit('frame', row)
  }

  private countUndeliveredTools(): number {
    let count = 0
    for (const entry of this.tools.values()) {
      if (!entry.delivered) count += 1
    }
    return count
  }

  private trimStreamedOutputIfNeeded(lastSentSeq: number): void {
    if (this.outputBytes <= MAX_OUTPUT_BYTES / 2 || this.activeStreams.size !== 1) return
    const keepAfterSeq = Math.max(0, lastSentSeq - 64)
    const trimmed = this.output.filter((f) => f.seq > keepAfterSeq)
    if (trimmed.length === this.output.length) return
    this.output = trimmed
    this.outputBytes = Buffer.byteLength(JSON.stringify(this.output), 'utf8')
  }

  private checkNodeIdentity(row: Record<string, unknown>): void {
    remotePoolNeed(row?.version === 4, 'REMOTE_NODE_PROTOCOL_MISMATCH')
    for (const k of ['driverId', 'engineId', 'operationId', 'runId', 'generation', 'profileId', 'authEpoch'] as const) {
      remotePoolNeed(row[k] === this.spec.manifest[k], 'REMOTE_NODE_IDENTITY_MISMATCH')
    }
  }

  private async ensureDriverInfo(): Promise<DriverWorkerInfo> {
    if (this.driverInfo) return this.driverInfo
    const info = await this.worker.info(this.binding.driverId)
    remotePoolNeed(
      info.driverId === this.binding.driverId &&
        info.engineId === this.binding.engineId &&
        info.authorityEngine === this.binding.authorityEngine &&
        info.driverVersion === this.binding.driverVersion &&
        info.driverDigest === this.binding.driverDigest &&
        info.coreDigest === this.binding.coreDigest,
      'REMOTE_DRIVER_OR_CORE_DIGEST_MISMATCH',
    )
    this.driverInfo = info
    this.usagePolicy = info.usagePolicy
    return info
  }

  private async bindSessionFinance(
    nativeSessionId: string,
    newlyCreated: boolean,
  ): Promise<Readonly<Record<string, number>> | null> {
    const finance = this.financeTurn
    remotePoolNeed(finance !== undefined, 'REMOTE_FINANCE_TURN_MISSING')
    if (this.boundSession) {
      remotePoolNeed(this.boundSession.id === nativeSessionId, 'REMOTE_SESSION_REBIND_MISMATCH')
      return this.boundSession.baseline
    }
    const baseline = await finance.bindNativeThread(nativeSessionId, newlyCreated)
    remotePoolNeed(!this.revoked && this.financeTurn === finance, 'REMOTE_SESSION_BIND_REVOKED')
    if (this.usagePolicy?.mode === 'cumulative') {
      remotePoolNeed(baseline !== null, 'REMOTE_CUMULATIVE_BASELINE_MISSING')
    }
    this.boundSession = { id: nativeSessionId, baseline }
    return baseline
  }

  private openSocket(opts?: { readonly deferFenceOnExitUnknown?: boolean }): Promise<void> {
    const socket = (this.socket = this.host.open('tool-socket'))
    return new Promise((resolve, reject) => {
      let ready = false
      let settled = false
      const cleanup = () => {
        clearTimeout(timer)
        this.stateEvents.removeListener('change', onRevoked)
      }
      const fail = (err: Error, deferFence = false) => {
        cleanup()
        if (!settled) {
          settled = true
          reject(err)
        }
        try {
          socket.kill('SIGKILL')
        } catch (killErr) {
          void killErr
        }
        if (!deferFence) {
          this.fence(relayErrorCode(err))
        }
      }
      const onRevoked = () => {
        if (!ready && this.revoked) {
          fail(new Error(this.firstCause ?? 'REMOTE_RELAY_FENCED'))
        }
      }
      const timer = setTimeout(() => fail(new Error('REMOTE_TOOL_SOCKET_TIMEOUT')), 30_000)
      timer.unref()
      this.stateEvents.on('change', onRevoked)
      if (this.revoked) {
        onRevoked()
        return
      }
      readJsonLines(
        socket,
        (row: Record<string, any>) => {
          this.observeFrame?.('tool', row)
          if (!ready && row?.kind === 'error' && isRemoteResourceCode(row.code)) {
            const memErr = nodeMemoryError(row.activeSessions, row.code)
            this.nodeAdmissionRefused = row.code
            throw memErr
          }
          if (!ready && row?.kind === 'error' && row.code === REMOTE_NODE_PROFILE_CAPACITY_EXHAUSTED) {
            const capErr = nodeProfileCapacityError(row.cap, row.capDrift)
            this.nodeAdmissionRefused = REMOTE_NODE_PROFILE_CAPACITY_EXHAUSTED
            throw capErr
          }
          remotePoolNeed(
            !this.revoked &&
              row?.version === 4 &&
              row.driverId === this.binding.driverId &&
              row.engineId === this.binding.engineId,
            'REMOTE_SOCKET_FRAME_INVALID',
          )
          if (!ready) {
            remotePoolNeed(
              row.kind === 'socket-ready' &&
                row.operationId === this.binding.operationId &&
                row.runId === this.binding.runId &&
                row.generation === this.binding.generation,
              'REMOTE_SOCKET_READY_INVALID',
            )
            ready = true
            settled = true
            cleanup()
            resolve()
            return
          }
          if (
            row.kind === 'socket-error' &&
            typeof row.code === 'string' &&
            /^REMOTE_SOCKET_[A-Z0-9_]+$/.test(row.code)
          ) {
            throw new Error(row.code)
          }
          if (row.kind === 'tool-cancel') {
            this.handleToolSocketCancel(row)
            return
          }
          remotePoolNeed(
            row.kind === 'tool-request' && row.seq === ++this.socketSeq && typeof row.body === 'string',
            'REMOTE_SOCKET_REQUEST_INVALID',
          )
          const rawBytes = Buffer.from(row.body, 'base64')
          remotePoolNeed(
            rawBytes.length > 0 && rawBytes.length <= MAX_TOOL_BODY_BYTES && rawBytes.toString('base64') === row.body,
            'REMOTE_SOCKET_BODY_INVALID',
          )
          void this.handleToolSocketRequest(rawBytes, row.seq).catch((e: unknown) => {
            this.fence(e instanceof Error ? e.message : 'REMOTE_SOCKET_GATE_FAILED')
          })
        },
        fail,
      )
      socket.once('close', () => {
        if (!this.revoked) {
          fail(
            new Error('REMOTE_TOOL_SOCKET_EXIT_UNKNOWN'),
            !ready && opts?.deferFenceOnExitUnknown === true,
          )
        }
      })
    })
  }

  private openApp(): Promise<void> {
    this.appSeq = 0
    const app = (this.app = this.host.open('launch'))
    return new Promise((resolve, reject) => {
      let ready = false
      let settled = false
      const cleanup = () => {
        clearTimeout(timer)
        this.stateEvents.removeListener('change', onRevoked)
      }
      const fail = (err: Error) => {
        cleanup()
        if (!settled) {
          settled = true
          reject(err)
        }
        try {
          app.kill('SIGKILL')
        } catch (killErr) {
          void killErr
        }
        this.fence(relayErrorCode(err))
      }
      const onRevoked = () => {
        if (!ready && this.revoked) {
          fail(new Error(this.firstCause ?? 'REMOTE_RELAY_FENCED'))
        }
      }
      const timer = setTimeout(() => fail(new Error('REMOTE_APP_READY_TIMEOUT')), 30_000)
      timer.unref()
      this.stateEvents.on('change', onRevoked)
      if (this.revoked) {
        onRevoked()
        return
      }
      readJsonLines(
        app,
        (row: Record<string, any>) => {
          if (this.app !== app) return
          this.observeFrame?.('app', row)
          remotePoolNeed(!this.revoked && row?.seq === ++this.appSeq, 'REMOTE_APP_SEQ_INVALID')
          this.checkNodeIdentity(row)
          if (!ready) {
            if (row.kind === 'error' && isRemoteResourceCode(row.code)) {
              const memErr = nodeMemoryError(row.activeSessions, row.code)
              this.nodeAdmissionRefused = row.code
              throw memErr
            }
            if (row.kind === 'error' && row.code === REMOTE_NODE_PROFILE_CAPACITY_EXHAUSTED) {
              const capErr = nodeProfileCapacityError(row.cap, row.capDrift)
              this.nodeAdmissionRefused = REMOTE_NODE_PROFILE_CAPACITY_EXHAUSTED
              throw capErr
            }
            remotePoolNeed(row.kind === 'ready', row.kind === 'error' ? String(row.code) : 'REMOTE_APP_READY_INVALID')
            ready = true
            settled = true
            cleanup()
            this.record('ready', row)
            resolve()
            return
          }
          if (row.kind === 'stderr') return
          if (row.kind === 'error') {
            throw new Error(typeof row.code === 'string' ? row.code : 'REMOTE_NODE_POLICY_REJECTED')
          }
          remotePoolNeed(
            row.kind === 'stdout' &&
              Number.isSafeInteger(row.frameSeq) &&
              typeof row.frameSha256 === 'string' &&
              typeof row.rawB64 === 'string',
            'REMOTE_APP_STDOUT_INVALID',
          )
          const rawBytes = Buffer.from(row.rawB64, 'base64')
          remotePoolNeed(
            rawBytes.toString('base64') === row.rawB64 &&
              createHash('sha256').update(rawBytes).digest('hex') === row.frameSha256,
            'REMOTE_APP_STDOUT_HASH_MISMATCH',
          )
          void this.enqueueStateOp(() => this.processNativeStdout(row.frameSeq as number, rawBytes)).catch(
            (e: unknown) => {
              this.fence(e instanceof Error ? e.message : 'REMOTE_NATIVE_DECODE_FAILED')
            },
          )
        },
        (err: Error) => {
          if (this.app !== app) return
          fail(err)
        },
      )
      app.once('close', () => {
        if (!this.revoked && this.app === app) fail(new Error('REMOTE_HOST_EXIT_UNKNOWN'))
      })
    })
  }

  private async recycleWarmApp(allowDuringAdmit = false): Promise<{ appStopped: true; noHostEffect?: boolean }> {
    remotePoolNeed(
      !this.revoked &&
        !this.recyclingApp &&
        (allowDuringAdmit || (!this.active && !this.starting && !this.admitting)),
      'REMOTE_RECYCLE_BUSY',
    )
    if (!this.launched || this.appRecycled) {
      return { appStopped: true as const, noHostEffect: true }
    }
    remotePoolNeed(
      typeof this.host.recycleApp === 'function' && typeof this.host.reprovisionApp === 'function',
      'REMOTE_APP_RECYCLE_UNSUPPORTED',
    )
    this.recyclingApp = true
    const oldApp = this.app
    this.app = undefined
    try {
      const proof = await this.host.recycleApp()
      try {
        oldApp?.stdin.end()
      } catch {
        /* ignore broken pipe */
      }
      try {
        oldApp?.kill('SIGKILL')
      } catch {
        /* ignore already exited */
      }
      await this.stateQueue.catch(() => {})
      remotePoolNeed(proof.appStopped === true && !this.revoked, 'REMOTE_APP_STOP_UNPROVEN')
      this.appRecycled = true
      this.warmSessionReady = false
      this.launchedInstructions = undefined
      this.launchedEffort = undefined
      const initialUuid =
        typeof this.spec.driverContext?.initialSessionUuid === 'string'
          ? this.spec.driverContext.initialSessionUuid
          : undefined
      const prevConcreteModel =
        typeof this.masterNativeState.resolvedConcreteModel === 'string'
          ? this.masterNativeState.resolvedConcreteModel
          : undefined
      const probedCliVersion =
        typeof this.spec.verifiedProbe?.cliVersion === 'string' &&
        this.spec.verifiedProbe.cliVersion.length > 0
          ? this.spec.verifiedProbe.cliVersion
          : undefined
      this.masterNativeState = {
        expectedModel: this.spec.manifest.model,
        operationId: this.binding.operationId,
        ...(probedCliVersion ? { cliVersion: probedCliVersion } : {}),
        ...(initialUuid ? { sessionId: initialUuid } : {}),
        ...(this.nativeSessionId ? { sessionId: this.nativeSessionId } : {}),
        ...(prevConcreteModel ? { resolvedConcreteModel: prevConcreteModel } : {}),
      }
      this.record('app-recycled', {
        nativeSessionId: this.nativeSessionId ?? null,
        noHostEffect: Boolean(proof.noHostEffect),
      })
      return {
        appStopped: true as const,
        ...(proof.noHostEffect ? { noHostEffect: true } : {}),
      }
    } catch (err) {
      try {
        oldApp?.kill('SIGKILL')
      } catch {
        /* ignore already exited */
      }
      this.fence(err instanceof Error ? err.message : 'REMOTE_APP_RECYCLE_FAILED')
      throw err
    } finally {
      this.recyclingApp = false
    }
  }

  private handleToolSocketCancel(row: Record<string, unknown>): void {
    applyRelayToolCancel({
      parsed: parseToolCancelFrame(row), active: this.active, localStopped: this.localStopped,
      tools: this.tools, pendingCancels: this.pendingCancels,
      record: (kind, val) => this.record(kind, val), publish: (frame) => this.publish(frame),
      emitStateChange: () => { this.stateEvents.emit('change') },
    })
  }

  private async handleToolSocketRequest(rawBytes: Buffer, seq: number): Promise<void> {
    remotePoolNeed(!this.localStopped && this.active && this.dispatching, 'REMOTE_TOOL_OUTSIDE_ACTIVE_TURN')
    assertToolInflightCapacity(this.tools)
    this.appendEvidence('fixed_mcp', rawBytes)
    const { wireBody, pendingReq } = decodeValidatedToolRequestWireBody({
      rawBytes, binding: this.binding, tools: this.tools, sandboxDuplicateFaultMode: this.sandboxDuplicateFaultMode,
    })
    this.record('tool-attempt', wireBody)
    this.pendingToolSocketRequests += 1
    try {
      await this.observation!.authorize({
        ...pendingReq,
        operationId: String(wireBody.operationId), generation: String(wireBody.generation),
        profileId: String(wireBody.profileId), authEpoch: String(wireBody.authEpoch),
      })
      remotePoolNeed(!this.revoked && !this.localStopped && this.admitted !== undefined, 'REMOTE_TOOL_REVOKED')
      this.verifyAuthorityAndLease(this.admitted.authority, this.admitted.lease, true)
      const toolMapKey =
        this.sandboxDuplicateFaultMode && this.tools.has(pendingReq.callId)
          ? `${pendingReq.callId}#dup${seq}`
          : pendingReq.callId
      const entry: PendingToolState = { seq, wireBody, request: pendingReq, delivered: false, acknowledged: false }
      this.tools.set(toolMapKey, entry)
      reconcilePendingToolCancel({
        entry, pendingCancels: this.pendingCancels,
        record: (kind, val) => this.record(kind, val), publish: (frame) => this.publish(frame),
        emitStateChange: () => { this.stateEvents.emit('change') },
      })
      if (!entry.delivered) {
        this.streamEvents.emit('tool', {
          callId: entry.request.callId,
          pending: this.countUndeliveredTools(),
        })
      }
    } finally {
      this.pendingToolSocketRequests -= 1
      this.acknowledgements.emit('change')
    }
  }

  private async dispatchCommand(
    command: RemoteDriverCommand,
    opts: { publishReplies: boolean; waitReply: boolean; timeoutMs?: number },
  ): Promise<RemoteControlReply | undefined> {
    let waiterPromise: Promise<RemoteControlReply> | undefined
    const immediate = await this.enqueueStateOp(async () => {
      remotePoolNeed(!this.revoked && this.app !== undefined, 'REMOTE_COMMAND_LANE_CLOSED')
      const encoded = await this.worker.encode(this.binding.driverId, command, this.masterNativeState)
      this.masterNativeState = encoded.nextNativeState
      for (const line of encoded.lines) {
        this.appendEvidence('native_stdin', `${line}\n`)
      }
      const matchImm = encoded.immediateControlReplies.find((r) => r.commandId === command.commandId)
      if (command.kind === 'newTurn' && matchImm?.ok) {
        this.newTurnAcked = true
        if (typeof matchImm.nativeTurnId === 'string') {
          this.activeNativeTurnId = matchImm.nativeTurnId
        }
      }
      if (opts.waitReply && !matchImm) {
        waiterPromise = new Promise<RemoteControlReply>((resolve, reject) => {
          const timer = setTimeout(() => {
            this.pendingControlReplies.delete(command.commandId)
            reject(new Error('REMOTE_CONTROL_REPLY_TIMEOUT'))
          }, opts.timeoutMs ?? 20_000)
          timer.unref()
          this.pendingControlReplies.set(command.commandId, { resolve, reject, timer })
        })
      }
      this.record('command', command)
      this.app.stdin.write(`${JSON.stringify({ kind: 'command', command })}\n`)
      if (opts.publishReplies) {
        for (const r of encoded.immediateControlReplies) {
          this.publish({ kind: 'control_reply', reply: r })
        }
      }
      return matchImm
    })
    if (immediate) return immediate
    if (waiterPromise) return await waiterPromise
    return undefined
  }

  private async processNativeStdout(frameSeq: number, rawBytes: Buffer): Promise<void> {
    remotePoolNeed(!this.revoked && this.admitted !== undefined, 'REMOTE_STDOUT_WITHOUT_ADMISSION')
    this.appendEvidence('native_stdout', rawBytes)
    const prevActiveTurnId = this.masterNativeState.activeTurnId
    const decoded = await this.worker.decode(this.binding.driverId, {
      channel: 'native',
      frameSeq,
      rawBytes,
      nativeState: this.masterNativeState,
      envelope: {
        operationId: this.binding.operationId,
        generation: this.binding.generation,
        profileId: this.binding.profileId,
        authEpoch: this.binding.authEpoch,
        authorityTurnId: this.admitted.payload.authorityTurnId,
        ...(this.nativeSessionId ? { nativeSessionId: this.nativeSessionId } : {}),
      },
      eventSeqStart: this.securityEventSeq + 1,
    })
    this.masterNativeState = decoded.nextNativeState
    this.securityEventSeq += decoded.securityEvents.length
    if (typeof this.masterNativeState.activeTurnId === 'string') {
      this.activeNativeTurnId = this.masterNativeState.activeTurnId
    }
    if (this.masterNativeState.activeTurnId !== prevActiveTurnId) {
      this.stateEvents.emit('change')
    }

    for (const reply of decoded.controlReplies) {
      if (reply.commandKind === 'newTurn' && reply.ok) {
        this.newTurnAcked = true
        if (typeof reply.nativeTurnId === 'string') {
          this.activeNativeTurnId = reply.nativeTurnId
        }
        this.stateEvents.emit('change')
      }
      const waiter = this.pendingControlReplies.get(reply.commandId)
      if (waiter) {
        clearTimeout(waiter.timer)
        this.pendingControlReplies.delete(reply.commandId)
        if (reply.ok) waiter.resolve(reply)
        else waiter.reject(new Error(reply.errorCode ?? 'REMOTE_CONTROL_COMMAND_FAILED'))
      } else {
        this.publish({ kind: 'control_reply', reply })
      }
    }

    for (const item of decoded.presentation) {
      this.publish({ kind: 'presentation', item })
    }

    for (const ev of decoded.securityEvents) {
      const p = ev.payload

      // Handle duplicate terminal replay (`cc` emits usage+turnTerminal with sampleId===terminalId).
      if (!this.active && p.kind === 'usage' && this.settledTerminals.has(p.sampleId)) {
        const prior = this.settledTerminals.get(p.sampleId)!
        remotePoolNeed(isDeepStrictEqual(p.rawCounters, prior.countersFinal), 'REMOTE_TERMINAL_CONFLICT')
        this.record('duplicate-usage', { sampleId: p.sampleId })
        continue
      }
      if (p.kind === 'turnTerminal' && this.settledTerminals.has(p.terminalId)) {
        const prior = this.settledTerminals.get(p.terminalId)!
        const candidateHash = remoteCanonicalSha256({
          terminalId: p.terminalId,
          status: p.status,
          ...(p.errorCode ? { errorCode: p.errorCode } : {}),
        })
        remotePoolNeed(candidateHash === prior.canonicalHash, 'REMOTE_TERMINAL_CONFLICT')
        this.record('duplicate-terminal', { terminalId: p.terminalId })
        continue
      }

      this.observation!.ingestSecurityEvent(ev)
      if (ev.nativeSessionId && ev.nativeSessionId !== 'unassigned' && !this.nativeSessionId) {
        this.nativeSessionId = ev.nativeSessionId
      }

      if (p.kind === 'toolCallObserved') {
        if (p.phase === 'started') this.observedTurnCallIds.add(p.callId)
        else await verifyObservedToolCompleted({ callId: p.callId, tools: this.tools, stateEvents: this.stateEvents, isRevoked: () => this.revoked })
      } else if (p.kind === 'usage') {
        remotePoolNeed(this.usagePolicy !== undefined && p.semanticsId === this.usagePolicy.semanticsId, 'REMOTE_USAGE_SEMANTICS_MISMATCH')
        if (!this.dispatching || p.scopeId === 'resume_replay') {
          remotePoolNeed(
            this.usagePolicy.mode === 'cumulative' &&
              this.countersBaseline !== null &&
              isDeepStrictEqual(p.rawCounters, this.countersBaseline),
            'REMOTE_USAGE_REPLAY_UNPROVEN',
          )
          this.record('usage-replay', { sampleId: p.sampleId })
          continue
        }
        const compareBase =
          this.usagePolicy.mode === 'cumulative'
            ? (this.latestUsageCounters ?? this.countersBaseline)
            : null
        normalizeUsageWithPolicy(this.usagePolicy, p.rawCounters, compareBase)
        this.latestUsageCounters = p.rawCounters
        this.usageSampleCount += 1
      }

      this.publish({ kind: 'security', event: ev })

      if (p.kind === 'turnTerminal') {
        await this.settleTerminal(p.terminalId, p.status, p.errorCode)
      }
    }
  }

  private zeroPerTurnCounters(policy: RemoteDriverUsagePolicy): Readonly<Record<string, number>> {
    const out: Record<string, number> = {
      [policy.inputField]: 0,
      [policy.outputField]: 0,
    }
    if (policy.cacheReadField) out[policy.cacheReadField] = 0
    if (policy.cacheWriteField) out[policy.cacheWriteField] = 0
    if (policy.reasoningField) out[policy.reasoningField] = 0
    return Object.freeze(out)
  }

  private async settleTerminal(
    terminalId: string,
    nativeStatus: 'success' | 'error' | 'interrupted',
    errorCode?: string,
  ): Promise<void> {
    remotePoolNeed(
      this.active &&
        this.dispatching &&
        this.financeTurn !== undefined &&
        this.admitted !== undefined &&
        this.nativeSessionId !== undefined &&
        this.usagePolicy !== undefined,
      'REMOTE_TERMINAL_OUTSIDE_DISPATCHED_TURN',
    )
    if (nativeStatus === 'success') {
      remotePoolNeed(this.usageSampleCount > 0 && this.latestUsageCounters !== undefined, 'REMOTE_MISSING_USAGE_SAMPLE')
    }
    await waitRelayToolAcknowledgements({
      tools: this.tools, acknowledgements: this.acknowledgements, isRevoked: () => this.revoked,
      getPendingToolSocketRequests: () => this.pendingToolSocketRequests, timeoutMs: this.toolAckTimeoutMs,
    })
    if (nativeStatus === 'success') {
      verifyObservedToolsAtTerminal({
        terminalId, observedTurnCallIds: this.observedTurnCallIds, tools: this.tools,
        pendingToolSocketRequests: this.pendingToolSocketRequests, record: (kind, val) => this.record(kind, val),
      })
    }

    const countersFinal =
      this.latestUsageCounters ??
      (this.usagePolicy.mode === 'cumulative'
        ? this.countersBaseline!
        : this.zeroPerTurnCounters(this.usagePolicy))

    const receipt: RemoteReceiptV4 = buildRemoteReceiptV4({
      engineId: this.binding.engineId,
      driverId: this.binding.driverId,
      driverVersion: this.binding.driverVersion,
      driverDigest: this.binding.driverDigest,
      uid: this.binding.uid,
      containerDbId: this.binding.containerDbId,
      dockerId: this.binding.dockerId,
      operationId: this.binding.operationId,
      runId: this.binding.runId,
      sessionKey: this.binding.sessionKey,
      canonicalModel: this.binding.canonicalModel,
      upstreamModel: this.spec.manifest.model,
      profileId: this.binding.profileId,
      authEpoch: this.binding.authEpoch,
      authorityTurnId: this.admitted.payload.authorityTurnId,
      turnKey: this.admitted.turnKey,
      requestId: this.financeTurn.requestId,
      nativeSessionId: this.nativeSessionId,
      terminalId,
      policy: this.usagePolicy,
      countersBaseline: this.usagePolicy.mode === 'cumulative' ? this.countersBaseline : null,
      countersFinal,
      nativeStatus,
      rawEvidenceDigest: this.rawEvidenceDigest,
      provenance: {
        generation: this.binding.generation,
        manifestHash: this.binding.manifestSha256,
        coreDigest: this.binding.coreDigest,
        probeFingerprint: this.binding.probeFingerprint,
      },
    })
    this.record('native-terminal', receipt)
    const outcome = await this.financeTurn.terminal(receipt)
    // Never publish a bare pending result. Only the finance port can attest
    // that the exact native receipt and its recovery journal committed together.
    const proof = outcome.state === 'proven' ? outcome : outcome.execution
    if (proof === undefined) {
      const failureStage =
        outcome.state === 'pending' && typeof outcome.failureStage === 'string' && /^[a-z0-9_]{1,64}$/.test(outcome.failureStage)
          ? outcome.failureStage
          : undefined
      const failureReason =
        outcome.state === 'pending' && typeof outcome.reason === 'string' && /^[A-Za-z0-9_]{1,64}$/.test(outcome.reason)
          ? outcome.reason
          : undefined
      this.record('terminal-billing-pending', {
        requestId: this.financeTurn.requestId,
        receiptDigest: receipt.receiptDigest,
        ...(failureStage ? { failureStage } : {}),
        ...(failureReason ? { reason: failureReason } : {}),
      })
      const subReason = [failureStage, failureReason].filter(Boolean).join(':')
      throw new Error(subReason ? `REMOTE_BILLING_PENDING:${subReason}` : 'REMOTE_BILLING_PENDING')
    }
    remotePoolNeed(
      proof.requestId === this.financeTurn.requestId &&
        (!this.admitted.payload.billingRequestId || proof.requestId === this.admitted.payload.billingRequestId) &&
        (outcome.state === 'proven' || outcome.execution?.receiptDigest === receipt.receiptDigest),
      'REMOTE_RECEIPT_CONFLICT',
    )
    this.record(outcome.state === 'proven' ? 'terminal-proven' : 'terminal-billing-deferred', {
      requestId: proof.requestId, receiptDigest: receipt.receiptDigest,
    })

    const canonicalHash = remoteCanonicalSha256({
      terminalId,
      status: nativeStatus,
      ...(errorCode ? { errorCode } : {}),
    })
    this.settledTerminals.set(terminalId, { canonicalHash, countersFinal })
    if (this.settledTerminals.size > 128) {
      const oldest = this.settledTerminals.keys().next().value
      if (oldest !== undefined) this.settledTerminals.delete(oldest)
    }

    clearTimeout(this.expiry)
    this.expiry = undefined
    this.localStopped = true
    this.observation!.endTurn()
    this.active = false
    this.dispatching = false
    this.newTurnAcked = false
    this.activeNativeTurnId = undefined
    this.stateEvents.emit('change')
    this.publish({ kind: 'turn_settled', receipt, outcome })
  }

  private admit(v: Record<string, unknown>): Promise<{
    ready: true
    seq: number
    nativeSessionId: string
    streamSupported: true
    warmSessionReused: boolean
    countersBaseline?: Readonly<Record<string, number>>
    threadUsageBaseline?: Readonly<Record<string, number>>
  }> {
    remotePoolNeed(!this.admitting, 'REMOTE_ADMIT_CONCURRENT')
    const run = this.admitTurn(v)
    this.admitting = run.then(
      () => {},
      () => {},
    )
    return run.finally(() => {
      this.admitting = undefined
    })
  }

  private ensureTurnObservation(
    tools: Array<{ name?: string; inputSchema?: { type?: string } }>,
    aliasSet: Set<string>,
  ): RemoteObservationGate {
    if (!this.observation) {
      const mergedSchemas = new Map<string, Record<string, unknown>>()
      for (const t of tools) {
        if (t.name && t.inputSchema && typeof t.inputSchema === 'object' && !Array.isArray(t.inputSchema)) {
          mergedSchemas.set(t.name, t.inputSchema as Record<string, unknown>)
        }
      }
      for (const [alias, schema] of this.observationOptions?.toolInputSchemas ?? []) {
        mergedSchemas.set(alias, schema)
      }
      const gateId = {
        operationId: this.binding.operationId,
        generation: this.binding.generation,
        profileId: this.binding.profileId,
        authEpoch: this.binding.authEpoch,
      }
      this.observation = new RemoteObservationGate(gateId, aliasSet, (r, detail) => this.fence(r, detail), {
        ...this.observationOptions,
        ...(mergedSchemas.size > 0 ? { toolInputSchemas: mergedSchemas } : {}),
      })
    }
    return this.observation
  }

  private async admitTurn(v: Record<string, unknown>): Promise<{
    ready: true
    seq: number
    nativeSessionId: string
    streamSupported: true
    warmSessionReused: boolean
    countersBaseline?: Readonly<Record<string, number>>
    threadUsageBaseline?: Readonly<Record<string, number>>
  }> {
    remotePoolNeed(!this.active && !this.starting && !this.revoked, 'REMOTE_ADMIT_BUSY_OR_CLOSED')
    remotePoolNeed(
      typeof v.authority === 'string' && typeof v.lease === 'string' && typeof v.turnKey === 'string' && /^[a-f0-9]{64}$/.test(v.turnKey),
      'REMOTE_ADMIT_TICKET_INVALID',
    )
    const a = this.verifyAuthorityAndLease(v.authority, v.lease, false)
    const signed = a.executionDescriptor.capabilityProfile
    if (signed.codexTurnEffort !== undefined || signed.codexServiceTier !== undefined) {
      remotePoolNeed(this.spec.manifest.model === this.binding.upstreamModel && this.spec.verifiedProbe,
        'REMOTE_CODEX_TURN_NOT_ALLOWED')
      validateRemoteCodexTurn(this.binding, signed, {
        effort: signed.codexTurnEffort,
        serviceTier: signed.codexServiceTier,
        probe: this.spec.verifiedProbe,
      })
    }
    remotePoolNeed(!this.usedAuthorities.has(a.authorityTurnId), 'REMOTE_AUTHORITY_REPLAYED')
    this.usedAuthorities.add(a.authorityTurnId)
    this.starting = true

    const catalog = v.catalog as { tools?: Array<{ name?: string; description?: string; inputSchema?: { type?: string } }> } | undefined
    remotePoolNeed(
      catalog &&
        Object.keys(catalog).join(',') === 'tools' &&
        Array.isArray(catalog.tools) &&
        catalog.tools.length > 0 &&
        catalog.tools.length <= REMOTE_DRIVER_CONTRACT.wire.maxToolsPerCatalog &&
        catalog.tools.every(
          (t) =>
            typeof t?.name === 'string' &&
            /^[A-Za-z0-9_-]{1,48}$/.test(t.name) &&
            typeof t.description === 'string' &&
            t.inputSchema?.type === 'object',
        ),
      'REMOTE_CATALOG_INVALID',
    )
    const aliasSet = new Set<string>(catalog.tools.map((t) => t.name!))
    remotePoolNeed(aliasSet.size === catalog.tools.length, 'REMOTE_CATALOG_DUPLICATE_TOOL')
    const catalogHash = remoteCanonicalSha256(catalog)
    remotePoolNeed(!this.catalogHash || this.catalogHash === catalogHash, 'REMOTE_CATALOG_DRIFT_ON_LANE')
    this.catalogHash = catalogHash

    const instructions = typeof v.instructions === 'string' ? v.instructions : undefined
    remotePoolNeed(
      instructions === undefined || (!instructions.includes('\u0000') && Buffer.byteLength(instructions, 'utf8') <= 1024 * 1024),
      'REMOTE_INSTRUCTIONS_INVALID',
    )
    remotePoolNeed(
      v.effort === undefined || (typeof v.effort === 'string' && v.effort.trim().length > 0),
      'REMOTE_ADMIT_EFFORT_INVALID',
    )
    const effort = normalizeRemoteEffort(v.effort)

    const info = await this.ensureDriverInfo()
    this.epoch += 1
    this.usedCommandIds.clear()
    this.tools.clear()
    this.pendingCancels.clear()
    this.observedTurnCallIds.clear()
    this.pendingToolSocketRequests = 0
    this.turnHostAttempted = false
    this.dispatching = false
    this.newTurnAcked = false
    this.activeNativeTurnId = undefined
    this.financeTurn = undefined
    this.boundSession = undefined
    this.countersBaseline = null
    this.latestUsageCounters = undefined
    this.usageSampleCount = 0
    this.rawEvidenceDigest = GENESIS_RAW_EVIDENCE_DIGEST
    this.evidenceSeq = 0

    this.financeTurn = await this.finance.admit({
      binding: this.binding,
      authorityEnvelope: v.authority,
      leaseEnvelope: v.lease,
      sessionKey: this.binding.sessionKey,
      turnKey: v.turnKey,
      usagePolicy: info.usagePolicy,
    })
    if (a.billingRequestId) {
      remotePoolNeed(this.financeTurn.requestId === a.billingRequestId, 'REMOTE_BILLING_REQUEST_MISMATCH')
    }
    this.admitted = { authority: v.authority, lease: v.lease, payload: a, turnKey: v.turnKey }
    remotePoolNeed(!this.revoked, 'REMOTE_REVOKED_DURING_ADMIT')
    await this.onRemoteStart()
    remotePoolNeed(!this.revoked, 'REMOTE_REVOKED_DURING_ADMIT')
    await this.financeTurn.beforeHostStart()
    remotePoolNeed(!this.revoked, 'REMOTE_REVOKED_DURING_ADMIT')
    this.record('admission', { authority: v.authority, lease: v.lease, turnKey: v.turnKey, catalogHash })
    const observation = this.ensureTurnObservation(catalog.tools, aliasSet)
    observation.beginTurn()
    this.armLeaseTimer(v.lease)
    let warmSessionReused = false
    try {
    if (!this.launched) {
      const preflightAgeMs =
        typeof this.initialPreflightPassedAt === 'number'
          ? Date.now() - this.initialPreflightPassedAt
          : Number.POSITIVE_INFINITY
      this.initialPreflightPassedAt = undefined
      if (!(preflightAgeMs >= 0 && preflightAgeMs < INITIAL_PREFLIGHT_REUSE_TTL_MS)) {
        const pre = await this.host.preflight()
        if (!pre.memoryOk) {
          const reason =
            pre.code === 'REMOTE_NODE_TASKS_EXHAUSTED'
              ? 'REMOTE_NODE_TASKS_EXHAUSTED'
              : 'REMOTE_NODE_MEMORY_EXHAUSTED'
          this.nodeAdmissionRefused = reason
          throw nodeMemoryError(pre.activeSessions, reason)
        }
      }
      this.launched = true
      this.turnHostAttempted = true
      this.localStopped = false
      try {
        await this.host.provision(catalog, instructions !== undefined ? { systemPrompt: instructions } : undefined)
      } catch (err) {
        const mem = memoryRejection(err)
        if (mem && (mem.error === 'REMOTE_NODE_MEMORY_EXHAUSTED' || mem.error === 'REMOTE_NODE_TASKS_EXHAUSTED')) {
          this.nodeAdmissionRefused = mem.error
        }
        throw err
      }
      remotePoolNeed(!this.revoked, 'REMOTE_REVOKED_AFTER_PROVISION')
      let appSettled = false
      let peerGraceTimer: ReturnType<typeof setTimeout> | undefined
      const socketPromise = this.openSocket({ deferFenceOnExitUnknown: true }).catch((err) => {
        if (!appSettled && err instanceof Error && err.message === 'REMOTE_TOOL_SOCKET_EXIT_UNKNOWN') {
          peerGraceTimer = setTimeout(() => {
            if (!appSettled && !this.revoked) {
              this.fence('REMOTE_TOOL_SOCKET_EXIT_UNKNOWN')
            }
          }, PEER_STRUCTURED_ERROR_GRACE_MS)
        }
        throw err
      })
      const appPromise = this.openApp().finally(() => {
        appSettled = true
        if (peerGraceTimer) {
          clearTimeout(peerGraceTimer)
          peerGraceTimer = undefined
        }
      })
      const [socketOutcome, appOutcome] = await Promise.allSettled([
        socketPromise,
        appPromise,
      ])
      if (peerGraceTimer) {
        clearTimeout(peerGraceTimer)
        peerGraceTimer = undefined
      }
      const openFailure = pickParallelOpenFailure(socketOutcome, appOutcome)
      if (openFailure !== undefined) {
        this.fence(relayErrorCode(openFailure))
        throw openFailure
      }
      remotePoolNeed(!this.revoked, 'REMOTE_REVOKED_AFTER_APP')

      const initReply = await this.dispatchCommand(
        {
          kind: 'initialize',
          commandId: `init-${this.epoch}`,
          model: this.spec.manifest.model,
          ...(instructions !== undefined ? { instructions } : {}),
          ...(effort !== undefined ? { effort } : {}),
        },
        { publishReplies: false, waitReply: true },
      )
      remotePoolNeed(initReply?.ok === true, 'REMOTE_INITIALIZE_FAILED')

      const preboundSessionId = this.spec.manifest.nativeSessionId
      if (preboundSessionId) {
        this.nativeSessionId = preboundSessionId
        observation.bindSession(preboundSessionId)
        this.countersBaseline = await this.bindSessionFinance(preboundSessionId, false)
      }
      const resumeReply = await this.dispatchCommand(
        {
          kind: 'resume', commandId: `resume-${this.epoch}`, model: this.spec.manifest.model,
          nativeSessionId: preboundSessionId ?? 'new',
          ...(instructions !== undefined ? { instructions } : {}),
          ...(effort !== undefined ? { effort } : {}),
        },
        { publishReplies: false, waitReply: true },
      )
      remotePoolNeed(
        resumeReply?.ok === true &&
          typeof resumeReply.nativeSessionId === 'string' &&
          resumeReply.nativeSessionId.length > 0 &&
          (!preboundSessionId || resumeReply.nativeSessionId === preboundSessionId),
        'REMOTE_RESUME_FAILED',
      )
      if (!preboundSessionId) {
        this.nativeSessionId = resumeReply.nativeSessionId
        observation.bindSession(this.nativeSessionId)
        this.countersBaseline = await this.bindSessionFinance(this.nativeSessionId, true)
      }
      await this.onNativeSession(this.nativeSessionId!)
      this.appRecycled = false
      this.warmSessionReady = true
      this.launchedInstructions = instructions
      this.launchedEffort = effort
    } else {
      remotePoolNeed(typeof this.nativeSessionId === 'string', 'REMOTE_WARM_LANE_WITHOUT_SESSION')
      this.countersBaseline = await this.bindSessionFinance(this.nativeSessionId, false)
      this.localStopped = false
      const needsAppRelaunch = this.appRecycled || instructions !== this.launchedInstructions
      const canReuseWarmSession =
        this.warmSessionReady &&
        !needsAppRelaunch &&
        effort === this.launchedEffort &&
        this.app !== undefined
      if (needsAppRelaunch) {
        if (!this.appRecycled) {
          await this.recycleWarmApp(true)
        }
        remotePoolNeed(typeof this.host.reprovisionApp === 'function', 'REMOTE_APP_RECYCLE_UNSUPPORTED')
        this.turnHostAttempted = true
        await this.host.reprovisionApp(catalog, {
          ...(instructions !== undefined ? { systemPrompt: instructions } : {}),
          nativeSessionId: this.nativeSessionId,
          transcriptExists: this.dispatchedTurnsCount > 0,
        })
        remotePoolNeed(!this.revoked, 'REMOTE_REVOKED_AFTER_REPROVISION')
        await this.openApp()
        remotePoolNeed(!this.revoked, 'REMOTE_REVOKED_AFTER_APP')
        const initReply = await this.dispatchCommand(
          {
            kind: 'initialize',
            commandId: `init-${this.epoch}`,
            model: this.spec.manifest.model,
            ...(instructions !== undefined ? { instructions } : {}),
            ...(effort !== undefined ? { effort } : {}),
          },
          { publishReplies: false, waitReply: true },
        )
        remotePoolNeed(initReply?.ok === true, 'REMOTE_INITIALIZE_FAILED')
      }
      if (!canReuseWarmSession) {
        const resumeReply = await this.dispatchCommand(
          {
            kind: 'resume',
            commandId: `resume-${this.epoch}`,
            model: this.spec.manifest.model,
            nativeSessionId: this.nativeSessionId,
            ...(instructions !== undefined ? { instructions } : {}),
            ...(effort !== undefined ? { effort } : {}),
          },
          { publishReplies: false, waitReply: true },
        )
        remotePoolNeed(
          resumeReply?.ok === true && resumeReply.nativeSessionId === this.nativeSessionId,
          'REMOTE_WARM_RESUME_FAILED',
        )
      }
      this.appRecycled = false
      this.warmSessionReady = true
      this.launchedInstructions = instructions
      this.launchedEffort = effort
      warmSessionReused = canReuseWarmSession
    }

    remotePoolNeed(!this.revoked && typeof this.nativeSessionId === 'string', 'REMOTE_ADMIT_REVOKED')
    this.starting = false
    this.active = true
    this.localStopped = false
    return {
      ready: true,
      seq: this.outputSeq,
      nativeSessionId: this.nativeSessionId,
      streamSupported: true,
      warmSessionReused,
      ...(this.countersBaseline !== null
        ? {
            countersBaseline: this.countersBaseline,
            threadUsageBaseline: this.countersBaseline,
          }
        : {}),
    }
    } catch (err) {
      clearTimeout(this.expiry)
      this.expiry = undefined
      throw err
    }
  }

  private waitForNewTurnAckOrSettle(timeoutMs = 2_000): Promise<void> {
    if (!this.active || this.newTurnAcked) return Promise.resolve()
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer)
        this.stateEvents.removeListener('change', check)
        resolve()
      }
      const check = () => {
        if (!this.active || this.revoked || this.newTurnAcked) done()
      }
      const timer = setTimeout(done, timeoutMs)
      timer.unref()
      this.stateEvents.on('change', check)
      check()
    })
  }

  private async handleClientCommand(rawCommand: unknown): Promise<Record<string, unknown>> {
    remotePoolNeed(
      this.active && !this.revoked && this.app !== undefined && this.admitted !== undefined && typeof this.nativeSessionId === 'string',
      'REMOTE_COMMAND_OUTSIDE_ACTIVE_ADMISSION',
    )
    remotePoolNeed(rawCommand && typeof rawCommand === 'object' && !Array.isArray(rawCommand), 'REMOTE_COMMAND_INVALID')
    const cmd = rawCommand as Record<string, unknown>
    remotePoolNeed(
      typeof cmd.commandId === 'string' &&
        /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(cmd.commandId) &&
        !this.usedCommandIds.has(cmd.commandId) &&
        this.usedCommandIds.size < 10_000,
      'REMOTE_COMMAND_ID_INVALID_OR_REPLAYED',
    )
    this.usedCommandIds.add(cmd.commandId)
    this.verifyAuthorityAndLease(this.admitted.authority, this.admitted.lease, true)

    if (cmd.kind === 'newTurn') {
      remotePoolNeed(
        !this.dispatching &&
          cmd.model === this.spec.manifest.model &&
          typeof cmd.prompt === 'string' &&
          cmd.prompt.trim().length > 0 &&
          (cmd.nativeSessionId === undefined || cmd.nativeSessionId === this.nativeSessionId),
        'REMOTE_NEW_TURN_INVALID',
      )
      const tierPatch: { serviceTier?: 'standard' | 'fast' | 'ultrafast' } = {}
      if (cmd.serviceTier !== undefined) {
        const normalizedTier = normalizeRemoteServiceTierFromContract(cmd.serviceTier)
        remotePoolNeed(normalizedTier !== undefined, 'REMOTE_SERVICE_TIER_INVALID')
        tierPatch.serviceTier = normalizedTier
      }
      const descriptor = this.admitted.payload.executionDescriptor
      const native = validateRemoteCodexTurn(this.binding, descriptor.capabilityProfile, {
        effort: cmd.effort, serviceTier: tierPatch.serviceTier,
      })
      if (!native && cmd.effort !== undefined) {
        remotePoolNeed(
          typeof cmd.effort === 'string' && (descriptor.supportedEfforts as readonly string[]).includes(cmd.effort),
          'REMOTE_EFFORT_NOT_SUPPORTED',
        )
      }
      const normalizedEffort = native ?? normalizeRemoteEffort(cmd.effort)
      const validatedContent =
        cmd.content !== undefined ? validateRemoteTurnContentBlocks(cmd.content) : undefined
      if (validatedContent?.some((b) => b.type === 'image')) {
        remotePoolNeed(
          this.admitted.payload.executionDescriptor.supportsVision === true &&
            isVisionTransportSupportedForDriver(this.binding.driverId, this.binding.authorityEngine),
          'REMOTE_VISION_CONTENT_UNSUPPORTED',
        )
      }
      const typedCmd: RemoteDriverCommand = {
        kind: 'newTurn',
        commandId: cmd.commandId,
        model: this.spec.manifest.model,
        prompt: cmd.prompt,
        nativeSessionId: this.nativeSessionId,
        ...(normalizedEffort !== undefined ? { effort: normalizedEffort } : {}),
        ...tierPatch,
        ...(validatedContent !== undefined ? { content: validatedContent } : {}),
        ...(typeof cmd.instructions === 'string' ? { instructions: cmd.instructions } : {}),
      }
      // Burn dispatch flag BEFORE async effect marker so lost ACKs can never re-submit!
      this.dispatching = true
      this.newTurnAcked = false
      this.activeNativeTurnId = undefined
      await this.financeTurn!.beforeDispatch({ sequence: ++this.dispatchSeq, inputSha256: remoteCanonicalSha256(typedCmd), ...tierPatch })
      await this.dispatchCommand(typedCmd, { publishReplies: true, waitReply: false })
      this.dispatchedTurnsCount += 1
      return { dispatched: true }
    }

    if (cmd.kind === 'interrupt') {
      remotePoolNeed(cmd.nativeSessionId === this.nativeSessionId, 'REMOTE_INTERRUPT_SESSION_MISMATCH')
      if (!this.dispatching || !this.active) {
        return { alreadySettled: true }
      }
      // For async RPC drivers whose `newTurn` control reply is still in flight on stdout, wait briefly before encoding `interrupt`.
      if (!this.newTurnAcked) {
        await this.waitForNewTurnAckOrSettle(2_000)
      }
      if (!this.active || !this.dispatching) {
        return { alreadySettled: true }
      }
      if (!this.newTurnAcked) {
        return { deferredToStop: true }
      }
      const activeTurnId =
        this.activeNativeTurnId ?? (typeof cmd.nativeTurnId === 'string' ? cmd.nativeTurnId : undefined)
      const typedCmd: RemoteDriverCommand = {
        kind: 'interrupt',
        commandId: cmd.commandId,
        nativeSessionId: this.nativeSessionId,
        ...(activeTurnId ? { nativeTurnId: activeTurnId } : {}),
      }
      await this.dispatchCommand(typedCmd, { publishReplies: true, waitReply: false })
      return { interrupted: true }
    }

    if (cmd.kind === 'readState') {
      remotePoolNeed(cmd.nativeSessionId === this.nativeSessionId, 'REMOTE_READ_STATE_SESSION_MISMATCH')
      const typedCmd: RemoteDriverCommand = {
        kind: 'readState',
        commandId: cmd.commandId,
        nativeSessionId: this.nativeSessionId,
      }
      await this.dispatchCommand(typedCmd, { publishReplies: true, waitReply: false })
      return { requested: true }
    }

    throw new Error('REMOTE_CLIENT_COMMAND_FORBIDDEN')
  }

  private async abandon(v: Record<string, unknown>): Promise<void> {
    remotePoolNeed(
      this.active && !this.dispatching && !this.starting && !this.revoked && this.admitted && this.financeTurn,
      'REMOTE_ABANDON_INVALID_STATE',
    )
    remotePoolNeed(v.turnKey === this.admitted.turnKey, 'REMOTE_ABANDON_SCOPE_MISMATCH')
    clearTimeout(this.expiry)
    this.expiry = undefined
    this.localStopped = true
    this.active = false
    this.observation?.endTurn()
    const outcome = await this.financeTurn.abandonUndispatched()
    remotePoolNeed(outcome.state === 'proven', 'REMOTE_ABANDON_UNSETTLED')
    this.record('abandoned', { authorityTurnId: this.admitted.payload.authorityTurnId, turnKey: v.turnKey })
  }

  private waitLocalStop(): Promise<void> {
    if (this.localStopped) return Promise.resolve()
    return new Promise((resolve, reject) => {
      const done = () => {
        clearTimeout(timer)
        this.localStops.removeListener('stopped', done)
        resolve()
      }
      const timer = setTimeout(() => {
        this.localStops.removeListener('stopped', done)
        reject(new Error('REMOTE_LOCAL_STOP_TIMEOUT'))
      }, 5_000)
      timer.unref()
      this.localStops.once('stopped', done)
    })
  }

  async handleControl(path: string, v: Record<string, unknown>): Promise<Record<string, unknown>> {
    this.assertScope(v, path === '/stop' || path === '/tool/stopped')
    if (path === '/admit') {
      return { ok: true, ...(await this.admit(v)) }
    }
    if (path === '/command') {
      return { ok: true, ...(await this.handleClientCommand(v.command)) }
    }
    if (path === '/poll') {
      remotePoolNeed(
        typeof v.afterSeq === 'number' &&
          Number.isSafeInteger(v.afterSeq) &&
          v.afterSeq >= 0 &&
          v.afterSeq <= this.outputSeq,
        'REMOTE_POLL_SEQ_INVALID',
      )
      const afterSeq = v.afterSeq
      this.output = this.output.filter((f) => f.seq > afterSeq)
      this.outputBytes = Buffer.byteLength(JSON.stringify(this.output), 'utf8')
      this.servedSeq = this.outputSeq
      return { ok: true, frames: this.output }
    }
    if (path === '/baseline') {
      remotePoolNeed(!this.revoked, 'REMOTE_BASELINE_REVOKED')
      return { ok: true, seq: this.outputSeq, streamSupported: true }
    }
    if (path === '/tool/next') {
      const tool = [...this.tools.values()].find((t) => !t.delivered)
      if (!tool) return { ok: true }
      tool.delivered = true
      this.record('tool-delivered', { callId: tool.request.callId })
      return formatToolNextReply(tool, this.admitted!)
    }
    if (path === '/tool/result') {
      const callId = typeof v.callId === 'string' ? v.callId : ''
      const direct = this.tools.get(callId)
      const tool =
        (direct?.delivered && !direct.result ? direct : undefined) ??
        (this.sandboxDuplicateFaultMode
          ? [...this.tools.values()].find((t) => t.request.callId === callId && t.delivered && !t.result)
          : undefined)
      remotePoolNeed(tool?.delivered && !tool.result, 'REMOTE_TOOL_RESULT_UNEXPECTED')
      assertCc5ToolResult(v.result, REMOTE_V4_TOOL_RESULT_MAX_BYTES)
      const cleanResult: Cc5ToolResult = {
        content: (v.result as Cc5ToolResult).content,
        isError: (v.result as Cc5ToolResult).isError,
      }
      tool.result = cleanResult
      this.stateEvents.emit('change')
      this.record('tool-receipt', { callId, result: cleanResult })
      const { arguments: _args, ...identity } = tool.wireBody
      const receiptPayload = { ...identity, version: 4, ok: true, result: cleanResult }
      const responseFrame = {
        version: 4,
        driverId: this.binding.driverId,
        engineId: this.binding.engineId,
        kind: 'tool-response',
        seq: tool.seq,
        status: 200,
        body: Buffer.from(remoteCanonicalJson(receiptPayload), 'utf8').toString('base64'),
      }
      this.socket!.stdin.write(`${JSON.stringify(responseFrame)}\n`)
      return { ok: true, callId }
    }
    if (path === '/tool/ack') {
      const callId = typeof v.callId === 'string' ? v.callId : ''
      const direct = this.tools.get(callId)
      const tool =
        (direct?.result !== undefined && !direct.acknowledged ? direct : undefined) ??
        (this.sandboxDuplicateFaultMode
          ? [...this.tools.values()].find(
              (t) => t.request.callId === callId && t.result !== undefined && !t.acknowledged,
            )
          : undefined)
      remotePoolNeed(tool !== undefined && tool.result !== undefined && !tool.acknowledged, 'REMOTE_TOOL_ACK_INVALID')
      this.record('tool-ack', { callId })
      tool.acknowledged = true
      this.acknowledgements.emit('change')
      return { ok: true }
    }
    if (path === '/tool/stopped') {
      remotePoolNeed(
        this.revoked &&
          (!this.admitted ||
            (v.authorityTurnId === this.admitted.payload.authorityTurnId && v.turnKey === this.admitted.turnKey)),
        'REMOTE_LOCAL_STOP_SCOPE_MISMATCH',
      )
      this.localStopped = true
      this.record('local-stopped', {
        generation: this.binding.generation,
        authorityTurnId: v.authorityTurnId ?? null,
        turnKey: v.turnKey ?? null,
      })
      this.localStops.emit('stopped')
      // Join an in-flight stop() or re-drive idempotent stop closure if a prior
      // bounded waitLocalStop() timed out before the container finished aborting tools.
      await this.stop()
      return { ok: true }
    }
    if (path === '/renew') {
      remotePoolNeed(this.admitted !== undefined && typeof v.lease === 'string', 'REMOTE_RENEW_INVALID')
      this.verifyAuthorityAndLease(this.admitted.authority, v.lease, true)
      if (!this.active && !this.starting) {
        return { ok: true, alreadySettled: true }
      }
      this.admitted.lease = v.lease
      this.armLeaseTimer(v.lease)
      return { ok: true }
    }
    if (path === '/abandon') {
      await this.abandon(v)
      return { ok: true, abandoned: true }
    }
    if (path === '/recycle') {
      return { ok: true, ...(await this.recycleWarmApp(false)) }
    }
    if (path === '/stop') {
      return { ok: true, ...(await this.stop()) }
    }
    throw new Error('REMOTE_CONTROL_PATH_UNKNOWN')
  }

  private async serveEventStream(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const v = await readJsonBody(req)
    this.assertScope(v, false)
    remotePoolNeed(
      typeof v.afterSeq === 'number' &&
        Number.isSafeInteger(v.afterSeq) &&
        v.afterSeq >= 0 &&
        v.afterSeq <= this.outputSeq,
      'REMOTE_POLL_SEQ_INVALID',
    )
    const afterSeq = v.afterSeq
    const requestedHb =
      typeof v.heartbeatMs === 'number' && Number.isFinite(v.heartbeatMs) && v.heartbeatMs >= 50
        ? Math.min(60_000, Math.floor(v.heartbeatMs))
        : this.streamHeartbeatMs

    // Client confirmed receipt up to `afterSeq`; prune older buffered frames.
    if (afterSeq > 0) {
      this.output = this.output.filter((f) => f.seq > afterSeq)
      this.outputBytes = Buffer.byteLength(JSON.stringify(this.output), 'utf8')
    }

    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    })
    res.flushHeaders?.()

    let closed = false
    let lastSentSeq = afterSeq
    this.activeStreams.add(res)

    const safeWrite = (chunk: string): boolean => {
      if (closed || res.writableEnded || res.destroyed) return false
      try {
        res.write(chunk)
        return true
      } catch {
        return false
      }
    }

    let cleanup = (): void => {}
    const closeStream = (): void => {
      if (closed) return
      closed = true
      cleanup()
      if (!res.writableEnded && !res.destroyed) {
        try {
          res.end()
        } catch {
          // Ignore broken pipe on closing stream.
        }
      }
    }

    const pushFrameRow = (row: { seq: number; frame: RemoteRelayedFrame }): void => {
      if (closed || row.seq <= lastSentSeq) return
      const ok = safeWrite(`id: ${row.seq}\nevent: frame\ndata: ${JSON.stringify(row)}\n\n`)
      if (!ok) {
        closeStream()
        return
      }
      lastSentSeq = row.seq
      this.servedSeq = Math.max(this.servedSeq, row.seq)
      this.trimStreamedOutputIfNeeded(lastSentSeq)
      if (row.frame.kind === 'turn_settled' || row.frame.kind === 'relay_error') {
        safeWrite(`event: end\ndata: ${JSON.stringify({ seq: row.seq })}\n\n`)
        closeStream()
      }
    }

    const pushToolReady = (info: { callId?: string; pending: number }): void => {
      if (closed || info.pending <= 0) return
      if (!safeWrite(`event: tool_ready\ndata: ${JSON.stringify(info)}\n\n`)) {
        closeStream()
      }
    }

    const onStateChange = (): void => {
      if (closed) return
      if (this.revoked) {
        safeWrite(
          `event: error\ndata: ${JSON.stringify({ code: this.firstCause ?? 'REMOTE_RELAY_FENCED' })}\n\n`,
        )
        closeStream()
      }
    }

    const heartbeatTimer = setInterval(() => {
      if (closed) return
      if (!safeWrite(`event: heartbeat\ndata: ${JSON.stringify({ seq: this.outputSeq })}\n\n`)) {
        closeStream()
      }
    }, requestedHb)
    heartbeatTimer.unref()

    cleanup = (): void => {
      clearInterval(heartbeatTimer)
      this.activeStreams.delete(res)
      this.streamEvents.removeListener('frame', pushFrameRow)
      this.streamEvents.removeListener('tool', pushToolReady)
      this.stateEvents.removeListener('change', onStateChange)
      res.removeListener('close', closeStream)
      res.removeListener('error', closeStream)
      req.removeListener('close', closeStream)
    }

    this.streamEvents.on('frame', pushFrameRow)
    this.streamEvents.on('tool', pushToolReady)
    this.stateEvents.on('change', onStateChange)
    res.once('close', closeStream)
    res.once('error', closeStream)
    req.once('close', closeStream)

    // Flush backlog frames in strict sequence order.
    for (const row of [...this.output]) {
      if (row.seq > lastSentSeq) {
        pushFrameRow(row)
        if (closed) return
      }
    }

    // Notify immediately if any tool requests are already queued.
    const pendingTools = this.countUndeliveredTools()
    if (pendingTools > 0) {
      pushToolReady({ pending: pendingTools })
    }

    if (this.revoked) {
      onStateChange()
      return
    }

    await new Promise<void>((resolve) => {
      if (closed) {
        resolve()
        return
      }
      const finish = () => {
        res.removeListener('close', finish)
        res.removeListener('finish', finish)
        req.removeListener('close', finish)
        resolve()
      }
      res.once('close', finish)
      res.once('finish', finish)
      req.once('close', finish)
    })
  }

  private async serveHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const urlPath = (req.url ?? '').split('?')[0] ?? ''
    if (urlPath === '/stream') {
      await this.serveEventStream(req, res)
      return
    }
    const v = await readJsonBody(req)
    const out = await this.handleControl(req.url ?? '', v)
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify(out))
  }

  stop(): Promise<{ remoteStopped: true }> {
    this.revoked = true
    clearTimeout(this.expiry)
    this.stateEvents.emit('change')
    this.acknowledgements.emit('change')
    for (const streamRes of [...this.activeStreams]) {
      try {
        if (!streamRes.writableEnded && !streamRes.destroyed) {
          streamRes.end()
        }
      } catch {
        // Ignore stream close errors during stop.
      }
    }
    this.activeStreams.clear()
    return (this.stopping ??= (async () => {
      this.observation?.revoke()
      await this.admitting?.catch(() => {})
      let proof: { remoteStopped: true; noHostEffect?: boolean }
      try {
        proof = await this.host.stop()
      } finally {
        this.app?.stdin.end()
        this.socket?.stdin.end()
        this.app?.kill('SIGKILL')
        this.socket?.kill('SIGKILL')
      }
      await this.waitLocalStop()
      await this.financeTurn?.stop({
        hostStartAttempted: this.turnHostAttempted,
        userSubmitted: this.dispatching,
        remoteStopped: proof.remoteStopped && this.localStopped,
        ...(this.nodeAdmissionRefused
          ? { nodeAdmissionRejected: true, nodeAdmissionReason: this.nodeAdmissionRefused }
          : {}),
      })
      remotePoolNeed(proof.remoteStopped && this.localStopped, 'REMOTE_STOP_UNKNOWN')
      if (this.financeTurn && (this.active || this.starting) && !this.dispatching) {
        const outcome = await this.financeTurn.abandonUndispatched(
          this.firstCause
            ? { failureCode: 'INTERNAL_ERROR', diagnostic: this.firstCause.toLowerCase().slice(0, 64) }
            : undefined,
        )
        remotePoolNeed(outcome.state === 'proven', 'REMOTE_ABANDON_UNSETTLED')
        this.active = false
        this.starting = false
        this.record('abandoned', { authorityTurnId: this.admitted?.payload.authorityTurnId, cause: this.firstCause })
      }
      if (this.ownsWorker) {
        await this.worker.close()
      }
      this.record('stopped', { remoteStopped: true })
      return { remoteStopped: true as const }
    })().catch((err) => {
      this.stopping = undefined
      throw err
    }))
  }
}
