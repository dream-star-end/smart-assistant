/**
 * Versioned remote execution identity.
 * Legacy `cc5-interactive-v1` and `codex-app-server-v1` tracks are retired for new execution
 * (OCV5-928), but their wire parsers remain read-only compatible for historical DB rows and
 * billing journal recovery.
 */
import { LEGACY_REMOTE_TRACKS, matchesLegacyRemoteModel } from './legacyRemoteTracks.js'
import { CC5_INTERACTIVE_BACKEND, type Cc5ExecutionBackend, isCc5BackendAuthority, parseCc5ExecutionBackend } from './cc5Backend.js'
import {
  REMOTE_DRIVER_BACKEND,
  REMOTE_DRIVER_CHILD_SESSION_KEY_RE,
  type RemoteDriverExecutionBackend,
  isRemoteDriverBackendAuthority,
  isRemoteDriverChildSessionKey,
  isRemoteDriverGenerationAdvance,
  parseRemoteDriverExecutionBackend,
  sameRemoteDriverExecutionBackend,
} from './remotePool/backend.js'

export { REMOTE_DRIVER_CHILD_SESSION_KEY_RE, isRemoteDriverChildSessionKey }

/** @deprecated Retired legacy track (OCV5-928). Retained for historical read-only deserialization. */
export const CODEX_REMOTE_BACKEND = LEGACY_REMOTE_TRACKS.codex.kind
/** @deprecated Retired legacy track (OCV5-928). Retained for historical read-only deserialization. */
export interface CodexExecutionBackend {
  readonly kind: typeof CODEX_REMOTE_BACKEND
  readonly version: 1
  readonly sessionKey: string
  readonly operationId: string
  readonly generation: string
  readonly profileId: string
  readonly authEpoch: string
}
export type RemoteExecutionBackend =
  | Cc5ExecutionBackend
  | CodexExecutionBackend
  | RemoteDriverExecutionBackend

/** Returns true when a deserialized executionBackend belongs to a retired legacy v1 track. */
export function isRetiredLegacyRemoteBackend(
  backend: RemoteExecutionBackend | undefined,
): boolean {
  return backend !== undefined && backend.kind !== REMOTE_DRIVER_BACKEND
}

export function parseCodexExecutionBackend(raw: unknown): CodexExecutionBackend {
  const b = raw as CodexExecutionBackend
  if (!b || typeof b !== 'object' || Array.isArray(b) ||
    Object.keys(b).sort().join(',') !== 'authEpoch,generation,kind,operationId,profileId,sessionKey,version' ||
    b.kind !== CODEX_REMOTE_BACKEND || b.version !== 1 ||
    typeof b.generation !== 'string' || !/^[1-9][0-9]{0,15}$/.test(b.generation) ||
    typeof b.profileId !== 'string' || !/^[a-z0-9][a-z0-9-]{0,31}$/.test(b.profileId) ||
    typeof b.authEpoch !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(b.authEpoch))
    throw new Error('CODEX_BACKEND_SCOPE_INVALID')
  // Reuse only the legacy grammar, never its wire discriminator or authority semantics.
  parseCc5ExecutionBackend({ kind: CC5_INTERACTIVE_BACKEND, sessionKey: b.sessionKey, operationId: b.operationId })
  return Object.freeze({ ...b })
}
export function parseRemoteExecutionBackend(raw: unknown): RemoteExecutionBackend {
  const kind = (raw as { kind?: unknown })?.kind
  if (kind === REMOTE_DRIVER_BACKEND) return parseRemoteDriverExecutionBackend(raw)
  if (kind === CODEX_REMOTE_BACKEND) return parseCodexExecutionBackend(raw)
  return parseCc5ExecutionBackend(raw)
}
export function isRemoteBackendAuthority(raw: unknown): boolean {
  if (isCc5BackendAuthority(raw)) return true
  if (isRemoteDriverBackendAuthority(raw)) return true
  const a = raw as { engine?: unknown; canonicalModel?: unknown; executionBackend?: unknown }
  try {
    return matchesLegacyRemoteModel('codex', a) && !!parseCodexExecutionBackend(a.executionBackend)
  } catch { return false }
}
export function sameRemoteExecutionBackend(a: RemoteExecutionBackend | undefined, b: RemoteExecutionBackend | undefined): boolean {
  if (!a || !b) return a === b
  const x = parseRemoteExecutionBackend(a), y = parseRemoteExecutionBackend(b)
  if (x.kind !== y.kind) return false
  if (x.kind === REMOTE_DRIVER_BACKEND && y.kind === REMOTE_DRIVER_BACKEND) {
    return sameRemoteDriverExecutionBackend(x, y)
  }
  return x.sessionKey === y.sessionKey && x.operationId === y.operationId &&
    (x.kind !== CODEX_REMOTE_BACKEND || y.kind === CODEX_REMOTE_BACKEND &&
      x.generation === y.generation && x.profileId === y.profileId && x.authEpoch === y.authEpoch)
}

/**
 * True when `next` advances the sticky generation of the same `remote-driver-v4` binding
 * held by `prev` (for example after blue-green slot cutover or idle lane re-acquisition).
 */
export function isRemoteExecutionGenerationAdvance(
  prev: RemoteExecutionBackend | undefined,
  next: RemoteExecutionBackend | undefined,
): boolean {
  if (!prev || !next) return false
  if (prev.kind !== REMOTE_DRIVER_BACKEND || next.kind !== REMOTE_DRIVER_BACKEND) return false
  try {
    return isRemoteDriverGenerationAdvance(prev, next)
  } catch {
    return false
  }
}
