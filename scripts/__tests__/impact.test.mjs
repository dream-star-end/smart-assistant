import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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
test('first-delivery scoring selects the offline trial, not a production memory write', () => {
  for (const leaf of ['gain51.py', 'trial.py', 'delivery.py', 'gain51_cases.jsonl', 'test_gain51.py']) {
    const result = plan(`evals/memory/${leaf}`)
    assert.deepEqual(result.unknown, [], leaf)
    assert.deepEqual(result.required.map(x => x.key), ['J35:matched-trial'])
    assert.deepEqual(result.writes, [])
    assert.ok(result.flows[0].tests.includes('evals/memory/test_gain51.py'))
  }
  const unrelated = 'evals/memory/unregistered-runner.py'
  assert.deepEqual(plan(unrelated).unknown, [unrelated])
})

test('feedback scope selects the live correction chain without confusing it with trial scoring', () => {
  const gateway = 'packages/gateway/src/'
  for (const leaf of ['taskRecallFeedback', 'taskFeedbackLearning', 'taskFeedbackLedger']) {
    const source = plan(`${gateway}${leaf}.ts`)
    assert.deepEqual(source.unknown, [])
    assert.ok(source.required.some(x => x.key === 'J36:feedback-scope'))
    assert.ok(source.writes.includes('memory.feedback'))
    assert.ok(!source.flows.some(x => x.id === 'J35'))
    const check = plan(`${gateway}__tests__/${leaf}.test.ts`)
    assert.ok(check.required.some(x => x.key === 'J36:feedback-scope'))
    assert.deepEqual(check.writes, [])
  }
})

test('moved runtime leaves still select their business regressions, not every journey', () => {
  const cases = [
    ['packages/protocol/src/serviceTiers.ts', ['J03', 'J04', 'J07']],
    ['packages/gateway/src/contracts/routeHelloReplay.ts', ['J01', 'J02']],
    ['packages/gateway/src/contracts/cronDelegateLease.ts', ['J09', 'J10']],
    ['packages/gateway/src/contracts/remoteAdmission.ts', ['J04']],
    ['packages/commercial/src/db/revocationEpochStore.ts', ['J08']],
    ['packages/gateway/src/contracts/sessionChannels.ts', ['J14']],
    ['packages/web-react/src/lib/api/browserTransport.ts', ['J23']],
  ]
  for (const [file, ids] of cases) {
    const direct = map.flows.filter((x) => x.paths.includes(file)).map((x) => x.id)
    for (const id of ids) {
      assert.ok(direct.includes(id), file + ' -> ' + id)
      assert.ok(plan(file).flows.some((x) => x.id === id), id)
    }
    assert.ok(!direct.includes('J22'), file)
  }
})
test('memory controls and governance regressions select the owner without claiming a production write', () => {
  for (const [prefix, names, id, key] of [
    ['packages/gateway/src/__tests__/', ['memoryOriginAndControls', 'memoryPausedRoutes', 'memoryPromptPolicy', 'memoryRoutes', 'promptGovernance'], 'J11', 'memory.ledger'],
    ['scripts/__tests__/', ['ciSyncPerfGates', 'v5SelfhostGovernanceFastGates', 'checkArchitecture',
      'check-monotonic-baselines', 'check-incremental-hygiene'], 'J16', 'impact.index'],
    ['scripts/__tests__/', ['v5LeaseFailureScoping', 'v5LeasePrPreregister'], 'J13', 'release.delivery'],
  ]) {
    for (const name of names) {
      const file = prefix + name + '.test.ts'
      const p = plan(file)
      assert.deepEqual(p.flows.map((f) => f.id), [id], file)
      assert.deepEqual(p.reads, [key], file)
      assert.deepEqual(p.writes, [], file)
    }
    const unrelated = prefix + 'unregisteredSibling.test.ts'
    assert.deepEqual(plan(unrelated).unknown, [unrelated])
  }
})
test('precise reader ownership recalls its regression without inventing production writes', () => {
  const cases = [
    ['packages/commercial/src/admin/ledger.ts', 'J07', 'turn.final'],
    ['packages/commercial/src/http/admin/ledger.ts', 'J07', 'turn.final'],
    ['packages/web-react/src/admin/pages/ledger/ledgerView.ts', 'J07', 'turn.final'],
    ['packages/gateway/src/engine/codexTurnProgram.ts', 'J13', 'release.delivery'],
    ['packages/commercial/agent-sandbox/platform-runtime/prompts/codex-preamble.md', 'J08', 'action.receipt'],
    ['packages/gateway/src/cronJobRunner.ts', 'J03', 'model.catalog'],
    ['packages/web-react/src/components/embedDoc.ts', 'J14', 'ui.visibility'],
  ]
  for (const [file, id, key] of cases) {
    const p = plan(file)
    assert.ok(existsSync(file), file)
    assert.ok(p.flows.some((f) => f.id === id), file + ' -> ' + id)
    assert.ok(p.reads.includes(key), file)
    assert.ok(!p.writes.includes(key), file)
    assert.equal(project(p, null).overall, 'unverified')
  }
  const program = plan('packages/gateway/src/engine/codexTurnProgram.ts')
  assert.ok(program.flows.some((f) => f.id === 'J07'))
  assert.ok(program.writes.includes('turn.final'))
  const first = plan(cases[0][0])
  assert.equal(compare(first, plan(cases[1][0])).action, 'independent')
  assert.equal(compare(first, program).action, 'joint-replay')
  assert.ok(!plan('packages/commercial/src/admin/ledgerUnrelated.ts').flows.some((f) => f.id === 'J07'))
  const linked = analyze(map, ['new.ts'], { dependents: [cases[0][0]] })
  assert.ok(linked.flows.some((f) => f.id === 'J07'))
  assert.deepEqual(linked.writes, [])
})

