// Independently labeled, never generated from the predictions they are grading.
// Report only. No "passed" summary when ground truth or a comparable cohort is missing.
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { read } from './graph.mjs'
import { analyze, validate } from './plan.mjs'

const p95 = (samples) =>
  samples.length ? [...samples].sort((x, y) => x - y)[Math.ceil(samples.length * 0.95) - 1] : null

const sampleId = (id) => typeof id === 'string'
  ? id.length > 0 && id === id.trim()
  : Number.isSafeInteger(id) && id > 0
const utc = (value) => {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(value))
    return Number.NaN
  const ms = Date.parse(value)
  const iso = value.includes('.') ? value : value.replace('Z', '.000Z')
  return Number.isFinite(ms) && new Date(ms).toISOString() === iso ? ms : Number.NaN
}

// Independent of classifier scores. Missing reviews do not mean zero repairs.
// This is an offline ledger, not a source of trust for supplied review evidence.
function followUp(rows, now) {
  let mature = 0
  let fixes = 0
  let recorded = 0
  for (const row of rows) {
    if (row.followUp === undefined) continue
    const f = row.followUp
    const start = utc(f?.mergedAt)
    const end = utc(f?.checkedAt)
    if (
      !(start <= end && end <= now) ||
      !Number.isSafeInteger(f.fixes) || f.fixes < 0 ||
      typeof f.evidence !== 'string' || !f.evidence.trim()
    ) throw Error('invalid follow-up')
    recorded++
    fixes += f.fixes
    if (end - start >= 14 * 86400000) mature++
  }
  const complete = mature >= 30 && mature === rows.length
  return {
    recorded, mature, fixes: fixes || (complete ? 0 : null),
    state: fixes ? 'repairs-found' : complete ? 'observed' : 'incomplete',
  }
}

export function score(map, rows, now = Date.now()) {
  const ids = new Set()
  const pool = new Set(map.flows.map((x) => x.id))
  const results = []
  let missed = 0
  let extra = 0
  let irrelevant = 0
  let unreviewed = 0
  let unresolved = 0
  let expected = 0
  let suggested = 0
  let criticalMisses = 0
  let falsePasses = 0
  const latency = []
  const prior = []
  const current = []
  for (const r of rows) {
    if (
      !sampleId(r?.id) ||
      ids.has(String(r.id)) ||
      !Array.isArray(r.required) ||
      !Array.isArray(r.files) || !r.files.length ||
      (r.unknown !== undefined && !Array.isArray(r.unknown)) ||
      !r.required.every((x) => pool.has(x)) ||
      !Array.isArray(r.critical) ||
      !r.critical.every((x) => r.required.includes(x))
    )
      throw Error('invalid or duplicate reference sample')
    ids.add(String(r.id))
    const plan = analyze(map, r.files)
    const found = new Set(plan.flows.map((x) => x.id))
    const truth = new Set(r.required)
    const misses = [...truth].filter((x) => !found.has(x))
    const extras = [...found].filter((x) => !truth.has(x))
    // Minimum obligations are not an exhaustive list of relevant regressions.
    // Reject review keys which no longer belong to this sample’s extras.
    const review = r.extraReview === undefined ? {} : r.extraReview
    if (
      !review || typeof review !== 'object' || Array.isArray(review) ||
      Object.entries(review).some(([id, label]) =>
        !extras.includes(id) || !['relevant', 'irrelevant'].includes(label))
    ) throw Error('invalid extra review')
    const pending = extras.filter((id) => !Object.hasOwn(review, id))
    const noiseIds = extras.filter((id) => review[id] === 'irrelevant')
    unreviewed += pending.length
    irrelevant += noiseIds.length
    if (plan.unknown.length || r.unknown?.length || !truth.size) unresolved++
    expected += truth.size
    suggested += found.size
    missed += misses.length
    extra += extras.length
    criticalMisses += misses.filter((x) => r.critical.includes(x)).length
    results.push({ id: r.id, misses, extras, pending, noiseIds, unknown: plan.unknown.length })
    if (
      [r.warmMs, r.previousWaitMs, r.waitMs].every((x) => Number.isFinite(x) && x >= 0) &&
      Number.isSafeInteger(r.falsePasses) &&
      r.falsePasses >= 0
    ) {
      latency.push(r.warmMs)
      prior.push(r.previousWaitMs)
      current.push(r.waitMs)
      falsePasses += r.falsePasses
    }
  }
  const recall = expected ? (expected - missed) / expected : null
  const noise = suggested && !unreviewed ? irrelevant / suggested : null
  const summary = {
    count: ids.size,
    expected,
    suggested,
    missed,
    extra,
    extraRatio: suggested ? extra / suggested : null,
    unreviewed,
    irrelevant,
    unresolved,
    criticalMisses,
    recall,
    noise,
    timed: latency.length,
    falsePasses: latency.length ? falsePasses : null,
    warmP95: p95(latency),
    beforeP95: p95(prior),
    afterP95: p95(current),
  }
  const complete =
    ids.size >= 30 && latency.length === ids.size && p95(prior) > 0 && expected > 0 && suggested > 0
  const window = followUp(rows, now)
  const met =
    complete &&
    !criticalMisses &&
    !falsePasses &&
    window.state !== 'repairs-found' &&
    recall >= 0.95 &&
    (noise === null || noise <= 0.1) &&
    p95(latency) <= 2000 &&
    p95(current) <= 1.05 * p95(prior)
  let observation = 'insufficient'
  if (complete && !met) observation = 'below-target'
  else if (met && noise !== null && !unresolved) observation = 'review-eligible'
  return {
    summary,
    observation,
    followUp: window,
    results,
  }
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  console.log(
    JSON.stringify(
      score(validate(read('arch/business-flows.json')), read(process.argv[2])),
      null,
      2,
    ),
  )
}
