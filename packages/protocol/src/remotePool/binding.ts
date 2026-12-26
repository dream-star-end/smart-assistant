/**
 * The wire binding accepted by both the remote driver gateway and the master.
 * Shape/identity validation only; authorization and finance stay with the caller.
 */
import {
  REMOTE_DRIVER_BACKEND,
  type RemoteDriverAuthorityEngine,
  type RemoteDriverExecutionBackend,
  parseRemoteDriverExecutionBackend,
} from './backend.js'
import { REMOTE_DRIVER_PROTOCOL_VERSION } from './events.js'

const HEX64 = /^[a-f0-9]{64}$/
const UUID_RE = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i

export interface RemotePoolBinding {
  readonly version: 4
  readonly backendKind: typeof REMOTE_DRIVER_BACKEND
  readonly operationId: string
  readonly runId: string
  readonly uid: string
  readonly containerDbId: string
  readonly dockerId: string
  readonly sessionKey: string
  readonly canonicalModel: string
  readonly upstreamModel: string
  readonly driverId: string
  readonly engineId: string
  readonly authorityEngine: RemoteDriverAuthorityEngine
  readonly driverVersion: string
  readonly driverDigest: string
  readonly coreDigest: string
  readonly probeFingerprint: string
  readonly manifestSha256: string
  readonly generation: string
  readonly profileId: string
  readonly authEpoch: string
  readonly capability: string
  readonly expiresAt: number
}

function hasBindingIdentity(v: Record<string, unknown>): boolean {
  return (
    v.version === REMOTE_DRIVER_PROTOCOL_VERSION &&
    v.backendKind === REMOTE_DRIVER_BACKEND &&
    typeof v.operationId === 'string' &&
    UUID_RE.test(v.operationId) &&
    typeof v.runId === 'string' &&
    v.runId.length > 0 &&
    typeof v.uid === 'string' &&
    v.uid.length > 0 &&
    typeof v.containerDbId === 'string' &&
    v.containerDbId.length > 0 &&
    typeof v.dockerId === 'string' &&
    v.dockerId.length > 0 &&
    typeof v.sessionKey === 'string' &&
    v.sessionKey.length > 0 &&
    typeof v.canonicalModel === 'string' &&
    v.canonicalModel.length > 0 &&
    typeof v.upstreamModel === 'string' &&
    v.upstreamModel.length > 0 &&
    typeof v.driverVersion === 'string' &&
    v.driverVersion.length > 0
  )
}

function hasBindingEvidence(v: Record<string, unknown>): boolean {
  return (
    typeof v.driverDigest === 'string' &&
    HEX64.test(v.driverDigest) &&
    typeof v.coreDigest === 'string' &&
    HEX64.test(v.coreDigest) &&
    typeof v.probeFingerprint === 'string' &&
    HEX64.test(v.probeFingerprint) &&
    typeof v.manifestSha256 === 'string' &&
    HEX64.test(v.manifestSha256) &&
    typeof v.capability === 'string' &&
    HEX64.test(v.capability) &&
    typeof v.expiresAt === 'number' &&
    Number.isSafeInteger(v.expiresAt) &&
    v.expiresAt > 0
  )
}

export function assertRemotePoolBinding(value: unknown): asserts value is RemotePoolBinding {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('REMOTE_POOL_BINDING_INVALID')
  }
  const v = value as Record<string, unknown>
  if (!hasBindingIdentity(v) || !hasBindingEvidence(v)) {
    throw new Error('REMOTE_POOL_BINDING_INVALID')
  }
  // Validate the embedded execution-backend identity fields via `@openclaude/protocol`.
  parseRemoteDriverExecutionBackend({
    kind: REMOTE_DRIVER_BACKEND,
    version: REMOTE_DRIVER_PROTOCOL_VERSION,
    engineId: v.engineId,
    driverId: v.driverId,
    driverVersion: v.driverVersion,
    authorityEngine: v.authorityEngine,
    operationId: v.operationId,
    sessionKey: v.sessionKey,
    generation: v.generation,
    profileId: v.profileId,
    authEpoch: v.authEpoch,
  })
}

export function remotePoolBackendOf(binding: Readonly<RemotePoolBinding>): RemoteDriverExecutionBackend {
  return parseRemoteDriverExecutionBackend({
    kind: REMOTE_DRIVER_BACKEND,
    version: REMOTE_DRIVER_PROTOCOL_VERSION,
    engineId: binding.engineId,
    driverId: binding.driverId,
    driverVersion: binding.driverVersion,
    authorityEngine: binding.authorityEngine,
    operationId: binding.operationId,
    sessionKey: binding.sessionKey,
    generation: binding.generation,
    profileId: binding.profileId,
    authEpoch: binding.authEpoch,
  })
}
