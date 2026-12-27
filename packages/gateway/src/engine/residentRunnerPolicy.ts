import { residentMemorySettings } from '../settings/sessionPolicy.js'
import {
  DEFAULT_MAX_RESIDENT_RUNNERS,
  DEFAULT_MEMORY_PRESSURE_RATIO,
  type CgroupMemoryReading,
} from './cgroupMemoryWatermarks.js'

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

export function overResidentCap(count: number, cap: number): boolean {
  return cap > 0 && count > cap
}

// A fresh preheat can consume headroom; don't retire an existing runner
// at exact equality. Failed reads are not evidence of pressure.
export function memoryConstrained(
  reading: CgroupMemoryReading | null | undefined,
  threshold: number,
  action: 'preheat' | 'retire',
): boolean {
  if (!reading) return false
  return action === 'preheat'
    ? Number.isFinite(reading.ratio) && reading.ratio >= threshold
    : reading.ratio > threshold
}
