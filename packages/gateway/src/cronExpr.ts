/**
 * Crontab expression matching & validation, bounded catch-up occurrence
 * selection, per-hour/total job quotas, next-run computation, and master
 * wake-index payload derivation.
 *
 * Shared parsing and quota logic is pure. The cron runtime supplies the clock and configured limits.
 */

import { fieldMatches, cronFrequencyError } from './contracts/cronSchedule.js'
export { countMinuteHitsPerHour, validateCronSchedule } from './contracts/cronSchedule.js'
import { localClockZone, getMaxPerHour } from './gatewayRuntimeSettings.js'
import {
  isUserInitiatedCronJob,
  type CronFile,
  type CronJob,
  type CronRetryEntry,
} from './cronTypes.js'
import type { CronIndexPayload } from './v3CronIndexPush.js'

// ── Crontab matching & validation ───────────────────────────────────────────

export function getLocalDate(): Date {
  const tz = localClockZone()
  try {
    const str = new Date().toLocaleString('en-US', { timeZone: tz })
    return new Date(str)
  } catch {
    return new Date() // fallback to server local time
  }
}

export function cronMatches(expr: string, d?: Date): boolean {
  const local = d ?? getLocalDate()
  const fields = expr.trim().split(/\s+/)
  if (fields.length !== 5) return false
  const vals = [
    local.getMinutes(),
    local.getHours(),
    local.getDate(),
    local.getMonth() + 1,
    local.getDay(),
  ]
  for (let i = 0; i < 5; i++) {
    if (!fieldMatches(fields[i], vals[i])) return false
  }
  return true
}

// ── Bounded catch-up ────────────────────────────────────────────────────────

/** Parse OC_CRON_CATCHUP_MIN. Default 15; "0" disables catch-up; invalid/negative
 *  → default (fail-safe: a garbage env never silently turns catch-up off). */
export { getCatchupMinutes } from './gatewayRuntimeSettings.js'

/**
 * Decide, for a single job, which minute (if any) should fire on this tick, and
 * return the minuteKey to record into lastRun — or null if nothing is due.
 */
export function resolveDueMinute(
  job: Pick<CronJob, 'id' | 'schedule' | 'createdAt'>,
  lastRun: Record<string, number>,
  nowEpoch: number,
  localNow: Date,
  catchupMin: number,
): number | null {
  const nowMinuteKey = Math.floor(nowEpoch / 60_000)
  const last = lastRun[job.id]
  if (cronMatches(job.schedule, localNow) && (last === undefined || last < nowMinuteKey)) {
    return nowMinuteKey
  }
  if (catchupMin <= 0) return null
  for (let k = 1; k <= catchupMin; k++) {
    const missedMinuteKey = nowMinuteKey - k
    const localCandidate = new Date(localNow.getTime() - k * 60_000)
    if (!cronMatches(job.schedule, localCandidate)) continue
    const notYetRun = last === undefined || last < missedMinuteKey
    const afterCreation =
      job.createdAt === undefined || missedMinuteKey * 60_000 >= job.createdAt
    if (notYetRun && afterCreation) return missedMinuteKey
    return null
  }
  return null
}

/** Selects the exact occurrence owned by a job. A valid persisted retry takes
 * precedence over current/catch-up matches, so high-frequency schedules cannot
 * merge a newer occurrence into an older failed delivery. */
export function resolveCronOccurrence(
  job: Pick<CronJob, 'id' | 'schedule' | 'createdAt'>,
  lastRun: Record<string, number>,
  retry: CronRetryEntry | undefined,
  nowEpoch: number,
  localNow: Date,
  catchupMin: number,
): number | null {
  if (retry && retry.schedule === job.schedule) {
    if (
      retry.phase !== 'delivery' &&
      lastRun[job.id] !== undefined &&
      lastRun[job.id]! >= retry.dueMinuteKey
    ) {
      return null
    }
    if (retry.nextAttemptAt > nowEpoch) return null
    return retry.dueMinuteKey
  }
  return resolveDueMinute(job, lastRun, nowEpoch, localNow, catchupMin)
}

// ── Runtime quotas (container API create/update paths only) ─────────────────

/** OC_CRON_MAX_JOBS: cap total jobs in cron.yaml. Default 50, "0"/invalid → 50.
 *  Only enforced on addJob (API/tool create), never on personal seed. */
export { getMaxJobs } from './gatewayRuntimeSettings.js'

/** OC_CRON_MAX_PER_HOUR: cap how many minutes in an hour a schedule may hit.
 *  Default 12 (=every 5 minutes). "0"/invalid → 12. */
export { getMaxPerHour } from './gatewayRuntimeSettings.js'

/** OC_CRON_MAX_CONCURRENT_JOBS: cap simultaneously executing scheduled cron jobs.
 *  Default 16. Non-positive or non-integer values (e.g. "0", "0.5", "abc") → 16. */
export { getMaxConcurrentJobs } from './gatewayRuntimeSettings.js'

/** Return an English rejection message when a schedule fires more often than OC_CRON_MAX_PER_HOUR. */
export function frequencyQuotaError(
  schedule: string,
  env?: NodeJS.ProcessEnv,
): string | null {
  return cronFrequencyError(schedule, getMaxPerHour(env))
}

/** Brute-force scan the next 1440 minutes (24h) to find the next matching time. */
export function computeNextRun(schedule: string, from: Date): string | undefined {
  const d = new Date(from.getTime())
  d.setSeconds(0, 0)
  d.setMinutes(d.getMinutes() + 1)
  for (let i = 0; i < 1440; i++) {
    if (cronMatches(schedule, d)) return d.toISOString()
    d.setMinutes(d.getMinutes() + 1)
  }
  return undefined
}

/**
 * 从 cron 文件派生上报给 master 的唤醒索引载荷(纯函数,供单测锁定过滤语义)。
 * 只统计用户发起的任务(isUserInitiatedCronJob)。
 */
export function deriveCronIndexPayload(file: CronFile, now: Date): CronIndexPayload {
  let minTs: number | null = null
  let enabledCount = 0
  for (const job of file.jobs ?? []) {
    if (job.enabled === false) continue
    if (!isUserInitiatedCronJob(job)) continue
    enabledCount++
    const next = computeNextRun(job.schedule, now)
    if (next) {
      const ts = Date.parse(next)
      if (!Number.isNaN(ts) && (minTs === null || ts < minTs)) minTs = ts
    }
  }
  return {
    nextFireAt: minTs === null ? null : new Date(minTs).toISOString(),
    enabledCount,
  }
}
