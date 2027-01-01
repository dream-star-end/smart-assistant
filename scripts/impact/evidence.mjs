import { createHash } from 'node:crypto'
// Offline projection of trusted, redacted runner observations. Not an approval, not a release gate.
// The expected target identities come from a separate manifest, never from a "passed" payload.
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { digest } from './plan.mjs'
const id = (v) => typeof v === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.:@/-]{0,199}$/.test(v)
const sha = (v) => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v)
// Date.parse can normalize an impossible day into another month. Require a UTC round trip.
export const utc = (value) => {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(value))
    return Number.NaN
  const ms = Date.parse(value)
  const iso = value.includes('.') ? value : value.replace('Z', '.000Z')
  return Number.isFinite(ms) && new Date(ms).toISOString() === iso ? ms : Number.NaN
}
const tag = (outcome, reason) => ({ outcome, reason })
export const proofKey = (spec, tree) => digest({ schema: 1, tree, ...spec })
function projectOne(spec, tree, manifest, observations, now) {
  const expected = manifest?.targets?.[spec.key]
  if (
    !tree ||
    !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(tree) ||
    manifest?.tree !== tree ||
    !id(manifest.task) ||
    !id(manifest.environment) ||
    !sha(expected?.artifact) ||
    !sha(expected.fixture) ||
    !id(expected.runner) ||
    !(utc(manifest.notBefore) <= now && now < utc(manifest.expiresAt))
  ) {
    return tag('unverified', 'missing-or-stale-binding')
  }
  const matches = observations.filter(
    (x) =>
      x?.key === spec.key &&
      x.tree === tree &&
      x.task === manifest.task &&
      x.environment === manifest.environment &&
      x.proof === proofKey(spec, tree) &&
      x.artifact === expected.artifact &&
      x.fixture === expected.fixture &&
      x.runner === expected.runner &&
      utc(manifest.notBefore) <= utc(x.observedAt) &&
      utc(x.observedAt) <= now,
  )
  if (matches.length !== 1)
    return tag('unverified', matches.length ? 'ambiguous' : 'no-current-observation')
  const x = matches[0]
  if (x.skipped === true && id(x.reason)) return tag('skipped', 'runner-skipped')
  if (!id(x.receipt) || !sha(x.evidenceDigest)) return tag('unverified', 'missing-receipt')
  if (x.actual === false || x.negativeControl === false || x.exitCode > 0)
    return tag('failed', 'assertion-or-process')
  // One target per index slot. Missing bytes lose their binding fields, not
  // their target key. Never let a damaged duplicate certify its good sibling.
  if (observations.some((row) => row !== x && row?.key === spec.key))
    return tag('unverified', 'ambiguous')
  // A plain exit 0, attachment, satisfied lease, callback or unqualified pass is not sufficient.
  if (
    x.exitCode !== 0 ||
    x.executed !== true ||
    x.skipped !== false ||
    x.actual !== true ||
    x.negativeControl !== true
  )
    return tag('unverified', 'incomplete-assertions')
  return { ...tag('passed', 'bound-observation'), receipt: x.receipt }
}

export function project(plan, tree, manifest, observations = [], now = Date.now()) {
  if (!Array.isArray(observations)) throw Error('observations must be an array')
  const results = plan.required.map((spec) => ({
    key: spec.key,
    proof: tree ? proofKey(spec, tree) : null,
    ...projectOne(spec, tree, manifest, observations, now),
  }))
  const overall = results.some((x) => x.outcome === 'failed')
    ? 'failed'
    : results.length &&
        !plan.unknown.length &&
        !plan.removed.length &&
        results.every((x) => x.outcome === 'passed')
      ? 'passed'
      : 'unverified'
  return { overall, results }
}

// Detached evidence names are content digests, never paths supplied by a tested process.
// The caller must obtain this bundle from a trusted runner. Do not echo its contents.
export function readObservations(file) {
  const observations = JSON.parse(readFileSync(file, 'utf8'))
  if (!Array.isArray(observations)) throw Error('bad observation list')
  return observations.map((x) => {
    if (!sha(x?.evidenceDigest)) return x
    try {
      const bytes = readFileSync(join(dirname(file), `${x.evidenceDigest}.json`))
      if (createHash('sha256').update(bytes).digest('hex') === x.evidenceDigest) {
        const record = JSON.parse(bytes.toString('utf8'))
        if (record.key === x.key && record.receipt === x.receipt && x.key && x.receipt)
          return { ...record, evidenceDigest: x.evidenceDigest }
      }
    } catch {
      /* absent runner output is never a pass */
    }
    return { ...x, evidenceDigest: null }
  })
}
