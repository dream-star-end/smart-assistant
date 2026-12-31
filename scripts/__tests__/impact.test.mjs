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
