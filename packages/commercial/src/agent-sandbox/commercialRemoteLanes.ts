/**
 * One remote-pool runtime per authorized commercial tenant. Ownership, chat IDs,
 * adoption and sockets in the existing runtime are all scoped to ONE uid.
 * Never multiplex two tenants through the same runtime or trust a caller's uid
 * as proof of model access. The caller supplies the fenced master-side check.
 */
import type {
  Cc5PreparedContainer,
  RemoteLaneRuntimePort,
} from '@openclaude/gateway/cc5-container-runtime'
import { isCommercialRemotePoolEnabled } from '../configRegistry/modelAvailability.js'

export type CommercialLaneAccess = (uid: number, canonicalModel?: string) => Promise<boolean>

export function commercialRemoteLanes(
  authorize: CommercialLaneAccess,
  create: (uid: number) => RemoteLaneRuntimePort | undefined,
): RemoteLaneRuntimePort {
  const shards = new Map<number, RemoteLaneRuntimePort>()
  const handles = new WeakMap<Cc5PreparedContainer, RemoteLaneRuntimePort>()
  const owners = new Map<string, RemoteLaneRuntimePort>()

  async function admit(uid: number, model?: string): Promise<RemoteLaneRuntimePort | undefined> {
    if (!Number.isSafeInteger(uid) || uid <= 0 || !isCommercialRemotePoolEnabled(uid)) return
    // Recheck even when reusing a warm lane, including on every preheat.
    if (!(await authorize(uid, model)) || !isCommercialRemotePoolEnabled(uid)) return
    let shard = shards.get(uid)
    if (!shard) {
      shard = create(uid)
      if (shard) shards.set(uid, shard)
    }
    return shard
  }

  function ownerOf(handle: Cc5PreparedContainer): RemoteLaneRuntimePort {
    const owner = handles.get(handle)
    if (!owner || owner !== owners.get(handle.containerDbId)) throw new Error('REMOTE_LANE_UNAVAILABLE')
    return owner
  }

  return {
    async prepare(input) {
      if (!input.local) return null
      const shard = await admit(input.uid)
      if (!shard) return null
      const existing = owners.get(input.containerDbId)
      if (existing && existing !== shard) throw new Error('REMOTE_LANE_UNAVAILABLE')
      owners.set(input.containerDbId, shard)
      const handle = await shard.prepare(input)
      if (handle) handles.set(handle, shard)
      return handle
    },
    bindCreated: (handle, id) => ownerOf(handle).bindCreated(handle, id),
    activate: (handle, id) => ownerOf(handle).activate(handle, id),
    async ensureLane(request, onVision) {
      if (!request.canonicalModel) throw new Error('REMOTE_LANE_UNAVAILABLE')
      const shard = await admit(request.uid, request.canonicalModel)
      const existing = owners.get(request.containerDbId)
      if (!shard || (existing && existing !== shard)) throw new Error('REMOTE_LANE_UNAVAILABLE')
      // A successor slot can adopt a binding only from the same UID's private root.
      const backend = await shard.ensureLane(request, onVision)
      if (backend.kind !== 'remote-driver-v4') throw new Error('REMOTE_LANE_UNAVAILABLE')
      owners.set(request.containerDbId, shard)
      return backend
    },
    // Release must continue working after a grant or the feature is revoked.
    async release(id, dockerId, opts) {
      const owner = owners.get(id)
      if (owner) {
        await owner.release(id, dockerId, opts)
        if (owners.get(id) === owner) owners.delete(id)
      }
    },
    async releaseChat(uid, chatId) {
      await shards.get(uid)?.releaseChat(uid, chatId)
    },
    async releaseSessionKey(uid, sessionKey, opts) {
      return shards.get(uid)?.releaseSessionKey?.(uid, sessionKey, opts) ??
        { released: false, state: 'not_found' }
    },
    async drainOwnIdleAndOwnedLanes(opts) {
      await Promise.all([...shards.values()].map(shard => shard.drainOwnIdleAndOwnedLanes?.(opts)))
    },
  }
}
