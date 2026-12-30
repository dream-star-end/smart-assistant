import { commissionContainerSource, type CommissionContainerSource } from '../account-pool/codexCommissioningContainer.js'
import { getV3ContainerStatus, type V3SupervisorDeps } from './v3supervisor.js'

/** Only the application owner binds the real, inspected runtime. Never use
 * a request-supplied container identity or the retired v2 columns. */
export function makeAdminCommissionContainerSource(
  deps: V3SupervisorDeps,
  uid: 1 | 3,
): CommissionContainerSource & { readonly sponsorUid: 1 | 3 } {
  const source = commissionContainerSource(() => getV3ContainerStatus(deps, uid))
  return Object.assign(source, { sponsorUid: uid })
}