test('read declarations must not hide writers, old obligations, or unregistered files', () => {
  const row = map.flows.find((f) => f.id === 'J07')
  const reader = 'packages/commercial/src/admin/ledger.ts'
  const replace = (changes) => ({
    ...map,
    flows: map.flows.map((f) => (f.id === row.id ? { ...f, ...changes } : f)),
  })
  for (const readerPaths of [null, 'x', ['a/'], ['a*'], ['../x'], [''], [reader, reader],
    [row.tests[0]], ['packages/commercial/src/billing/remoteNew.ts']]) {
    assert.throws(() => validate(replace({ readerPaths })), /invalid J07.readerPaths/)
  }
  const prior = validate(replace({ readerPaths: [], paths: [...row.paths, reader] }))
  assert.ok(analyze(map, [reader], { previous: prior }).writes.includes('turn.final'))
  const missing = validate(replace({ readerPaths: [] }))
  assert.deepEqual(analyze(missing, [reader], { previous: map }).unknown, [reader])
  for (const flow of map.flows) {
    for (const file of flow.readerPaths ?? []) assert.ok(existsSync(file), file)
  }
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

test('test fixtures choose a real suite without becoming an executable check or a proof', async () => {
  const { loadIndex, route, makeIndex } = await import('../impact/domains.mjs')
  const index = loadIndex()
  for (const owner of index.contracts.values()) {
    for (const fixture of owner.fixtures ?? []) {
      assert.ok(existsSync(fixture), fixture)
      const selected = route(index, plan(fixture))
      assert.ok(selected.routes.some((x) => x.id === owner.id), fixture)
      assert.ok(!selected.routes.flatMap((x) => x.tests).includes(fixture))
      assert.equal(project(plan(fixture), null).overall, 'unverified')
    }
  }
  const fixture = 'packages/web-react/browser-tests/studio-step-follow-harness.tsx'
  const unknown = 'packages/web-react/browser-tests/brand-new-harness.tsx'
  const selected = route(index, plan(fixture, unknown))
  assert.deepEqual(selected.unmatched, [unknown])
  assert.ok(selected.routes.some((x) => x.id === 'client-web-media-studio'))
  const catalog = read('arch/business-domains.json')
  for (const invalid of ['packages/web-react/src/App.tsx', fixture, [fixture, fixture], [fixture.replace('studio-', '../studio-')]]) {
    catalog.domains[0].fixtures = Array.isArray(invalid) ? invalid : invalid === fixture ? invalid : [invalid]
    assert.throws(() => makeIndex(read('arch/modules.json'), catalog), /invalid domain fixtures/)
  }
})

test('module routing is total over the registered map without turning advice into a pass', async () => {
  const { loadIndex, route, makeIndex, coverage } = await import('../impact/domains.mjs')
  const index = loadIndex()
  assert.deepEqual(index.unowned, [])
  assert.deepEqual(index.retired, [])
  for (const f of index.contracts.values()) for (const p of f.tests) assert.ok(existsSync(p), p)
  const sample = 'packages/web-react/src/App.tsx'
  const unknown = 'packages/new-language/src/unseen.rs'
  const p = plan(sample, unknown)
  const r = route(index, p)
  assert.deepEqual(r.unmatched, [unknown])
  assert.equal(r.hints[0].module, 'web-app')
  assert.ok(p.unknown.includes(sample))
  assert.equal(project(p, null).overall, 'unverified')
  assert.equal(
    index.locate('packages/commercial/node-agent/internal/files/files.go').module,
    'go.node-agent',
  )
  assert.equal(index.locate('scripts/agent-remote/drivers/my-driver.py').module, 'python.drivers')
  assert.equal(index.locate('packages/web-react/src/NewLanguage.rs'), null)
  assert.equal(index.locate('apps/desktop/src/vendor/legacy.mjs'), null)
  const def = read('arch/modules.json')
  const cat = read('arch/business-domains.json')
  const missing = structuredClone(def)
  missing.modules.unclaimed = { match: ['packages/unclaimed/src/**'] }
  assert.deepEqual(makeIndex(missing, cat).unowned, ['unclaimed'])
  const dup = structuredClone(cat)
  dup.domains[1].modules.push(dup.domains[0].modules[0])
  assert.throws(() => makeIndex(def, dup), /duplicate module owner/)
  const ambiguous = structuredClone(def)
  ambiguous.modules['web-state'].match.push(sample)
  ambiguous.modules['web-app'].match.push(sample)
  assert.equal(makeIndex(ambiguous, cat).locate(sample), null)
  const old = structuredClone(cat)
  old.domains.find((d) => d.modules.includes('web-app')).targets.push('retired-device')
  assert.ok(
    route(index, p, { previous: makeIndex(def, old) }).retired.some((x) =>
      x.endsWith(':retired-device'),
    ),
  )
  const c = coverage(
    index,
    map,
    [
      { file: sample, moduleId: 'wrong-owner' },
      { file: unknown },
      { file: 'skip', level: 'excluded', reason: 'vendor' },
    ],
    analyze,
  )
  assert.deepEqual(c.missing, [unknown])
  assert.deepEqual(c.drift, [sample])
  assert.equal(c.excluded, 1)
})
test('specific duties take precedence over generic runtime suggestions, including the shared parser', async () => {
  const { loadIndex, route } = await import('../impact/domains.mjs')
  const p = plan('packages/gateway/src/contracts/originWebchatSession.ts')
  assert.ok(p.flows.some((f) => f.id === 'J10'))
  assert.ok(p.flows.some((f) => f.id === 'J17'))
  assert.equal(route(loadIndex(), p).routes.length, 0)
})
test('brief and per-path classification agree without starting any extra test suites', async () => {
  const { allocate } = await import('../impact/ci.mjs')
  const { brief } = await import('../impact/brief.mjs')
  for (const files of [
    ['docs/hints.md'],
    [shared, 'docs/hints.md'],
    ['packages/commercial/node-agent/main.go', 'packages/cli/src/index.ts'],
    ['packages/commercial/src/http/widget.ts', 'packages/web-react/src/App.tsx'],
    ['apps/new/src/odd path\ncontinued.kt', 'docs/a.md'],
  ]) {
    const a = allocate(files, ['test:gateway'])
    const b = allocate(files, ['test:gateway'], { aggregate: true })
    assert.deepEqual(b.areas, a.areas)
    assert.deepEqual(b.deferred, a.deferred)
  }
  const text = brief('.', ['packages/web-react/src/App.tsx', 'unmapped.xyz'], [])
  assert.match(text, /1 项领域提示/)
  assert.match(text, /1 条未知/)
  assert.match(text, /业务未验/)
})

test('debt deltas retain the table and count, reject dirty versions and expose checker changes', async () => {
  const { delta } = await import('../impact/debt.mjs')
  const keys = [
    'arch/violations-baseline.json',
    'arch/subdomain-violations-baseline.json',
    'arch/modules.json',
    'scripts/check-architecture.ts',
    'scripts/lib/archMapUpgrades.ts',
    'scripts/lib/archGlob.mjs',
  ]
  const prior = {
    schema: 1,
    mode: 'inventory-only',
    tree: 'b'.repeat(40),
    definitions: Object.fromEntries(keys.map((k) => [k, 'rev1'])),
    files: 3,
    routing: { missing: [], drift: [] },
    pending: [
      { key: 'R|a|x', source: keys[0], baseline: 0, now: 1 },
      { key: 'R|a|x', source: keys[1], baseline: 0, now: 2 },
    ],
  }
  const now = structuredClone(prior)
  now.tree = 'c'.repeat(40)
  now.pending.shift()
  now.pending[0].now++
  const result = delta(prior, now)
  assert.equal(result.changes.absent.length, 1)
  assert.equal(result.changes.increased.length, 1)
  assert.equal(result.queue[0].excess, 3)
  now.files--
  now.definitions[keys[2]] = 'rev2'
  assert.deepEqual(delta(prior, now).checkChanges, [keys[2], 'smaller-scope'])
  assert.throws(() => delta(prior, { ...now, tree: null }))
  assert.throws(() => delta(prior, { ...now, pending: [...now.pending, ...now.pending] }))
})

test('handoff, approval and archive owners require real endpoint checks without broad sibling matches', () => {
  for (const [file, id, key, check] of [
    ['packages/commercial/src/agent-sandbox/v3retireCleanup.ts', 'J13', 'release.delivery', 'v3StaleRuntimeRoll.test.ts'],
    ['packages/commercial/src/remoteRelay/server.ts', 'J13', 'release.delivery', 'remoteRelayRpc.test.ts'],
    ['apps/desktop/src/host/approvalBridge.mjs', 'J08', 'action.receipt', 'approval-bridge.test.mjs'],
    ['packages/commercial/src/agent-sandbox/coldVolumeFiles.ts', 'J12', 'asset.version', 'coldVolumeFilesRehydrate.test.ts'],
    ['packages/commercial/scripts/lib/generatedTierFile.ts', 'J12', 'asset.version', 'generatedTierFile.test.ts'],
    ['packages/gateway/src/mediaLearning.ts', 'J11', 'memory.ledger', 'taskMediaDelivery.test.ts'],
  ]) {
    const p = plan(file)
    const flow = p.flows.find((f) => f.id === id)
    const fixture = flow?.tests.find((t) => t.endsWith('/' + check))
    assert.ok(fixture, file + ' -> ' + check)
    assert.ok(p.writes.includes(key), file)
    assert.ok(plan(fixture).reads.includes(key))
    assert.ok(!plan(fixture).writes.includes(key))
    assert.ok(!plan(file + '.unrelated').flows.some((f) => f.id === id))
    assert.equal(project(p, null).overall, 'unverified')
  }
})

test('consumer changes recall the correct handoff and verification without claiming another writer', () => {
  for (const [file, id, key] of [
    ['packages/web-react/src/components/chat/messageRenderer/answerHandoff.ts', 'J01', 'chat.projection'],
    ['packages/web-react/src/components/studio/StudioCreative.tsx', 'J05', 'studio.constraints'],
    ['packages/gateway/src/assistant/projectMediaReference.ts', 'J12', 'asset.version'],
    ['scripts/host/oc-host-cmd-gate.sh', 'J16', 'impact.index'],
    ['packages/web-react/src/components/CommandPalette.tsx', 'J24', 'browser.lazy-entry'],
  ]) {
    const p = plan(file)
    assert.ok(p.flows.some((f) => f.id === id), file)
    assert.ok(p.reads.includes(key), file)
    assert.ok(!p.writes.includes(key), file)
  }
  const recall = plan('packages/commercial/agent-sandbox/platform-runtime/bin/oc-archive.py')
  assert.ok(recall.writes.includes('tool.execution'))
  const scan = plan('packages/commercial/scripts/lib/generatedColdCandidates.ts')
  const move = plan('packages/commercial/scripts/lib/generatedTierFile.ts')
  assert.equal(compare(scan, move).action, 'joint-replay')
  assert.deepEqual(scan.writes, [])
  assert.ok(plan('packages/web-react/src/components/MarkdownImpl.tsx').writes.includes('ui.visibility'))
})

test('dispatch, consent and memory regressions route by exact test with no write side effects', () => {
  const targeted = {
    J11: [
      ...['autoDreamBacklog', 'autoDreamManagedQueue', 'projectSkillMaintenance', 'skillScopeRecall',
        'skillWriteIntent', 'taskMemory', 'taskMemoryRuntime', 'taskProjectRecall', 'taskRecallFeedback']
        .map((name) => `gateway/src/__tests__/${name}`),
      ...['coreMemory53', 'projectLease53', 'skillLearn'].map((name) => `mcp-memory/src/__tests__/${name}`),
      ...['managedProjectMethod', 'memoryClauseHints', 'memoryTurnPolicy'].map((name) => `storage/src/__tests__/${name}`),
    ],
    J17: ['commercial/src/__tests__/internalAssistantSessions'],
    J01: ['gateway/src/__tests__/sessionStartRejectFrames'],
    J08: ['gateway/src/__tests__/skillWriteIntent'],
  }
  for (const [id, leaves] of Object.entries(targeted))
    for (const leaf of leaves) {
      const result = plan(`packages/${leaf}.test.ts`)
      assert.ok(result.flows.some((x) => x.id === id), leaf)
      assert.deepEqual(result.writes, [], leaf)
    }
  const unrelated = 'packages/gateway/src/__tests__/taskMemoryUnreviewed.test.ts'
  assert.deepEqual(plan(unrelated).unknown, [unrelated])
})

test('generated frames and flag inventory select their real checks, not a runtime write', () => {
  const snapshot = 'packages/protocol/ws-frames-snapshot.json'
  const schema = 'packages/protocol/src/framesSchema.ts'
  assert.equal(compare(plan(schema), plan(snapshot)).action, 'serialize-proof')
  for (const [file, id, suite] of [
    [snapshot, 'J21', 'check-ws-frames-compat'],
    ['deploy/v5/feature-flags-registry.json', 'J16', 'check-feature-flags-ttl'],
  ]) {
    const p = plan(file)
    assert.deepEqual(p.writes, [])
    assert.ok(p.flows.find(f => f.id === id)?.tests.includes(`scripts/__tests__/${suite}.test.ts`))
    assert.deepEqual(plan(`${file}.unreviewed`).unknown, [`${file}.unreviewed`])
  }
})

test('offline eval inputs have a domain, not a successful or executable production obligation', async () => {
  const { loadIndex, route, makeIndex } = await import('../impact/domains.mjs')
  const index = loadIndex()
  const base = 'evals/context-skills/'
  const files = ['README.md', 'gain53.md', 'gain53.py', 'gain53_cases.py', 'gain53_gateway.mjs', 'test_gain53.py']
    .map(f => base + f)
  for (const file of files) {
    const p = plan(file)
    const r = route(index, p)
    assert.deepEqual(r.unmatched, [], file)
    assert.ok(r.routes.some(d => d.tests.includes(`${base}test_gain53.py`)), file)
    assert.deepEqual(p.unknown, [file])
    assert.deepEqual(p.writes, [])
    assert.equal(project(p, null).overall, 'unverified')
  }
  const other = `${base}future-guide.md`
  assert.deepEqual(route(index, plan(other)).unmatched, [other])
  for (const invalid of ['../escape.md', `${base}gain53.py`, 'docs/*.md']) {
    const cat = read('arch/business-domains.json')
    cat.domains[0].references = [invalid]
    assert.throws(() => makeIndex(read('arch/modules.json'), cat), /invalid domain references/)
  }
})

test('consumer and import obligations survive simultaneous path and contract changes on the base side', () => {
  const old = structuredClone(map)
  const card = old.flows.find(f => f.id === 'J14')
  card.targets.push('legacy-panel')
  card.paths.push('legacy-widget.ts')
  const next = structuredClone(map)
  next.flows.find(f => f.id === 'J14').reads = []
  for (const args of [[shared, []], ['something.ts', ['legacy-widget.ts']]]) {
    const p = analyze(next, [args[0]], { previous: old, dependents: args[1] })
    assert.ok(p.flows.some(f => f.id === 'J14'))
    assert.ok(p.removed.includes('J14:legacy-panel'))
  }
  const gone = { ...next, flows: next.flows.filter(f => f.id !== 'J14') }
  assert.ok(analyze(gone, [shared], { previous: old }).removed.includes('J14'))
  assert.ok(analyze(gone, ['something.ts'], { previous: old, dependents: ['legacy-widget.ts'] }).removed.includes('J14'))
})

test('studio provider refresh reads constraints; only real imports bring delivery back', () => {
  const hook = 'packages/web-react/src/hooks/useStudioProviders.ts'
  const check = 'packages/web-react/src/hooks/useStudioProviders.test.tsx'
  for (const file of [hook, check]) {
    const p = plan(file)
    assert.deepEqual(p.unknown, [], file)
    assert.deepEqual(p.flows.map(f => [f.id, f.basis]), [['J05', 'direct']])
    assert.ok(p.flows[0].tests.includes(check))
    assert.deepEqual(p.reads, ['studio.constraints'])
    assert.deepEqual(p.writes, [])
  }
  const linked = analyze(map, [hook], { dependents: ['packages/web-react/src/components/studio/StudioApp.tsx'] })
  assert.ok(linked.flows.some(f => f.id === 'J06' && f.basis === 'import'))
  assert.deepEqual(linked.writes, [])
  assert.deepEqual(plan(hook.replace('.ts', 'Extra.ts')).flows, [])
})

test('direct Flow consumes the shared duration rule without publishing Studio drafts or delivery', () => {
  const checks = [
    'packages/commercial/src/__tests__/ocCliSurfaceCoverage.test.ts',
    'packages/commercial/src/flow/__tests__/flowHub.test.ts',
  ]
  for (const file of [
    'packages/commercial/agent-sandbox/platform-runtime/bin/oc-flow.py',
    'packages/commercial/agent-sandbox/ccb-baseline/skills/flow-media/SKILL.md',
    ...checks,
  ]) {
    const p = plan(file)
    assert.deepEqual(p.flows.map(f => f.id), ['J05'], file)
    assert.deepEqual(p.reads, ['studio.constraints'])
    assert.deepEqual(p.writes, [])
    for (const check of checks) assert.ok(p.flows[0].tests.includes(check))
  }
  // The slot/queue owner is not the publisher of the duration rule.
  assert.ok(!plan('packages/commercial/src/flow/hub.ts').flows.some(f => f.id === 'J05'))
})

test('commercial shard entry and regression select governance even without the workflow', () => {
  const gate = '.github/scripts/commercial-unit-gate.sh'
  const check = 'scripts/__tests__/commercialUnitShardGate.test.ts'
  for (const file of [gate, check]) {
    const p = plan(file)
    assert.deepEqual(p.unknown, [], file)
    assert.deepEqual(p.flows.map(f => f.id), ['J16'])
    assert.ok(p.flows[0].tests.includes(check))
    assert.deepEqual(p.writes, file === gate ? ['impact.index'] : [])
  }
  assert.deepEqual(plan(gate + '.bak').flows, [])
})

test('desktop gateway stub selects the process test but is neither a check nor a writer', () => {
  const stub = 'apps/desktop/test/fixtures/stub-gateway.mjs'
  const check = 'apps/desktop/test/host-gateway-process.test.mjs'
  for (const file of [stub, check]) {
    const p = plan(file)
    assert.deepEqual(p.unknown, [], file)
    assert.deepEqual(p.flows.map(f => f.id), ['J27'])
    assert.ok(p.flows[0].tests.includes(check))
    assert.ok(!p.flows[0].tests.includes(stub))
    assert.deepEqual(p.reads, ['desktop.loopback'])
    assert.deepEqual(p.writes, [])
  }
  assert.deepEqual(plan(stub.replace('stub-', 'other-')).flows, [])
})

test('merged worktree GC has an isolated retention contract, never a desktop or release write', () => {
  const checks = ['scripts/__tests__/v5WorktreeGc.test.ts', 'scripts/__tests__/test_merged_worktree_gc.py']
  for (const file of ['scripts/gc-merged-worktrees.sh', 'scripts/lib/merged_worktree_gc.py', ...checks]) {
    const p = plan(file)
    assert.deepEqual(p.unknown, [], file)
    assert.deepEqual(p.required.map(x => x.key), ['J37:isolated-worktrees'])
    assert.deepEqual(p.flows[0].tests, checks)
    assert.deepEqual(p.writes, checks.includes(file) ? [] : ['worktree.retention'])
    assert.equal(project(p, null).overall, 'unverified')
  }
  for (const file of ['scripts/lib/merged_worktree_gc_old.py', 'scripts/gc-merged-worktrees.sh.bak']) {
    assert.deepEqual(plan(file).unknown, [file])
  }
})

test('a catalog client retains its launch checks but cannot fan out as the catalog publisher', () => {
  for (const file of [
    'packages/web-react/src/hooks/useComposerSend.ts',
    'packages/gateway/src/sessionSubmit.ts',
    'packages/gateway/src/promptSlots.ts',
    'packages/gateway/src/subprocessRunner.ts',
  ]) {
    const p = plan(file)
    assert.ok(p.flows.some(f => f.id === 'J03'))
    assert.ok(p.reads.includes('model.catalog'), file)
    assert.ok(!p.writes.includes('model.catalog'), file)
    assert.ok(!p.flows.some(f => f.id === 'J04'), file)
  }
  const writer = plan('packages/commercial/src/configRegistry/catalogPublication.ts')
  assert.ok(writer.writes.includes('model.catalog'))
  assert.ok(writer.flows.some(f => f.id === 'J04'))
  assert.equal(compare(writer, plan('packages/gateway/src/sessionSubmit.ts')).action, 'joint-replay')
})

test('separate user-visible obligations at cluster, remote tool, retry and context boundaries', () => {
  for (const [file, ids] of [
    ['packages/gateway/src/assistant/callbackInbox.ts', ['J10','J17']],
    ['packages/gateway/src/assistant/clusterHttp.ts', ['J08','J17']],
    ['packages/protocol/src/assistantCluster.ts', ['J21']],
    ['packages/web-react/src/components/cluster/AssistantClusterWorkspace.tsx', ['J24','J17']],
    ['packages/web-react/src/components/cluster/clusterCoverage.ts', ['J17']],
    ['packages/commercial/src/middleware/codexRelayTiming.ts', ['J07']],
    ['packages/protocol/src/modelHistory.ts', ['J11','J03']],
    ['packages/gateway/src/remotePool/containerLane.ts', ['J04','J19']],
    ['packages/gateway/src/remotePool/remoteTurnExecutor.ts', ['J04','J19']],
    ['packages/gateway/src/session/turnRetryLoop.ts', ['J07','J02']],
    ['scripts/check-pool-behavior.ts', ['J16']],
  ]) {
    const p = plan(file)
    for (const id of ids) assert.ok(p.flows.some(f => f.id === id), `${file} -> ${id}`)
  }
  assert.deepEqual(plan('packages/commercial/src/middleware/codexRelayTiming.ts').writes, [])
  assert.ok(!plan('packages/web-react/src/components/cluster/clusterCoverage.ts').writes.includes('assistant.schedule'))
  assert.deepEqual(plan('packages/web-react/src/components/cluster/unknown.ts').flows, [])
})

test('independent review separates extra suggestions from errors and unresolved data cannot certify precision', async () => {
  const { score } = await import('../impact/score.mjs')
  const files = [shared]
  const row = { id: 1, files, required: ['J01'], critical: ['J01'] }
  const raw = score(map, [row])
  assert.equal(raw.summary.unreviewed, 1)
  assert.equal(raw.summary.noise, null)
  assert.equal(score(map, [{ ...row, extraReview: { J14: 'relevant' } }]).summary.noise, 0)
  assert.equal(score(map, [{ ...row, extraReview: { J14: 'irrelevant' } }]).summary.noise, 0.5)
  assert.throws(() => score(map, [row, {...row, id: '1'}]))
  for (const extraReview of [{ J01: 'relevant' }, { J11: 'irrelevant' }, { J14: 'passed' }])
    assert.throws(() => score(map, [{ ...row, extraReview }]))
  const sample = Array.from({ length: 30 }, (_, i) => ({
    ...row, id: i + 1, warmMs: 5, previousWaitMs: 1000, waitMs: 1000, falsePasses: 0,
    extraReview: { J14: 'relevant' },
  }))
  assert.equal(score(map, sample).observation, 'review-eligible')
  sample[0].extraReview = undefined
  assert.equal(score(map, sample).observation, 'insufficient')
  sample[0].extraReview = { J14: 'relevant' }
  sample[0].files = [shared, 'new/unknown.feature']
  assert.equal(score(map, sample).observation, 'insufficient')
})

test('one-hop hints include both sides of moves, multiline literals and package roots', async (t) => {
  const { mkdirSync } = await import('node:fs')
  const dir = mkdtempSync(join(tmpdir(), 'impact-imports-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const options = { cwd: dir, encoding: 'utf8', env: { PATH: process.env.PATH, HOME: dir } }
  const git = (...args) => execFileSync('git', args, options).trim()
  git('init', '-q')
  const pkg = 'packages/sample/src/'
  const app = 'apps/view/src/'
  const files = [`${pkg}index.ts`, `${pkg}old.ts`, `${pkg}next.mts`]
  mkdirSync(join(dir, pkg), { recursive: true })
  mkdirSync(join(dir, app), { recursive: true })
  const put = (file, content) => writeFileSync(join(dir, file), content)
  put(`${pkg}index.ts`, 'export const shared = 1')
  put(`${pkg}old.ts`, 'export const old = 1')
  put(`${app}root.tsx`, "import { shared } from '@openclaude/sample'")
  put(`${pkg}prior.cts`, "export { old } from './old.js'")
  git('update-index', '--add', '--', ...files.slice(0, 2), `${app}root.tsx`, `${pkg}prior.cts`)
  const base = git('write-tree')
  rmSync(join(dir, `${pkg}old.ts`))
  put(`${pkg}prior.cts`, '// no longer imported')
  put(`${pkg}next.mts`, 'export const next = 1')
  put(`${pkg}local.js`, "const n = require(\n  './next.mjs'\n)")
  put(`${pkg}directory.mts`, "export * from './'")
  put(`${app}load.mjs`, "const changed = import(\n  '@openclaude/sample/next'\n)")
  put(`${app}alias.ts`, "export { shared } from\n  '@openclaude/sample'")
  put(`${app}profile.mjs`, "/** @returns {import('@openclaude/sample').Mode} */")
  put(`${pkg}noise.ts`, "// import './next.mjs'\nimport './nextSibling.js'\nimport '@openclaude/samples'")
  git('update-index', '--add', '--remove', '--', `${pkg}old.ts`, `${pkg}next.mts`,
    `${pkg}local.js`, `${pkg}directory.mts`, `${pkg}noise.ts`, `${app}load.mjs`, `${app}alias.ts`, `${app}profile.mjs`)
  const url = new URL('../impact/graph.mjs', import.meta.url).href
  const check = (ref) => JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e',
    `import { consumers } from ${JSON.stringify(url)}
     console.log(JSON.stringify(consumers(${JSON.stringify(files)}, ${JSON.stringify(ref)})))`,
  ], options))
  const expected = [`${app}alias.ts`, `${app}load.mjs`, `${app}profile.mjs`, `${app}root.tsx`,
    `${pkg}directory.mts`, `${pkg}local.js`]
  assert.deepEqual(check(base), {
    coverage: 'direct-literal-hints',
    paths: [...expected, `${pkg}prior.cts`].sort(),
  })
  assert.deepEqual(check(null).paths, expected.sort())
  assert.equal(check('bad-ref').coverage, 'index-unavailable')
})

test('real boundary changes reach consumers even when no other files change in the PR', () => {
  for (const [file, ids] of [
    ['packages/commercial/flow-bridge/studio_browser.js', ['J06']],
    ['packages/commercial/src/chatApps/channelTurn.ts', ['J10']],
    ['packages/commercial/src/ws/bridge/pairedAnswer.ts', ['J14']],
    ['packages/commercial/agent-sandbox/ccb-baseline/skills/site-design-craft/SKILL.md', ['J15']],
    ['packages/gateway/src/liveBrowserTabList.ts', ['J28']],
    ['packages/gateway/src/liveBrowserRunCodeResult.ts', ['J28']],
    ['packages/gateway/src/delegateInflightSummary.ts', ['J01', 'J21']],
    ['packages/storage/src/skillStore/frontmatterCodec.ts', ['J11', 'J21']],
    ['scripts/v5-build-pool.py', ['J16']],
    ['packages/web-react/src/components/chat/useBrowserTransport.ts', ['J20', 'J28']],
    ['packages/commercial/agent-sandbox/ccb-baseline/skills/site-publishing/SKILL.md', ['J15']],
    ['packages/web-react/src/components/settings/ChatNotificationSettings.tsx', ['J10']],
    ['packages/commercial/src/db/sessions/pgDispatchAdmissionStore.ts', ['J13', 'J17']],
    ['packages/commercial/agent-sandbox/ccb-baseline/skills/scheduled-tasks/SKILL.md', ['J10', 'J17']],
    ['packages/commercial/src/http/internalCodexRelay.ts', ['J19', 'J21']],
    ['packages/mcp-memory/src/skillReadTools.ts', ['J11', 'J19', 'J21']],
    ['packages/commercial/src/billing/finalizeJournalReconciler.ts', ['J07', 'J13']],
  ]) {
    for (const id of ids)
      assert.ok(plan(file).flows.some(f => f.id === id), `${file} -> ${id}`)
  }
  const transport = plan('packages/web-react/src/components/chat/useBrowserTransport.ts')
  assert.ok(transport.reads.includes('auth.projection'))
  assert.ok(!transport.writes.includes('auth.projection'))
  assert.ok(!transport.flows.some(f => f.id === 'J29'))
  assert.deepEqual(plan('packages/commercial/agent-sandbox/ccb-baseline/skills/site-publishing/SKILL.md').writes, [])
  assert.deepEqual(plan('packages/gateway/src/liveBrowserUnreviewed.ts').unknown, ['packages/gateway/src/liveBrowserUnreviewed.ts'])
})

test('schema rollback, cold provider and plugin monitor each surface a concrete negative control', () => {
  const db = 'packages/commercial/src/db/'
  for (const dir of ['migrations', 'rollbacks']) {
    const p = plan(`${db + dir}/20261229095038_restore_ccb_provider_check.sql`)
    assert.ok(p.flows.some(f => f.id === 'J03'))
    assert.ok(p.flows.some(f => f.id === 'J13'))
  }
  for (const [file, target, check] of [
    ['packages/commercial/src/account-pool/apiKeyAuthProbe.ts', 'isolated-provider', 'apiKeyAuthProbe.test.ts'],
    ['scripts/v5-monitor.sh', 'monitor-contract', 'opsMonitorConditionContract.test.ts'],
  ]) {
    const p = plan(file)
    const obligation = p.required.find(x => x.key.endsWith(`:${target}`))
    assert.ok(obligation?.negative, file)
    const suite = p.flows.flatMap(f => f.tests).find(f => f.endsWith(`/${check}`))
    assert.ok(suite)
    assert.deepEqual(plan(suite).writes, [])
    assert.equal(project(p, null).overall, 'unverified')
  }
})

test('removing an evaluation reference or fixture does not erase the former domain', async () => {
  const { makeIndex, route } = await import('../impact/domains.mjs')
  const cat = read('arch/business-domains.json')
  const mods = read('arch/modules.json')
  const previous = makeIndex(mods, cat)
  const file = 'evals/context-skills/gain53.md'
  const owner = cat.domains.find(d => d.references?.includes(file))
  assert.ok(owner)
  owner.references = owner.references.filter(f => f !== file)
  const r = route(makeIndex(mods, cat), plan(file), { previous })
  assert.ok(r.retired.includes(owner.id))
  assert.deepEqual(r.unmatched, [file])
})

test('fast selection puts direct results ahead of speculative fan-out and keeps precise test names', async () => {
  const { brief } = await import('../impact/brief.mjs')
  const check = 'packages/gateway/src/__tests__/skillWriteIntent.test.ts'
  const report = brief('.', ['packages/commercial/src/configRegistry/catalogPublication.ts',
    'packages/commercial/src/auth/login.ts', check, 'packages/gateway/src/assistant/callbackInbox.ts'], [])
  assert.match(report, /skillWriteIntent\.test\.ts/)
  assert.match(report, /另有.*完整/)
  const current = plan('packages/commercial/src/configRegistry/catalogPublication.ts', check)
  assert.equal(current.flows.find(f => f.id === 'J04').basis, 'consumer')
  assert.equal(current.flows.find(f => f.id === 'J11').basis, 'direct')
})

test('a long PR cannot truncate a missing contract, conflicting writer or final flow out of the summary', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'impact-summary-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'plan.json')
  const p = plan('packages/commercial/src/configRegistry/catalogPublication.ts')
  const flow = p.flows[0]
  writeFileSync(file, JSON.stringify({
    ...p, flows: [{ ...flow, tests: Array(2000).fill('very-long-test-list.test.ts') }, { ...flow, id: 'J99' }],
    assignment: { available: false }, acceptance: { overall: 'unverified' }, imports: { coverage: 'deferred' },
    domains: { routes: [], unmatched: ['unknown.ts'], retired: [], unowned: [], stale: [] },
    removed: ['J20:phone'], peers: [{name:'pending-other', action:'joint-replay', files:[], artifacts:[], writers:['auth.projection'], consumers:[]}],
  }))
  const out = execFileSync(process.execPath, ['scripts/impact/summary.mjs', file], { encoding: 'utf8' })
  for (const hint of ['J20:phone', 'J99', 'unknown.ts', 'pending-other', 'impact.json']) assert.ok(out.includes(hint), hint)
})

