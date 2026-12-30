import * as assert from 'node:assert/strict'
import { test } from 'node:test'
import { TurnGenerations, isTurnCore, snapshotPeekProjection, type TurnCore } from '../session/turnGeneration.js'
import { peekProjection } from '../assistant/peekProjection.js'

const host = { release: 'rel-111111111111', abi: 'a'.repeat(64), boot: '3'.repeat(12), image: 'sha256:' + '4'.repeat(64) }
const green = { ...host, version: 1, release: 'rel-222222222222', sha256: 'b'.repeat(64) }
const core: TurnCore = {
  peekProjection: Object.freeze({ ...peekProjection }),
  submit: async () => {},
  runOneTurnWithRetry: async () => {},
  _runOneTurn: async () => {},
}

function fixture() {
  let raw = JSON.stringify(green)
  let imports = 0
  const lane = new TurnGenerations(host, {
    pointer: async () => raw,
    load: async () => { imports++; return core },
  }, peekProjection)
  return { lane, set: (value: unknown) => { raw = JSON.stringify(value) }, imports: () => imports }
}

function latch() {
  let open!: () => void
  const hold = new Promise<void>(resolve => { open = resolve })
  return { open, hold }
}

test('old turn, same-session overlap and retries are pinned; unrelated work switches before drain', async () => {
  const { lane, set, imports } = fixture()
  const old = latch()
  const newer = latch()
  const calls: string[] = []
  const a = lane.run('a', async module => {
    assert.equal(module, undefined)
    calls.push('a:start')
    await old.hold
    assert.equal(lane.pinned(), undefined)
    calls.push('a:finish')
  })
  await Promise.all([lane.refresh(), lane.refresh()])
  assert.equal(lane.serves(green.release), true)
  assert.equal(lane.serves(host.release), false)
  assert.equal(imports(), 1)
  await lane.run('a', async module => { assert.equal(module, undefined) })
  const b = lane.run('b', async module => {
    assert.equal(module, core)
    calls.push('b:start')
    await newer.hold
    assert.equal(lane.pinned(), core)
    calls.push('b:retry')
  })
  assert.equal(lane.health().oldCalls, 1)
  old.open()
  await a
  await lane.run('a', async module => { assert.equal(module, core) })
  set({ disabled: true })
  await lane.refresh()
  assert.equal(lane.health().oldCalls, 1)
  await lane.run('c', async module => { assert.equal(module, undefined) })
  newer.open()
  await b
  assert.deepEqual(calls, ['a:start', 'b:start', 'a:finish', 'b:retry'])
  assert.equal(lane.health().pinnedSessions, 0)
  assert.equal(lane.pinned(), undefined)
})

test('peek reads keep a single projection across refresh, boot overlap and rollback', async () => {
  const { lane, set } = fixture()
  const before = lane.peekProjection()
  assert.equal(snapshotPeekProjection(peekProjection), before)
  const first = latch()
  const a = lane.run('long', async () => {
    await first.hold
    assert.equal(lane.peekProjection(), peekProjection)
  })
  await lane.refresh()
  const candidate = lane.peekProjection()
  assert.equal(candidate, core.peekProjection)
  assert.equal(before, peekProjection)
  await lane.run('long', async () => { assert.equal(lane.peekProjection(), before) })
  first.open()
  await a
  await lane.run('new', async () => {
    set({ disabled: true })
    await lane.refresh()
    assert.equal(lane.peekProjection(), candidate)
  })
  assert.equal(lane.peekProjection(), before)
  assert.equal(lane.health().pinnedSessions, 0)
  assert.equal(isTurnCore({ ...core, peekProjection: undefined }), false)
  assert.equal(isTurnCore({ ...core, peekProjection: { select() {} } }), false)
})

test('fail closed for incompatible or malformed pointers, never import by an arbitrary name', async () => {
  const { lane, set, imports } = fixture()
  for (const patch of [{ version: 2 }, { abi: 'other' }, { boot: 'other' }, { image: 'other' },
    { release: '../rel-222222222222' }, { sha256: '../../bad' }, { release: host.release }]) {
    set({ ...green, ...patch })
    await lane.refresh()
    assert.equal(lane.health().active, host.release)
  }
  assert.equal(imports(), 0)
  assert.equal(isTurnCore({ submit() {} }), false)
})

