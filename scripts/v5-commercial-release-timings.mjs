#!/usr/bin/env node
// Read-only, offline. No inference of downtime or of phases absent from the queue.
import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs'

const usage = `scripts/v5-release-queue.sh status --json | node scripts/v5-commercial-release-timings.mjs [--limit 10]
Alternatively: --file queue.json. All times are UTC ISO (Z); durations are seconds, NOT downtime.
--stages stages.json: optional trusted local export (not an attestation or deployment gate).
Each array entry: {seq,id,canonical_sha,kind:"ordinary"|"bridge"|"manual",prepare_started_at,
prepared_at,cutover_started_at,cutover_finished_at,verified_at}. Use only closed deployments.
Goal: 10+ ordinary samples with full classification; median pin to verification <= 900 s.`

class Invalid extends Error {}
function requireValid(ok, message) {
  if (!ok) throw new Invalid(message)
}

function instant(value) {
  requireValid(typeof value === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(value),
    'missing or invalid UTC timestamp')
  const ms = Date.parse(value)
  requireValid(Number.isFinite(ms) && new Date(ms).toISOString() === value.replace(/(:\d\d)Z$/, '$1.000Z'),
    'invalid calendar date')
  return ms
}

function elapsed(start, end) {
  requireValid(end >= start, 'reversed timestamps')
  return (end - start) / 1000
}

// Median averages the middle pair. P90 uses nearest rank, never an average of percentiles.
function distribution(values) {
  if (!values.length) return null
  const v = values.sort((a, b) => a - b)
  const n = v.length
  return {
    count: n,
    p50: (v[Math.floor((n - 1) / 2)] + v[Math.floor(n / 2)]) / 2,
    p90: v[Math.ceil(n * 0.9) - 1],
    max: v[n - 1],
  }
}

function metrics(samples) {
  if (!samples.length) return null
  return Object.fromEntries(Object.keys(samples[0]).map(key => [key, distribution(samples.map(s => s[key]))]))
}

function deployed(row) {
  return row.status === 'completed' && row.result === 'deployed'
}

function queueTimes(row) {
  const created = instant(row.created_at)
  const activated = instant(row.activated_at)
  const pinned = instant(row.pinned_at)
  const finished = instant(row.finished_at)
  return {
    queueWait: elapsed(created, activated),
    activeToPin: elapsed(activated, pinned),
    pinToFinish: elapsed(pinned, finished),
    enqueueToFinish: elapsed(created, finished),
  }
}

function stageTimes(row, stage) {
  requireValid(row && deployed(row) && row.id === stage.id && row.canonical_sha === stage.canonical_sha &&
    /^rq-\d{8}T\d{6}Z-[a-f0-9]{12}$/.test(stage.id) && /^[a-f0-9]{40}$/.test(stage.canonical_sha),
    'stage identity mismatch')
  requireValid(['ordinary', 'bridge', 'manual'].includes(stage.kind), 'unknown release kind')
  const start = instant(stage.prepare_started_at)
  const ready = instant(stage.prepared_at)
  const switching = instant(stage.cutover_started_at)
  const switched = instant(stage.cutover_finished_at)
  const verified = instant(stage.verified_at)
  const pin = instant(row.pinned_at)
  requireValid(pin <= switching && verified <= instant(row.finished_at), 'stages outside release window')
  return {
    preparation: elapsed(start, ready),
    readyToCutover: elapsed(ready, switching),
    cutover: elapsed(switching, switched),
    verification: elapsed(switched, verified),
    pinToVerification: elapsed(pin, verified),
    endToEnd: elapsed(Math.min(start, instant(row.created_at)), instant(row.finished_at)),
  }
}

