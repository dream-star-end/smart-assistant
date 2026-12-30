import * as assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import { peekProjection } from '../assistant/peekProjection.js'
import { engineDriver } from '../session/turnUnits/engineDriver.js'
import { dispatchDriver, runDriver, type AttemptPort, type DispatchPort } from '../session/turnDriverPort.js'
import { driverVerifier } from '../session/turnDriverReceipt.js'
import { TurnGenerations } from '../session/turnGeneration.js'

const hash = (s: string | Buffer) => createHash('sha256').update(s).digest('hex')
const base = hash('boot')
const target = hash('target')
const port = hash('port')
const code = 'return {run: async p => p.execute(await p.plan()), dispatch: p => p.submit()}'
const artifact = (abi: string, consumer = port, source = code, identity = hash(source)) => Buffer.from([
  `// oc-turn-execution-v1 ${abi} ${hash(abi)}`,
  'throw new Error("foreign graph must never load")',
  `// oc-engine-driver-v1 ${consumer} ${identity} ${Buffer.from(source).toString('base64')}`,
  '// oc-factory-v1 not-a-native-module',
].join('\n'))
const read = (next: Buffer) => driverVerifier(async path => path.startsWith('/opt/') ? artifact(base) : next)

test('driver uses independently bound ports, both ABIs and both digests; no foreign imports', async () => {
  const good = artifact(target)
  const verify = read(good)
  assert.equal((await verify(base, target, hash(good)))?.identity, hash(code))
  assert.equal(await verify(hash('wrong'), target, hash(good)), undefined)
  assert.equal(await verify(base, hash('wrong'), hash(good)), undefined)
  await assert.rejects(verify(base, target, hash('wrong')), /invalid engine driver artifact/)
  for (const bad of [artifact(target, hash('drift')), artifact(target, port, 'bad', hash('other')), Buffer.from('legacy')]) {
    assert.equal(await read(bad)(base, target, hash(bad)), undefined)
  }
})

test('across incompatible images the driver stays pinned through overlap, rollback and release', async () => {
  const host = { release: 'rel-111111111111', image: `sha256:${hash('image')}`, boot: 'a'.repeat(12), abi: base }
  const next = artifact(target)
  const candidate = { version: 1, release: 'rel-222222222222', image: `sha256:${hash('other')}`,
    boot: 'b'.repeat(12), bundle: 'c'.repeat(12), imageReady: true, abi: target, sha256: hash(next) }
  let raw = JSON.stringify(candidate)
  const lane = new TurnGenerations(host, {
    pointer: async () => raw, scheduler: read(next), load: async () => assert.fail('unexpected ESM'),
  }, peekProjection)
  await lane.run('old', async () => {
    await lane.refresh()
    assert.equal(lane.pinnedDriver(), undefined)
    await lane.run('old', async () => assert.equal(lane.pinnedDriver(), undefined))
    assert.equal(lane.health().engineDriver?.target, candidate.release)
    assert.equal(lane.health().active, host.release)
    assert.equal(lane.serves(candidate.release), false)
    await lane.run('new', async core => {
      assert.equal(core, undefined)
      const selected = lane.pinnedDriver()
      assert.ok(selected)
      raw = JSON.stringify({ ...host, version: 1, sha256: hash(artifact(base)) })
      await lane.refresh()
      assert.equal(lane.health().engineDriver, undefined)
      assert.equal(lane.health().oldCalls, 1)
      await lane.run('new', async () => assert.equal(lane.pinnedDriver(), selected))
      await lane.run('rollback', async () => assert.equal(lane.pinnedDriver(), undefined))
      assert.equal(lane.pinnedDriver(), selected)
    })
    assert.equal(lane.health().oldCalls, 0)
  })
  assert.equal(lane.health().pinnedSessions, 0)
  assert.equal(lane.health().imports, 0)
})

test('driver cannot widen retry, replay a settled call, submit after Stop or escape its scope', async () => {
  let calls = 0
  let late!: AttemptPort
  const host: AttemptPort = {
    async plan() { return { transient: false, phantom: false } },
    async execute(plan) {
      assert.deepEqual(plan, { transient: false, phantom: false })
      return ++calls === 1 ? 'continue' : 'return'
    },
  }
  await runDriver({ ...engineDriver, async run(p) {
    late = p
    const plan = await p.plan()
    plan.transient = plan.phantom = true
    assert.equal(await p.execute(plan), 'continue')
    assert.equal(await p.execute(await p.plan()), 'return')
    await assert.rejects(p.plan(), /out of order/)
  } }, host)
  await assert.rejects(late.plan(), /out of order/)
  await assert.rejects(runDriver(engineDriver, {
    ...host, async execute() { throw new Error('Stop fence') },
  }), /Stop fence/)
  assert.equal(calls, 2)
})

test('submit and finalization are single use; summary stays with its owner', async () => {
  let sent = 0
  let committed = 0
  let done!: Promise<void>
  let saved!: DispatchPort
  const summary = { amount: 42 }
  dispatchDriver<typeof summary>({ ...engineDriver, dispatch(p) {
    saved = p
    engineDriver.dispatch(p)
    assert.throws(() => p.submit(), /repeated/)
  } }, {
    submit() { sent++; return { submitted: Promise.resolve(), summary: Promise.resolve(summary) } },
    async finalize(value) { assert.equal(value, summary); committed++ },
    rejected: () => assert.fail(), failed: async () => assert.fail(),
    track(p) { done = p },
  })
  await done
  assert.throws(() => saved.submit(), /late/)
  assert.throws(() => saved.finalize(), /out of order/)
  assert.equal(sent, 1)
  assert.equal(committed, 1)
})

test('failure of either engine promise never restarts the engine', async () => {
  for (const received of [false, true]) {
    let done!: Promise<void>
    const events: string[] = []
    dispatchDriver(engineDriver, {
      submit() {
        events.push('submit')
        return { submitted: Promise.reject('rejected'), summary: received ? Promise.resolve() : Promise.reject('summary') }
      },
      rejected(error) { events.push(String(error)) },
      async finalize() { throw new Error('persist') },
      async failed(error, gotSummary) { assert.equal(gotSummary, received); events.push(String(error)) },
      track(p) { done = p },
    })
    await done
    assert.deepEqual(events, ['submit', 'rejected', received ? 'Error: persist' : 'summary'])
  }
})
