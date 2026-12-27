/**
 * Container cgroup memory watermark, `/proc/meminfo` fallback & active resident
 * runner cap guardrails (OCV5-825, OCV5-923, OCV5-945).
 *
 * Pure cgroup/meminfo/shmem parsing and swarm soft/hard watermark gating live in
 * `./engine/antigravitySwarmConcurrency.js` (L2) and are re-exported here so L3
 * runtime callers continue importing from `cgroupMemoryGuard.js`.
 */
export { resolveMaxResidentRunners, resolveMemoryPressureThreshold } from './engine/residentRunnerPolicy.js'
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
