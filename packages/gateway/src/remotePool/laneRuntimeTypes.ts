/**
 * Contracts, constants, and dependency-injection ports for the master `remote-driver-v4`
 * lane runtime. Pure types + constants: zero `syncIo`, zero `R3-*`, zero `rt-cc5` imports.
 */
import type {
  AuthorityKeyring,
  RemoteExecutionBackend,
  RequiredTurnCapabilities,
} from '@openclaude/protocol'
import type {
  LaneOwnerMetadata,
  ProcessAliveChecker,
  SocketListeningChecker,
} from '../cc5LaneOwnership.js'
import { CC5_MOUNT } from '../execEnv/remoteToolPrimitives.js'
import type { RemotePoolRelay } from './relay.js'
import type { RemotePoolSshMuxPort } from './sshMuxPool.js'
import type { RemotePoolBinding, RemotePoolHostPort, RemotePoolLaneSpec } from './types.js'

export type { LaneOwnerMetadata, ProcessAliveChecker, SocketListeningChecker }

export interface RemoteCcTarget {
  host: string
  port: number
  user: string
  keyPath: string
  knownHostsPath: string
  /** Digest of the exact controller this target's guard was installed to accept. */
  controllerSha256: string
  taskRootPrefix: string
  /** CLI model handed to the remote session (`--model`). */
  upstreamModel: string
  /** Remote account directory `~/.claude-<profileDir>`; absent means the default login. */
  profileDir?: string
}

export interface LaneOwnershipPort {
  readonly readProcessStartTicks: (pid: number) => string | null
  readonly isProcessAliveWithStartTicks: ProcessAliveChecker
  readonly isUnixSocketListening: SocketListeningChecker
  readonly readLaneOwnerFile: (dir: string) => LaneOwnerMetadata | null
  readonly isLivePeerOwnedLane: (
    viewEntryDir: string,
    selfSlot: string,
    selfInstanceId: string,
    isProcessAlive?: ProcessAliveChecker,
  ) => { livePeer: boolean; owner: LaneOwnerMetadata | null }
  readonly scanLivePeerOwnedLanesSync: (input: {
    baseRoot: string
    uid: string
    ownerUid: number
    ownerSlot: string
    ownerInstanceId: string
    knownMounts: ReadonlyMap<string, string>
    isProcessAlive?: ProcessAliveChecker
    isSocketListening?: SocketListeningChecker
    filter?: {
      readonly containerDbId?: string
      readonly sessionKey?: string
      readonly operationId?: string
    }
  }) => boolean
}

export interface FsIdentity {
  readonly requireRoot: boolean
  readonly ownerUid: number
  readonly viewGid: number
  readonly toolSocketUid: number
  readonly toolSocketGid: number
  readonly controlSocketUid: number
  readonly controlSocketGid: number
}

export const PRODUCTION_FS_IDENTITY: FsIdentity = Object.freeze({
  requireRoot: true,
  ownerUid: 0,
  viewGid: 1000,
  toolSocketUid: 0,
  toolSocketGid: 0,
  controlSocketUid: 1000,
  controlSocketGid: 1000,
})

export const LANE_RUNTIME_REJECTED = 'CC5_FRESH_CONTAINER_BINDING_REJECTED'
export const REMOTE_LANE_UNAVAILABLE = 'REMOTE_LANE_UNAVAILABLE'
export const REMOTE_LANE_PEER_RELEASE_UNPROVEN = 'REMOTE_LANE_PEER_RELEASE_UNPROVEN'
export const REMOTE_NODE_MEMORY_EXHAUSTED = 'REMOTE_NODE_MEMORY_EXHAUSTED'
export const CC5_CONTAINER_MOUNT = CC5_MOUNT
export const LANE_OWNER_FILENAME = 'owner.json'
export const DEFAULT_ADMIT_RESERVATION_MS = 60_000
export const STAGING_GRACE_MS = 5_000

export interface Cc5PreparedContainer {
  readonly mountSource: string
  readonly containerDbId: string
}

export interface RemoteDriverV4LanePlacement {
  readonly binding: Readonly<RemotePoolBinding>
  readonly spec: RemotePoolLaneSpec
  readonly sshTarget: Readonly<RemoteCcTarget>
}

export interface RemoteLanePlacement {
  readonly target: Readonly<RemoteCcTarget>
  readonly taskRoot: string
  readonly operationId: string
  readonly runId: string
  readonly provisionPacket: Buffer
  readonly generation?: string
  readonly codex?: unknown
  readonly v4?: RemoteDriverV4LanePlacement
  readonly profileId?: string
}

export interface RemoteLaneRequest {
  readonly engine?: 'ccb' | 'codex' | 'antigravity'
  readonly uid: number
  readonly containerDbId: string
  readonly sessionKey: string
  readonly canonicalModel: string
  readonly allowStickyFailover?: boolean
  readonly requiredCapabilities?: RequiredTurnCapabilities
  readonly systemPromptSha256?: string
}

