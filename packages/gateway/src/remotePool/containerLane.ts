/**
 * Container half of one `remote-driver-v4` lane: owns container `Cc5ToolHost`, verifies
 * `toolCallObserved` via `RemoteObservationGate`, and manages admission, leases, and dual-proof stop.
 */
import { createHash, randomUUID } from 'node:crypto'
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { dirname, join } from 'node:path'
import {
  TURN_LEASE_RENEW_AFTER_MS,
  assertLeaseMatchesAuthority,
  isRemoteExecutionGenerationAdvance,
  parseAuthorityKeyring,
  parseRemoteDriverExecutionBackend,
  remoteCanonicalSha256,
  sameRemoteExecutionBackend,
  verifyAuthority,
  verifyTurnLease,
  type AuthorityKeyring,
  type ModelAuthorityPayload,
  type PromptPrivacyPolicy,
  type RemoteControlReply,
  type RemoteDriverExecutionBackend,
  type RemoteDriverTurnContentBlock,
  type RemoteExecutionBackend,
  type RemotePendingToolRequest,
  type RemotePresentationItem,
  type RemoteReceiptV4,
  type RemoteSecurityEvent,
  type ToolTerminationReason,
} from '@openclaude/protocol'
import type { ToolBrokerTransport } from '@openclaude/protocol/exec-env'
import type { Cc5FinanceTerminalOutcome } from '../cc5Finance.js'
import {
  CC5_AUTHORITY_KEYRING_FILE,
  CC5_MOUNT,
  Cc5ToolHost,
  REMOTE_V4_PROMPT_MAX_BYTES,
  REMOTE_V4_TOOL_INPUT_MAX_BYTES,
  REMOTE_V4_TOOL_RESULT_MAX_BYTES,
  cc5RemotePrompt,
  compileCc5ToolCatalog,
  isLaneBindingPath,
  privateDirAsync,
  syncDirAsync,
  toHostSessionUuid,
  validateCc5NativeToolInput,
  type Cc5HostProfile,
  type Cc5ToolCatalog,
  type Cc5ToolResult,
} from './toolCatalog.js'
export { toHostSessionUuid } from './toolCatalog.js'
import type { OpenClaudeConfig } from '@openclaude/storage'
import { FENCED_TURN_LEASE_CODES } from '../engine/ccbLeaseRenewal.js'
import type { TurnParams } from '../engine/engineAdapter.js'
import type { PermissionRequest } from '../engine/engineEvents.js'
import {
  resolveEngineRemoteContextBuilder,
  type EngineCreateOpts,
} from '../engine/registry.js'
import { createLogger } from '../logger.js'
import {
  RenewTurnLeaseError,
  refreshTurnModelAuthorityLease,
  type renewTurnLease,
} from '../masterTurnLease.js'
import { promptPrivacyFingerprint } from '../promptPrivacyPolicy.js'
import type { IntelligentUiApplied } from '../promptSlots.js'
import { isRemoteResourceCode, nodeMemoryError } from '../execEnv/remoteNodeMemory.js'
import {
  getSharedStandbyToolHostPool,
  type StandbyRemoteToolHostPool,
} from '../execEnv/remoteToolHostPool.js'
import { lookupRemoteSwarmMcpContext } from '../remoteSwarmRuntime.js'
import { SubprocessRunner } from '../subprocessRunner.js'
import {
  REMOTE_DRIVER_CONTRACT,
  isVisionTransportSupportedForDriver,
  normalizeRemoteEffort,
  normalizeRemoteServiceTierFromContract,
} from './driverContract.js'
import { RemoteObservationGate } from './observationGate.js'
import {
  createDefaultLaneBroker,
  isAllowedInReadOnlyTurn,
  isEffectiveSwarmReadOnlyTurn,
  resolveSelfhostRemoteLaneBroker,
  type ExternalCapabilityTokenSupplier,
  type RemoteLaneToolBroker,
  type SelfhostRemoteLaneBrokerBinding,
} from './containerLaneBroker.js'
import {
  DEFAULT_MAX_IMAGE_BYTES,
  inferImageMimeFromPath,
  materializeRemoteTurnContentBlocks,
  resolveTrustedMediaRoots,
} from './remoteMediaMaterializer.js'
import { isConcurrentReadOnlyToolCall } from './swarmReadOnlyLeasePolicy.js'
import {
  DEFAULT_REMOTE_READ_ONLY_CONCURRENCY,
  RemoteToolScheduler,
  executeLaneToolViaBrokerOrHost,
  runConcurrentToolPump,
  settleScheduledToolOutcome,
} from './toolExecutionPool.js'
import {
  assertRemotePoolBinding,
  remotePoolBackendOf,
  remotePoolNeed,
  type RemotePoolBinding,
  type RemoteRelayedFrame,
} from './types.js'

const log = createLogger({ module: 'remoteContainerLane' })
const LANE_UUID_RE = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i
const MAX_FRAME_BYTES = 32 * 1024 * 1024
const POLL_IDLE_MS = 15
const TOOL_IDLE_MS = 20
const DEFAULT_EXECUTION_ROOT = '/home/agent/.openclaude/.cc5-native-tools'
const LEASE_RENEW_RETRY_MS = 60_000
const inferredMimeBlocks = new WeakSet<RemoteDriverTurnContentBlock>()
const optionalImageBlocks = new WeakSet<RemoteDriverTurnContentBlock>()

function normalizeRemoteServiceTier(
  tier: unknown,
): 'standard' | 'fast' | 'ultrafast' | undefined {
  return normalizeRemoteServiceTierFromContract(tier)
}

function extractRemoteTurnContent(
  input: TurnParams['input'],
): RemoteDriverTurnContentBlock[] | undefined {
  if (!Array.isArray(input)) return undefined
  const hasMedia = input.some(
    (b) => b.type === 'image' || b.type === 'blob_ref' || b.type === 'image_ref',
  )
  if (!hasMedia) return undefined
  const blocks: RemoteDriverTurnContentBlock[] = []
  for (const block of input) {
    if (block.type === 'text' && typeof block.text === 'string') {
      blocks.push({ type: 'text', text: block.text })
      continue
    }
    if (block.type === 'image' || block.type === 'blob_ref' || block.type === 'image_ref') {
      const source =
        block.source && typeof block.source === 'object' && !Array.isArray(block.source)
          ? (block.source as Record<string, unknown>)
          : undefined
      const explicitMime =
        typeof block.mimeType === 'string' && block.mimeType.length > 0
          ? block.mimeType
          : typeof block.media_type === 'string' && block.media_type.length > 0
            ? block.media_type
            : typeof source?.media_type === 'string' && source.media_type.length > 0
              ? source.media_type
              : typeof source?.mimeType === 'string' && source.mimeType.length > 0
                ? source.mimeType
                : undefined
      const data =
        typeof block.data === 'string' && block.data.length > 0
          ? block.data
          : typeof source?.data === 'string' && source.data.length > 0
            ? source.data
            : undefined
      const blobId =
        typeof block.blobId === 'string' && block.blobId.length > 0 ? block.blobId : undefined
      const path =
        typeof block.path === 'string' && block.path.length > 0
          ? block.path
          : typeof source?.path === 'string' && source.path.length > 0
            ? source.path
            : undefined
      const rawMime = explicitMime ?? (path ? inferImageMimeFromPath(path) : 'image/png')
      remotePoolNeed(
        rawMime.length > 0 && (data !== undefined || blobId !== undefined || path !== undefined),
        block.type === 'image' ? 'REMOTE_CONTENT_BLOCK_INVALID' : 'REMOTE_IMAGE_BLOB_UNRESOLVED',
      )
      const normalizedBlock: RemoteDriverTurnContentBlock = {
        type: 'image',
        mimeType: rawMime,
        ...(data ? { data } : {}),
        ...(blobId ? { blobId } : {}),
        ...(path ? { path } : {}),
      }
      if (explicitMime === undefined && path !== undefined) {
        inferredMimeBlocks.add(normalizedBlock)
      }
      if (block.optional === true) {
        optionalImageBlocks.add(normalizedBlock)
      }
      blocks.push(normalizedBlock)
    }
  }
  return blocks.some((b) => b.type === 'image') ? blocks : undefined
}

function pause(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms).unref())
}

export function remotePoolMount(): string {
  const value = process.env.OC_REMOTE_POOL_MOUNT
  return value?.startsWith('/') && !value.includes('..') ? value.replace(/\/+$/, '') : CC5_MOUNT
}

export function remotePoolLanePaths(
  operationId: string,
  mount = remotePoolMount(),
): { binding: string; socket: string } {
  remotePoolNeed(LANE_UUID_RE.test(operationId), 'REMOTE_BINDING_PATH_INVALID')
  return { binding: `${mount}/${operationId}/binding.json`, socket: `${mount}/${operationId}/relay.sock` }
}

