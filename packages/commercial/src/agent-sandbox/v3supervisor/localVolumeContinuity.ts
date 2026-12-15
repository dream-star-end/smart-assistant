import type { PoolClient } from "pg"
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

export type ExistingLocalVolumes = { host: string; observedAt: number }

/** Inside the user lifecycle lock, before a new row can obscure the owner.
 * An interrupted Tx1 leaves a null CID; it must neither supersede a successful
 * Tx2 nor make a first, incomplete local installation impossible to retry. */
export async function readLocalVolumeOwner(
  client: PoolClient, deps: V3SupervisorDeps, uid: number, target: string,
): Promise<ExistingLocalVolumes | undefined> {
  if (!deps.protectLocalVolumes || getRuntimeChannel() !== "v5") return
  assertLocalVolumeHost(deps, uid, target)
  const { rows: [previous] } = await client.query<{ host_uuid: string | null; installed: boolean; updated_at: Date }>(
    `SELECT host_uuid, container_internal_id IS NOT NULL AS installed, updated_at
       FROM agent_containers
      WHERE user_id = $1::bigint AND state = 'vanished'
        AND runtime_channel = 'v5' AND runtime_kind = 'docker'
      ORDER BY (container_internal_id IS NOT NULL) DESC, id DESC LIMIT 1`,
    [String(uid)],
  )
  if (!previous) return
  assertLocalVolumeHost(deps, uid, previous.host_uuid)
  if (previous.installed) return { host: target, observedAt: previous.updated_at.getTime() }
}

/** Outside Tx1. Inspect only: even "idempotent" createVolume silently creates
 * an empty volume if storage was lost. Labels alone cannot rule out a newer
 * same-named replacement. This is a refusal fence, not proof of data integrity. */
export async function verifyLocalVolumes(
  deps: V3SupervisorDeps, uid: number, names: V3VolumeBundle, owner: ExistingLocalVolumes,
): Promise<void> {
  assertLocalVolumeHost(deps, uid, owner.host)
  for (const [role, name] of Object.entries(names)) {
    const info = await deps.docker.getVolume(name).inspect().catch(() => undefined)
    const created = Date.parse((info as { CreatedAt?: string } | undefined)?.CreatedAt ?? "")
    if (!info || info.Name !== name || info.Driver !== "local" || info.Scope !== "local" ||
        info.Labels?.[V3_MANAGED_LABEL_KEY] !== "1" || info.Labels[V3_UID_LABEL_KEY] !== String(uid) ||
        info.Labels[RUNTIME_CHANNEL_LABEL_KEY] !== "v5" || Object.keys(info.Options ?? {}).length ||
        !Number.isFinite(created) || !Number.isFinite(owner.observedAt) || created > owner.observedAt) {
      unavailable(uid, owner.host, "unverified_" + role)
    }
  }
}
