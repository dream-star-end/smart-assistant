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

export function fieldMatches(field: string, val: number): boolean {
  for (const part of field.split(',')) {
    if (matchPart(part, val)) return true
  }
  return false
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
export function cronFrequencyError(schedule: string, max: number): string | null {
  const hits = countMinuteHitsPerHour(schedule)
  if (hits > max) {
    return `Invalid cron schedule "${schedule}": fires ${hits} times per hour, exceeding the limit of ${max}. Use a coarser minute field (recommended minimum interval is 5 minutes) or raise OC_CRON_MAX_PER_HOUR.`
  }
  return null
}

/** Match the five cron fields against the caller's wall clock, with no
 * implicit time zone or access to the server's process environment. */
export function matchesCronWallClock(expr: string, local: Pick<Date, 'getMinutes' | 'getHours' | 'getDate' | 'getMonth' | 'getDay'>): boolean {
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
