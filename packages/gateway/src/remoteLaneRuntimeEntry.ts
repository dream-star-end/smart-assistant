/**
 * Package subpath entry for `@openclaude/gateway/cc5-container-runtime`.
 * Lives in `rt-misc` (rank 2) so it cleanly composes `remotePool` (`rt-codex-remote`, rank 1)
 * with lane-ownership & legacy recovery exports (`rt-cc5` / `codexCommissioning`, rank 1)
 * with zero cross-subdomain boundary violations and zero `syncIo`.
 */
import type { Cc5PolicyEnvironment } from '@openclaude/protocol'
import {
  isLivePeerOwnedLane,
  isProcessAliveWithStartTicks,
  isUnixSocketListening,
  readLaneOwnerFile,
  readProcessStartTicks,
  scanLivePeerOwnedLanesSync,
} from './cc5LaneOwnership.js'
import { Cc5SshHost, type Cc5SshHostConfig, type RemoteCcTarget } from './cc5SshHost.js'
import { RemotePoolSshHost } from './remotePool/sshTransport.js'
import type { RemotePoolLaneSpec } from './remotePool/types.js'
import type { RemoteFinanceFactory } from './remoteFinance.js'
import {
  createNonRootRemoteLaneRuntimeWithOwnership,
  createRemoteLaneRuntimeWithOwnership,
} from './remotePool/laneRuntime.js'
import type {
  LaneOwnershipPort,
  RemoteLaneHooks,
  RemoteLaneRuntimePort,
  RuntimeOptions,
} from './remotePool/laneRuntimeTypes.js'

// Master, operator CLI and standalone relay share only the frozen stop-proof capability.
// Restore the existing driver generation; never provision a new one during recovery.
export const remoteLaneStopProofs = Object.freeze({
  stopDriver: (target: RemoteCcTarget, spec: RemotePoolLaneSpec) =>
    RemotePoolSshHost.forSshTarget(target, spec, undefined, true).stop(),
  stopLegacyCc: (spec: Readonly<Cc5SshHostConfig>) => new Cc5SshHost(spec).stop(),
})

const DEFAULT_LANE_OWNERSHIP: LaneOwnershipPort = Object.freeze({
  readProcessStartTicks,
  isProcessAliveWithStartTicks,
  isUnixSocketListening,
  readLaneOwnerFile,
  isLivePeerOwnedLane,
  scanLivePeerOwnedLanesSync,
})

export function createRemoteLaneRuntime(input: {
  selfhost: boolean
  remotePoolV4?: boolean
  env: Cc5PolicyEnvironment
  configuration: () => RuntimeOptions
  financeFactory: RemoteFinanceFactory
  hooks: RemoteLaneHooks
}): RemoteLaneRuntimePort | undefined {
  return createRemoteLaneRuntimeWithOwnership({ ...input, ownership: DEFAULT_LANE_OWNERSHIP })
}

export function __createNonRootRemoteLaneRuntimeForTests(input: {
  selfhost: boolean
  remotePoolV4?: boolean
  env: Cc5PolicyEnvironment
  configuration: () => RuntimeOptions
  financeFactory: RemoteFinanceFactory
  hooks: RemoteLaneHooks
}): RemoteLaneRuntimePort | undefined {
  return createNonRootRemoteLaneRuntimeWithOwnership({ ...input, ownership: DEFAULT_LANE_OWNERSHIP })
}

export { selectedLaneBackend } from './remotePool/laneRuntime.js'
export {
  CC5_CONTAINER_MOUNT,
  REMOTE_LANE_PEER_RELEASE_UNPROVEN,
  REMOTE_LANE_UNAVAILABLE,
  REMOTE_NODE_MEMORY_EXHAUSTED,
  type Cc5PreparedContainer,
  type PeerSessionHandoverInput,
  type PeerSessionHandoverResult,
  type RemoteCcTarget,
  type RemoteDriverV4LanePlacement,
  type RemoteLaneHooks,
  type RemoteLanePlacement,
  type RemoteLaneRequest,
  type RemoteLaneRuntimePort,
  type RemoteLaneState,
  type RuntimeOptions,
} from './remotePool/laneRuntimeTypes.js'
export {
  LANE_OWNER_FILENAME,
  isLivePeerOwnedLane,
  isProcessAliveWithStartTicks,
  isUnixSocketListening,
  readLaneOwnerFile,
  readProcessStartTicks,
  writeLaneOwnerFile,
  type LaneOwnerMetadata,
  type ProcessAliveChecker,
  type SocketListeningChecker,
} from './cc5LaneOwnership.js'
export {
  RemotePoolSshMuxPool,
  buildPinnedSshMasterArgs,
  type RemotePoolSshMuxPoolOptions,
  type RemotePoolSshMuxPort,
  type RemotePoolSshMuxTarget,
  type SshMuxLease,
} from './remotePool/sshMuxPool.js'
export { cc5ControlRequest, type Cc5BridgeBinding } from './cc5BridgePort.js'
export {
  type RemoteNodeOs,
  normalizeRemoteNodeOs,
  isValidRemoteSshUser,
  isValidRemotePythonPath,
  defaultRemotePythonPath,
  resolveRemoteHomeDir,
  resolveRemoteTaskRootPrefix,
} from './remotePool/nodePlatform.js'
export { Cc5SshHost }
export { defaultRemoteCcTarget } from './cc5SshHost.js'
export { CodexSshHost, type CodexLaneSpec } from './codexCommissioning.js'