function readSupervisorRootJson(path: string, maxSize: number, errCode: string): unknown {
  const dir = lstatSync(dirname(path))
  remotePoolNeed(dir.isDirectory() && dir.uid === 0 && (dir.mode & 0o027) === 0, errCode)
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const meta = fstatSync(fd)
    const link = lstatSync(path)
    remotePoolNeed(
      meta.isFile() && !link.isSymbolicLink() && meta.ino === link.ino && meta.dev === link.dev &&
        meta.uid === 0 && meta.nlink === 1 && (meta.mode & 0o027) === 0 &&
        meta.size > 0 && meta.size <= maxSize,
      errCode,
    )
    return JSON.parse(readFileSync(fd, 'utf8'))
  } finally {
    closeSync(fd)
  }
}

function readSupervisorBinding(path: string, mount: string): unknown {
  remotePoolNeed(isLaneBindingPath(path, mount), 'REMOTE_BINDING_PATH_INVALID')
  return readSupervisorRootJson(path, 8192, 'REMOTE_BINDING_PATH_INVALID')
}

function readRemotePoolAuthorityKeyring(): AuthorityKeyring {
  try {
    const value = readSupervisorRootJson(CC5_AUTHORITY_KEYRING_FILE, 16384, 'CC5_BRIDGE_AUTHORITY_KEYS_INVALID') as { version: number; keyring: string }
    remotePoolNeed(value.version === 1 && typeof value.keyring === 'string', 'CC5_BRIDGE_AUTHORITY_KEYS_INVALID')
    const keys = parseAuthorityKeyring(value.keyring)
    remotePoolNeed(keys.size > 0, 'CC5_BRIDGE_AUTHORITY_KEYS_INVALID')
    return keys
  } catch {
    throw new Error('CC5_BRIDGE_AUTHORITY_KEYS_INVALID')
  }
}

export function readRemotePoolBinding(path: string, now = Date.now()): Readonly<RemotePoolBinding> {
  try {
    const value = readSupervisorBinding(path, remotePoolMount()) as RemotePoolBinding
    assertRemotePoolBinding(value)
    remotePoolNeed(
      value.expiresAt > now && path === remotePoolLanePaths(value.operationId).binding,
      'REMOTE_BINDING_INVALID',
    )
    return Object.freeze({ ...value })
  } catch {
    throw new Error('REMOTE_BINDING_INVALID')
  }
}

export function refreshRemotePoolBinding(
  initial: Readonly<RemotePoolBinding>,
  socketPath: string,
  now = Date.now(),
): Readonly<RemotePoolBinding> {
  assertRemotePoolBinding(initial)
  try {
    const disk = readRemotePoolBinding(`${dirname(socketPath)}/binding.json`, now)
    for (const key of [
      'version',
      'backendKind',
      'operationId',
      'runId',
      'uid',
      'containerDbId',
      'dockerId',
      'sessionKey',
      'canonicalModel',
      'upstreamModel',
      'driverId',
      'engineId',
      'authorityEngine',
      'driverVersion',
      'driverDigest',
      'coreDigest',
      'probeFingerprint',
      'manifestSha256',
      'generation',
      'profileId',
      'authEpoch',
    ] as const) {
      remotePoolNeed(disk[key] === initial[key], 'REMOTE_BINDING_SCOPE_CHANGED')
    }
    remotePoolNeed(disk.expiresAt >= initial.expiresAt, 'REMOTE_BINDING_EXPIRY_REGRESSED')
    return disk
  } catch {
    return initial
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
            try {
              const parsedErr = JSON.parse(text) as { error?: unknown; activeSessions?: unknown }
              if (isRemoteResourceCode(parsedErr.error)) {
                return reject(
                  nodeMemoryError(
                    typeof parsedErr.activeSessions === 'number' ? parsedErr.activeSessions : 0,
                    parsedErr.error,
                  ),
                )
              }
              if (typeof parsedErr.error === 'string' && /^[A-Z][A-Z0-9_]+$/.test(parsedErr.error)) {
                return reject(new Error(parsedErr.error))
              }
            } catch {
              /* fall through to fixed label */
            }
            return reject(new Error('REMOTE_CONTROL_REJECTED'))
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
    const timer = setTimeout(() => req.destroy(new Error('REMOTE_CONTROL_DELIVERY_UNKNOWN')), timeoutMs)
    timer.unref()
    req.once('close', () => clearTimeout(timer))
    req.once('error', reject)
    req.end(payload)
  })
}

export interface RemoteAdmittedIdentity {
  readonly authority: string
  readonly lease: string
  readonly turnKey: string
  readonly authorityTurnId: string
  readonly acceptedLeases: readonly string[]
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
    catalog: { tools: Array<{ name: string; description: string; inputSchema: Record<string, unknown> }> }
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
    let countersBaseline: Readonly<Record<string, number>> | undefined
    const rawBaseline =
      reply.countersBaseline ?? reply.threadUsageBaseline ?? reply.baselineUsage
    if (
      rawBaseline &&
      typeof rawBaseline === 'object' &&
      !Array.isArray(rawBaseline)
    ) {
      const parsed: Record<string, number> = {}
      let hasAny = false
      for (const [k, v] of Object.entries(rawBaseline as Record<string, unknown>)) {
        if (typeof v === 'number' && Number.isFinite(v) && v >= 0) {
          parsed[k] = Math.trunc(v)
          hasAny = true
        }
      }
      if (hasAny) {
        countersBaseline = Object.freeze(parsed)
      }
    }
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
    remotePoolNeed(!this.stopped && Number.isSafeInteger(afterSeq) && afterSeq >= 0, 'REMOTE_POLL_INVALID')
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
    remotePoolNeed(typeof reply.seq === 'number' && Number.isSafeInteger(reply.seq) && reply.seq >= 0, 'REMOTE_BASELINE_INVALID')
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

