/**
 * Pure Cgroup v1/v2 + `/proc/meminfo` memory watermark parsing, `--max-old-space-size`
 * normalization, and pressure error formatting (OCV5-945).
 *
 * Extracted from `antigravitySwarmCleanup.ts` for single-responsibility separation.
 * Zero `process.env`, zero `node:crypto`, zero `syncIo`, zero `emptyCatch`, zero `typeEscape`.
 */
import { dirname, join } from 'node:path'

export const DEFAULT_MEMORY_PRESSURE_RATIO = 0.75
export const DEFAULT_MAX_RESIDENT_RUNNERS = 6
export const DEFAULT_SWARM_MEMORY_SOFT_RATIO = 0.85
export const DEFAULT_SWARM_MEMORY_HARD_RATIO = 0.9
export const DEFAULT_SWARM_MEMORY_MAX_WAIT_MS = 15_000
export const DEFAULT_SWARM_MEMORY_POLL_MS = 500
export const DEFAULT_NODE_MAX_OLD_SPACE_SIZE_MB = 2048

/** Cgroup v1 reports ~8 EiB (9223372036854771712) when unlimited; treat >=1 PiB as unlimited. */
const CGROUP_UNLIMITED_SENTINEL = 1n << 50n

export const DEFAULT_CGROUP_V2_CURRENT_PATH = '/sys/fs/cgroup/memory.current'
export const DEFAULT_CGROUP_V2_MAX_PATH = '/sys/fs/cgroup/memory.max'
export const DEFAULT_CGROUP_V2_STAT_PATH = '/sys/fs/cgroup/memory.stat'
export const DEFAULT_CGROUP_V1_CURRENT_PATH = '/sys/fs/cgroup/memory/memory.usage_in_bytes'
export const DEFAULT_CGROUP_V1_MAX_PATH = '/sys/fs/cgroup/memory/memory.limit_in_bytes'
export const DEFAULT_CGROUP_V1_STAT_PATH = '/sys/fs/cgroup/memory/memory.stat'
export const DEFAULT_PROC_MEMINFO_PATH = '/proc/meminfo'

const V2_INACTIVE_FILE_RE = /^inactive_file[ \t]+(\d+)[ \t\r]*$/m
const V1_TOTAL_INACTIVE_FILE_RE = /^total_inactive_file[ \t]+(\d+)[ \t\r]*$/m
const V1_INACTIVE_FILE_RE = /^inactive_file[ \t]+(\d+)[ \t\r]*$/m
const V2_SHMEM_RE = /^shmem[ \t]+(\d+)[ \t\r]*$/m
const V1_TOTAL_SHMEM_RE = /^total_shmem[ \t]+(\d+)[ \t\r]*$/m
const V1_SHMEM_RE = /^shmem[ \t]+(\d+)[ \t\r]*$/m
const MAX_OLD_SPACE_SIZE_RE = /(?:^|\s)--max-old-space-size(?:=|\s|$)/

export interface CgroupMemoryReading {
  readonly currentBytes: number
  readonly maxBytes: number
  readonly ratio: number
  readonly version: 'v2' | 'v1' | 'meminfo'
  readonly rawCurrentBytes?: number
  readonly reclaimableCacheBytes?: number
  readonly shmemBytes?: number
}

export interface CgroupMemoryPaths {
  v2CurrentPath?: string
  v2MaxPath?: string
  v2StatPath?: string
  v1CurrentPath?: string
  v1MaxPath?: string
  v1StatPath?: string
  meminfoPath?: string | null
}

function parseStatFieldBigInt(statRaw: string, regex: RegExp): bigint {
  if (!statRaw) return 0n
  const match = regex.exec(statRaw)
  if (!match?.[1]) return 0n
  try {
    const value = BigInt(match[1])
    return value >= 0n && Number.isFinite(Number(value)) ? value : 0n
  } catch (err) {
    void err
    return 0n
  }
}

export function parseShmemBytes(statRaw: string, version: 'v2' | 'v1'): bigint {
  if (!statRaw) return 0n
  if (version === 'v2') return parseStatFieldBigInt(statRaw, V2_SHMEM_RE)
  const total = parseStatFieldBigInt(statRaw, V1_TOTAL_SHMEM_RE)
  return total > 0n ? total : parseStatFieldBigInt(statRaw, V1_SHMEM_RE)
}