test('release decisions, recovery actions and cross-client readers keep their specific downstream checks', () => {
  for (const [file, ids] of [
    ['packages/gateway/src/assistant/callbackInbox.ts', ['J09', 'J10', 'J17']],
    ['scripts/v5-lease-worker.sh', ['J10', 'J13', 'J16']],
    ['scripts/lib/v5_lease_verify_scope.py', ['J13', 'J16']],
    ['packages/commercial/src/media-studio/workflow/nodeRequests.ts', ['J05', 'J06']],
    ['packages/gateway/src/engine/codexTurnSettlement.ts', ['J07']],
    ['packages/gateway/src/session/compactionPolicy.ts', ['J11']],
    ['scripts/check-context-static.ts', ['J16']],
    ['packages/web-react/src/lib/firstScreenBudget.ts', ['J16']],
    ['packages/web-react/src/lib/effortOptions.ts', ['J03']],
    ['packages/web-react/src/components/ModelSelector.tsx', ['J03']],
    ['packages/web-react/src/components/studio/StudioWorkflowShell.tsx', ['J06', 'J08']],
    ['packages/commercial/src/http/proxy/canonicalIr/types.ts', ['J21']],
  ]) {
    for (const id of ids)
      assert.ok(plan(file).flows.some(f => f.id === id), `${file} -> ${id}`)
  }
  for (const [file, id] of [
    ['chat/TurnErrorNotice.tsx', 'J02'],
    ['chat/RoundtableFeed.tsx', 'J18'],
    ['ToolCard.tsx', 'J19'],
    ['tutorials/PublishFromSessionDialog.tsx', 'J26'],
    ['../hooks/useSignedMedia.tsx', 'J23'],
  ]) {
    const p = plan(join('packages/web-react/src/components', file))
    assert.ok(p.flows.some(f => f.id === id), file)
    assert.deepEqual(p.writes, [], file)
  }
})