export type RemoteLaneState = 'running' | 'released' | 'unknown'

export interface RemoteLaneHooks {
  place(request: RemoteLaneRequest & { readonly dockerId: string }): Promise<RemoteLanePlacement>
  onState?(
    operationId: string,
    state: RemoteLaneState,
    generation?: string,
    isV4?: boolean,
  ): void | Promise<void>
  onNativeThread?(
    operationId: string,
    generation: string,
    nativeThreadId: string,
    isV4?: boolean,
  ): Promise<void>
  onRemoteStart?(operationId: string, generation: string, isV4?: boolean): Promise<void>
  registerDrainRelay?(id: string, relay: { readonly idle: boolean }): () => void
}

export interface RemoteLaneRuntimePort {
  prepare(input: {
    uid: number
    containerDbId: string
    local: boolean
    publicKeyring: string
  }): Promise<Cc5PreparedContainer | null>
  bindCreated(handle: Cc5PreparedContainer, dockerId: string): Promise<void>
  activate(handle: Cc5PreparedContainer, dockerId: string): Promise<void>
  release(
    containerDbId: string,
    dockerId?: string,
    opts?: {
      readonly skipViewCleanup?: boolean
      readonly peerCleanup?: () => Promise<boolean>
    },
  ): Promise<void>
  ensureLane(request: RemoteLaneRequest): Promise<RemoteExecutionBackend>
  releaseChat(uid: number, chatId: string): Promise<void>
  releaseSessionKey?(
    uid: number,
    sessionKey: string,
    opts?: { containerDbId?: string; operationId?: string; generation?: string },
  ): Promise<{ released: boolean; state: 'released' | 'not_found' | 'mismatch' | 'unknown' }>
  releaseSessionIfIdle?(
    sessionKey: string,
    opts?: { operationId?: string },
  ): Promise<{ status: 'released' | 'busy' | 'not_found' | 'unknown' }>
  drainOwnIdleAndOwnedLanes?(opts?: { readonly force?: boolean }): Promise<void>
  hasLivePeerOwnedLane?(filter?: {
    readonly containerDbId?: string
    readonly sessionKey?: string
    readonly operationId?: string
  }): boolean
}

export interface PeerSessionHandoverInput {
  sessionKey: string
  operationId: string
  ownerSlot: string
  ownerPid: number
}

export type PeerSessionHandoverResult = 'released' | 'busy' | 'unavailable'

export interface RuntimeOptions {
  baseRoot: string
  controllerPath: string
  evidenceRoot?: string
  /** Optional shared root-owned SSH ControlMaster pool to avoid repeated fresh handshakes. */
  sshMuxPool?: RemotePoolSshMuxPort
  /** Optional test fixture seam to inject a v4 host port instead of spawning SSH/sandbox. */
  v4HostFactory?: (placement: RemoteDriverV4LanePlacement) => RemotePoolHostPort
  /** Legacy unused fixture hook retained in type signature for backwards compatibility. */
  hostFactory?: unknown
  ownerSlot?: string
  ownerInstanceId?: string
  admitReservationMs?: number
  isProcessAlive?: ProcessAliveChecker
  isSocketListening?: SocketListeningChecker
  peerSessionHandover?: (input: PeerSessionHandoverInput) => Promise<PeerSessionHandoverResult>
}

export interface ActiveLane {
  readonly container: ContainerState
  readonly sessionKey: string
  readonly canonicalModel: string
  readonly operationId: string
  readonly profileId?: string
  readonly dir: string
  readonly view: string
  readonly generation: string
  readonly relay: RemotePoolRelay
  binding: Readonly<RemotePoolBinding>
  readonly isV4: true
  unregisterDrain?: () => void
  stopping?: Promise<void>
  lastUsedAt: number
  admitReservationUntil: number
  activeControlRequests: number
  creationFailed?: boolean
  verifiedCapabilityKeys?: ReadonlySet<string>
}

export interface ContainerState {
  readonly handle: Cc5PreparedContainer
  readonly root: string
  readonly keyring: AuthorityKeyring
  dockerId?: string
  state: 'prepared' | 'bound' | 'active' | 'released'
  release?: Promise<void>
}

export interface ChatOwner {
  lane?: ActiveLane
  tail: Promise<unknown>
}

export const CONTAINER_STATE_RANK: Record<ContainerState['state'], number> = {
  prepared: 1,
  bound: 2,
  active: 3,
  released: 4,
}

export function canonicalLaneCapabilityKey(
  caps: RemoteLaneRequest['requiredCapabilities'],
): string | null {
  if (!caps) return null
  const entries = Object.entries(caps)
    .filter(([, v]) => v !== undefined && v !== false)
    .sort(([a], [b]) => a.localeCompare(b))
  return entries.length > 0 ? JSON.stringify(entries) : null
}