export function parseReclaimableFileCacheBytes(
  statRaw: string,
  version: 'v2' | 'v1',
): bigint {
  if (!statRaw) return 0n
  const inactive =
    version === 'v2'
      ? parseStatFieldBigInt(statRaw, V2_INACTIVE_FILE_RE)
      : parseStatFieldBigInt(statRaw, V1_TOTAL_INACTIVE_FILE_RE) ||
        parseStatFieldBigInt(statRaw, V1_INACTIVE_FILE_RE)
  if (inactive <= 0n) return 0n
  const shmem = parseShmemBytes(statRaw, version)
  return inactive > shmem ? inactive - shmem : 0n
}

function parseMeminfoKbField(raw: string, key: string): bigint | null {
  const re = new RegExp(`^${key}:[ \\t]*(\\d+)(?:[ \\t]*kB)?[ \\t\\r]*$`, 'mi')
  const match = re.exec(raw)
  if (!match?.[1]) return null
  try {
    const kb = BigInt(match[1])
    return kb >= 0n ? kb * 1024n : null
  } catch (err) {
    void err
    return null
  }
}

function resolveMeminfoAvailableBytes(raw: string, shmem: bigint): bigint | null {
  const direct = parseMeminfoKbField(raw, 'MemAvailable')
  if (direct !== null) return direct
  const free = parseMeminfoKbField(raw, 'MemFree')
  if (free === null) return null
  const buffers = parseMeminfoKbField(raw, 'Buffers') ?? 0n
  const cached = parseMeminfoKbField(raw, 'Cached') ?? 0n
  const reclaimableCached = cached > shmem ? cached - shmem : 0n
  return free + buffers + reclaimableCached
}

export function parseProcMeminfoUsage(
  meminfoRaw: string | null | undefined,
): CgroupMemoryReading | null {
  if (!meminfoRaw) return null
  const total = parseMeminfoKbField(meminfoRaw, 'MemTotal')
  if (total === null || total <= 0n || total >= CGROUP_UNLIMITED_SENTINEL) return null
  const shmem = parseMeminfoKbField(meminfoRaw, 'Shmem') ?? 0n
  const available = resolveMeminfoAvailableBytes(meminfoRaw, shmem)
  if (available === null) return null
  const clampedAvail = available > total ? total : available
  const currentNum = Number(total - clampedAvail)
  const maxNum = Number(total)
  const reclaimableNum = Number(clampedAvail)
  const shmemNum = Number(shmem)
  if (!Number.isFinite(currentNum) || !Number.isFinite(maxNum) || maxNum <= 0) return null
  return {
    currentBytes: currentNum,
    maxBytes: maxNum,
    ratio: currentNum / maxNum,
    version: 'meminfo',
    rawCurrentBytes: maxNum,
    ...(Number.isFinite(reclaimableNum) ? { reclaimableCacheBytes: reclaimableNum } : {}),
    ...(Number.isFinite(shmemNum) && shmemNum > 0 ? { shmemBytes: shmemNum } : {}),
  }
}

export function parseCgroupPair(
  currentRaw: string,
  maxRaw: string,
  version: 'v2' | 'v1',
  statRaw?: string | null,
): CgroupMemoryReading | null {
  const maxTrimmed = maxRaw.trim()
  const currentTrimmed = currentRaw.trim()
  if (!maxTrimmed || maxTrimmed === 'max') return null
  if (!/^\d+$/.test(currentTrimmed) || !/^\d+$/.test(maxTrimmed)) return null
  const rawCurrent = BigInt(currentTrimmed)
  const max = BigInt(maxTrimmed)
  if (max <= 0n || max >= CGROUP_UNLIMITED_SENTINEL || rawCurrent < 0n) return null

  const reclaimable = statRaw ? parseReclaimableFileCacheBytes(statRaw, version) : 0n
  const shmem = statRaw ? parseShmemBytes(statRaw, version) : 0n
  const workingSet = rawCurrent > reclaimable ? rawCurrent - reclaimable : 0n
  const currentNum = Number(workingSet)
  const rawCurrentNum = Number(rawCurrent)
  const reclaimableNum = Number(reclaimable)
  const shmemNum = Number(shmem)
  const maxNum = Number(max)
  if (!Number.isFinite(currentNum) || !Number.isFinite(maxNum) || maxNum <= 0) return null
  return {
    currentBytes: currentNum,
    maxBytes: maxNum,
    ratio: currentNum / maxNum,
    version,
    rawCurrentBytes: rawCurrentNum,
    reclaimableCacheBytes: reclaimableNum,
    ...(Number.isFinite(shmemNum) && shmemNum > 0 ? { shmemBytes: shmemNum } : {}),
  }
}