test('a remediation window requires dated evidence for every PR and cannot claim success by default', async () => {
  const { score } = await import('../impact/score.mjs')
  const now = Date.parse('2026-09-17T00:00:00Z')
  const sample = { files: [shared], required: ['J01','J14'], critical: ['J01'] }
  const rows = Array.from({ length: 30 }, (_, i) => ({ ...sample, id: i + 1 }))
  const review = { mergedAt: '2026-09-02T00:00:00Z', checkedAt: '2026-09-16T00:00:00Z', fixes: 0 }
  const followUp = () => score(map, rows, now).followUp
  assert.equal(followUp().state, 'incomplete')
  assert.equal(followUp().fixes, null)
  for (const row of rows) row.followUp = { ...review, evidence: `review-${row.id}` }
  assert.equal(followUp().state, 'observed')
  rows[2].followUp.checkedAt = '2026-09-15T23:59:59Z'
  assert.equal(followUp().state, 'incomplete')
  rows[2].followUp.checkedAt = '2026-09-18T00:00:00Z'
  assert.throws(followUp, /invalid follow-up/)
  rows[2].followUp.checkedAt = review.checkedAt
  rows[2].followUp.fixes = 1
  assert.equal(followUp().state, 'repairs-found')
  rows[3].followUp = undefined
  assert.equal(followUp().state, 'repairs-found')
  assert.equal(followUp().mature, 29)
  assert.equal(score(map, rows, now).observation, 'insufficient')
})

