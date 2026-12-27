import { compatibleWorkerEffort, normalizeRemoteSwarmEffort } from './engine/remoteSwarmModels.js'
import type { RosterMemberRecord } from './remoteSwarmLocks.js'

export {
  KNOWN_REMOTE_SWARM_MEMBER_MODEL_IDS,
  extractRouteAllowedRemoteSwarmModels,
  filterAvailableRemoteSwarmModels,
  formatAvailableRemoteSwarmModelsHint,
  formatRemoteSwarmModelsResponse,
  isKnownRemoteAntigravityModel,
  isRemoteAntigravitySwarmMemberModel,
  normalizeRemoteSwarmEffort,
  resolveRemoteSwarmMemberModel,
  type RemoteAntigravityModelEntry,
  type RemoteSwarmAvailableModelInfo,
  type RemoteSwarmModelPolicyContext,
  type ResolvedRemoteSwarmMemberModel,
} from './engine/remoteSwarmModels.js'

export function readMemberEffort(rec: RosterMemberRecord | undefined): string | undefined {
  if (!rec) return undefined
  return normalizeRemoteSwarmEffort((rec as RosterMemberRecord & { effort?: unknown }).effort)
}

export function writeMemberEffort(rec: RosterMemberRecord, effort: string | undefined): void {
  const target = rec as RosterMemberRecord & { effort?: string }
  const normalized = normalizeRemoteSwarmEffort(effort)
  if (normalized) {
    target.effort = normalized
  } else {
    delete target.effort
  }
}

/**
 * Resolve the effective effort to send for a worker's turn:
 *   - Uses the member's persisted `effort` when set;
 *   - Falls back to coordinator `fallbackEffort` ONLY when compatible with the
 *     worker's model (prevents leaking e.g. `xhigh` from Neon to Carbon/GPT-OSS).
 */
export function resolveWorkerTurnEffort(
  rec: RosterMemberRecord | undefined,
  fallbackEffort: string | undefined,
): string | undefined {
  const explicit = readMemberEffort(rec)
  if (explicit) return explicit
  return compatibleWorkerEffort(rec?.model, fallbackEffort)
}
