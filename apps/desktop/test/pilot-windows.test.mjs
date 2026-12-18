import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { readFile } from 'node:fs/promises'
import { createInterface } from 'node:readline'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { createWindowsDriver } from '../src/pilot/windows.mjs'

const observed = {
  window: { id: '42:9', app: 'Example', title: '数据表' },
  controls: [{ id: '1.2', name: '导出', role: 'button', x: -120, y: 36, width: 80, height: 24 }],
  windows: [{ id: '43:5', title: '另一个窗口', app: 'Other' }],
}

function harness(t, reply = (msg, send) => send({ result: msg.type === 'observe' ? observed : { ok: true } })) {
  const children = []
  const requests = []
  function spawnProcess(exe, argv, options) {
    const proc = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(), exe, argv, options,
      kill() { proc.emit('exit'); proc.emit('close') },
    })
    children.push(proc)
    const input = createInterface({ input: proc.stdin })
    input.on('line', line => {
      if (!proc.program) {
        proc.program = Buffer.from(line, 'base64').toString()
        return
      }
      const req = JSON.parse(line)
      requests.push(req)
      reply(req, obj => proc.stdout.write(JSON.stringify({ seq: req.seq, ...obj }) + '\r\n'))
    })
    input.on('close', () => proc.kill())
    return proc
  }
  const driver = createWindowsDriver({ excludePid: 741, spawnProcess })
  t.after(() => driver.dispose())
  return { driver, requests, children }
}

test('Windows helper sends only packaged code to a fixed PowerShell command; data is newline-framed JSON', async t => {
  const { driver, requests, children } = harness(t)
  assert.deepEqual(await driver.observe(), observed)
  const text = '中文🙂\n$literal "quote" \r\n'
  await driver.act({ type: 'type', windowId: '42:9', text, ignored: 'unknown' })
  await driver.restore('42:9')
  assert.equal(children.length, 1)
  const proc = children[0]
  assert.match(proc.exe, /System32\\WindowsPowerShell\\v1\.0\\powershell\.exe$/)
  assert.equal(proc.options.shell, false)
  assert.equal(proc.argv.join(' ').includes(text), false)
  const files = await Promise.all(['windows.cs', 'windows-excel.cs'].map(
    file => readFile(new URL('../src/pilot/' + file, import.meta.url), 'utf8'),
  ))
  assert.equal(proc.program, files.join('\n'))
  assert.deepEqual(requests, [
    { type: 'observe', seq: 1, excludePid: 741 },
    { type: 'type', windowId: '42:9', text, seq: 2, excludePid: 741 },
    { type: 'restore', id: '42:9', seq: 3, excludePid: 741 },
  ])
})

test('Windows tool shapes map primary to Ctrl, keep multi-screen pixels and prefer UIA references', async t => {
  const { driver, requests } = harness(t)
  const inputs = [
    { type: 'key', key: 'Primary+Shift+Z' },
    { type: 'key', key: 'alt+F4' },
    { type: 'click', targetId: '1.2', x: 123, y: 456 },
    { type: 'doubleClick', x: -125.1, y: 0 },
    { type: 'move', x: 25.5, y: 50 },
    { type: 'drag', targetId: '1.2', toX: -72, toY: 44 },
    { type: 'scroll', delta: 6 },
    { type: 'scroll', delta: -1, x: -25, y: 56 },
    { type: 'focus', id: '43:5' },
  ]
  for (const input of inputs) await driver.act({ ...input, windowId: '42:9' })
  assert.deepEqual(requests.map(({ seq, excludePid, windowId, ...rest }) => rest), [
    { type: 'key', keys: [17, 16, 90] },
    { type: 'key', keys: [18, 115] },
    { type: 'click', targetId: '1.2' },
    { type: 'doubleClick', x: -125, y: 0 },
    { type: 'move', x: 26, y: 50 },
    { type: 'drag', targetId: '1.2', toX: -72, toY: 44 },
    { type: 'scroll', ticks: -2 },
    { type: 'scroll', ticks: 1, x: -25, y: 56 },
    { type: 'focus', id: '43:5' },
  ])
})

test('invalid actions and pre-cancelled calls never launch the Windows worker', async t => {
  const { driver, children } = harness(t)
  for (const entry of [
    { type: 'execute' }, { type: 'key', key: 'ctrl+primary+x' }, { type: 'key', key: 'constructor' },
    { type: 'scroll', delta: 0 }, { type: 'click', x: 120 }, { type: 'click', targetId: '' },
    { type: 'drag', x: 12, y: 4, toY: 53 }, { type: 'type', text: 'a'.repeat(4097) },
    { type: 'focus', id: null }, { type: 'move', x: NaN, y: 12 },
  ]) await assert.rejects(driver.act({ windowId: '42:9', ...entry }), /PILOT_INVALID/)
  await assert.rejects(driver.act({ type: 'key', key: 'tab' }), /WINDOW_CHANGED/)
  await assert.rejects(driver.observe({ signal: AbortSignal.abort() }), { name: 'AbortError' })
  assert.equal(children.length, 0)
})

test('abort closes the native channel and stale replies cannot settle a successor', async t => {
  const pending = []
  const { promise: started, resolve: ready } = Promise.withResolvers()
  const { driver, children } = harness(t, (msg, send) => { pending.push(send); ready() })
  const controller = new AbortController()
  const call = driver.observe({ signal: controller.signal })
  await assert.rejects(driver.observe(), /PILOT_BUSY/)
  await started
  controller.abort()
  await assert.rejects(call, { name: 'AbortError' })
  assert.equal(children[0].stdin.writableEnded, true)
  const second = driver.observe()
  pending[0]({ result: { stale: true } })
  pending[1]({ result: observed })
  assert.deepEqual(await second, observed)
  const third = driver.observe()
  driver.stop()
  await assert.rejects(third, { name: 'AbortError' })
  driver.dispose()
  await assert.rejects(driver.observe(), /PILOT_DISPOSED/)
})

test('native target errors surface unchanged; corrupted protocol fails closed', async t => {
  const { driver } = harness(t, ({ seq }, send) => {
    if (seq === 1) send({ error: 'PILOT_TARGET_CHANGED' })
    else send({ result: { ok: true }, seq: -1 })
  })
  await assert.rejects(driver.observe(), /PILOT_TARGET_CHANGED/)
  await assert.rejects(driver.observe(), /PILOT_WINDOWS_UNAVAILABLE/)
})

// The desktop Windows CI lane runs this even without an interactive desktop.
// Compile and execute the packaged C# helper, with no successful observation
// and therefore no possibility of focusing a window or injecting an input.
test('Windows PowerShell compiles and starts the real UIA helper', { skip: process.platform !== 'win32' }, async t => {
  const driver = createWindowsDriver({
    spawnProcess: (file, args, options) => spawn(file, args, { ...options, stdio: ['pipe', 'pipe', 'inherit'] }),
  })
  t.after(() => driver.dispose())
  assert.deepEqual(await driver.restore('never-observed'), { ok: false })
  await assert.rejects(driver.act({ type: 'click', windowId: 'never-observed', targetId: 'unknown' }), /WINDOW_CHANGED/)
})