test('shared protocol surfaces include the actual author and each consumer without overclaiming writes', () => {
  for (const [file, ids] of [
    ['packages/gateway/src/routes/mediaAlbum.ts', ['J21']],
    ['packages/web-react/src/components/manage/MemoryWorkspaceView.tsx', ['J24']],
    ['packages/gateway/src/promptSlotTypesAndBudget.ts', ['J11']],
    ['scripts/host/oc-host-cmd-gate.sh', ['J19']],
    ['packages/commercial/src/media-studio/workflow/editorAgent.ts', ['J21']],
    ['packages/commercial/src/system-assistant/projectWriteOperations.ts', ['J12']],
    ['packages/web-react/src/components/iui/schemaValues.ts', ['J21']],
    ['packages/gateway/src/inbound/officialSvg.ts', ['J11']],
    ['packages/mcp-memory/src/memoryServerCluster.ts', ['J08','J19']],
    ['packages/gateway/src/roundtable/leaderExecution.ts', ['J03','J19']],
    ['packages/web-react/src/hooks/useStudioContainerChat.ts', ['J01','J03']],
    ['packages/commercial/src/http/desktopReleases.ts', ['J21']],
    ['apps/desktop/src/updateSource.mjs', ['J13']],
    ['packages/gateway/src/session/turnUnits/engineDriver.ts', ['J03']],
    ['packages/commercial/src/ws/containerLinkRebuild.ts', ['J01']],
    ['scripts/agent-remote/core/mcp_socket.py', ['J19']],
    ['packages/commercial/src/account-pool/remotePool/liveProbe.ts', ['J03']],
    ['packages/commercial/src/http/routes/publicCatalogRoutes.ts', ['J21']],
  ]) {
    for (const id of ids)
      assert.ok(plan(file).flows.some(f => f.id === id), `${file} -> ${id}`)
  }
  const client = plan('packages/web-react/src/lib/api/memoryAlbum.ts')
  assert.ok(client.reads.includes('protocol.exports'))
  assert.ok(!client.writes.includes('protocol.exports'))
  assert.equal(compare(client, plan('packages/gateway/src/routes/mediaAlbum.ts')).action, 'joint-replay')
})

