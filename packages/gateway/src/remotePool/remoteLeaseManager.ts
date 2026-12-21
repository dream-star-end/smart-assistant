/**
 * Binding validation/refresh, authority keyring parsing, turn authority/lease verification,
 * periodic turn lease renewal, and sticky generation-advance guards for `remote-driver-v4`.
 *
 * Zero sync I/O (`syncIo=0`): root-owned JSON filesystem reads are injected via
 * `SupervisorRootJsonReader` from `containerLane.ts`.
 */
import { dirname } from 'node:path'
import {
  TURN_LEASE_RENEW_AFTER_MS,
  assertLeaseMatchesAuthority,
  isRemoteExecutionGenerationAdvance,
  parseAuthorityKeyring,
  sameRemoteExecutionBackend,
  verifyAuthority,
  verifyTurnLease,
  type AuthorityKeyring,
  type ModelAuthorityPayload,
  type RemoteDriverExecutionBackend,
  type RemoteExecutionBackend,
} from '@openclaude/protocol'
import { FENCED_TURN_LEASE_CODES } from '../engine/ccbLeaseRenewal.js'
import { createLogger } from '../logger.js'
import {
  RenewTurnLeaseError,
  refreshTurnModelAuthorityLease,
  type renewTurnLease,
} from '../masterTurnLease.js'
import { CC5_AUTHORITY_KEYRING_FILE, CC5_MOUNT, isLaneBindingPath } from './toolCatalog.js'
import {
  buildRemoteRelayHttpTarget,
  fetchRemotePoolBindingAndKeyringHttp,
  parseRemotePoolAuthorityKeyringPayload,
  parseRemoteRelayHttpBaseUrl,
  resolveRemoteRelayHttpConfig,
  validateRemotePoolBindingPayload,
  type RemotePoolHttpTarget,
  type RemotePoolTransportTarget,
  type RemoteRelayHttpConfig,
} from './remotePoolHttpRelay.js'
import { assertRemotePoolBinding, remotePoolNeed, type RemotePoolBinding } from './types.js'

export {
  buildRemoteRelayHttpTarget,
  fetchRemotePoolBindingAndKeyringHttp,
  parseRemotePoolAuthorityKeyringPayload,
  parseRemoteRelayHttpBaseUrl,
  resolveRemoteRelayHttpConfig,
  validateRemotePoolBindingPayload,
  type RemotePoolHttpTarget,
  type RemotePoolTransportTarget,
  type RemoteRelayHttpConfig,
}

const log = createLogger({ module: 'remoteLeaseManager' })
const LANE_UUID_RE = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i
const LEASE_RENEW_RETRY_MS = 60_000

const BINDING_IMMUTABLE_FIELDS = [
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
] as const

export type SupervisorRootJsonReader = (path: string, maxSize: number, errCode: string) => unknown

let defaultRootJsonReader: SupervisorRootJsonReader | undefined

export function registerDefaultSupervisorRootJsonReader(reader: SupervisorRootJsonReader): void {
  defaultRootJsonReader = reader
}

function resolveRootJsonReader(reader?: SupervisorRootJsonReader): SupervisorRootJsonReader {
  const fn = reader ?? defaultRootJsonReader
  remotePoolNeed(fn !== undefined, 'REMOTE_BINDING_READER_UNINITIALIZED')
  return fn
}

export interface RemoteAdmittedIdentity {
  readonly authority: string
  readonly lease: string
  readonly turnKey: string
  readonly authorityTurnId: string
  readonly acceptedLeases: readonly string[]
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
  return {
    binding: `${mount}/${operationId}/binding.json`,
    socket: `${mount}/${operationId}/relay.sock`,
  }
}

export function readRemotePoolAuthorityKeyring(
  readRootJson?: SupervisorRootJsonReader,
): AuthorityKeyring {
  try {
    const reader = resolveRootJsonReader(readRootJson)
    const value = reader(
      CC5_AUTHORITY_KEYRING_FILE,
      16384,
      'CC5_BRIDGE_AUTHORITY_KEYS_INVALID',
    ) as { version: number; keyring: string }
    remotePoolNeed(
      value.version === 1 && typeof value.keyring === 'string',
      'CC5_BRIDGE_AUTHORITY_KEYS_INVALID',
    )
    const keys = parseAuthorityKeyring(value.keyring)
    remotePoolNeed(keys.size > 0, 'CC5_BRIDGE_AUTHORITY_KEYS_INVALID')
    return keys
  } catch {
    throw new Error('CC5_BRIDGE_AUTHORITY_KEYS_INVALID')
  }
}

