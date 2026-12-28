// Compose the production control plane once, before any recovery or drift jobs start.
import {
  DriverWorkerClient, RemoteObservationGate, RemotePoolRelay, RemotePoolSshHost,
} from '@openclaude/gateway/remote-pool'
import { createRemoteDriverTurnFinance } from '../billing/remoteDriverTurnBilling.js'
import { createRemoteNativeTurnFinance } from '../billing/remoteNativeTurnBilling.js'
import { admitDispatch, admitDispatchTx, casToTerminal, heartbeatLease } from '../dispatch/turnDispatchStore.js'
import {
  type CommissionPort, type VerificationPort, commissionPort, verificationPort,
} from '../account-pool/remotePool/masterPorts.js'
import { installRemoteProbePort, installRemoteRecoveryPort } from './remoteControllerPorts.js'

const verification: VerificationPort = {
  admitDispatchTx,
  casToTerminal,
  heartbeatLease,
  createRemoteDriverTurnFinance,
  DriverWorkerClient,
  RemoteObservationGate,
  RemotePoolRelay,
  verificationHost: (target, spec) => RemotePoolSshHost.forSshTarget(target, spec),
}
const commission: CommissionPort = {
  admitDispatch, casToTerminal, heartbeatLease, createRemoteNativeTurnFinance,
}

export function installMasterRemotePoolPorts(): void {
  installRemoteProbePort()
  installRemoteRecoveryPort()
  verificationPort.install(verification)
  commissionPort.install(commission)
}