// The runner checks out PR code only after discarding its read-only API token.
test('peer snapshot covers later pages and old names; failed, short and moving peers stay incomplete', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'impact-peer-step-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const workflow = readFileSync('.github/workflows/v5-impact.yml', 'utf8')
  const first = workflow.split('      - uses: actions/checkout@')[0]
  assert.ok(first.includes('GH_TOKEN:'))
  assert.ok(!workflow.slice(first.length).includes('GH_TOKEN:'))
  const body = first.split('        run: |\n')[1].replace(/^ {10}/gm, '')
  // Two list pages; PR 41 needs a file page, PR 43 needs the pre-rename path.
  function fakeGh() {
    const args = process.argv.slice(2)
    if (process.env.FAIL_LIST || !args.includes('--paginate') || !args.includes('--slurp'))
      process.exit(1)
    if (args.includes('graphql')) {
      const full = args.some(s => s.includes('changeType'))
      const rows = Array.from({ length: 45 }, (_, i) => ({
        number: i + 1,
        baseRefOid: 'a'.repeat(40),
        headRefOid: (!full && i === 43 ? 'c' : 'b').repeat(40),
        changedFiles: [40, 41, 44].includes(i) ? 2 : 1,
        files: { nodes: [{ path: 'docs/x.md', changeType: i === 42 ? 'RENAMED' : 'MODIFIED' }] },
      }))
      const pages = [rows.slice(0, 40), rows.slice(40)].map((nodes, n) => ({
        data: { repository: { pullRequests: {
          totalCount: rows.length, nodes, pageInfo: { hasNextPage: !n, endCursor: 'x' },
        } } },
      }))
      return console.log(JSON.stringify(pages))
    }
    const n = Number(args.find(x => x.includes('/files?')).split('/files?')[0].split('/').pop())
    if (n === 42) process.exit(1)
    const row = { filename: 'docs/x.md', status: 'modified' }
    const pages = [[row]]
    const path = 'scripts/impact/plan.mjs'
    if (n === 43 && !process.env.NO_RENAME)
      Object.assign(row, { status: 'renamed', previous_filename: path })
    if (n === 41) pages.push([{ filename: path, status: 'added' }])
    console.log(JSON.stringify(pages))
  }
  writeFileSync(join(dir, 'gh'), `#!/usr/bin/env node\n(${fakeGh.toString()})()`, { mode: 0o755 })
  const snapshot = (env = {}) => {
    execFileSync('bash', ['-c', body], {
      cwd: dir,
      env: { PATH: `${dir}:${process.env.PATH}`, GITHUB_REPOSITORY: 'test/project',
        CURRENT: '2', RUNNER_TEMP: dir, ...env },
    })
    return read(join(dir, 'impact-peers.json'))
  }
  const result = snapshot()
  const peer = (n) => result.peers.find(p => p.name === `PR-${n}`)
  assert.equal(result.peers.length, 44)
  assert.equal(peer(2), undefined)
  assert.equal(result.complete, false)
  for (const n of [41, 43]) {
    assert.equal(peer(n).complete, true)
    assert.ok(peer(n).files.includes('scripts/impact/plan.mjs'))
  }
  for (const n of [42, 44, 45]) {
    assert.equal(peer(n).complete, false)
    assert.ok(peer(n).files.includes('docs/x.md'))
  }
  const changed = snapshot({ NO_RENAME: '1' })
  assert.equal(changed.peers.find(p => p.name === 'PR-43').complete, false)
  assert.deepEqual(snapshot({ FAIL_LIST: '1' }), { complete: false, peers: [] })
})

