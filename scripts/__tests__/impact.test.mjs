import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { project, proofKey, readObservations } from '../impact/evidence.mjs'
import { linkedTests, read } from '../impact/graph.mjs'
import { analyze, compare, validate } from '../impact/plan.mjs'
import { digest } from '../impact/plan.mjs'

const map = validate(read('arch/business-flows.json'))
const plan = (...files) => analyze(map, files)
const shared = 'packages/client-core/src/chat/deliveryConfirm.ts'
const core = 'scripts/agent-remote/core/mcp_socket.py'
const noOutput = 'packages/client-core/src/assistantVisibleContent.ts'
const artifact = 'scripts/agent-remote/conformance/sandbox-red-proof.json'
test('registered checks and artifact targets exist; no unresolved consumers or duplicate contracts', () => {
  for (const f of map.flows) {
    for (const file of f.tests) assert.ok(existsSync(file), file)
    assert.equal(new Set(f.targets).size, f.targets.length)
    for (const path of f.paths) if (!path.endsWith('*')) assert.ok(existsSync(path), path)
  }
  for (const a of map.artifacts) assert.ok(existsSync(a.output))
  assert.throws(() => validate({ ...map, flows: [...map.flows, map.flows[0]] }))
  assert.throws(() => validate({ ...map, flows: map.flows.slice(1) }))
})
test('business recall from user intent without requiring code vocabulary', () => {
  assert.deepEqual(
    analyze(map, [], { intent: '确认容器重建后继续' }).flows.map((x) => x.id),
    ['J02'],
  )
  assert.ok(analyze(map, [], { intent: '修复没有交付新作品' }).flows.some((x) => x.id === 'J06'))
})
test('historical regressions: original producer path brings back downstream checks', () => {
  for (const [file, id, expect] of [
    ['packages/commercial/src/db/sessions/pgAutoRecoveryPolicy.ts', 'J02', '准入'],
    ['deploy/v5/runtime-image-pin.json', 'J03', '初始化'],
    ['packages/commercial/agent-sandbox/platform-runtime/bin/oc-studio.py', 'J05', '默认'],
    [shared, 'J01', '迟到'],
  ]) {
    const flow = plan(file).flows.find((f) => f.id === id)
    assert.ok(flow?.expect.includes(expect) || flow?.journey.includes(expect), file)
  }
  assert.ok(plan(shared).required.some((x) => x.key === 'J01:harmony'))
  assert.ok(plan(shared).flows.some((x) => x.id === 'J14'))
  assert.ok(plan('packages/commercial/src/flow/protocol.ts').flows.some((x) => x.id === 'J06'))
})
test('past version, renamed source, unknown files and tests cannot silently erase obligations', () => {
  const before = structuredClone(map)
  before.flows[0].paths.push('removed.java')
  before.flows[0].targets.push('retired-device')
  assert.ok(analyze(map, [shared], { previous: before }).removed.includes('J01:retired-device'))
  const p = analyze(map, ['removed.java', 'docs/test.md', 'new.py'], { previous: before })
  assert.ok(p.flows.some((f) => f.id === 'J01'))
  assert.deepEqual(p.unknown, ['new.py', 'removed.java'])
  assert.deepEqual(plan('packages/web-react/src/lib/chat/durableTurnDispatch.test.ts').writes, [])
  assert.throws(() => plan('../outside'))
})
test('coordination: file > proof > write/read; unrelated and two readers do not add locks', () => {
  const a = plan(core)
  const b = plan('scripts/agent-remote/drivers/codex.py')
  assert.equal(compare(a, a).action, 'serialize-files')
  assert.deepEqual(compare(a, b).artifacts, [artifact])
  assert.equal(compare(a, b).action, 'serialize-proof')
  assert.equal(compare(plan(shared), plan(noOutput)).action, 'joint-replay')
  assert.equal(compare(a, plan(noOutput)).action, 'independent')
  assert.equal(
    compare(plan(map.flows[0].tests[0]), plan(map.flows[0].tests[1])).action,
    'independent',
  )
  assert.equal(compare(a, plan('unknown.swift')).action, 'unknown')
})
test('current tree alone is insufficient: bind runtime target, runner, fixture and independent observations', () => {
  const p = plan(noOutput)
  const tree = 'e'.repeat(40)
  const now = Date.now()
  const m = {
    tree,
    task: 'ticket1',
    environment: 'dogfood',
    notBefore: new Date(now - 5000).toISOString(),
    expiresAt: new Date(now + 5000).toISOString(),
    targets: {},
  }
  const obs = p.required.map((spec) => {
    const target = { artifact: 'a'.repeat(64), runner: 'terminal-v1', fixture: '2'.repeat(64) }
    m.targets[spec.key] = target
    return {
      key: spec.key,
      tree,
      task: m.task,
      environment: m.environment,
      proof: proofKey(spec, tree),
      ...target,
      receipt: 'result/1',
      evidenceDigest: 'b'.repeat(64),
      observedAt: new Date(now).toISOString(),
      exitCode: 0,
      executed: true,
      actual: true,
      negativeControl: true,
      skipped: false,
    }
  })
  assert.ok(obs.length >= 2)
  const status = (records, sha = tree, t = now) => project(p, sha, m, records, t).overall
  assert.equal(status(obs), 'passed')
  assert.equal(status(obs, null), 'unverified')
  assert.equal(status(obs, 'd'.repeat(40)), 'unverified')
  assert.equal(status(obs, tree, now + 8000), 'unverified')
  assert.equal(status(obs.slice(1)), 'unverified')
  assert.equal(status([...obs, obs[0]]), 'unverified')
  for (const field of [
    'fixture',
    'artifact',
    'task',
    'environment',
    'runner',
    'proof',
    'receipt',
    'evidenceDigest',
    'executed',
    'actual',
    'negativeControl',
    'skipped',
    'exitCode',
    'observedAt',
  ]) {
    assert.equal(status([{ ...obs[0], [field]: undefined }, ...obs.slice(1)]), 'unverified', field)
  }
  assert.equal(
    status(obs.map((r) => ({ ...r, skipped: true, reason: 'missing-device' }))),
    'unverified',
  )
  assert.equal(status([{ ...obs[0], actual: false }, ...obs.slice(1)]), 'failed')
  assert.equal(status([{ ...obs[0], negativeControl: false }, ...obs.slice(1)]), 'failed')
  assert.equal(project({ ...p, unknown: ['new.config'] }, tree, m, obs, now).overall, 'unverified')
  assert.equal(status([{ satisfied: true, injected: true, exitCode: 0 }]), 'unverified')
})
test('real CLI quick summary with stdin and no clean version must never certify an effect', () => {
  const report = JSON.parse(
    execFileSync(process.execPath, ['scripts/impact/report.mjs', '--stdin', '--json', '--brief'], {
      input: JSON.stringify([shared]),
      encoding: 'utf8',
    }),
  )
  assert.equal(report.acceptance.overall, 'unverified')
  assert.equal(report.tree, null)
  assert.ok(report.incidents.length > 0 && report.gates.length > 0)
  assert.equal(report.peersComplete, false)
})
test('gates are hints and keep only path ancestors, not all sibling tasks', () => {
  const x = linkedTests(
    ['foo/x.ts'],
    [],
    { byGate: { a: ['foo/x.ts'], b: ['foo/y.ts'] } },
    { incidents: [] },
  )
  assert.deepEqual(x.gates, ['a'])
})

