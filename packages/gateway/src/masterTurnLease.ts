/** Master-client entry for local and remote session owners, including
 * explicit transports and stronger remote-v4 epoch proofs. */
import { masterChannelEndpoint } from './settings/containerRuntime.js'
import { postTurnLease } from './transport/masterRpc.js'
import {
  advanceTurnLease,
  requestTurnLease,
  type RenewedTurnLease,
  type RenewTurnLeaseOpts,
  type RefreshTurnModelAuthorityLeaseOpts as RefreshPolicy,
} from './contracts/turnLeaseRenewal.js'

export type { RenewedTurnLease, RenewTurnLeaseOpts }
export { RenewTurnLeaseError, type RenewTurnLeaseErrorDetails } from './contracts/turnLeaseRenewal.js'

export async function renewTurnLease(
  turnKey: string,
  lease: string,
  opts: RenewTurnLeaseOpts = {},
): Promise<RenewedTurnLease> {
  return requestTurnLease(masterChannelEndpoint(opts.env), postTurnLease, turnKey, lease, opts)
}

export interface RefreshTurnModelAuthorityLeaseOpts extends RefreshPolicy {
  renew?: typeof renewTurnLease
}

export async function refreshTurnModelAuthorityLease(
  turnKey: string,
  authority: { leaseEnvelope: string; securityEpoch?: number },
  opts: RefreshTurnModelAuthorityLeaseOpts = {},
): Promise<RenewedTurnLease> {
  return advanceTurnLease(
    turnKey, authority,
    (key, lease) => (opts.renew ?? renewTurnLease)(key, lease, opts),
    opts,
  )
}
