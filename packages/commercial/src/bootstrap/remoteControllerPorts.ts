// Operator CLIs do not load billing or dispatch just to inspect or retire a lane.
import { remoteLaneStopProofs } from '@openclaude/gateway/cc5-container-runtime'
import { DriverWorkerClient, RemotePoolProbeHost } from '@openclaude/gateway/remote-pool'
import { type ProbePort, probePort, recoveryPort } from '../account-pool/remotePool/masterPorts.js'

const probe: ProbePort = {
  probeHost: (target, spec) => RemotePoolProbeHost.forSshTarget(target, spec),
  DriverWorkerClient,
}

export function installRemoteRecoveryPort(): void {
  recoveryPort.install(remoteLaneStopProofs)
}

export function installRemoteProbePort(): void {
  probePort.install(probe)
}
