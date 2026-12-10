/**
 * Crontab expression matching & validation, bounded catch-up occurrence
 * selection, per-hour/total job quotas, next-run computation, and master
 * wake-index payload derivation.
 *
 * Dependency direction: imports only `cronTypes.ts` and type-only `v3CronIndexPush.ts`.
 */

import {
  isUserInitiatedCronJob,
  type CronFile,
  type CronJob,
  type CronRetryEntry,
} from './cronTypes.js'
import type { CronIndexPayload } from './v3CronIndexPush.js'

// ── Crontab matching & validation ───────────────────────────────────────────

export function getLocalDate(): Date {
  const tz = process.env.TZ || 'Asia/Shanghai'
  try {
    const str = new Date().toLocaleString('en-US', { timeZone: tz })
    return new Date(str)
  } catch {
    return new Date() // fallback to server local time
  }
}

function matchPart(part: string, val: number): boolean {
  if (part === '*') return true
  const stepMatch = part.match(/^(.+)\/(\d+)$/)
  if (stepMatch) {
    const base = stepMatch[1]
    const step = Number(stepMatch[2])
    if (base === '*') return val % step === 0
    const range = base.split('-')
    if (range.length === 2) {
      const start = Number(range[0])
      const end = Number(range[1])
      return val >= start && val <= end && (val - start) % step === 0
    }
    return false
  }
  const rangeMatch = part.match(/^(\d+)-(\d+)$/)
  if (rangeMatch) {
    const start = Number(rangeMatch[1])
    const end = Number(rangeMatch[2])
    return val >= start && val <= end
  }
  const n = Number(part)
  if (!Number.isNaN(n)) return n === val
  return false
}

function fieldMatches(field: string, val: number): boolean {
  for (const part of field.split(',')) {
    if (matchPart(part, val)) return true
  }
  return false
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

/** 单字段的取值边界(matcher 语义:dow 用 getDay() 取 0-6,7 永不命中)。 */
interface CronFieldSpec {
  label: string
  min: number
  max: number
  /** dow=7 是"周日应写 0"的常见笔误,越界时追加提示。 */
  sundayHint?: boolean
}

const CRON_FIELDS: readonly CronFieldSpec[] = [
  { label: 'minute', min: 0, max: 59 },
  { label: 'hour', min: 0, max: 23 },
  { label: 'day-of-month', min: 1, max: 31 },
  { label: 'month', min: 1, max: 12 },
  { label: 'day-of-week', min: 0, max: 6, sundayHint: true },
]

function cronValueError(n: number, raw: string, spec: CronFieldSpec): string | null {
  if (n < spec.min || n > spec.max) {
    const hint = spec.sundayHint && n === 7 ? ' (use 0 for Sunday)' : ''
    return `${spec.label} field "${raw}" out of range ${spec.min}-${spec.max}${hint}`
  }
  return null
}

function cronRangeError(
  startStr: string,
  endStr: string,
  raw: string,
  spec: CronFieldSpec,
): string | null {
  return (
    cronValueError(Number(startStr), startStr, spec) ??
    cronValueError(Number(endStr), endStr, spec) ??
    (Number(startStr) > Number(endStr)
      ? `${spec.label} field "${raw}" has an inverted range (${startStr} > ${endStr})`
      : null)
  )
}

function cronPartError(part: string, spec: CronFieldSpec): string | null {
  const { label } = spec
  if (part === '') return `${label} field has an empty part (stray or trailing comma)`
  if (part === '*') return null
  const slash = part.indexOf('/')
  if (slash !== -1) {
    const base = part.slice(0, slash)
    const step = part.slice(slash + 1)
    if (!/^\d+$/.test(step) || Number(step) < 1) {
      return `${label} field "${part}" has invalid step "${step}" (step must be an integer >= 1)`
    }
    if (base === '*') return null
    const range = base.match(/^(\d+)-(\d+)$/)
    if (!range) {
      return `${label} field "${part}" has invalid step base "${base}" (only * or N-M can take a step)`
    }
    return cronRangeError(range[1], range[2], part, spec)
  }
  const range = part.match(/^(\d+)-(\d+)$/)
  if (range) return cronRangeError(range[1], range[2], part, spec)
  if (/^\d+$/.test(part)) return cronValueError(Number(part), part, spec)
  return `${label} field "${part}" is not a valid cron term`
}

/**
 * 校验 crontab 表达式的字段数与每字段的数值范围/形态。返回 null=合法,否则返回具体
 * 错误信息(英文,指明字段与非法值,如 `minute field "60" out of range 0-59`)。
 */
export function validateCronSchedule(expr: string): string | null {
  const trimmed = expr.trim()
  const fields = trimmed === '' ? [] : trimmed.split(/\s+/)
  if (fields.length !== 5) {
    return `expected 5 fields (minute hour dom month dow), got ${fields.length}`
  }
  for (let i = 0; i < 5; i++) {
    const spec = CRON_FIELDS[i]
    for (const part of fields[i].split(',')) {
      const err = cronPartError(part, spec)
      if (err) return err
    }
  }
  return null
}

// ── Bounded catch-up ────────────────────────────────────────────────────────

/** Parse OC_CRON_CATCHUP_MIN. Default 15; "0" disables catch-up; invalid/negative
 *  → default (fail-safe: a garbage env never silently turns catch-up off). */
export function getCatchupMinutes(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.OC_CRON_CATCHUP_MIN
  if (raw === undefined || raw.trim() === '') return 15
  const n = Number(raw)
  if (!Number.isFinite(n) || n < 0) return 15
  return Math.trunc(n)
}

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
export function getMaxJobs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.OC_CRON_MAX_JOBS
  if (raw === undefined || raw.trim() === '') return 50
  const n = Number(raw)
  if (!Number.isFinite(n) || n <= 0) return 50
  return Math.trunc(n)
}

