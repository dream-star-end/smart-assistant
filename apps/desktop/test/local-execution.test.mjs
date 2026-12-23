import assert from 'node:assert/strict'
import test from 'node:test'
import { setImmediate as flush } from 'node:timers/promises'
import { confirmsRoute, createLocalExecution, routingRequest } from '../src/localExecution.mjs'
import { verifyGatewayHealth, desktopExecutionReceipt, desktopBaseEnvironment } from '../src/host/desktopExecution.mjs'

const verified = { running: true, executionReady: true }
function rig() {
  let finish, guard
  const steps = []
  const intents = []
  const life = { active: true }
  const controller = createLocalExecution({
    current: () => life.active,
    activate: valid => {
      guard = valid
      intents.push('desktop')
      return new Promise(resolve => { finish = resolve })
    },
    onChange: stage => steps.push(stage),
  })
  return { controller, steps, intents, life, valid: () => guard(), finish: result => finish(result) }
}

test('one server choice only after the registered tunnel and verified native host; reconnect requires new proof', async () => {
  const { controller, steps, intents, finish } = rig()
  for (const state of [null, { running: true }, { ...verified, degraded: true }, { ...verified, error: 'gone' }]) {
    controller.update('registered', state)
  }
  controller.update('connecting', verified)
  await flush()
  assert.equal(intents.length, 0)
  controller.update('registered', verified)
  controller.update('registered', verified)
  await flush()
  assert.equal(controller.stage, 'routing')
  controller.update('offline', null)
  finish(true)
  await flush()
  assert.equal(controller.stage, 'starting')
  controller.update('registered', { running: true })
  assert.equal(controller.stage, 'starting')
  controller.update('registered', verified)
  assert.equal(controller.stage, 'ready')
  controller.update('registered', verified, { code: 'HOST_ERROR' })
  assert.equal(controller.stage, 'failed')
  controller.update('registered', verified)
  assert.deepEqual(intents, ['desktop'])
  assert.equal(steps.filter(s => s === 'ready').length, 2)
})

test('cloud choice, profile change, and server refusal all fence late acknowledgements', async () => {
  for (const action of ['cancel', 'switch', 'reject']) {
    const r = rig()
    r.controller.update('registered', verified)
    await flush()
    if (action === 'cancel') r.controller.cancel()
    if (action === 'switch') r.life.active = false
    assert.equal(r.valid(), action === 'reject')
    r.finish(action !== 'reject')
    await flush()
    r.controller.update('registered', verified)
    assert.ok(!r.steps.includes('ready'))
    if (action === 'reject') assert.equal(r.controller.stage, 'failed')
    assert.equal(r.intents.length, 1)
  }
})

test('losing the channel while waiting in the route queue cannot send; only a skipped request can be retried', async () => {
  const r = rig()
  r.controller.update('registered', verified)
  await flush()
  r.controller.update('offline', verified)
  assert.equal(r.valid(), false)
  r.finish(null)
  await flush()
  assert.equal(r.intents.length, 1)
  r.controller.update('registered', verified)
  await flush()
  assert.equal(r.intents.length, 2)
  r.finish(true)
  await flush()
  assert.equal(r.controller.stage, 'ready')
})

test('health receipt checks every local capability and spawn ownership; upstream secrets never enter public receipt', () => {
  const id = 'e'.repeat(32)
  const receipt = desktopExecutionReceipt(id)
  const probe = change => verifyGatewayHealth(JSON.stringify({ ok: true, desktopExecution: { ...receipt, ...change } }), id)
  assert.deepEqual(probe({}), { ok: true })
  assert.equal(verifyGatewayHealth('{', id).ok, false)
  assert.equal(verifyGatewayHealth(JSON.stringify({ ok: false, desktopExecution: receipt }), id).ok, false)
  for (const key of ['workspace', 'nativeTools', 'authority', 'routes', 'version', 'bootId']) {
    assert.equal(probe({ [key]: undefined }).ok, false)
    assert.equal(probe({ [key]: 'true' }).ok, false)
  }
  assert.equal(probe({ bootId: 'a'.repeat(32) }).code, 'DESKTOP_BOOT_MISMATCH')
  assert.throws(() => desktopExecutionReceipt('invalid'))
  assert.deepEqual(desktopBaseEnvironment({ PATH: 'bin', SystemRoot: 'windows', HOME: 'home',
    oc_user_id: '1', OpenClaude_Add_Dirs: 'outside', OPENCLAUDE_HOME: 'wrong',
    OC_DESKTOP_BOOT_ID: 'old', NODE_OPTIONS: 'bad', ANTHROPIC_API_KEY: 'private',
    OC_SELFHOST_ENGINE_LOCAL_TURNS: '1', COMMERCIAL_ENABLED: '1',
  }), { PATH: 'bin', SystemRoot: 'windows', HOME: 'home' })
})

test('a successful HTTP transport alone cannot acknowledge a different device, route or contract', () => {
  const ack = { ...routingRequest('desktop', 'pc-a'), ok: true, has_device: true }
  assert.equal(ack.route_contract, 1)
  assert.equal(confirmsRoute(ack, 'desktop', 'pc-a'), true)
  assert.equal(confirmsRoute({ ...ack, route_contract: undefined }, 'desktop', 'pc-a'), true)
  for (const delta of [{ mode: 'cloud' }, { device_id: 'pc-b' }, { has_device: false }, { ok: false },
    { route_contract: 2 }, { route_contract: null }]) {
    assert.equal(confirmsRoute({ ...ack, ...delta }, 'desktop', 'pc-a'), false)
  }
  assert.deepEqual(routingRequest('cloud', 'pc-a'), { mode: 'cloud', device_id: 'pc-a' })
})
