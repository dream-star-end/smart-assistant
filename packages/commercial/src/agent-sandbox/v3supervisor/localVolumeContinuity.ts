import type { PoolClient } from "pg"
import { reboundOwner } from "./hostMoveStartup.js"
import { matchesReboundVolume, type ResumedOwner } from "./hostMoveProof.js"
import { RUNTIME_CHANNEL_LABEL_KEY } from "../../compute-pool/containerService.js"
import { DataHostUnavailableError } from "../../compute-pool/types.js"
import { getRuntimeChannel } from "../../runtimeChannel.js"
import {
  V3_MANAGED_LABEL_KEY,
  V3_UID_LABEL_KEY,
  supervisorLog,
  type V3SupervisorDeps,
  type V3VolumeBundle,
} from "./types.js"

function unavailable(uid: number, host: string | null, reason: string): never {
  supervisorLog.warn("selfhost local volume continuity blocked", { uid, reason })
  throw new DataHostUnavailableError("local user volumes not verified", host ?? "unknown", reason)
}

/** A restarted Master must not interpret an inspect on the wrong Docker daemon
 * as evidence that a previously active container disappeared. */
export function assertLocalVolumeHost(deps: V3SupervisorDeps, uid: number, host: string | null): void {
  if (deps.protectLocalVolumes && getRuntimeChannel() === "v5" && (!host || host !== deps.selfHostId)) {
    unavailable(uid, host, "local_owner_mismatch")
  }
}

export type ExistingLocalVolumes = {
  host: string; observedAt: number
  rebound?: { owner: ResumedOwner; firstUse: boolean }
}

/** Inside the user lifecycle lock, before a new row can obscure the owner.
 * An interrupted Tx1 leaves a null CID; it must neither supersede a successful
 * Tx2 nor make a first, incomplete local installation impossible to retry. */
export async function readLocalVolumeOwner(
  client: PoolClient, deps: V3SupervisorDeps, uid: number, target: string,
): Promise<ExistingLocalVolumes | undefined> {
  if (!deps.protectLocalVolumes || getRuntimeChannel() !== "v5") return
  assertLocalVolumeHost(deps, uid, target)
  const bound = reboundOwner(deps.pool, uid, target)
  const { rows: [previous] } = await client.query<{
    id_text: string; stamp: string; host_uuid: string | null; installed: boolean; updated_at: Date
  }>(
    `SELECT id::text AS id_text, (extract(epoch FROM updated_at)*1000000)::bigint::text AS stamp,
            host_uuid, container_internal_id IS NOT NULL AS installed, updated_at
       FROM agent_containers
      WHERE user_id = $1::bigint AND state = 'vanished'
        AND runtime_channel = 'v5' AND runtime_kind = 'docker'
      ORDER BY (container_internal_id IS NOT NULL) DESC, id DESC LIMIT 1`,
    [String(uid)],
  )
  if (bound) {
    if (!previous?.installed) unavailable(uid, target, "rebind_missing_history")
    const firstUse = previous.id_text === bound.priorId
    if (firstUse) {
      if (previous.host_uuid !== bound.priorHost || previous.stamp !== bound.priorStamp) {
        unavailable(uid, target, "rebind_history_drift")
      }
    } else if (previous.host_uuid !== target || BigInt(previous.id_text) <= BigInt(bound.priorId)) {
      unavailable(uid, target, "rebind_owner_mismatch")
    }
    return { host: target, observedAt: firstUse ? bound.observedAt : previous.updated_at.getTime(),
      rebound: { owner: bound, firstUse } }
  }
  if (!previous) return
  assertLocalVolumeHost(deps, uid, previous.host_uuid)
  if (previous.installed) return { host: target, observedAt: previous.updated_at.getTime() }
}

/** Outside Tx1. Inspect only: even "idempotent" createVolume silently creates
 * an empty volume if storage was lost. Labels alone cannot rule out a newer
 * same-named replacement. This is a refusal fence, not proof of data integrity. */
export async function verifyLocalVolumes(
  deps: V3SupervisorDeps, uid: number, names: V3VolumeBundle, owner: ExistingLocalVolumes,
  handoff?: { sources: V3VolumeBundle; signal: AbortSignal },
): Promise<void> {
  assertLocalVolumeHost(deps, uid, owner.host)
  handoff?.signal.throwIfAborted()
  const entries = Object.entries(names) as Array<[keyof V3VolumeBundle, string]>
  const options = handoff ? { abortSignal: handoff.signal } : undefined
  const inspected = await Promise.all(
    entries.map(async ([role, name]) => ({
      role,
      name,
      info: await deps.docker.getVolume(name).inspect(options).catch(() => undefined),
    })),
  )
  handoff?.signal.throwIfAborted()
  for (const { role, name, info } of inspected) {
    const created = Date.parse((info as { CreatedAt?: string } | undefined)?.CreatedAt ?? "")
    if (!info || info.Name !== name || info.Driver !== "local" || info.Scope !== "local" ||
        info.Labels?.[V3_MANAGED_LABEL_KEY] !== "1" || info.Labels[V3_UID_LABEL_KEY] !== String(uid) ||
        info.Labels[RUNTIME_CHANNEL_LABEL_KEY] !== "v5" || Object.keys(info.Options ?? {}).length ||
        !Number.isFinite(created) || !Number.isFinite(owner.observedAt) || created > owner.observedAt) {
      unavailable(uid, owner.host, "unverified_" + role)
    }
    if (handoff && info.Mountpoint !== handoff.sources[role]) {
      unavailable(uid, owner.host, "mount_mismatch_" + role)
    }
    if (owner.rebound && !await matchesReboundVolume(owner.rebound.owner,
        role, info, owner.rebound.firstUse).catch(() => false)) {
      unavailable(uid, owner.host, "replaced_" + role)
    }
  }
}