test('observations use immutable evidence bytes instead of caller status flags', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'impact-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'observations.json')
  const record = { key: 'J02:web', receipt: 'task-1', actual: false }
  const id = digest(record)
  writeFileSync(file, JSON.stringify([{ ...record, actual: true, evidenceDigest: id }]))
  assert.equal(readObservations(file)[0].evidenceDigest, null)
  writeFileSync(join(dir, `${id}.json`), JSON.stringify(record))
  assert.equal(readObservations(file)[0].actual, false)
  writeFileSync(join(dir, `${id}.json`), JSON.stringify({ ...record, actual: true }))
  assert.equal(readObservations(file)[0].evidenceDigest, null)
})

test('holdout scoreboard keeps missing samples and missed critical paths visible', async () => {
  const { score } = await import('../impact/score.mjs')
  const item = {
    id: 1,
    files: ['packages/commercial/src/db/sessions/pgAutoRecoveryPolicy.ts'],
    required: ['J02'],
    critical: ['J02'],
  }
  assert.equal(score(map, [item]).observation, 'insufficient')
  assert.throws(() => score(map, [item, item]))
  const data = Array.from({ length: 30 }, (_, id) => ({
    ...item,
    id: id + 1,
    warmMs: 10,
    previousWaitMs: 500,
    waitMs: 505,
    falsePasses: 0,
  }))
  assert.equal(score(map, data).observation, 'review-eligible')
  data[0].files = ['src/never-mapped.swift']
  assert.equal(score(map, data).observation, 'below-target')
  assert.equal(score(map, data).summary.criticalMisses, 1)
  data[0].warmMs = undefined
  assert.equal(score(map, data).observation, 'insufficient')
})

test('actual CI-only browser responsibility is surfaced by path, not silently skipped', async () => {
  const { allocate } = await import('../impact/ci.mjs')
  const http = 'packages/commercial/src/http/releaseNotices.ts'
  const assignment = allocate([http, 'docs/example.md'], ['test:gateway'])
  assert.ok(assignment.paths[0].deferred.includes('browser'))
  assert.ok(!assignment.deferred.includes('gateway'))
  assert.deepEqual(assignment.paths[1].deferred, [])
  assert.ok(!allocate([http], ['test:browser']).deferred.includes('browser'))
})
