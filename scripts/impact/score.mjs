// Independently labeled, never generated from the predictions they are grading.
// Report only. No "passed" summary when ground truth or a comparable cohort is missing.
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { read } from './graph.mjs'
import { analyze, validate } from './plan.mjs'

const p95 = (samples) =>
  samples.length ? [...samples].sort((x, y) => x - y)[Math.ceil(samples.length * 0.95) - 1] : null

export function score(map, rows) {
  const ids = new Set()
  const pool = new Set(map.flows.map((x) => x.id))
  const results = []
  let missed = 0
  let extra = 0
  let expected = 0
  let suggested = 0
  let criticalMisses = 0
  let falsePasses = 0
  const latency = []
  const prior = []
  const current = []
  for (const r of rows) {
    if (
      !r?.id ||
      ids.has(r.id) ||
      !Array.isArray(r.required) ||
      !r.files?.length ||
      !r.required.every((x) => pool.has(x)) ||
      !Array.isArray(r.critical) ||
      !r.critical.every((x) => r.required.includes(x))
    )
      throw Error('invalid or duplicate reference sample')
    ids.add(r.id)
    const plan = analyze(map, r.files)
    const found = new Set(plan.flows.map((x) => x.id))
    const truth = new Set(r.required)
    const misses = [...truth].filter((x) => !found.has(x))
    const extras = [...found].filter((x) => !truth.has(x))
    expected += truth.size
    suggested += found.size
    missed += misses.length
    extra += extras.length
    criticalMisses += misses.filter((x) => r.critical.includes(x)).length
    results.push({ id: r.id, misses, extras, unknown: plan.unknown.length })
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
  const noise = suggested ? extra / suggested : null
  const summary = {
    count: ids.size,
    expected,
    suggested,
    missed,
    extra,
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
  const met =
    complete &&
    !criticalMisses &&
    !falsePasses &&
    recall >= 0.95 &&
    noise <= 0.1 &&
    p95(latency) <= 2000 &&
    p95(current) <= 1.05 * p95(prior)
  return {
    summary,
    observation: complete ? (met ? 'review-eligible' : 'below-target') : 'insufficient',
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