function summarize(queue, stages, limit) {
  requireValid(Array.isArray(queue) && Array.isArray(stages), 'expected JSON arrays')
  const rows = new Map()
  for (const row of queue) {
    requireValid(Number.isSafeInteger(row?.seq) && row.seq > 0 && !rows.has(row.seq) &&
      typeof row.status === 'string', 'invalid or duplicate queue row')
    rows.set(row.seq, row)
  }
  const evidence = new Map()
  for (const stage of stages) {
    requireValid(stage && !evidence.has(stage.seq), 'missing or duplicate stage row')
    evidence.set(stage.seq, { kind: stage.kind, times: stageTimes(rows.get(stage.seq), stage) })
  }
  // Select by sequence, not input order (active rows precede completed rows in --json).
  // Never replace a malformed recent success with an older, faster one.
  const ordered = [...queue].sort((a, b) => b.seq - a.seq)
  const latest = ordered.filter(deployed).slice(0, limit)
  const from = latest.length === limit ? latest.at(-1).seq : 0
  const counts = { deployed: latest.length, notDeployed: 0, cancelled: 0, abandoned: 0, pending: 0, other: 0 }
  for (const row of ordered) {
    if (row.seq < from || deployed(row)) continue
    if (row.status === 'cancelled') counts.cancelled++
    else if (row.status === 'abandoned') counts.abandoned++
    else if (row.status === 'queued' || row.status === 'active') counts.pending++
    else if (row.result === 'not-deployed') counts.notDeployed++
    else counts.other++
  }
  const samples = latest.map(row => ({ seq: row.seq, times: queueTimes(row) }))
  const measured = latest.map(r => evidence.get(r.seq)).filter(Boolean)
  const ordinary = measured.filter(s => s.kind === 'ordinary').map(s => s.times)
  const median = distribution(ordinary.map(s => s.pinToVerification))?.p50 ?? null
  const complete = ordinary.length >= 10 && measured.length === latest.length
  return {
    unit: 'seconds', note: 'Queue and release elapsed times, not downtime. Unobserved phases are null.',
    window: { limit, newestSeq: ordered[0]?.seq ?? null, oldestSeq: from || ordered.at(-1)?.seq || null, counts },
    queue: metrics(samples.map(s => s.times)),
    longest: samples.sort((a, b) => b.times.enqueueToFinish - a.times.enqueueToFinish).slice(0, 3),
    measured: metrics(measured.map(s => s.times)),
    ordinary: metrics(ordinary),
    goal: { medianPinToVerificationSeconds: 900, ordinarySamples: ordinary.length,
      unclassified: latest.length - measured.length, met: complete ? median <= 900 : null },
  }
}

function localStages(path) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const file = fstatSync(fd)
    requireValid(file.isFile() && [0, process.getuid()].includes(file.uid) && !(file.mode & 0o022),
      'stage file must be a private regular file owned by this user or root')
    return JSON.parse(readFileSync(fd, 'utf8'))
  } finally {
    closeSync(fd)
  }
}

function main(args) {
  if (args.length === 1 && args[0] === '--help') return console.log(usage)
  const opts = new Map()
  for (let i = 0; i < args.length; i += 2) {
    const name = args[i]
    requireValid(['--file', '--stages', '--limit'].includes(name) && !opts.has(name) &&
      args[i + 1] && !args[i + 1].startsWith('--'), 'invalid arguments; see --help')
    opts.set(name, args[i + 1])
  }
  const limit = opts.get('--limit') ?? '10'
  requireValid(/^(?:[1-9]\d{0,2}|1000)$/.test(limit), 'limit must be 1..1000')
  const rows = JSON.parse(readFileSync(opts.get('--file') ?? 0, 'utf8'))
  const stages = opts.has('--stages') ? localStages(opts.get('--stages')) : []
  console.log(JSON.stringify(summarize(rows, stages, Number(limit)), null, 2))
}

try {
  main(process.argv.slice(2))
} catch (error) {
  // Never echo queue values, filenames or JSON parser excerpts.
  console.error(error instanceof Invalid ? error.message : 'unable to read release timing data')
  process.exitCode = 1
}