/** OC_CRON_MAX_PER_HOUR: cap how many minutes in an hour a schedule may hit.
 *  Default 12 (=every 5 minutes). "0"/invalid → 12. */
export function getMaxPerHour(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.OC_CRON_MAX_PER_HOUR
  if (raw === undefined || raw.trim() === '') return 12
  const n = Number(raw)
  if (!Number.isFinite(n) || n <= 0) return 12
  return Math.trunc(n)
}

/** OC_CRON_MAX_CONCURRENT_JOBS: cap simultaneously executing scheduled cron jobs.
 *  Default 16. Non-positive or non-integer values (e.g. "0", "0.5", "abc") → 16. */
export function getMaxConcurrentJobs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.OC_CRON_MAX_CONCURRENT_JOBS
  if (raw === undefined || raw.trim() === '') return 16
  const n = Number(raw)
  if (!Number.isSafeInteger(n) || n < 1) return 16
  return n
}

/** Count how many of minutes 0-59 the schedule's minute field matches. */
export function countMinuteHitsPerHour(schedule: string): number {
  const fields = schedule.trim().split(/\s+/)
  if (fields.length !== 5) return 0
  const minuteField = fields[0]
  let hits = 0
  for (let m = 0; m <= 59; m++) {
    if (fieldMatches(minuteField, m)) hits++
  }
  return hits
}

/** Return an English rejection message when a schedule fires more often than OC_CRON_MAX_PER_HOUR. */
export function frequencyQuotaError(
  schedule: string,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const max = getMaxPerHour(env)
  const hits = countMinuteHitsPerHour(schedule)
  if (hits > max) {
    return `Invalid cron schedule "${schedule}": fires ${hits} times per hour, exceeding the limit of ${max}. Use a coarser minute field (recommended minimum interval is 5 minutes) or raise OC_CRON_MAX_PER_HOUR.`
  }
  return null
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
