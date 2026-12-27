/** Read-only refusal fence for a cold local handoff. Never provision or mount a second writer. */
import { createLimitRegistry } from "@openclaude/kernel"
import { RUNTIME_CHANNEL_LABEL_KEY } from "../compute-pool/containerService.js"
import { readDockerRuntimeInspection, type RuntimeInspection } from "../compute-pool/dockerInspection.js"
import { isV5Channel } from "../runtimeChannel.js"
import { reboundOwner } from "./v3supervisor/hostMoveStartup.js"
import { verifyLocalVolumes, type ExistingLocalVolumes } from "./v3supervisor/localVolumeContinuity.js"
import {
  v3CodexVolumeNameFor, v3ProjectsVolumeNameFor, v3UserConfigVolumeNameFor,
  v3UserLocalVolumeNameFor, v3VolumeNameFor,
} from "./v3supervisor/namingAndLocks.js"
import {
  V3_CODEX_HOME_MOUNT, V3_MANAGED_LABEL_KEY, V3_PROJECTS_MOUNT, V3_UID_LABEL_KEY,
  V3_USER_CONFIG_MOUNT, V3_USER_LOCAL_MOUNT, V3_VOLUME_MOUNT,
  supervisorLog,
  type V3ContainerStatus, type V3SupervisorDeps, type V3VolumeBundle,
} from "./v3supervisor/types.js"

const limits = createLimitRegistry()
const budget = "commercial.runtime_handoff.local_volume_probe_ms"
limits.register({
  id: budget, domain: "commercial.runtime_handoff", owner: "commercial-supervisor",
  tier: "L2_budget", unit: "ms", value: 500, onHit: "backpressure",
  rationale: "Bound local Docker preflight before taking the peer hold. On uncertainty keep the writer.",
})

const destinations: V3VolumeBundle = {
  data: V3_VOLUME_MOUNT, projects: V3_PROJECTS_MOUNT, codex: V3_CODEX_HOME_MOUNT,
  userLocal: V3_USER_LOCAL_MOUNT, userConfig: V3_USER_CONFIG_MOUNT,
}

function mountSources(inspected: RuntimeInspection, names: V3VolumeBundle): V3VolumeBundle | undefined {
  const sources = { ...destinations }
  for (const key of Object.keys(destinations) as (keyof V3VolumeBundle)[]) {
    const path = destinations[key]
    const matches = inspected.mounts.filter(m => m.destination === path || m.name === names[key])
    const m = matches[0]
    if (matches.length !== 1 || !m || m.destination !== path || m.name !== names[key] ||
        m.type !== "volume" || m.driver !== "local" || !m.rw || !m.source.startsWith("/") ||
        Object.hasOwn(inspected.tmpfs, path)) return
    sources[key] = m.source
  }
  return new Set(Object.values(sources)).size === Object.keys(names).length ? sources : undefined
}

async function check(deps: V3SupervisorDeps, s: V3ContainerStatus, signal: AbortSignal) {
  const { userId: uid, dockerContainerId: cid, hostId: host } = s
  if (!host || host !== deps.selfHostId || s.state !== "running" || s.retiring ||
      !Number.isSafeInteger(s.containerId) || s.containerId < 1 || !/^[a-f0-9]{64}$/.test(cid)) return false
  const bound = reboundOwner(deps.pool, uid, host)
  // Once a local writer is active it must already be AFTER any imported history.
  // Its retirement is not another first use of the restored roots.
  if (bound && BigInt(s.containerId) <= BigInt(bound.priorId)) return false
  const info = await deps.docker.getContainer(cid).inspect({ abortSignal: signal })
  const current = readDockerRuntimeInspection(info, cid)
  if (!current || current.imageId !== s.imageId || !info.State.Running ||
      current.identityLabels[V3_MANAGED_LABEL_KEY] !== "1" ||
      current.identityLabels[V3_UID_LABEL_KEY] !== String(uid) ||
      current.identityLabels[RUNTIME_CHANNEL_LABEL_KEY] !== "v5") return false
  const names = {
    data: v3VolumeNameFor(uid), projects: v3ProjectsVolumeNameFor(uid), codex: v3CodexVolumeNameFor(uid),
    userLocal: v3UserLocalVolumeNameFor(uid), userConfig: v3UserConfigVolumeNameFor(uid),
  }
  const sources = mountSources(current, names)
  if (!sources) return false
  // Provision creates the named volumes before it creates Docker's container.
  // Do not use the earlier PG Tx1 timestamp or require a previous vanished row.
  const owner: ExistingLocalVolumes = { host, observedAt: Date.parse(info.Created) }
  if (bound) owner.rebound = { owner: bound, firstUse: false }
  await verifyLocalVolumes(deps, uid, names, owner, { sources, signal })
  return !signal.aborted
}

/** Only after the PG idle observation and before prepare/retire. A success is
 * never cached and does not replace Tx1's fenced owner and volume checks. */
export async function canHandoffLocalVolumes(deps: V3SupervisorDeps, status: V3ContainerStatus): Promise<boolean> {
  if (!deps.protectLocalVolumes || !isV5Channel()) return true
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const deadline = new Promise<false>(resolve => {
      timer = setTimeout(() => {
        supervisorLog.warn("local volume handoff preflight timed out", {
          uid: status.userId,
          containerId: status.containerId,
          hostId: status.hostId,
          budgetMs: limits.resolve(budget),
        })
        controller.abort()
        resolve(false)
      }, limits.resolve(budget))
    })
    return await Promise.race([deadline, check(deps, status, controller.signal)])
  } catch (err) {
    supervisorLog.warn("local volume handoff preflight failed", {
      uid: status.userId,
      containerId: status.containerId,
      hostId: status.hostId,
      err: err instanceof Error ? err.message : String(err),
    })
    return false
  } finally {
    clearTimeout(timer)
  }
}
