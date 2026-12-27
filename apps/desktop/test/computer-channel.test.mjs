import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { setImmediate as tick, setTimeout as delay } from 'node:timers/promises'
import { createComputerRuntime } from '../src/computer-runtime.mjs'
import { attachComputerChannel } from '../src/computer-channel.mjs'
import { createUtilityProcessGatewayBroker } from '../src/hostSupervisor.mjs'
import { buildTrayMenuTemplate } from '../src/desktop-tray.mjs'
import { classifyDesktopShellTrigger, PINNED_APP_ORIGIN } from '../src/security-policy.mjs'

const request = (overrides = {}) => ({
  type: 'clarvy:computer', id: randomUUID(), phase: 'prepare', sessionId: 's', turnKey: 't',
  toolUseId: randomUUID(), args: { action: 'list' }, ...overrides,
})
const phase = ({ args: _omit, ...message }, op = 'execute') => ({ ...message, phase: op })
function endpoint() {
  const responses = []
  return Object.assign(new EventEmitter(), {
    responses, kill() {}, postMessage(value) { responses.push(value) },
    async send(message) {
      this.emit('message', message)
      await tick()
      return responses.at(-1)
    },
  })
}
function fixture(t, options = {}) {
  const child = endpoint()
  const calls = []
  const controller = {
    prepare({ id }) { calls.push(['prepare', id]); return { ok: true, approval: null } },
    execute({ id }) { calls.push(['execute', id]); return { ok: true, result: {} } },
    stop() { calls.push(['stop']) },
    cancel(id) { calls.push(['cancel', id]) },
    dispose() { calls.push(['dispose']) },
    ...options.controller,
  }
  const channel = attachComputerChannel({ child, controller, enabled: () => true, expiresMs: options.expiresMs })
  t.after(() => channel.dispose())
  return { child, channel, calls }
}

test('a UI command is not executable without a unique preparation, exact owner and matching tool call', async t => {
  const { child, calls } = fixture(t)
  const first = request()
  const run = phase(first)
  await child.send({ ...first, type: 'web-message' })
  assert.equal(child.responses.length, 0)
  assert.equal((await child.send(run)).ok, false)
  assert.equal((await child.send(first)).ok, true)
  assert.equal((await child.send(first)).ok, false)
  for (const override of [{ id: 'stale' }, { sessionId: 'x' }, { turnKey: 'x' }, { toolUseId: 'x' }, { args: {} }]) {
    assert.equal((await child.send({ ...run, ...override })).ok, false)
  }
  await child.send({ ...run, phase: 'cancel', sessionId: 'foreign' })
  assert.equal((await child.send(run)).ok, true)
  assert.equal((await child.send(run)).ok, false)
  assert.deepEqual(calls, [['prepare', first.id], ['execute', first.id]])
})

test('stop releases pending calls, discards late replies, blocks retries in the same turn', async t => {
  let resolve
  const { channel, child } = fixture(t, { controller: { execute: () => new Promise(done => { resolve = done }) } })
  const a = request()
  await child.send(a)
  await child.send(phase(a))
  channel.stop()
  resolve({ ok: true, result: { privateData: 'old' } })
  await tick()
  assert.equal(child.responses.length, 2)
  assert.equal(child.responses[1].ok, false)
  assert.equal((await child.send(request())).ok, false)
  const b = request({ turnKey: 'new' })
  assert.equal((await child.send(b)).ok, true)
  await child.send(phase(b, 'cancel'))
  assert.equal((await child.send(phase(b))).ok, false)
  channel.dispose()
  assert.equal(child.listenerCount('message'), 0)
})

test('permission expiration cancels without executing', async t => {
  const { child, calls } = fixture(t, { expiresMs: 6 })
  const first = request()
  await child.send(first)
  await delay(15)
  assert.equal((await child.send(phase(first))).ok, false)
  assert.deepEqual(calls, [['prepare', first.id], ['cancel', first.id]])
})

test('broker grants only a live Gateway a private port; lock, quit, replacement and account changes revoke it', async t => {
  const powerMonitor = new EventEmitter()
  const screen = new EventEmitter()
  const shortcuts = new Map()
  let child
  let env
  let allowed = true
  const utility = { fork(_path, _args, options) {
    env = options.env
    child = endpoint()
    return child
  } }
  const launch = { entryPath: '/fixture', env: { OPENCLAUDE_DESKTOP_EXEC_ENV: '1', OC_DESKTOP_COMPUTER_USE: '1' } }
  const plain = createUtilityProcessGatewayBroker(utility).spawn(launch)
  assert.equal(env.OC_DESKTOP_COMPUTER_USE, undefined)
  plain.kill()
  const runtime = createComputerRuntime({
    driverFactory: () => ({ stop() {}, dispose() {}, listWindows: () => [] }),
    platform: 'win32', powerMonitor, screen, paint() {},
    globalShortcut: {
      register(k, cb) { shortcuts.set(k, cb); return true },
      unregister(k) { shortcuts.delete(k) },
    },
  })
  t.after(() => runtime.dispose())
  const broker = createUtilityProcessGatewayBroker(utility, proc => runtime.attach(proc, () => allowed))
  const handle = broker.spawn(launch)
  assert.equal(env.OC_DESKTOP_COMPUTER_USE, '1')
  const a = request()
  assert.equal((await child.send(a)).approval.reason, 'computer-access')
  shortcuts.get('CommandOrControl+Alt+.')()
  assert.equal(shortcuts.size, 0)
  assert.equal((await child.send(phase(a))).ok, false)
  powerMonitor.emit('lock-screen')
  assert.equal((await child.send(request({ turnKey: 'two' }))).ok, false)
  powerMonitor.emit('unlock-screen')
  const b = request({ turnKey: 'three' })
  assert.equal((await child.send(b)).ok, true)
  allowed = false
  assert.equal((await child.send(phase(b))).ok, false)
  allowed = true
  const old = child
  broker.spawn(launch)
  assert.equal(old.listenerCount('message'), 0)
  handle.kill()
  assert.equal(child.listenerCount('message'), 1)
  const c = request({ turnKey: 'four' })
  await child.send(c)
  assert.equal((await child.send(phase(c))).ok, true)
  child.emit('exit', 0)
  assert.equal(shortcuts.size, 0)
  assert.equal(child.listenerCount('message'), 0)
  runtime.dispose()
  assert.equal(powerMonitor.listenerCount('lock-screen'), 0)
})

test('stop is the only native control exposed to the trusted product window and tray', () => {
  const action = (url, currentUrl = PINNED_APP_ORIGIN) => classifyDesktopShellTrigger({
    windowKind: 'main', currentUrl, targetUrl: `${PINNED_APP_ORIGIN}/__desktop/${url}`,
  })
  assert.equal(action('computer-stop').action, 'computer-stop')
  assert.equal(action('computer-stop', 'https://other.invalid'), null)
  for (const op of ['computer', 'computer-run', 'computer-access', 'computer-capture']) assert.equal(action(op), null)
  let stopped = 0
  const tray = buildTrayMenuTemplate({ onStopComputer: () => stopped++ })
  tray.find(row => row.label === '停止操作电脑').click()
  assert.equal(stopped, 1)
})
