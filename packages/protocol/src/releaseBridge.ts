/** Narrow, authenticated container → host release-control contract. */

export const RELEASE_BRIDGE_PREFIX = '/v3/release'
export const RELEASE_BRIDGE_RIDE_PATH = `${RELEASE_BRIDGE_PREFIX}/ride`
export const RELEASE_BRIDGE_STATUS_PATH = `${RELEASE_BRIDGE_PREFIX}/status`

export type ReleaseLane = 'auto' | 'fast' | 'full'
export type ReleaseMergeMethod = 'squash' | 'merge' | 'rebase'
export type ReleaseCallback = 'auto' | 'none'
export type ReleaseOnSuccess = 'notice' | 'verify'

export interface ReleaseRideRequest {
  resource: 'deploy:selfhost'
  mode: 'ride'
  sha?: string
  pr?: number
  lane?: ReleaseLane
  autoMerge?: boolean
  mergeMethod?: ReleaseMergeMethod
  lockHead?: string
  ticket?: string
  callback?: ReleaseCallback
  callbackSession?: string
  onSuccess?: ReleaseOnSuccess
}

export interface ReleaseBridgeReceipt {
  ok: true
  leaseId?: string
  inserted?: boolean
  lane?: ReleaseLane
  output?: string
}

export interface ReleaseBridgeStatusRequest {
  resource?: 'deploy:selfhost'
  /** Lease id is mandatory so a container cannot enumerate other users' rides. */
  id: string
}

export interface ReleaseBridgeStatusResponse {
  ok: true
  leases: unknown[]
  prLeases: unknown[]
  trains: unknown[]
  outboxPending: unknown[]
}