test('partial declarations cannot prove independence or erase known collisions', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'impact-peer-report-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'input.json')
  writeFileSync(file, JSON.stringify({ complete: true, peers: [
    { name: 'partial', files: ['docs/a.md'], complete: false },
    { name: 'known', files: [shared], complete: false },
    { name: 'full', files: ['docs/a.md'], complete: true },
  ] }))
  const result = JSON.parse(execFileSync(process.execPath,
    ['scripts/impact/report.mjs', '--brief', '--stdin', '--peers', file, '--json'],
    { input: JSON.stringify([shared]), encoding: 'utf8' }))
  assert.equal(result.peersComplete, false)
  assert.deepEqual(result.peers.map(x => x.action), ['unknown', 'serialize-files', 'independent'])
  assert.equal(compare(plan(shared), { ...plan('docs/old.md'), removed: ['J01'] }).action, 'unknown')
})

// Synthetic records never serve as release receipts. Exercise the detached index and files.
function evidenceFixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'impact-binding-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const index = join(dir, 'index.json')
  const spec = plan(shared).required[0]
  const tree = 'a'.repeat(40)
  const target = { artifact: 'b'.repeat(64), fixture: 'c'.repeat(64), runner: 'fixture' }
  const scope = { task: 'sample', environment: 'test', tree }
  const manifest = { ...scope, targets: { [spec.key]: target },
    notBefore: '2028-02-29T00:00:00Z', expiresAt: '2028-03-03T00:00:00Z' }
  const now = Date.parse('2028-03-02T00:00:00Z')
  const record = { ...scope, ...target, key: spec.key, receipt: 'r1', proof: proofKey(spec, tree),
    observedAt: '2028-02-29T12:00:00.000Z', exitCode: 0, skipped: false,
    executed: true, actual: true, negativeControl: true }
  const check = (fields = {}, dates = {}, extra = []) => {
    const row = { ...record, ...fields }
    const evidenceDigest = digest(row)
    writeFileSync(join(dir, `${evidenceDigest}.json`), JSON.stringify(row))
    writeFileSync(index, JSON.stringify([{ key: spec.key, receipt: row.receipt, evidenceDigest }, ...extra]))
    return project({ required: [spec], unknown: [], removed: [] }, tree,
      { ...manifest, ...dates }, readObservations(index), now)
  }
  return { check, record }
}

