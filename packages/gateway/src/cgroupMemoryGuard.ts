/**
 * Container cgroup memory watermark, `/proc/meminfo` fallback & active resident
 * runner cap guardrails (OCV5-825, OCV5-923, OCV5-945).
 *
 * Pure cgroup/meminfo/shmem parsing and swarm soft/hard watermark gating live in
 * `./engine/antigravitySwarmConcurrency.js` (L2) and are re-exported here so L3
 * runtime callers continue importing from `cgroupMemoryGuard.js`.
 */
import { residentMemorySettings } from './settings/sessionPolicy.js'
import {
  DEFAULT_CGROUP_V1_CURRENT_PATH,
  DEFAULT_CGROUP_V1_MAX_PATH,
  DEFAULT_CGROUP_V1_STAT_PATH,
  DEFAULT_CGROUP_V2_CURRENT_PATH,
  DEFAULT_CGROUP_V2_MAX_PATH,
  DEFAULT_CGROUP_V2_STAT_PATH,
  DEFAULT_MAX_RESIDENT_RUNNERS,
  DEFAULT_MEMORY_PRESSURE_RATIO,
  DEFAULT_NODE_MAX_OLD_SPACE_SIZE_MB,
  DEFAULT_PROC_MEMINFO_PATH,
  DEFAULT_SWARM_MEMORY_HARD_RATIO,
  DEFAULT_SWARM_MEMORY_MAX_WAIT_MS,
  DEFAULT_SWARM_MEMORY_POLL_MS,
  DEFAULT_SWARM_MEMORY_SOFT_RATIO,
  type CgroupMemoryPaths,
  type CgroupMemoryReading,
  ensureDefaultMaxOldSpaceSize,
  formatSwarmMemoryPressureError,
  parseProcMeminfoUsage,
  parseReclaimableFileCacheBytes,
  parseShmemBytes,
} from './engine/antigravitySwarmCleanup.js'
import {
  type SwarmMemoryGateOptions,
  awaitSwarmMemoryGate,
  readCgroupMemoryUsage,
  readCgroupMemoryUsageSync,
} from './engine/antigravitySwarmConcurrency.js'

export type { CgroupMemoryPaths, CgroupMemoryReading, SwarmMemoryGateOptions }
export {
  awaitSwarmMemoryGate,
  readCgroupMemoryUsage,
  readCgroupMemoryUsageSync,
  parseShmemBytes,
  parseReclaimableFileCacheBytes,
  parseProcMeminfoUsage,
  ensureDefaultMaxOldSpaceSize,
  formatSwarmMemoryPressureError,
  DEFAULT_MEMORY_PRESSURE_RATIO,
  DEFAULT_MAX_RESIDENT_RUNNERS,
  DEFAULT_SWARM_MEMORY_SOFT_RATIO,
  DEFAULT_SWARM_MEMORY_HARD_RATIO,
  DEFAULT_SWARM_MEMORY_MAX_WAIT_MS,
  DEFAULT_SWARM_MEMORY_POLL_MS,
  DEFAULT_NODE_MAX_OLD_SPACE_SIZE_MB,
  DEFAULT_PROC_MEMINFO_PATH,
  DEFAULT_CGROUP_V2_CURRENT_PATH,
  DEFAULT_CGROUP_V2_MAX_PATH,
  DEFAULT_CGROUP_V2_STAT_PATH,
  DEFAULT_CGROUP_V1_CURRENT_PATH,
  DEFAULT_CGROUP_V1_MAX_PATH,
  DEFAULT_CGROUP_V1_STAT_PATH,
}

/**
 * Max resident (running subprocess) runners kept warm simultaneously.
 * `OC_MAX_RESIDENT_RUNNERS=0` disables the count guardrail; invalid values fall
 * back to `DEFAULT_MAX_RESIDENT_RUNNERS`.
 */
export function resolveMaxResidentRunners(env: NodeJS.ProcessEnv = residentMemorySettings()): number {
  const raw = env.OC_MAX_RESIDENT_RUNNERS?.trim()
  if (raw === undefined || raw === '') return DEFAULT_MAX_RESIDENT_RUNNERS
  if (!/^\d+$/.test(raw)) return DEFAULT_MAX_RESIDENT_RUNNERS
  const parsed = Number.parseInt(raw, 10)
  return Number.isSafeInteger(parsed) ? parsed : DEFAULT_MAX_RESIDENT_RUNNERS
}

/**
 * Cgroup memory watermark ratio above which LRU idle runners are retired via
 * `retireKeepResume`. Defaults to 0.75 (75%).
 */
export function resolveMemoryPressureThreshold(env: NodeJS.ProcessEnv = residentMemorySettings()): number {
  const raw = env.OC_MEMORY_PRESSURE_RATIO?.trim()
  if (!raw) return DEFAULT_MEMORY_PRESSURE_RATIO
  const parsed = Number(raw)
  if (!Number.isFinite(parsed) || parsed <= 0.1 || parsed > 0.99) {
    return DEFAULT_MEMORY_PRESSURE_RATIO
  }
  return parsed
}