test('a rollback racing a cold import cannot resurrect the candidate', async () => {
  const loading = latch()
  const finish = latch()
  let raw = JSON.stringify(green)
  const lane = new TurnGenerations(host, {
    pointer: async () => raw,
    async load() { loading.open(); await finish.hold; return core },
  }, peekProjection)
  const pending = lane.refresh()
  await loading.hold
  await lane.run('a', async m => { assert.equal(m, undefined) })
  raw = JSON.stringify({ disabled: true })
  finish.open()
  await pending
  assert.equal(lane.health().active, host.release)
})

test('broken artifacts never get called, thrown turns are not replayed and pins are released', async () => {
  for (const load of [async () => ({}), async () => { throw new Error('import failed') }]) {
    const lane = new TurnGenerations(host, { pointer: async () => JSON.stringify(green), load }, peekProjection)
    await lane.refresh()
    assert.equal(lane.health().state, 'rejected')
    assert.equal(lane.serves(green.release), false)
  }
  const { lane } = fixture()
  await lane.refresh()
  let attempts = 0
  await assert.rejects(lane.run('b', async () => { attempts++; throw new Error('after dispatch') }), /after dispatch/)
  assert.equal(attempts, 1)
  assert.equal(lane.health().pinnedSessions, 0)
})

test('bound cached modules and permit rollback to a previously seen digest', async () => {
  const { lane, set } = fixture()
  await lane.refresh()
  for (let i = 0; i < 15; i++) {
    set({ ...green, sha256: i.toString(16).padStart(64, '0') })
    await lane.refresh()
  }
  assert.equal(lane.health().state, 'capacity')
  assert.equal(lane.health().imports, 12)
  assert.equal(lane.health().capacityTarget, green.release)
  await lane.run('still-warm', async active => { assert.equal(active, core) })
  set(green)
  await lane.refresh()
  assert.equal(lane.health().capacityTarget, undefined)
  assert.equal(lane.serves(green.release), true)
})

test('cross-image factory checks both execution domains and discards a superseded selection', async () => {
  const next = { ...green, abi: '5'.repeat(64), image: 'sha256:' + '6'.repeat(64),
    boot: '7'.repeat(12), bundle: '8'.repeat(12), imageReady: true }
  let raw = JSON.stringify(next)
  const loading = latch(), finish = latch()
  let verified = false, linked = 0, native = 0
  const lane = new TurnGenerations(host, {
    pointer: async () => raw,
    canBridge: async (base, target, digest) =>
      verified && base === host.abi && target === next.abi && digest === next.sha256,
    load: async () => { native++; return core },
    prepareCore: async digest => ({
      identity: digest, load: async () => { native++; return core },
      factory: { identity: digest, async instantiate() {
        linked++
        loading.open()
        await finish.hold
        return core
      } },
    }),
  }, peekProjection)
  await lane.refresh()
  assert.equal(lane.health().state, 'incompatible')
  assert.equal(linked, 0)
  verified = true
  const pending = lane.refresh()
  await loading.hold
  raw = JSON.stringify({ disabled: true })
  finish.open()
  await pending
  assert.equal(lane.health().active, host.release)
  assert.equal(lane.health().portableDigest, undefined)
  raw = JSON.stringify(next)
  await lane.refresh()
  assert.equal(lane.health().portableDigest, next.sha256)
  assert.equal(lane.serves(next.release), false)
  assert.equal(linked, 2)
  assert.equal(native, 0)
})

test('a timer spawned by a long-lived runner does not retain a returned submit binding', async () => {
  const { lane } = fixture()
  await lane.refresh()
  const late = latch()
  let after!: Promise<TurnCore | undefined>
  await lane.run('a', async () => {
    assert.equal(lane.pinned(), core)
    after = late.hold.then(() => lane.pinned())
  })
  late.open()
  assert.equal(await after, undefined)
})
