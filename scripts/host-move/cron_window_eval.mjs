// Offline factory only. No cron store, executor, delivery or gateway bootstrap.
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { parseDocument } from 'yaml'
import {
  cronMatches,
  resolveCronOccurrence,
  validateCronSchedule,
} from '../../packages/gateway/src/cronExpr.ts'
import { cronDeliveryId } from '../../packages/gateway/src/cronTypes.ts'

/**
 * @typedef {{uid: number, yaml: string | null, timeZone: string, catchupMinutes: number,
 *   seedDefaults: boolean, settled: Array<[string,string,string]>,
 *   lastRun: Record<string, number>}} Projection
 * @typedef {{id: string, schedule: string, enabled?: boolean, oneshot?: boolean, createdAt?:number}} Job
 */

/** @param {boolean} ok */
function requireFact(ok) {
  if (!ok) throw new Error('invalid offline schedule input')
}

/**
 * @param {string} text
 * @returns {Job[]}
 */
function jobs(text) {
  const doc = parseDocument(text, { uniqueKeys: true, strict: true })
  requireFact(!doc.errors.length && !doc.warnings.length)
  const file = doc.toJS({ maxAliasCount: 0 })
  requireFact(Array.isArray(file?.jobs) && file.jobs.length <= 512)
  const seen = new Set()
  for (const j of file.jobs) {
    requireFact(typeof j?.id === 'string' && j.id.length > 0 && j.id.length <= 1024)
    requireFact(!seen.has(j.id) && !j.id.includes('\0') && !Object.hasOwn(Object.prototype, j.id))
    requireFact(Buffer.from(j.id).toString() === j.id)
    seen.add(j.id)
    requireFact(typeof j.schedule === 'string' && j.schedule.length <= 128)
    requireFact(validateCronSchedule(j.schedule) === null)
    requireFact(j.enabled === undefined || typeof j.enabled === 'boolean')
    requireFact(j.oneshot === undefined || typeof j.oneshot === 'boolean')
    requireFact(
      j.createdAt === undefined || (Number.isSafeInteger(j.createdAt) && j.createdAt >= 0),
    )
  }
  return file.jobs
}

/** @param {{start:number, end:number, owners:Projection[]}} input */
function evaluate({ start, end, owners }) {
  const first = Math.floor(start / 60)
  const stop = Math.ceil(end / 60)
  const decisions = createHash('sha256')
  const counts = {
    owners: owners.length,
    definitions: 0,
    seedUnknown: 0,
    enabled: 0,
    disabled: 0,
    due: 0,
    catchup: 0,
    delivered: 0,
    terminalFailure: 0,
    unconfirmed: 0,
    missing: 0,
    conflicts: 0,
    watermarkOnly: 0,
    resumeCandidate: 0,
  }
  let checks = 0
  for (const { uid, yaml, timeZone, catchupMinutes, seedDefaults, settled, lastRun } of owners) {
    // Epoch minute is the identity; the configured gateway TZ controls matching.
    const zone = new Intl.DateTimeFormat('en-US', { timeZone }).resolvedOptions().timeZone
    process.env.TZ = timeZone
    requireFact(new Intl.DateTimeFormat().resolvedOptions().timeZone === zone)
    if (yaml === null) {
      if (seedDefaults || Object.keys(lastRun).length || settled.length) counts.seedUnknown++
      continue
    }
    counts.definitions++
    const entries = jobs(yaml)
    checks += entries.length * (stop - first + 2 * catchupMinutes + 1)
    requireFact(checks <= 2_000_000)
    const dates = []
    const offset = new Date(start * 1000).getTimezoneOffset()
    for (let m = first - catchupMinutes; m <= stop; m++) {
      const d = new Date(m * 60000)
      // Never guess which side of a daylight-saving fold the wall clock meant.
      requireFact(d.getTimezoneOffset() === offset)
      if (m >= first) dates.push(d)
    }
    const receipts = new Map(settled.map(([id, schedule, state]) => [id, { schedule, state }]))
    const marks = Object.assign(Object.create(null), lastRun)
    for (const job of entries) {
      if (job.enabled === false) {
        counts.disabled++
        continue
      }
      counts.enabled++
      requireFact(job.createdAt === undefined || job.createdAt <= start * 1000)
      const candidates = new Set()
      /** @param {number} sec */
      const resolve = (sec) =>
        resolveCronOccurrence(
          job,
          marks,
          undefined,
          sec * 1000,
          new Date(sec * 1000),
          catchupMinutes,
        )
      // Include a pre-window catch-up that the first suppressed tick would own.
      const opening = resolve(start)
      if (opening !== null && opening < first) {
        counts.catchup++
        candidates.add(opening)
      }
      // Audit every matching minute, not just the most recent one the gateway
      // could catch up. A later watermark cannot account for a missing delivery.
      for (let m = first; m < stop; m++) {
        if (cronMatches(job.schedule, dates[m - first])) candidates.add(m)
      }
      const resume = resolve(end)
      if (resume !== null && resume < stop) {
        counts.resumeCandidate++
        candidates.add(resume)
      }
      for (const minute of candidates) {
        const id = cronDeliveryId(job.id, minute)
        const record = receipts.get(id)
        const covered = Object.hasOwn(marks, job.id) && marks[job.id] >= minute
        /** @type {'delivered'|'terminalFailure'|'unconfirmed'|'conflicts'|'missing'|'watermarkOnly'} */
        let outcome
        if (!record) outcome = covered ? 'watermarkOnly' : 'missing'
        else if (record.schedule !== job.schedule || !covered) outcome = 'conflicts'
        else if (record.state === 'delivered') outcome = 'delivered'
        else if (record.state === 'needs_confirmation') outcome = 'unconfirmed'
        else outcome = 'terminalFailure'
        counts.due++
        counts[outcome]++
        decisions.update(JSON.stringify([uid, id, minute, outcome])).update('\n')
      }
    }
  }
  return { counts, decisionsSha256: decisions.digest('hex') }
}

try {
  const input = JSON.parse(readFileSync(0, 'utf8'))
  process.stdout.write(JSON.stringify(evaluate(input)))
} catch {
  // YAML parser exceptions can contain user content. Keep them off stdout/stderr.
  process.exitCode = 1
}