  async toolStopped(admitted: { authorityTurnId: string; turnKey: string }): Promise<void> {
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

export type LaneToolHost = Pick<Cc5ToolHost, 'tools' | 'execute' | 'close'> &
  Partial<Pick<Cc5ToolHost, 'cancel'>>

export interface RemoteContainerLaneOptions {
  readonly executionRoot?: string
  readonly standbyPool?: StandbyRemoteToolHostPool | false
  readonly hostFactory?: (
    root: string,
    lifecycleId: string,
    profile: Cc5HostProfile,
    env: NodeJS.ProcessEnv,
    onPermission?: (request: Record<string, unknown>) => Promise<Record<string, unknown>>,
  ) => LaneToolHost
  readonly toolContextFactory?: (input?: {
    readonly promptPolicy?: PromptPrivacyPolicy
    readonly promptOnly?: boolean
  }) => Promise<{
    profile: Cc5HostProfile
    env: NodeJS.ProcessEnv
    platformPrompt?: string
    promptCwd?: string
    promptPolicyFingerprint?: string
    promptIntelligentUi?: IntelligentUiApplied
    cleanup: () => void
  }>
  readonly binding?: Readonly<RemotePoolBinding>
  readonly socketPath?: string
  readonly call?: (path: string, body: Readonly<Record<string, unknown>>) => Promise<Record<string, unknown>>
  readonly keyring?: AuthorityKeyring
  readonly renewLease?: typeof renewTurnLease
  readonly leaseRenewAfterMs?: number
  readonly toolAuthorizeTimeoutMs?: number
  readonly platformPrompt?: string
  readonly brokerTransport?: ToolBrokerTransport
  readonly enableDefaultBroker?: boolean
  readonly execEnvLeaseId?: string
  readonly fencingTokenProvider?: () => { fencingToken: string; brainGen: number }
  readonly issueCapabilityToken?: ExternalCapabilityTokenSupplier
  readonly blobResolver?: (
    blobId: string,
  ) => Promise<{ readonly mimeType: string; readonly data: string }>
  readonly trustedMediaRoots?: readonly string[]
  readonly maxImageBytes?: number
  readonly observationOptions?: {
    readonly testFaultBypassObservation?: boolean
    readonly testFaultAllowDuplicateClaim?: boolean
    readonly allowTestBypassInTmp?: boolean
    readonly toolInputSchemas?: ReadonlyMap<string, Record<string, unknown>>
  }
}

export interface RemoteTurnHandlers {
  readonly onNativeSession: (nativeSessionId: string) => void
  readonly onAdmittedBaseline?: (countersBaseline: Readonly<Record<string, number>>) => void
  readonly onSubmitted: () => void
  readonly onSecurityEvent: (event: RemoteSecurityEvent) => void
  readonly onPresentationItem: (item: RemotePresentationItem) => void
  readonly onPermissionRequest?: (request: PermissionRequest) => Promise<Record<string, unknown>>
  readonly onControlReply?: (reply: RemoteControlReply) => void
  readonly onToolExecuting?: (info: {
    readonly callId: string
    readonly clientToolName: string
    readonly remoteAlias: string
    readonly arguments: Readonly<Record<string, unknown>>
    readonly queueMs?: number
  }) => void
  readonly onToolExecuted?: (info: {
    readonly callId: string
    readonly clientToolName: string
    readonly remoteAlias: string
    readonly result: Cc5ToolResult
    readonly queueMs?: number
    readonly execMs?: number
    readonly terminationReason?: ToolTerminationReason
    readonly cancelReason?: string
  }) => void
}

export type RemoteContainerTurnOutcome =
  | {
      readonly kind: 'settled'
      readonly receipt: RemoteReceiptV4
      readonly outcome: Cc5FinanceTerminalOutcome
      readonly nativeSessionId: string
    }
  | {
      readonly kind: 'abandoned'
      readonly nativeSessionId: string
    }

interface ActiveLaneTurn {
  readonly turnKey: string
  readonly authority: string
  readonly authorityTurnId: string
  readonly payload: ModelAuthorityPayload
  readonly lease: { leaseEnvelope: string }
  readonly readOnly: boolean
  readonly onPermission?: (request: PermissionRequest) => Promise<Record<string, unknown>>
  nativeSessionId?: string
  dispatched: boolean
  cancelRequested: boolean
  interruptSent: boolean
  stopLease?: () => void
  readonly abort: AbortController
}

export class RemoteContainerLane {
  readonly binding: Readonly<RemotePoolBinding>
  readonly backend: RemoteDriverExecutionBackend
  private readonly opts: EngineCreateOpts
  private readonly laneOptions: RemoteContainerLaneOptions
  private readonly keyring: AuthorityKeyring
  private readonly executionRoot: string
  private readonly socketPath?: string
  private readonly client: RemotePoolRelayClient
  private readonly allowedAliases = new Set<string>()
  private readonly toolInputSchemas = new Map<string, Record<string, unknown>>()
  private readonly observation: RemoteObservationGate
  private readonly seenAuthorityTurnIds = new Set<string>()
  private readonly activeBrokerCallIds = new Set<string>()
  private defaultBroker?: RemoteLaneToolBroker
  private selfhostBrokerBinding?: SelfhostRemoteLaneBrokerBinding

  private host?: LaneToolHost
  private cleanupContext?: () => void
  private resolvedPlatformPrompt = ''
  private resolvedPromptCwd?: string
  private catalog?: Cc5ToolCatalog
  private clientNameByRemoteName: Readonly<Record<string, string>> = {}
  private toolsInit?: Promise<Cc5ToolCatalog>
  private appliedRemoteSwarmMcpKey?: string

  private stagedPromptPrivacy?: PromptPrivacyPolicy
  private appliedPromptPolicyFingerprint?: string
  private appliedPromptIntelligentUi?: IntelligentUiApplied
  private lastBuiltFingerprint?: string
  private lastBuiltIntelligentUi?: IntelligentUiApplied
  private promptInitialized = false
  private promptRefreshRequired = false
  private remoteAdmissionAttempted = false
  private remoteAppStoppedProven = true
  private laneStopCompleted = false
  private configEpoch = 0

  private admitted?: RemoteAdmittedIdentity
  private activeTurn?: ActiveLaneTurn
  private readonly pendingTurns = new Set<ActiveLaneTurn>()
  private turnMutex: Promise<void> = Promise.resolve()
  private failure?: Error
  private stopRun?: Promise<void>
  private boundNativeSessionId?: string

  constructor(opts: EngineCreateOpts, laneOptions: RemoteContainerLaneOptions = {}) {
    const scope = parseRemoteDriverExecutionBackend(opts.executionBackend)
    const binding = laneOptions.binding ?? readRemotePoolBinding(remotePoolLanePaths(scope.operationId).binding)
    remotePoolNeed(
      binding.sessionKey === opts.sessionKey &&
        binding.sessionKey === scope.sessionKey &&
        sameRemoteExecutionBackend(remotePoolBackendOf(binding), scope),
      'REMOTE_BINDING_SCOPE_MISMATCH',
    )
    this.opts = opts
    this.laneOptions = laneOptions
    this.binding = binding
    this.backend = remotePoolBackendOf(binding)
    this.keyring = laneOptions.keyring ?? readRemotePoolAuthorityKeyring()
    this.executionRoot = laneOptions.executionRoot ?? DEFAULT_EXECUTION_ROOT
    this.socketPath = laneOptions.socketPath ?? (laneOptions.call ? undefined : remotePoolLanePaths(binding.operationId).socket)
    this.client = new RemotePoolRelayClient(
      binding,
      laneOptions.call ?? ((path, body) => remotePoolControlRequest(path, body, this.socketPath!)),
      this.socketPath && !laneOptions.binding
        ? () => refreshRemotePoolBinding(this.binding, this.socketPath!)
        : () => this.binding,
    )
    if (laneOptions.observationOptions?.toolInputSchemas) {
      for (const [alias, schema] of laneOptions.observationOptions.toolInputSchemas) {
        this.toolInputSchemas.set(alias, schema)
      }
    }
    this.observation = new RemoteObservationGate(
      {
        operationId: binding.operationId,
        generation: binding.generation,
        profileId: binding.profileId,
        authEpoch: binding.authEpoch,
      },
      this.allowedAliases,
      (reason) => this.fence(reason),
      {
        ...laneOptions.observationOptions,
        toolInputSchemas: this.toolInputSchemas,
      },
    )
  }

  get stopped(): boolean {
    return this.stopRun !== undefined
  }

  get fenceError(): Error | undefined {
    return this.failure
  }

  get nativeSessionId(): string | undefined {
    return this.boundNativeSessionId
  }

  resolveClientToolName(remoteAlias: string): string {
    return this.clientNameByRemoteName[`mcp__ocbridge__${remoteAlias}`] ?? remoteAlias
  }

  get promptPolicyFingerprint(): string | undefined {
    return this.appliedPromptPolicyFingerprint
  }

  get promptIntelligentUi(): IntelligentUiApplied | undefined {
    return this.appliedPromptIntelligentUi
  }

  setPromptPrivacy(policy: PromptPrivacyPolicy): void {
    const cloned = structuredClone(policy)
    const nextFp = promptPrivacyFingerprint(cloned, this.opts.sessionId)
    if (this.promptInitialized && nextFp !== this.appliedPromptPolicyFingerprint) {
      this.promptRefreshRequired = true
    }
    this.stagedPromptPrivacy = cloned
  }

  clearPromptPrivacy(): void {
    this.stagedPromptPrivacy = undefined
    this.configEpoch += 1
  }

  isPromptPrivacyStopped(): boolean {
    if (this.failure && !this.laneStopCompleted) return false
    if (this.activeTurn !== undefined) return false
    return this.laneStopCompleted || this.remoteAppStoppedProven
  }

  async recycleForConfigChange(): Promise<void> {
    this.configEpoch += 1
    await this.recycleInternal(false)
    await this.resetToolsInternal()
  }

  private async recycleInternal(allowPreAdmitTurn = false): Promise<void> {
    this.promptRefreshRequired = true
    if (this.laneStopCompleted) {
      this.remoteAppStoppedProven = true
      this.appliedPromptPolicyFingerprint = undefined
      this.appliedPromptIntelligentUi = undefined
      return
    }
    remotePoolNeed(!this.failure && this.stopRun === undefined, this.failure?.message ?? 'REMOTE_LANE_CLOSED')
    remotePoolNeed(
      !this.activeTurn || (allowPreAdmitTurn && !this.activeTurn.dispatched),
      'REMOTE_CONFIG_RESTART_DURING_ACTIVE_TURN',
    )
    if (!this.remoteAdmissionAttempted) {
      this.remoteAppStoppedProven = true
      this.appliedPromptPolicyFingerprint = undefined
      this.appliedPromptIntelligentUi = undefined
      return
    }
    this.remoteAppStoppedProven = false
    this.appliedPromptPolicyFingerprint = undefined
    this.appliedPromptIntelligentUi = undefined
    const reply = await this.client.recycle()
    remotePoolNeed(reply.appStopped === true, 'REMOTE_APP_STOP_UNPROVEN')
    this.remoteAppStoppedProven = true
  }

  setEffortLevel(level: string | undefined): void {
    if (this.opts.effortLevel !== level) {
      this.opts.effortLevel = level
      if (this.promptInitialized) this.promptRefreshRequired = true
    }
  }

  updateConfig(config: OpenClaudeConfig): void {
    if (this.opts.config !== config) {
      this.opts.config = config
      if (this.promptInitialized) this.promptRefreshRequired = true
    }
  }

  private fence(reason: string | Error): void {
    if (this.failure) return
    const err = reason instanceof Error ? reason : new Error(reason)
    log.warn('remote-driver-v4 container lane fenced', {
      sessionKey: this.opts.sessionKey,
      driverId: this.binding.driverId,
      reason: err.message,
    })
    this.failure = err
    this.activeTurn?.abort.abort(this.failure)
    void this.stopLane().catch(() => {})
  }

  private async buildPlatformContext(
    supportsVision: boolean | undefined,
    frozenPolicy: PromptPrivacyPolicy | undefined,
    promptOnly: boolean,
  ): Promise<{
    profile: Cc5HostProfile
    env: NodeJS.ProcessEnv
    platformPrompt?: string
    promptCwd?: string
    promptPolicyFingerprint?: string
    promptIntelligentUi?: IntelligentUiApplied
    cleanup: () => void
  }> {
    if (this.laneOptions.toolContextFactory) {
      return await this.laneOptions.toolContextFactory({ promptPolicy: frozenPolicy, promptOnly })
    }
    const registered = resolveEngineRemoteContextBuilder(this.binding.authorityEngine)
    if (registered) {
      return await registered({
        opts: this.opts,
        supportsVision,
        promptPolicy: frozenPolicy,
        promptOnly,
      })
    }
    const sub = new SubprocessRunner(this.opts)
    if (frozenPolicy !== undefined) {
      sub.setPromptPrivacy(frozenPolicy)
    }
    const fallback = await sub.prepareRemoteToolContext({ supportsVision })
    const platformPrompt = fallback.learning.extraPromptFile
      ? readFileSync(fallback.learning.extraPromptFile, 'utf8')
      : ''
    if (promptOnly) {
      fallback.cleanup()
      return {
        profile: fallback.profile,
        env: fallback.env,
        platformPrompt,
        promptCwd: fallback.profile.cwd,
        promptPolicyFingerprint: sub.promptPolicyFingerprint,
        promptIntelligentUi: sub.promptIntelligentUi,
        cleanup: () => {},
      }
    }
    return {
      profile: fallback.profile,
      env: fallback.env,
      platformPrompt,
      promptCwd: fallback.profile.cwd,
      promptPolicyFingerprint: sub.promptPolicyFingerprint,
      promptIntelligentUi: sub.promptIntelligentUi,
      cleanup: fallback.cleanup,
    }
  }

  private async refreshPlatformPrompt(
    supportsVision: boolean | undefined,
    frozenPolicy: PromptPrivacyPolicy | undefined,
  ): Promise<void> {
    if (this.laneOptions.platformPrompt !== undefined) {
      this.lastBuiltFingerprint = frozenPolicy
        ? promptPrivacyFingerprint(frozenPolicy, this.opts.sessionId)
        : undefined
      this.promptInitialized = true
      return
    }
    const context = await this.buildPlatformContext(supportsVision, frozenPolicy, true)
    try {
      this.resolvedPlatformPrompt = context.platformPrompt ?? ''
      this.resolvedPromptCwd = context.promptCwd ?? context.profile.cwd ?? this.opts.agentBaseDir
      this.lastBuiltFingerprint =
        context.promptPolicyFingerprint ??
        (frozenPolicy ? promptPrivacyFingerprint(frozenPolicy, this.opts.sessionId) : undefined)
      this.lastBuiltIntelligentUi = context.promptIntelligentUi
      this.promptInitialized = true
    } finally {
      context.cleanup()
    }
  }

  private currentRemoteSwarmMcpKey(): string {
    if (this.binding.authorityEngine !== 'antigravity') return ''
    const ctx = lookupRemoteSwarmMcpContext(this.opts.sessionKey)
    return ctx ? `${ctx.coordinatorSessionKey}:${ctx.memberName}:${ctx.callerToken}` : ''
  }

  private async resetToolsInternal(): Promise<void> {
    await this.toolsInit?.catch(() => {})
    this.toolsInit = undefined
    this.defaultBroker?.dispose('tools_reset')
    this.defaultBroker = undefined
    await this.host?.close().catch(() => {})
    this.host = undefined
    this.cleanupContext?.()
    this.cleanupContext = undefined
    this.catalog = undefined
    this.clientNameByRemoteName = {}
    this.allowedAliases.clear()
    this.toolInputSchemas.clear()
    this.appliedRemoteSwarmMcpKey = undefined
  }

  private resolveStandbyPool(): StandbyRemoteToolHostPool | undefined {
    if (this.laneOptions.hostFactory || this.laneOptions.standbyPool === false) return undefined
    if (this.laneOptions.standbyPool) return this.laneOptions.standbyPool
    const raw = process.env.OC_CC5_TOOLHOST_STANDBY?.trim().toLowerCase()
    if (raw === '0' || raw === 'false' || raw === 'off') return undefined
    return getSharedStandbyToolHostPool()
  }

  private async ensureTools(
    supportsVision?: boolean,
    frozenPolicy?: PromptPrivacyPolicy,
  ): Promise<Cc5ToolCatalog> {
    return (this.toolsInit ??= (async () => {
      const swarmMcpKeyAtBuild = this.currentRemoteSwarmMcpKey()
      const standbyPool = this.resolveStandbyPool()
      // Overlap standby prewarm with buildPlatformContext so we never wait serially.
      if (standbyPool) {
        void standbyPool
          .prewarm(this.executionRoot, process.env, {
            maxInputBytes: REMOTE_V4_TOOL_INPUT_MAX_BYTES,
            maxResultBytes: REMOTE_V4_TOOL_RESULT_MAX_BYTES,
          })
          .catch((err) => void err)
      }
      const context = await this.buildPlatformContext(supportsVision, frozenPolicy, false)
      this.cleanupContext = context.cleanup
      this.resolvedPlatformPrompt = context.platformPrompt ?? ''
      this.resolvedPromptCwd = context.promptCwd ?? context.profile.cwd ?? this.opts.agentBaseDir
      this.lastBuiltFingerprint =
        context.promptPolicyFingerprint ??
        (frozenPolicy ? promptPrivacyFingerprint(frozenPolicy, this.opts.sessionId) : undefined)
      this.lastBuiltIntelligentUi = context.promptIntelligentUi
      this.promptInitialized = true
      try {
        const onPermission = (raw: Record<string, unknown>) => this.handleHostPermission(raw)
        let root: string
        let host: LaneToolHost
        if (this.laneOptions.hostFactory) {
          await privateDirAsync(this.executionRoot)
          const lifecycleId = randomUUID()
          root = join(this.executionRoot, `remotev4-${this.binding.driverId}-${lifecycleId}`)
          await privateDirAsync(root)
          await syncDirAsync(this.executionRoot)
          host = this.laneOptions.hostFactory(root, lifecycleId, context.profile, context.env, onPermission)
        } else if (standbyPool) {
          const claimed = await standbyPool.claim({
            executionRoot: this.executionRoot,
            driverId: this.binding.driverId,
            profile: context.profile,
            env: context.env,
            onPermission,
            options: {
              maxInputBytes: REMOTE_V4_TOOL_INPUT_MAX_BYTES,
              maxResultBytes: REMOTE_V4_TOOL_RESULT_MAX_BYTES,
            },
            baseEnvForReplenish: process.env,
          })
          root = claimed.root
          host = claimed.host
        } else {
          await privateDirAsync(this.executionRoot)
          const lifecycleId = randomUUID()
          root = join(this.executionRoot, `remotev4-${this.binding.driverId}-${lifecycleId}`)
          await privateDirAsync(root)
          await syncDirAsync(this.executionRoot)
          host = new Cc5ToolHost(
            root,
            lifecycleId,
            context.profile,
            onPermission,
            context.env,
            {
              maxInputBytes: REMOTE_V4_TOOL_INPUT_MAX_BYTES,
              maxResultBytes: REMOTE_V4_TOOL_RESULT_MAX_BYTES,
            },
          )
        }
        this.host = host
        const onHostResetNeeded = (abortedHost: LaneToolHost) => { if (this.host === abortedHost) { this.host = undefined; this.toolsInit = undefined } }
        const laneBrokerReq = { operationId: this.binding.operationId, sessionKey: this.opts.sessionKey, laneRoot: root, leaseId: this.laneOptions.execEnvLeaseId, onHostResetNeeded, getPermissionHandler: () => this.activeTurn?.onPermission }
        if (!this.selfhostBrokerBinding) this.selfhostBrokerBinding = resolveSelfhostRemoteLaneBroker(laneBrokerReq) ?? undefined
        // B05/B10: Instantiate default lane ToolBroker (and its WAL dir) ONLY when selfhost broker
        // is enabled or explicitly opted in — non-selfhost without external transport stays baseline.
        if (!this.laneOptions.brokerTransport && !this.defaultBroker) {
          if (this.selfhostBrokerBinding?.broker) this.defaultBroker = this.selfhostBrokerBinding.broker
          else if (this.laneOptions.enableDefaultBroker === true) this.defaultBroker = createDefaultLaneBroker(laneBrokerReq)
        }
        const compiled = compileCc5ToolCatalog(await host.tools())
        this.catalog = compiled
        this.clientNameByRemoteName = compiled.clientNameByRemoteName
        this.allowedAliases.clear()
        for (const remoteName of Object.keys(compiled.clientNameByRemoteName)) {
          this.allowedAliases.add(remoteName.slice('mcp__ocbridge__'.length))
        }
        const parsedCompiled = JSON.parse(compiled.json) as {
          tools: Array<{ name: string; inputSchema?: Record<string, unknown> }>
        }
        this.toolInputSchemas.clear()
        for (const tool of parsedCompiled.tools) {
          if (tool.inputSchema && typeof tool.inputSchema === 'object' && !Array.isArray(tool.inputSchema)) {
            this.toolInputSchemas.set(tool.name, tool.inputSchema)
          }
        }
        this.appliedRemoteSwarmMcpKey = swarmMcpKeyAtBuild
        return compiled
      } catch (err) {
        await this.host?.close().catch(() => {})
        this.host = undefined
        context.cleanup()
        this.cleanupContext = undefined
        this.appliedRemoteSwarmMcpKey = undefined
        throw err
      }
    })().catch((err) => {
      this.toolsInit = undefined
      throw err
    }))
  }

  private async handleHostPermission(raw: Record<string, unknown>): Promise<Record<string, unknown>> {
    const turn = this.activeTurn
    if (!turn || turn.cancelRequested || turn.abort.signal.aborted || this.stopRun !== undefined || !turn.onPermission) {
      throw new Error('REMOTE_PERMISSION_PROMPT_UNSUPPORTED')
    }
    const toolName = typeof raw.tool_name === 'string' && raw.tool_name.length > 0 ? raw.tool_name : 'AskUserQuestion'
    const toolUseId = typeof raw.tool_use_id === 'string' && raw.tool_use_id.length > 0 ? raw.tool_use_id : undefined
    const input =
      raw.input && typeof raw.input === 'object' && !Array.isArray(raw.input)
        ? (raw.input as Record<string, unknown>)
        : {}
    const permissionSuggestions = Array.isArray(raw.permission_suggestions) ? raw.permission_suggestions : undefined
    const request: PermissionRequest = {
      requestId: `perm-${randomUUID()}`,
      toolName,
      ...(toolUseId ? { toolUseId } : {}),
      input,
      ...(permissionSuggestions ? { permissionSuggestions } : {}),
    }

    const reply = await new Promise<Record<string, unknown>>((resolve, reject) => {
      if (turn.abort.signal.aborted || this.stopRun !== undefined) {
        reject(new Error('REMOTE_PERMISSION_ABORTED'))
        return
      }
      let settled = false
      const onAbort = () => {
        if (settled) return
        settled = true
        turn.abort.signal.removeEventListener('abort', onAbort)
        reject(new Error('REMOTE_PERMISSION_ABORTED'))
      }
      turn.abort.signal.addEventListener('abort', onAbort, { once: true })
      turn.onPermission!(request).then(
        (res) => {
          if (settled) return
          settled = true
          turn.abort.signal.removeEventListener('abort', onAbort)
          resolve(res)
        },
        (err) => {
          if (settled) return
          settled = true
          turn.abort.signal.removeEventListener('abort', onAbort)
          reject(err instanceof Error ? err : new Error('REMOTE_PERMISSION_REJECTED'))
        },
      )
    })

    return toolUseId && reply.toolUseID === undefined ? { ...reply, toolUseID: toolUseId } : reply
  }

  validateTurnSubmission(params: TurnParams): {
    readonly authority: string
    readonly lease: string
    readonly turnKey: string
    readonly payload: ModelAuthorityPayload
    readonly prompt: string
    readonly readOnly: boolean
    readonly serviceTier?: 'standard' | 'fast' | 'ultrafast'
    readonly content?: readonly RemoteDriverTurnContentBlock[]
  } {
    remotePoolNeed(
      !params.consultTurn && !this.opts.hermeticNoTools,
      'REMOTE_READ_ONLY_OR_CONSULT_UNSUPPORTED',
    )
    remotePoolNeed(!this.failure, this.failure?.message ?? 'REMOTE_LANE_FENCED')
    remotePoolNeed(this.stopRun === undefined, 'REMOTE_LANE_CLOSED')
    const authority = params.modelAuthority?.authorityEnvelope
    const lease = params.modelAuthority?.leaseEnvelope
    const turnKey = params.turnKey
    remotePoolNeed(
      typeof authority === 'string' &&
        typeof lease === 'string' &&
        typeof turnKey === 'string' &&
        /^[a-f0-9]{64}$/.test(turnKey),
      'REMOTE_TURN_AUTHORITY_MISSING',
    )
    const prompt =
      typeof params.input === 'string'
        ? params.input
        : params.input
            .filter((block) => !(block.optional === true && block.type !== 'text'))
            .map((block) => (typeof block.text === 'string' ? block.text : `[${block.type}]`))
            .join('\n')
    remotePoolNeed(prompt.trim().length > 0, 'REMOTE_PROMPT_EMPTY')

    const serviceTier = normalizeRemoteServiceTier(params.serviceTier)
    const content = extractRemoteTurnContent(params.input)

    const payload = verifyAuthority(authority, this.keyring, Date.now(), { allowExpired: true })
    const leasePayload = verifyTurnLease(lease, this.keyring, Date.now())
    assertLeaseMatchesAuthority(leasePayload, payload)
    remotePoolNeed(
      payload.engine === this.binding.authorityEngine &&
        payload.canonicalModel === this.binding.canonicalModel &&
        String(payload.uid) === this.binding.uid &&
        String(payload.containerId) === this.binding.containerDbId &&
        sameRemoteExecutionBackend(payload.executionBackend, this.backend),
      'REMOTE_TURN_AUTHORITY_SCOPE_MISMATCH',
    )
    remotePoolNeed(
      !this.seenAuthorityTurnIds.has(payload.authorityTurnId),
      'REMOTE_TURN_AUTHORITY_REPLAYED',
    )
    this.seenAuthorityTurnIds.add(payload.authorityTurnId)
    return {
      authority,
      lease,
      turnKey,
      payload,
      prompt,
      readOnly: params.readOnly === true,
      ...(serviceTier !== undefined ? { serviceTier } : {}),
      ...(content !== undefined ? { content } : {}),
    }
  }

  private async resolveTurnContentBlocks(
    blocks: readonly RemoteDriverTurnContentBlock[],
  ): Promise<RemoteDriverTurnContentBlock[]> {
    const repoSnap = this.opts.sessionId ? this.opts.getRepoSnapshot?.(this.opts.sessionId) : null
    const trustedMediaRoots = resolveTrustedMediaRoots({
      trustedMediaRoots: this.laneOptions.trustedMediaRoots,
      agentBaseDir: this.opts.agentBaseDir,
      promptCwd: this.resolvedPromptCwd,
      repoWorkspaceDir: repoSnap?.workspaceDir ?? undefined,
    })
    return await materializeRemoteTurnContentBlocks(blocks, {
      trustedMediaRoots,
      maxImageBytes: this.laneOptions.maxImageBytes ?? DEFAULT_MAX_IMAGE_BYTES,
      blobResolver: this.laneOptions.blobResolver,
      isInferredMimeBlock: (block) => inferredMimeBlocks.has(block),
      isOptionalBlock: (block) => optionalImageBlocks.has(block),
    })
  }

  async executeTurn(
    validated: {
      readonly authority: string
      readonly lease: string
      readonly turnKey: string
      readonly payload: ModelAuthorityPayload
      readonly prompt: string
      readonly effort?: string
      readonly serviceTier?: 'standard' | 'fast' | 'ultrafast'
      readonly content?: readonly RemoteDriverTurnContentBlock[]
      readonly readOnly?: boolean
    },
    handlers: RemoteTurnHandlers,
  ): Promise<RemoteContainerTurnOutcome> {
    const turn: ActiveLaneTurn = {
      turnKey: validated.turnKey,
      authority: validated.authority,
      authorityTurnId: validated.payload.authorityTurnId,
      payload: validated.payload,
      lease: { leaseEnvelope: validated.lease },
      readOnly: Boolean(validated.readOnly),
      onPermission: handlers.onPermissionRequest,
      dispatched: false,
      cancelRequested: false,
      interruptSent: false,
      abort: new AbortController(),
    }
    this.pendingTurns.add(turn)

    let releaseMutex!: () => void
    const prev = this.turnMutex
    this.turnMutex = new Promise<void>((res) => {
      releaseMutex = res
    })

    try {
      await prev
      this.pendingTurns.delete(turn)
      if (turn.cancelRequested || turn.abort.signal.aborted) {
        return { kind: 'abandoned', nativeSessionId: this.boundNativeSessionId ?? 'unassigned' }
      }
      this.activeTurn = turn
      remotePoolNeed(!this.failure && this.stopRun === undefined, this.failure?.message ?? 'REMOTE_LANE_CLOSED')
      const frozenPolicy = this.stagedPromptPrivacy ? structuredClone(this.stagedPromptPrivacy) : undefined
      const epochAtStart = this.configEpoch
      const supportsVision = validated.payload.executionDescriptor.supportsVision
      const hasImageContent = validated.content?.some((b) => b.type === 'image') === true
      const hasRequiredImageContent =
        validated.content?.some((b) => b.type === 'image' && !optionalImageBlocks.has(b)) === true
      let resolvedContent: RemoteDriverTurnContentBlock[] | undefined = validated.content
        ? [...validated.content]
        : undefined
      if (hasImageContent) {
        const visionTransportSupported =
          supportsVision === true &&
          isVisionTransportSupportedForDriver(this.binding.driverId, this.binding.authorityEngine)
        if (!visionTransportSupported) {
          remotePoolNeed(!hasRequiredImageContent, 'REMOTE_VISION_CONTENT_UNSUPPORTED')
          resolvedContent = undefined
        } else {
          const materialized = await this.resolveTurnContentBlocks(validated.content!)
          resolvedContent = materialized.some((b) => b.type === 'image') ? materialized : undefined
        }
      }
      const desiredFingerprint = frozenPolicy
        ? promptPrivacyFingerprint(frozenPolicy, this.opts.sessionId)
        : undefined
      const policyChanged =
        frozenPolicy !== undefined && desiredFingerprint !== this.appliedPromptPolicyFingerprint

      const desiredSwarmMcpKey = this.currentRemoteSwarmMcpKey()
      const toolsRefreshRequired =
        this.catalog !== undefined && desiredSwarmMcpKey !== this.appliedRemoteSwarmMcpKey

      if (
        this.remoteAdmissionAttempted &&
        !this.remoteAppStoppedProven &&
        (this.promptRefreshRequired || policyChanged || toolsRefreshRequired)
      ) {
        await this.recycleInternal(true)
      }

      if (toolsRefreshRequired) {
        await this.resetToolsInternal()
      }

      const hadToolsBefore = this.catalog !== undefined
      const catalog = await this.ensureTools(supportsVision, frozenPolicy)
      if (hadToolsBefore && (this.promptRefreshRequired || policyChanged || !this.promptInitialized)) {
        await this.refreshPlatformPrompt(supportsVision, frozenPolicy)
      }

      if (turn.cancelRequested || turn.abort.signal.aborted) {
        return { kind: 'abandoned', nativeSessionId: this.boundNativeSessionId ?? 'unassigned' }
      }
      remotePoolNeed(this.configEpoch === epochAtStart, 'PROMPT_PRIVACY_TURN_SUPERSEDED')
      if ((policyChanged || this.promptRefreshRequired || toolsRefreshRequired) && this.remoteAdmissionAttempted) {
        remotePoolNeed(this.remoteAppStoppedProven, 'REMOTE_APP_STOP_UNPROVEN')
      }

      const normalizedEffort = normalizeRemoteEffort(validated.effort)
      const { admittedReply, instructions } = await this.admitTurnOnRelay(
        turn,
        catalog,
        normalizedEffort,
      )
      turn.nativeSessionId = admittedReply.nativeSessionId
      this.boundNativeSessionId = admittedReply.nativeSessionId
      this.observation.bindSession(admittedReply.nativeSessionId)
      this.observation.beginTurn()
      handlers.onNativeSession(admittedReply.nativeSessionId)
      if (admittedReply.countersBaseline !== undefined) {
        handlers.onAdmittedBaseline?.(admittedReply.countersBaseline)
      }
      this.startLeaseRenewal(turn)

      if (turn.cancelRequested || turn.abort.signal.aborted) {
        this.observation.endTurn()
        turn.stopLease?.()
        await this.client.abandon(turn.turnKey)
        return { kind: 'abandoned', nativeSessionId: admittedReply.nativeSessionId }
      }

      turn.dispatched = true
      await this.client.command({
        kind: 'newTurn',
        commandId: `turn-${turn.authorityTurnId}`,
        model: this.binding.upstreamModel,
        prompt: validated.prompt,
        nativeSessionId: admittedReply.nativeSessionId,
        ...(normalizedEffort ? { effort: normalizedEffort } : {}),
        ...(validated.serviceTier ? { serviceTier: validated.serviceTier } : {}),
        ...(resolvedContent && resolvedContent.length > 0 ? { content: resolvedContent } : {}),
        instructions,
      })
      handlers.onSubmitted()

      if (turn.cancelRequested && !turn.interruptSent) {
        turn.interruptSent = true
        void this.sendInterrupt(turn).catch(() => {})
      }

      return await this.runActiveTurnLoops(turn, admittedReply.seq, handlers)
    } finally {
      this.pendingTurns.delete(turn)
      turn.stopLease?.()
      if (this.activeTurn === turn) {
        this.activeTurn = undefined
      }
      releaseMutex()
    }
  }

  private async admitTurnOnRelay(
    turn: ActiveLaneTurn,
    catalog: Cc5ToolCatalog,
    effort?: string,
  ): Promise<{ admittedReply: Awaited<ReturnType<RemotePoolRelayClient['admit']>>; instructions: string }> {
    const parsed = JSON.parse(catalog.json) as {
      tools: Array<{ name: string; description?: string; inputSchema: Record<string, unknown> }>
    }
    const wireTools = parsed.tools.map((t) => ({
      name: t.name, description: typeof t.description === 'string' ? t.description : t.name, inputSchema: t.inputSchema,
    }))
    const basePrompt = this.laneOptions.platformPrompt ?? this.resolvedPlatformPrompt
    const promptCwd = this.resolvedPromptCwd ?? this.opts.agentBaseDir
    const instructions = cc5RemotePrompt(basePrompt, catalog, promptCwd, REMOTE_V4_PROMPT_MAX_BYTES)
    const lease = turn.lease.leaseEnvelope
    this.admitted = {
      authority: turn.authority, lease, turnKey: turn.turnKey,
      authorityTurnId: turn.authorityTurnId, acceptedLeases: [lease],
    }
    this.remoteAdmissionAttempted = true
    this.remoteAppStoppedProven = false
    let admittedReply: Awaited<ReturnType<RemotePoolRelayClient['admit']>>
    try {
      admittedReply = await this.client.admit({
        authority: turn.authority,
        lease,
        turnKey: turn.turnKey,
        catalog: { tools: wireTools },
        instructions,
        ...(effort ? { effort } : {}),
      })
    } catch (err) {
      this.fence(err instanceof Error ? err : 'REMOTE_ADMIT_FAILED')
      throw err
    }
    this.appliedPromptPolicyFingerprint = this.lastBuiltFingerprint
    this.appliedPromptIntelligentUi = this.lastBuiltIntelligentUi
    this.promptRefreshRequired = false
    return { admittedReply, instructions }
  }

  private propagateToolCancel(callId: string, reason: string): void {
    const ext = this.laneOptions.brokerTransport ?? this.selfhostBrokerBinding?.externalTransport
    if (ext) void ext.cancel(callId, reason).catch((err) => { void err })
    if (this.defaultBroker) void this.defaultBroker.cancelCall(callId, reason).catch((err) => { void err })
    if (this.host && typeof this.host.cancel === 'function') this.host.cancel(callId, reason)
  }

  private async runActiveTurnLoops(
    turn: ActiveLaneTurn,
    initialSeq: number,
    handlers: RemoteTurnHandlers,
  ): Promise<RemoteContainerTurnOutcome> {
    let afterSeq = initialSeq
    let pollInFlight: Promise<RemoteContainerTurnOutcome | null> | undefined
    let settledOutcome: RemoteContainerTurnOutcome | null = null
    let pumpFatalError: Error | undefined
    const loopAbort = new AbortController()
    const scheduler = new RemoteToolScheduler({ maxReadOnly: DEFAULT_REMOTE_READ_ONLY_CONCURRENCY })
    const onTurnAbort = () => loopAbort.abort(turn.abort.signal.reason)
    turn.abort.signal.addEventListener('abort', onTurnAbort, { once: true })

    const pollOnce = (): Promise<RemoteContainerTurnOutcome | null> => {
      if (settledOutcome) return Promise.resolve(settledOutcome)
      return (pollInFlight ??= (async () => {
        try {
          for (const row of await this.client.poll(afterSeq)) {
            afterSeq = row.seq
            const frame = row.frame
            if (frame.kind === 'security') {
              this.observation.ingestSecurityEvent(frame.event)
              handlers.onSecurityEvent(frame.event)
            } else if (frame.kind === 'presentation') {
              handlers.onPresentationItem(frame.item)
            } else if (frame.kind === 'control_reply') {
              handlers.onControlReply?.(frame.reply)
            } else if (frame.kind === 'tool_cancel') {
              scheduler.cancel(frame.callId, frame.reason, (cid, rsn) => this.propagateToolCancel(cid, rsn))
            } else if (frame.kind === 'turn_settled') {
              this.observation.endTurn()
              settledOutcome = { kind: 'settled', receipt: frame.receipt, outcome: frame.outcome, nativeSessionId: turn.nativeSessionId! }
              loopAbort.abort()
              return settledOutcome
            } else if (frame.kind === 'relay_error') {
              throw new Error(frame.code)
            }
          }
          return null
        } finally {
          pollInFlight = undefined
        }
      })())
    }

    const pollLoop = async (): Promise<RemoteContainerTurnOutcome> => {
      while (!loopAbort.signal.aborted) {
        const out = await pollOnce()
        if (out) return out
        if (this.failure) throw this.failure
        await pause(POLL_IDLE_MS)
      }
      if (settledOutcome) return settledOutcome
      throw this.failure ?? pumpFatalError ?? new Error('REMOTE_TURN_ABORTED')
    }

    const toolPump = () =>
      runConcurrentToolPump({
        signal: loopAbort.signal,
        isSettled: () => settledOutcome !== null,
        isStopping: () => this.stopRun !== undefined,
        toolNext: () => this.client.toolNext(),
        pollOnce,
        pauseIdle: () => pause(TOOL_IDLE_MS),
        serveDelivery: (d) => this.serveToolDelivery(turn, d as Required<Pick<typeof d, 'authority' | 'lease' | 'turnKey' | 'request'>> & Pick<typeof d, 'cancelled' | 'cancelReason'>, handlers, scheduler, loopAbort.signal),
        onFatalError: (err) => {
          pumpFatalError = err
          this.fence(err.message)
          loopAbort.abort(err)
        },
      })

    try {
      const [outcome] = await Promise.all([
        pollLoop().catch((err) => {
          if (settledOutcome) return settledOutcome
          if (!turn.cancelRequested) this.fence(err instanceof Error ? err.message : 'REMOTE_POLL_FAILED')
          throw err
        }),
        toolPump().catch((err) => {
          if (settledOutcome) return
          this.fence(err instanceof Error ? err.message : 'REMOTE_TOOL_PUMP_FAILED')
          throw err
        }),
      ])
      return outcome
    } finally {
      loopAbort.abort()
      turn.abort.signal.removeEventListener('abort', onTurnAbort)
    }
  }

  private assertDeliveryLease(
    delivery: { lease: string },
    admitted: RemoteAdmittedIdentity,
    payload: ModelAuthorityPayload,
  ): void {
    if (delivery.lease === admitted.lease || admitted.acceptedLeases.includes(delivery.lease)) {
      return
    }
    const verified = verifyTurnLease(delivery.lease, this.keyring, Date.now(), { allowExpired: true })
    assertLeaseMatchesAuthority(verified, payload)
  }

  private async serveToolDelivery(
    turn: ActiveLaneTurn,
    delivery: {
      authority: string
      lease: string
      turnKey: string
      request: RemotePendingToolRequest
      cancelled?: boolean
      cancelReason?: string
    },
    handlers: RemoteTurnHandlers,
    scheduler: RemoteToolScheduler,
    loopSignal: AbortSignal,
  ): Promise<void> {
    const admitted = this.admitted
    remotePoolNeed(
      admitted !== undefined && delivery.authority === admitted.authority && delivery.turnKey === admitted.turnKey,
      'REMOTE_TOOL_ADMISSION_MISMATCH',
    )
    this.assertDeliveryLease(delivery, admitted, turn.payload)

    const req = delivery.request
    remotePoolNeed(
      req.server === REMOTE_DRIVER_CONTRACT.toolBridge.serverName &&
        req.argsHash === remoteCanonicalSha256(req.arguments),
      'REMOTE_TOOL_REQUEST_INVALID',
    )
    validateCc5NativeToolInput(`mcp__ocbridge__${req.name}`, req.arguments, REMOTE_V4_TOOL_INPUT_MAX_BYTES)
    const clientToolName = this.clientNameByRemoteName[`mcp__ocbridge__${req.name}`]
    remotePoolNeed(typeof clientToolName === 'string', 'REMOTE_TOOL_NOT_IN_CATALOG')
    if (delivery.cancelled === true) scheduler.cancel(req.callId, delivery.cancelReason)

    await this.observation.authorize(req, this.laneOptions.toolAuthorizeTimeoutMs ?? 5_000)

    const broker = this.laneOptions.brokerTransport ?? this.selfhostBrokerBinding?.externalTransport
    if (!broker && this.defaultBroker) {
      await this.defaultBroker.waitForHostIsolation()
      if (!this.host && this.stopRun === undefined) {
        await this.ensureTools(turn.payload.executionDescriptor.supportsVision, this.stagedPromptPrivacy)
      }
    }
    const host = this.host
    remotePoolNeed((broker !== undefined || host !== undefined) && this.stopRun === undefined, 'REMOTE_TOOLHOST_CLOSED')

    const readOnlyTurn = isEffectiveSwarmReadOnlyTurn(turn.readOnly, this.opts.sessionKey)
    if (readOnlyTurn && !isAllowedInReadOnlyTurn(clientToolName, req.arguments, { sessionKey: this.opts.sessionKey })) {
      const result: Cc5ToolResult = {
        content: [{ type: 'text', text: `Tool ${clientToolName} is disabled in read-only mode.` }],
        isError: true,
      }
      handlers.onToolExecuting?.({ callId: req.callId, clientToolName, remoteAlias: req.name, arguments: req.arguments, queueMs: 0 })
      handlers.onToolExecuted?.({ callId: req.callId, clientToolName, remoteAlias: req.name, result, queueMs: 0, execMs: 0, terminationReason: 'tool_error' })
      await this.client.toolResult(req.callId, result)
      await this.client.toolAck(req.callId)
      return
    }

    const outcome = await scheduler.run<Cc5ToolResult>({
      callId: req.callId,
      readOnlyConcurrent: isConcurrentReadOnlyToolCall(clientToolName, req.arguments),
      parentSignal: loopSignal,
      execute: async ({ signal, queueMs }) => {
        handlers.onToolExecuting?.({ callId: req.callId, clientToolName, remoteAlias: req.name, arguments: req.arguments, queueMs })
        this.activeBrokerCallIds.add(req.callId)
        try {
          return await executeLaneToolViaBrokerOrHost({
            callId: req.callId,
            clientToolName,
            arguments: req.arguments,
            schema: this.toolInputSchemas.get(req.name),
            authorityTurnId: admitted.authorityTurnId,
            turnKey: admitted.turnKey,
            nativeSessionUuid: toHostSessionUuid(this.binding.operationId, req.nativeSessionId),
            sessionKey: this.opts.sessionKey,
            readOnly: readOnlyTurn,
            signal,
            broker,
            brokerLeaseId: this.laneOptions.execEnvLeaseId ?? this.binding.operationId,
            fencing: this.laneOptions.fencingTokenProvider?.() ?? this.selfhostBrokerBinding?.fencingTokenProvider?.(),
            issueCapabilityToken: this.laneOptions.issueCapabilityToken ?? this.selfhostBrokerBinding?.issueCapabilityToken,
            laneBroker: this.defaultBroker,
            host,
            hasPerCallCancel: () => scheduler.getCancelReason(req.callId) !== undefined,
          })
        } finally {
          this.activeBrokerCallIds.delete(req.callId)
        }
      },
    })
    if (outcome.kind === 'aborted') return

    const settled = settleScheduledToolOutcome(clientToolName, outcome)
    handlers.onToolExecuted?.({
      callId: req.callId,
      clientToolName,
      remoteAlias: req.name,
      result: settled.result,
      queueMs: outcome.queueMs,
      execMs: outcome.execMs,
      ...(settled.terminationReason !== undefined ? { terminationReason: settled.terminationReason } : {}),
      ...(settled.cancelReason !== undefined ? { cancelReason: settled.cancelReason } : {}),
    })
    if (this.stopRun !== undefined || this.failure !== undefined) return
    await this.client.toolResult(req.callId, settled.result)
    await this.client.toolAck(req.callId)
  }

  private startLeaseRenewal(turn: ActiveLaneTurn): void {
    if (this.activeTurn !== turn || this.stopRun !== undefined) return
    const controller = new AbortController()
    let timer: NodeJS.Timeout | undefined
    const stop = () => {
      if (turn.stopLease !== stop) return
      turn.stopLease = undefined
      controller.abort(new Error('remote-driver-v4 turn ended'))
      if (timer) clearTimeout(timer)
      timer = undefined
    }
    turn.stopLease = stop

    const schedule = (delayMs: number) => {
      if (turn.stopLease !== stop || this.activeTurn !== turn) return
      timer = setTimeout(() => {
        void run()
      }, delayMs)
      timer.unref()
    }

    const run = async (): Promise<void> => {
      if (this.activeTurn !== turn || this.stopRun !== undefined) return
      try {
        const renewed = await refreshTurnModelAuthorityLease(turn.turnKey, turn.lease, {
          ...(this.laneOptions.renewLease ? { renew: this.laneOptions.renewLease } : {}),
          signal: controller.signal,
          onRetry: (err, failures) => {
            if (failures === 1 || failures % 10 === 0) {
              log.warn('remote-driver-v4 lease renewal retry', {
                sessionKey: this.opts.sessionKey,
                turnKey: turn.turnKey,
                failures,
                err: err instanceof Error ? err.message : 'unknown',
              })
            }
          },
        })
        if (this.activeTurn !== turn || this.stopRun !== undefined) return
        await this.client.renew(renewed.lease)
        if (this.activeTurn !== turn || this.admitted?.turnKey !== turn.turnKey) return
        const accepted = [renewed.lease, ...this.admitted.acceptedLeases].filter(
          (v, idx, all) => all.indexOf(v) === idx,
        )
        this.admitted = { ...this.admitted, lease: renewed.lease, acceptedLeases: accepted }
        schedule(this.laneOptions.leaseRenewAfterMs ?? TURN_LEASE_RENEW_AFTER_MS)
      } catch (err) {
        if (this.activeTurn !== turn || this.stopRun !== undefined) return
        if (err instanceof RenewTurnLeaseError && !err.retryable) {
          if (FENCED_TURN_LEASE_CODES.has(err.code)) {
            this.fence(err.code)
            return
          }
          log.warn('remote-driver-v4 lease renewal stopped without fencing active turn', {
            sessionKey: this.opts.sessionKey,
            turnKey: turn.turnKey,
            code: err.code,
            status: err.status,
          })
          return
        }
        schedule(LEASE_RENEW_RETRY_MS)
      }
    }

    schedule(this.laneOptions.leaseRenewAfterMs ?? TURN_LEASE_RENEW_AFTER_MS)
  }

  private async sendInterrupt(turn: ActiveLaneTurn): Promise<void> {
    if (!turn.nativeSessionId || this.stopRun !== undefined) return
    await this.client.command({
      kind: 'interrupt',
      commandId: `interrupt-${randomUUID()}`,
      nativeSessionId: turn.nativeSessionId,
    })
  }

  private cancelAllInflightTools(reason: string): void {
    const ext = this.laneOptions.brokerTransport ?? this.selfhostBrokerBinding?.externalTransport
    for (const callId of [...this.activeBrokerCallIds]) {
      if (ext) void ext.cancel(callId, reason).catch((err) => { void err })
      if (this.host && typeof this.host.cancel === 'function') this.host.cancel(callId, reason)
    }
    if (this.defaultBroker) void this.defaultBroker.cancelActive(reason).catch((err) => { void err })
  }

  interrupt(): boolean {
    let hit = false
    this.cancelAllInflightTools('TURN_INTERRUPTED')
    for (const pending of this.pendingTurns) {
      if (!pending.cancelRequested) {
        pending.cancelRequested = true
        pending.abort.abort(new Error('USER_CANCELLED'))
      }
      hit = true
    }
    const turn = this.activeTurn
    if (turn) {
      hit = true
      turn.cancelRequested = true
      if (!turn.dispatched) {
        turn.abort.abort(new Error('USER_CANCELLED'))
      } else if (!turn.interruptSent) {
        turn.interruptSent = true
        void this.sendInterrupt(turn).catch((err) => {
          this.fence(err instanceof Error ? err.message : 'REMOTE_INTERRUPT_FAILED')
        })
      }
    }
    return hit
  }

  private cancelLocalActivity(reason: string): void {
    this.cancelAllInflightTools(reason)
    this.defaultBroker?.dispose(reason)
    this.selfhostBrokerBinding = undefined
    for (const pending of this.pendingTurns) {
      pending.cancelRequested = true
      pending.abort.abort(new Error(reason))
    }
    this.activeTurn?.abort.abort(new Error(reason))
    this.activeTurn?.stopLease?.()
  }

  stopLane(): Promise<void> {
    this.cancelLocalActivity('REMOTE_LANE_STOPPING')
    return (this.stopRun ??= (async () => {
      const stopping = this.client.stop()
      stopping.catch(() => {})
      let localErr: unknown
      try {
        await this.toolsInit?.catch(() => {})
        await this.host?.close()
        this.host = undefined
        this.cleanupContext?.()
        this.cleanupContext = undefined
      } catch (err) {
        localErr = err
      }
      let toolStoppedAcked = false
      if (!localErr) {
        toolStoppedAcked = await this.proveLocalStop(
          this.admitted ?? { authorityTurnId: '', turnKey: '' },
          stopping,
        )
      }
      await (toolStoppedAcked ? stopping.catch(() => this.client.stop()) : stopping)
      this.laneStopCompleted = true
      this.remoteAppStoppedProven = true
      this.appliedPromptPolicyFingerprint = undefined
      this.appliedPromptIntelligentUi = undefined
      this.appliedRemoteSwarmMcpKey = undefined
      if (localErr) throw localErr
    })().catch((err) => {
      this.stopRun = undefined
      throw err
    }))
  }

  private detachLocalOnly(reason: string): Promise<void> {
    this.cancelLocalActivity(reason)
    this.client.markClosed()
    return (this.stopRun ??= (async () => {
      let localErr: unknown
      try {
        await this.toolsInit?.catch(() => {})
        await this.host?.close()
        this.host = undefined
        this.cleanupContext?.()
        this.cleanupContext = undefined
      } catch (err) {
        localErr = err
      }
      this.laneStopCompleted = true
      this.remoteAppStoppedProven = true
      this.appliedPromptPolicyFingerprint = undefined
      this.appliedPromptIntelligentUi = undefined
      this.appliedRemoteSwarmMcpKey = undefined
      if (localErr) throw localErr
    })().catch((err) => {
      this.stopRun = undefined
      throw err
    }))
  }

  /**
   * Local-only teardown when the host has already published a strictly newer
   * sticky generation for the same `operationId` at the shared `relay.sock` path.
   * Never calls `/stop` on the shared socket so the newer generation is untouched.
   */
  detachSupersededGeneration(nextBackend: RemoteExecutionBackend): Promise<void> {
    remotePoolNeed(
      isRemoteExecutionGenerationAdvance(this.backend, nextBackend),
      'REMOTE_DETACH_SCOPE_INVALID',
    )
    return this.detachLocalOnly('REMOTE_LANE_SUPERSEDED')
  }

  /**
   * Local-only teardown when the container replaces its local session/adapter
   * (e.g. `projectId`, `workspaceCwd`, or agent identity changed) while the
   * replacement adapter reuses the exact same live host `relay.sock` binding.
   * Never calls `/stop` on the shared socket so the live host lane stays intact.
   */
  detachForSameBackendReplacement(nextBackend: RemoteExecutionBackend): Promise<void> {
    remotePoolNeed(
      sameRemoteExecutionBackend(this.backend, nextBackend),
      'REMOTE_DETACH_SCOPE_INVALID',
    )
    remotePoolNeed(this.activeTurn === undefined, 'REMOTE_DETACH_DURING_ACTIVE_TURN')
    return this.detachLocalOnly('REMOTE_LANE_REPLACED')
  }

  private async proveLocalStop(
    admitted: { authorityTurnId: string; turnKey: string },
    stopping: Promise<void>,
  ): Promise<boolean> {
    let settled = false
    void stopping.then(() => { settled = true }, () => { settled = true })
    const payload = admitted.authorityTurnId
      ? admitted
      : { authorityTurnId: undefined as unknown as string, turnKey: undefined as unknown as string }
    for (let attempt = 0; attempt < 200 && !settled; attempt++) {
      try { await this.client.toolStopped(payload); return true } catch { /* wait until revoked */ }
      await pause(10)
    }
    return this.client.toolStopped(payload).then(() => true, () => false)
  }
}
