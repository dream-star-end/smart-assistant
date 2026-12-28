/**
 * Account policy is shared with egress. Only the master or an explicit operator
 * entrypoint can bind the capabilities needed by remote control workflows.
 * The recovery port deliberately exposes stop proofs, not provision or launch.
 */
import type { Cc5SshHost, RemoteCcTarget } from '@openclaude/gateway/cc5-container-runtime'
import type {
  DriverWorkerClient,
  RemoteObservationGate,
  RemotePoolLaneSpec,
  RemotePoolProbeHost,
  RemotePoolProbeSpec,
  RemotePoolRelay,
  RemotePoolSshHost,
} from '@openclaude/gateway/remote-pool'
import type { createRemoteDriverTurnFinance } from '../../billing/remoteDriverTurnBilling.js'
import type { createRemoteNativeTurnFinance } from '../../billing/remoteNativeTurnBilling.js'
import type {
  admitDispatch, admitDispatchTx, casToTerminal, heartbeatLease,
} from '../../dispatch/turnDispatchStore.js'

function requiredPort<T extends object>(name: string) {
  let installed: Readonly<T> | undefined
  return Object.freeze({
    install(port: T): void {
      if (installed && installed !== port) throw new Error(`${name}_ALREADY_BOUND`)
      installed = Object.freeze(port)
    },
    get(): Readonly<T> {
      if (!installed) throw new Error(`${name}_UNCONFIGURED`)
      return installed
    },
  })
}

export interface RecoveryPort {
  stopDriver(target: RemoteCcTarget, spec: RemotePoolLaneSpec): ReturnType<RemotePoolSshHost['stop']>
  stopLegacyCc(spec: ConstructorParameters<typeof Cc5SshHost>[0]): ReturnType<Cc5SshHost['stop']>
}

export interface ProbePort {
  probeHost(target: RemoteCcTarget, spec: RemotePoolProbeSpec): Pick<RemotePoolProbeHost, 'probe'>
  readonly DriverWorkerClient: typeof DriverWorkerClient
}

interface DispatchFence {
  readonly heartbeatLease: typeof heartbeatLease
  readonly casToTerminal: typeof casToTerminal
}

export interface VerificationPort extends DispatchFence {
  readonly admitDispatchTx: typeof admitDispatchTx
  readonly createRemoteDriverTurnFinance: typeof createRemoteDriverTurnFinance
  readonly DriverWorkerClient: typeof DriverWorkerClient
  readonly RemoteObservationGate: typeof RemoteObservationGate
  readonly RemotePoolRelay: typeof RemotePoolRelay
  verificationHost(target: RemoteCcTarget, spec: RemotePoolLaneSpec): RemotePoolSshHost
}

export interface CommissionPort extends DispatchFence {
  readonly admitDispatch: typeof admitDispatch
  readonly createRemoteNativeTurnFinance: typeof createRemoteNativeTurnFinance
}

export const recoveryPort = requiredPort<RecoveryPort>('REMOTE_RECOVERY_PORT')
export const probePort = requiredPort<ProbePort>('REMOTE_PROBE_PORT')
export const verificationPort = requiredPort<VerificationPort>('REMOTE_VERIFICATION_PORT')
export const commissionPort = requiredPort<CommissionPort>('CODEX_COMMISSION_PORT')