test('invalid calendar dates cannot establish an observation or either end of the evidence window', (t) => {
  const { check } = evidenceFixture(t)
  assert.equal(check().overall, 'passed')
  assert.equal(check({ observedAt: '2028-03-01T00:00:00Z' }).overall, 'passed')
  const invalid = '2028-02-30T00:00:00Z'
  assert.equal(check({ observedAt: invalid }).overall, 'unverified')
  assert.equal(check({ observedAt: '2028-03-01T01:00:00Z' }, { notBefore: invalid }).overall, 'unverified')
  assert.equal(check({}, { expiresAt: '2028-02-31T12:00:00Z' }).overall, 'unverified')
})

test('a broken second index entry for the same target cannot disappear behind valid bytes', (t) => {
  const { record, check } = evidenceFixture(t)
  const broken = { key: record.key, receipt: record.receipt, evidenceDigest: 'd'.repeat(64) }
  assert.equal(check({}, {}, [broken]).overall, 'unverified')
  assert.equal(check({}, {}, [{ ...broken, evidenceDigest: null }]).overall, 'unverified')
  assert.equal(check({}, {}, [{ ...broken, key: 'different:target' }]).overall, 'passed')
  assert.equal(check({ negativeControl: false }, {}, [broken]).overall, 'failed')
})

test('known false passes survive missing clocks and incomplete checks cannot claim zero', async () => {
  const { score } = await import('../impact/score.mjs')
  const row = { files: [shared], required: ['J01', 'J14'], critical: ['J01'],
    warmMs: 8, previousWaitMs: 1000, waitMs: 900, falsePasses: 0 }
  const run = fields => score(map, [{ ...row, id: 1 }, { ...row, id: 2, ...fields }])
  const partial = run({ warmMs: undefined, falsePasses: 3 })
  assert.equal(partial.summary.falsePasses, 3)
  assert.equal(partial.summary.timed, 1)
  assert.equal(partial.summary.falsePassSamples, 2)
  assert.equal(partial.observation, 'insufficient')
  assert.equal(run({ falsePasses: undefined }).summary.falsePasses, null)
  assert.equal(run({ falsePasses: null }).summary.falsePassSamples, 1)
  assert.equal(run({}).summary.falsePasses, 0)
  assert.equal(score(map, []).summary.falsePasses, null)
})

test('cluster direct reports retain private inbox and coordination checks without claiming writes from Web', () => {
  const ui = 'packages/web-react/src/components/'
  const directNotice = plan(`${ui}chat/ClusterDirectNotice.tsx`)
  const reporting = plan('packages/gateway/src/assistant/clusterReporting.ts')
  assert.ok(directNotice.required.some(x => x.key === 'J33:notice'))
  assert.deepEqual(directNotice.writes, [])
  assert.equal(compare(directNotice, reporting).action, 'joint-replay')
  assert.equal(compare(directNotice, plan(`${ui}chat/AppChatViewport.tsx`)).action, 'independent')
  for (const file of ['ClusterCreateNodeModal', 'ClusterEdgeInspector', 'ClusterInspector', 'ClusterReporting']) {
    const surface = plan(`${ui}cluster/${file}.tsx`)
    assert.ok(surface.flows.some(f => f.id === 'J33'), file)
    assert.ok(!surface.writes.includes('cluster.report'), file)
  }
  const journal = plan('packages/gateway/src/assistant/clusterJournal.ts')
  assert.ok(journal.required.some(x => x.key === 'J33:reconcile'))
  assert.ok(journal.required.some(x => x.key === 'J34:scoped-thread'))
  const policy = plan('packages/gateway/src/assistant/confirmations.ts')
  assert.ok(policy.required.some(x => x.key === 'J34:approval'))
  assert.ok(plan('packages/mcp-memory/src/memoryServerCluster.ts').required.some(x => x.key === 'J34:tools'))
  assert.ok(!directNotice.flows.some(x => x.id === 'J34'))
  assert.deepEqual(plan(`${ui}cluster/AnotherScreen.tsx`).flows, [])
})

test('a precise shared entry retains domain checks, unlike a narrow subscriber', async () => {
  const { loadIndex, makeIndex, route } = await import('../impact/domains.mjs')
  const domain = 'client-web-chat-thread'
  const shell = 'packages/web-react/src/components/chat/AppChatViewport.tsx'
  const notice = 'packages/web-react/src/components/chat/ClusterDirectNotice.tsx'
  const index = loadIndex()
  const all = plan(shell, notice)
  assert.deepEqual(all.unknown, [])
  assert.ok(all.flows.some(f => f.id === 'J33'))
  const selected = route(index, all)
  assert.deepEqual(selected.routes.map(x => x.id), [domain])
  assert.deepEqual(selected.unmatched, [])
  assert.deepEqual(route(index, plan(notice)).routes, [])
  const old = read('arch/business-domains.json')
  const row = old.domains.find(x => x.id === domain)
  const tests = [...row.tests]
  assert.deepEqual(selected.routes[0].tests, tests)
  const modules = read('arch/modules.json')
  row.sharedEntries = undefined
  const removed = route(makeIndex(modules, old), all, { previous: index })
  assert.ok(removed.retired.includes(domain))
  for (const invalid of [[shell, shell], [tests[0]], ['**.tsx'], ['../bad.ts'], ['other.ts']]) {
    row.sharedEntries = invalid
    assert.throws(() => makeIndex(modules, old), /shared entry/)
  }
})