export function readRemotePoolBinding(
  path: string,
  now = Date.now(),
  readRootJson?: SupervisorRootJsonReader,
): Readonly<RemotePoolBinding> {
  try {
    const mount = remotePoolMount()
    remotePoolNeed(isLaneBindingPath(path, mount), 'REMOTE_BINDING_PATH_INVALID')
    const reader = resolveRootJsonReader(readRootJson)
    const value = reader(path, 8192, 'REMOTE_BINDING_PATH_INVALID') as RemotePoolBinding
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
  readRootJson?: SupervisorRootJsonReader,
): Readonly<RemotePoolBinding> {
  assertRemotePoolBinding(initial)
  try {
    const disk = readRemotePoolBinding(`${dirname(socketPath)}/binding.json`, now, readRootJson)
    for (const key of BINDING_IMMUTABLE_FIELDS) {
      remotePoolNeed(disk[key] === initial[key], 'REMOTE_BINDING_SCOPE_CHANGED')
    }
    remotePoolNeed(disk.expiresAt >= initial.expiresAt, 'REMOTE_BINDING_EXPIRY_REGRESSED')
    return disk
  } catch {
    return initial
  }
}

export async function refreshRemotePoolBindingHttp(
  initial: Readonly<RemotePoolBinding>,
  target: RemotePoolHttpTarget,
  now = Date.now(),
): Promise<Readonly<RemotePoolBinding>> {
  assertRemotePoolBinding(initial)
  try {
    const { binding } = await fetchRemotePoolBindingAndKeyringHttp(target, now)
    for (const key of BINDING_IMMUTABLE_FIELDS) {
      remotePoolNeed(binding[key] === initial[key], 'REMOTE_BINDING_SCOPE_CHANGED')
    }
    remotePoolNeed(binding.expiresAt >= initial.expiresAt, 'REMOTE_BINDING_EXPIRY_REGRESSED')
    return binding
  } catch {
    return initial
  }
}

export function verifyTurnAuthorityAndLease(input: {
  readonly authority: string
  readonly lease: string
  readonly keyring: AuthorityKeyring
  readonly binding: Readonly<RemotePoolBinding>
  readonly backend: RemoteDriverExecutionBackend
  readonly seenAuthorityTurnIds: Set<string>
  readonly now?: number
}): ModelAuthorityPayload {
  const now = input.now ?? Date.now()
  const payload = verifyAuthority(input.authority, input.keyring, now, { allowExpired: true })
  const leasePayload = verifyTurnLease(input.lease, input.keyring, now)
  assertLeaseMatchesAuthority(leasePayload, payload)
  remotePoolNeed(
    payload.engine === input.binding.authorityEngine &&
      payload.canonicalModel === input.binding.canonicalModel &&
      String(payload.uid) === input.binding.uid &&
      String(payload.containerId) === input.binding.containerDbId &&
      sameRemoteExecutionBackend(payload.executionBackend, input.backend),
    'REMOTE_TURN_AUTHORITY_SCOPE_MISMATCH',
  )
  remotePoolNeed(
    !input.seenAuthorityTurnIds.has(payload.authorityTurnId),
    'REMOTE_TURN_AUTHORITY_REPLAYED',
  )
  input.seenAuthorityTurnIds.add(payload.authorityTurnId)
  return payload
}

export function verifyDeliveryLease(
  delivery: { readonly lease: string },
  admitted: RemoteAdmittedIdentity,
  payload: ModelAuthorityPayload,
  keyring: AuthorityKeyring,
  now = Date.now(),
): void {
  if (delivery.lease === admitted.lease || admitted.acceptedLeases.includes(delivery.lease)) {
    return
  }
  const verified = verifyTurnLease(delivery.lease, keyring, now, { allowExpired: true })
  assertLeaseMatchesAuthority(verified, payload)
}

export function adoptRenewedAdmittedLease(
  admitted: RemoteAdmittedIdentity,
  nextLease: string,
): RemoteAdmittedIdentity {
  const accepted = [nextLease, ...admitted.acceptedLeases].filter(
    (v, idx, all) => all.indexOf(v) === idx,
  )
  return { ...admitted, lease: nextLease, acceptedLeases: accepted }
}

export function assertGenerationAdvanceDetachScope(
  currentBackend: RemoteDriverExecutionBackend,
  nextBackend: RemoteExecutionBackend,
): void {
  remotePoolNeed(
    isRemoteExecutionGenerationAdvance(currentBackend, nextBackend),
    'REMOTE_DETACH_SCOPE_INVALID',
  )
}

export function assertSameBackendReplacementDetachScope(
  currentBackend: RemoteDriverExecutionBackend,
  nextBackend: RemoteExecutionBackend,
): void {
  remotePoolNeed(
    sameRemoteExecutionBackend(currentBackend, nextBackend),
    'REMOTE_DETACH_SCOPE_INVALID',
  )
}

export interface RemoteLeaseRejectionDetail {
  readonly code: string
  readonly status: number
  readonly reason?: string
  readonly fromEpoch?: number
  readonly currentEpoch?: number
}

export interface StartTurnLeaseRenewalOptions {
  readonly sessionKey: string
  readonly turnKey: string
  readonly leaseHolder: {
    leaseEnvelope: string
    securityEpoch?: number
    lastRejection?: RemoteLeaseRejectionDetail
  }
  readonly renewLease?: typeof renewTurnLease
  readonly leaseRenewAfterMs?: number
  readonly isActive: () => boolean
  readonly renewOnRelay: (lease: string) => Promise<void>
  readonly onRenewed: (nextLease: string, securityEpoch?: number) => void
  readonly onRenewalFailure?: (error: unknown) => void
  readonly onFence: (code: string) => void
}

export function startTurnLeaseRenewal(opts: StartTurnLeaseRenewalOptions): () => void {
  if (!opts.isActive()) {
    return () => {
      // Turn was already inactive before renewal started.
    }
  }
  const controller = new AbortController()
  let timer: NodeJS.Timeout | undefined
  let stopped = false

  const stop = () => {
    if (stopped) return
    stopped = true
    controller.abort(new Error('remote-driver-v4 turn ended'))
    if (timer) clearTimeout(timer)
    timer = undefined
  }

  const schedule = (delayMs: number) => {
    if (stopped || !opts.isActive()) return
    timer = setTimeout(() => {
      void run()
    }, delayMs)
    timer.unref()
  }

  const run = async (): Promise<void> => {
    if (stopped || !opts.isActive()) return
    try {
      const renewed = await refreshTurnModelAuthorityLease(opts.turnKey, opts.leaseHolder, {
        ...(opts.renewLease ? { renew: opts.renewLease } : {}),
        signal: controller.signal,
        remote: true,
        onRetry: (err, failures) => {
          if (failures === 1 && !stopped && opts.isActive()) opts.onRenewalFailure?.(err)
          if (failures === 1 || failures % 10 === 0) {
            log.warn('remote-driver-v4 lease renewal retry', {
              sessionKey: opts.sessionKey,
              turnKey: opts.turnKey,
              failures,
              err: err instanceof Error ? err.message : 'unknown',
            })
          }
        },
      })
      if (stopped || !opts.isActive()) return
      await opts.renewOnRelay(renewed.lease)
      if (stopped || !opts.isActive()) return
      if (renewed.securityEpoch !== undefined) opts.leaseHolder.securityEpoch = renewed.securityEpoch
      opts.leaseHolder.lastRejection = undefined
      opts.onRenewed(renewed.lease, renewed.securityEpoch)
      schedule(opts.leaseRenewAfterMs ?? TURN_LEASE_RENEW_AFTER_MS)
    } catch (err) {
      if (stopped || !opts.isActive()) return
      // Retain the rejection now: a valid old lease may expire much later,
      // by which time the relay only knows REMOTE_LEASE_EXPIRED.
      if (err instanceof RenewTurnLeaseError && !err.retryable) {
        const rejection: RemoteLeaseRejectionDetail = {
          code: err.code,
          status: err.status,
          ...(err.reason ? { reason: err.reason } : {}),
          ...(err.fromEpoch !== undefined ? { fromEpoch: err.fromEpoch } : {}),
          ...(err.currentEpoch !== undefined ? { currentEpoch: err.currentEpoch } : {}),
        }
        opts.leaseHolder.lastRejection = rejection
        opts.onRenewalFailure?.(err)
        if (err.code === 'REMOTE_LEASE_REVOKED' || FENCED_TURN_LEASE_CODES.has(err.code)) {
          opts.onFence(err.code)
          return
        }
        log.warn('remote-driver-v4 lease renewal stopped without fencing active turn', {
          sessionKey: opts.sessionKey,
          turnKey: opts.turnKey,
          ...rejection,
        })
        return
      }
      opts.onRenewalFailure?.(err)
      schedule(LEASE_RENEW_RETRY_MS)
    }
  }

  schedule(opts.leaseRenewAfterMs ?? TURN_LEASE_RENEW_AFTER_MS)
  return stop
}