export function resolveStatPath(
  explicitStatPath: string | undefined,
  customCurrentPath: string | undefined,
  customMaxPath: string | undefined,
  defaultStatPath: string,
): string {
  if (explicitStatPath !== undefined) return explicitStatPath
  const customAnchor = customCurrentPath ?? customMaxPath
  return customAnchor !== undefined ? join(dirname(customAnchor), 'memory.stat') : defaultStatPath
}

function hasCustomCgroupPathOverride(paths?: CgroupMemoryPaths): boolean {
  if (!paths) return false
  const pairs: Array<[string | undefined, string]> = [
    [paths.v2CurrentPath, DEFAULT_CGROUP_V2_CURRENT_PATH],
    [paths.v2MaxPath, DEFAULT_CGROUP_V2_MAX_PATH],
    [paths.v2StatPath, DEFAULT_CGROUP_V2_STAT_PATH],
    [paths.v1CurrentPath, DEFAULT_CGROUP_V1_CURRENT_PATH],
    [paths.v1MaxPath, DEFAULT_CGROUP_V1_MAX_PATH],
    [paths.v1StatPath, DEFAULT_CGROUP_V1_STAT_PATH],
  ]
  return pairs.some(([actual, def]) => actual !== undefined && actual !== def)
}

export function resolveMeminfoFallbackPath(paths?: CgroupMemoryPaths): string | null {
  if (paths?.meminfoPath !== undefined) {
    const trimmed = paths.meminfoPath?.trim() ?? ''
    return trimmed.length > 0 ? trimmed : null
  }
  return hasCustomCgroupPathOverride(paths) ? null : DEFAULT_PROC_MEMINFO_PATH
}

export function ensureDefaultMaxOldSpaceSize(
  existingNodeOptions: string | undefined,
  defaultMb: number = DEFAULT_NODE_MAX_OLD_SPACE_SIZE_MB,
): string {
  const trimmed = (existingNodeOptions ?? '').trim()
  if (MAX_OLD_SPACE_SIZE_RE.test(trimmed)) return trimmed
  const flag = `--max-old-space-size=${Math.max(256, Math.floor(defaultMb))}`
  return trimmed ? `${trimmed} ${flag}` : flag
}

function formatMemGiB(bytes: number): string {
  const gib = bytes / (1024 * 1024 * 1024)
  return gib >= 1 ? `${gib.toFixed(2)} GiB` : `${Math.round(bytes / (1024 * 1024))} MiB`
}

export function formatSwarmMemoryPressureError(
  reading: CgroupMemoryReading,
  hardRatio: number = DEFAULT_SWARM_MEMORY_HARD_RATIO,
  scope: 'local' | 'remote' = 'local',
): string {
  const pct = (reading.ratio * 100).toFixed(1)
  const hardPct = (hardRatio * 100).toFixed(0)
  const code = scope === 'remote' ? 'REMOTE_SWARM_MEMORY_PRESSURE' : 'ANTIGRAVITY_SWARM_MEMORY_PRESSURE'
  const label = scope === 'remote' ? '远端蜂群成员槽位' : '本地蜂群槽位'
  return `${code}: 内存水位过高（当前 ${pct}%，${formatMemGiB(reading.currentBytes)} / ${formatMemGiB(reading.maxBytes)}，来源 ${reading.version}，超过 ${hardPct}% 硬水位门禁），已安全拒绝分配新的${label}以防止容器/宿主机 OOM；请等待运行中的任务释放内存或降低并发后重试。`
}
