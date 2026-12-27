import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import vm from 'node:vm'

import { createMacDriver } from '../src/pilot/mac.mjs'
import { macProgram } from '../src/pilot/mac-native.mjs'

function fixture() {
  const children = []
  const commands = []
  function spawnProcess(exe, args, opts) {
    assert.equal(exe, '/usr/bin/osascript')
    assert.deepEqual(args, ['-l', 'JavaScript', '-e', macProgram])
    assert.equal(opts.shell, false)
    const proc = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(),
      reply(value) { proc.stdout.write(`${JSON.stringify({ seq: commands.at(-1).seq, ...value })}\n`) },
      kill() { proc.emit('exit') },
    })
    proc.stdin.on('data', payload => {
      if (payload.length === 1) {
        assert.equal(payload.toString(), '1')
        proc.reply({ result: { ok: true } })
        return
      }
      assert.equal(Number(payload.subarray(0, 8)), payload.length - 8)
      const request = JSON.parse(payload.subarray(8).toString())
      commands.push(request)
      if (request.type === 'observe') {
        proc.reply({ result: { window: { id: 'w' }, controls: [{ id: 'c' }], windows: [{ id: 'w2' }] } })
      } else if (request.type === 'listWindows') {
        proc.reply({ result: { windows: [{ id: '3:abc', app: '页面', title: '文档' }] } })
      } else if (request.type !== 'move') proc.reply({ ready: true })
    })
    proc.stdin.on('end', () => proc.emit('exit'))
    children.push(proc)
    return proc
  }
  return { driver: createMacDriver({ excludePid: 4, spawnProcess }), children, commands }
}

test('macOS driver uses private framed UTF-8 stdin and the fixed helper for all gestures', async t => {
  const { driver, commands, children } = fixture()
  t.after(() => driver.dispose())
  await driver.observe()
  const act = action => driver.act({ windowId: 'w', ...action })
  const text = "你好🎛️\n' ; function bogus() {}"
  await act({ type: 'type', text, command: 'ignored' })
  assert.deepEqual(commands.at(-1), { type: 'type', windowId: 'w', text, seq: 2, excludePid: 4 })
  await act({ type: 'key', key: 'primary+shift+a' })
  assert.equal(commands.at(-1).code, 0)
  assert.equal(commands.at(-1).flags, (1 << 20) | (1 << 17))
  await act({ type: 'scroll', delta: 5 })
  assert.equal(commands.at(-1).lines, -5)
  await act({ type: 'drag', x: -145, y: 40, toX: 64, toY: 84 })
  assert.equal(commands.at(-1).x, -145)
  await act({ type: 'click', targetId: 'c', x: 666, y: 666 })
  assert.equal(commands.at(-1).x, undefined)
  await act({ type: 'focus', id: 'w2' })
  await driver.restore('w')
  assert.equal(commands.at(-1).type, 'restore')
  assert.equal(children.length, 1)
})

test('stale labels, malformed input and unknown actions never reach the native pipe', async t => {
  const { driver, commands } = fixture()
  t.after(() => driver.dispose())
  await driver.observe()
  for (const action of [
    { type: 'key', key: 'ctrl+control+p' }, { type: 'key', key: 'cmd+constructor' },
    { type: 'doubleClick', x: Number.NaN, y: 42 }, { type: 'click', targetId: 'changed' },
    { type: 'focus', id: 'old' }, { type: 'scroll', delta: Number.POSITIVE_INFINITY },
    { type: 'type', text: 'a'.repeat(4097) }, { type: 'shell' }, { type: 'key', windowId: 'other', key: 'tab' },
  ]) await assert.rejects(driver.act({ windowId: 'w', ...action }), /PILOT_/)
  await assert.rejects(driver.restore('w2'), /WINDOW_CHANGED/)
  assert.equal(commands.length, 1)
})

test('macOS focus grants are not interchangeable with control observations and survive planned helper rotation', async t => {
  const { driver, commands, children } = fixture()
  t.after(() => driver.dispose())
  await assert.rejects(driver.focusWindow('3:abc'), /PILOT_INVALID_WINDOW/)
  for (let i = 0; i < 47; i++) await driver.observe()
  await assert.rejects(driver.focusWindow('w2'), /PILOT_INVALID_WINDOW/)
  assert.deepEqual(await driver.listWindows(), [{ id: '3:abc', app: '页面', title: '文档' }])
  assert.equal(children.length, 2)
  assert.deepEqual(await driver.focusWindow('3:abc'), { ok: true })
  assert.equal(children.length, 2)
  assert.deepEqual(commands.at(-1), { type: 'focusWindow', id: '3:abc', seq: 49, excludePid: 4 })
  await assert.rejects(driver.focusWindow('3:abc'), /PILOT_INVALID_WINDOW/)
  await driver.listWindows()
  driver.stop()
  await assert.rejects(driver.focusWindow('3:abc'), /PILOT_INVALID_WINDOW/)
})

test('abort closes helper before its next commit; late checkpoints cannot reach replacement', async () => {
  const { driver, children } = fixture()
  await driver.observe()
  const a = new AbortController()
  const action = { type: 'move', x: 20, y: 20, windowId: 'w' }
  const moving = driver.act(action, { signal: a.signal })
  await assert.rejects(driver.observe(), /BUSY/)
  a.abort()
  await assert.rejects(moving, { name: 'AbortError' })
  assert.ok(children[0].stdin.writableEnded)
  await driver.observe()
  const next = driver.act(action)
  children[0].reply({ ready: true })
  children[1].reply({ error: 'PILOT_TARGET_CHANGED' })
  await assert.rejects(next, /TARGET_CHANGED/)
  const last = driver.act(action)
  driver.stop()
  await assert.rejects(last, { name: 'AbortError' })
  driver.dispose()
  await assert.rejects(driver.observe(), /DISPOSED/)
})

// Execute the *actual* native script's JS logic with synthetic AX elements,
// without posting any real event, requesting Accessibility or accessing a Mac.
function nativeFixture() {
  const app = { AXTitle: '表格' }
  const button = { AXRole: 'AXButton', AXTitle: '工具', AXPosition: { x: -50, y: 20 }, AXSize: { width: 40, height: 20 } }
  const secret = { ...button, AXRole: 'AXTextField', AXSubrole: 'AXSecureTextField', AXTitle: '密文' }
  const offscreen = { ...button, AXTitle: '窗外', AXPosition: { x: 1400, y: 300 } }
  const win = { AXTitle: '工作簿', AXRole: 'AXWindow', AXChildren: [button, secret, offscreen],
    AXPosition: { x: -180, y: 10 }, AXSize: { width: 360, height: 400 } }
  button.AXWindow = win
  Object.assign(app, { AXFocusedWindow: win, AXWindows: [win], AXFocusedUIElement: button })
  const current = { processIdentifier: 3 }
  const events = []
  const $ = Object.assign(x => ({ dataUsingEncoding: () => ({ bytes: x }) }), {
    NSFileHandle: { fileHandleWithStandardInput: {}, fileHandleWithStandardOutput: {} },
    NSWorkspace: { sharedWorkspace: { frontmostApplication: current, runningApplications: { js: [] } } },
    NSRunLoop: { currentRunLoop: { runUntilDate() {} } },
    NSDate: { dateWithTimeIntervalSinceNow: () => null },
    NSThread: { sleepForTimeInterval() {} },
    NSMutableData: { dataWithLength() { const bytes = {}; return { bytes, mutableBytes: bytes } } },
    NSValue: { valueWithBytesObjCType: bytes => ({ pointValue: bytes.v, sizeValue: bytes.v }) },
    AXIsProcessTrusted: () => true, AXUIElementCreateApplication: () => app,
    AXUIElementCreateSystemWide: () => ({}), AXUIElementSetMessagingTimeout() {},
    AXUIElementCopyAttributeValue(el, name, ref) {
      assert.notEqual(name, 'AXValue')
      if (!(name in el)) return -1
      ref[0] = typeof el[name] === 'object' ? el[name] : { js: el[name] }
      return 0
    },
    AXUIElementCopyAttributeValues(el, name, from, count, ref) {
      ref[0] = { js: (el[name] ?? []).slice(from, from + count) }
      return 0
    },
    AXValueGetValue(value, kind, bytes) { bytes.v = value; return true },
    AXUIElementPerformAction(el, action) { events.push(action); return 0 },
    AXUIElementCopyElementAtPosition(desktop, x, y, ref) { ref[0] = button; return 0 },
    NSRunningApplication: { runningApplicationWithProcessIdentifier(pid) {
      return { activateWithOptions() { current.processIdentifier = pid; return true } }
    } },
    CFEqual: (a, b) => a === b,
    CGPointMake: (x, y) => ({ x, y }),
    CGEventCreateMouseEvent: (_, kind) => ({ kind }),
    CGEventSetIntegerValueField() {},
    CGEventCreateKeyboardEvent: (_, code, down) => ({ code, down }),
    CGEventSetFlags() {},
    CGEventKeyboardSetUnicodeString(event, length, bytes) { event.text = bytes },
    CGEventPost(_, event) { events.push(event) },
  })
  const context = { $, ObjC: { import() {}, bindFunction() {} }, Ref: () => [] }
  vm.runInNewContext(macProgram, context)
  context.checkpoint = () => {}
  const send = request => context.dispatch({ excludePid: 4, ...request })
  return { $, send, button, secret, events, app, current, context }
}

test('native path verifies the live control signature, excludes password fields, and prefers AXPress', () => {
  const { $, send, button, events, current } = nativeFixture()
  const { window, controls } = send({ type: 'observe' })
  assert.equal(controls.length, 1)
  assert.equal(controls[0].x, -50)
  const request = { type: 'click', windowId: window.id, targetId: controls[0].id }
  send(request)
  assert.deepEqual(events, ['AXPress'])
  button.AXTitle = '另一个目标'
  assert.throws(() => send(request), /TARGET_CHANGED/)
  current.processIdentifier = 9
  assert.throws(() => send(request), /WINDOW_CHANGED/)
  assert.equal(send({ type: 'restore', id: window.id }).ok, false)
  current.processIdentifier = 4
  assert.throws(() => send({ type: 'observe' }), /NO_TARGET/)
  assert.equal(send({ type: 'restore', id: window.id }).ok, true)
  assert.equal(current.processIdentifier, 3)
  assert.equal(events.at(-1), 'AXRaise')
  $.AXIsProcessTrusted = () => false
  assert.throws(() => send({ type: 'observe' }), /MAC_ACCESSIBILITY/)
  assert.deepEqual(events, ['AXPress', 'AXRaise'])
})

test('native typing preserves surrogate pairs and refuses a focused protected field', () => {
  const { send, app, secret, events } = nativeFixture()
  const text = `${'中'.repeat(15)}🌷文`
  const req = { type: 'type', text, windowId: send({ type: 'observe' }).window.id }
  send(req)
  assert.deepEqual(events.filter(e => e.down).map(e => e.text), ['中'.repeat(15), '🌷文'])
  app.AXFocusedUIElement = secret
  assert.throws(() => send(req), /NO_TARGET/)
  assert.equal(events.length, 4)
})

test('native Mac discovery skips Clarvy, background agents, invalid and hidden windows; focus requires the original AX object', () => {
  const { $, send, app, current, events } = nativeFixture()
  current.processIdentifier = 4 // The frontmost app is Clarvy itself.
  $.NSWorkspace.sharedWorkspace.runningApplications.js = [
    { processIdentifier: 4, activationPolicy: 0 },
    { processIdentifier: 5, activationPolicy: 1 },
    { processIdentifier: 3, activationPolicy: 0 },
  ]
  const win = app.AXFocusedWindow
  app.AXWindows.push({ ...win, AXTitle: '隐藏', AXHidden: true }, { AXTitle: '无几何' })
  const discover = () => send({ type: 'listWindows' }).windows
  const windows = discover()
  assert.equal(windows.length, 1)
  const { id, title, bounds } = windows[0]
  assert.match(id, /^3:/)
  assert.equal(title, '工作簿')
  assert.equal(bounds.x, -180)
  assert.equal(current.processIdentifier, 4)
  assert.deepEqual(events, [])
  const focus = () => send({ type: 'focusWindow', id })
  app.AXWindows[0] = { ...win }
  assert.throws(focus, /PILOT_INVALID_WINDOW/)
  assert.equal(current.processIdentifier, 4)
  app.AXWindows = [win, { ...win }]
  assert.equal(discover().length, 0)
  app.AXWindows = [win]
  discover()
  win.AXHidden = true
  assert.throws(focus, /PILOT_INVALID_WINDOW/)
  win.AXHidden = false
  discover()
  assert.equal(focus().ok, true)
  assert.equal(current.processIdentifier, 3)
  assert.deepEqual(events, ['AXRaise'])
  assert.throws(focus, /PILOT_INVALID_WINDOW/)
  $.AXIsProcessTrusted = () => false
  assert.throws(discover, /PILOT_MAC_ACCESSIBILITY/)
})

test('native Mac rejects protected controls identified only by role for keys and raw coordinates', () => {
  const { $, send, app, events } = nativeFixture()
  const windowId = send({ type: 'observe' }).window.id
  const secure = { AXRole: 'AXSecureTextField', AXWindow: app.AXFocusedWindow }
  app.AXFocusedUIElement = secure
  $.AXUIElementCopyElementAtPosition = (_, x, y, ref) => { ref[0] = secure; return 0 }
  assert.throws(() => send({ type: 'key', windowId, code: 36, flags: 0 }), /PILOT_NO_TARGET/)
  assert.throws(() => send({ type: 'click', windowId, x: -45, y: 22 }), /PILOT_NO_TARGET/)
  assert.deepEqual(events, [])
})

test('Mac opt-in text receipt checks the exact edit locally, never returns values or acknowledges unrelated changes', () => {
  const { $, send, app, button, context } = nativeFixture()
  const windowId = send({ type: 'observe' }).window.id
  const input = { AXRole: 'AXTextArea', AXValue: 'private  tail' }
  app.AXFocusedUIElement = input
  const get = $.AXUIElementCopyAttributeValue
  let reads = 0
  $.AXUIElementCopyAttributeValue = (el, key, out) => {
    if (key !== 'AXValue') return get(el, key, out)
    assert.equal(el, input)
    reads++
    out[0] = { js: el.AXValue }
    return 0
  }
  const req = { type: 'type', text: '输入🙂', windowId, verifyInput: true }
  $.CGEventPost = (_, event) => { if (event.down) input.AXValue = `private ${event.text} tail` }
  const receipt = send(req)
  assert.equal(JSON.stringify(receipt), '{"ok":true,"inputVerified":true}')
  assert.equal(reads, 2)
  assert.equal(send(req).inputVerified, undefined) // Already existed, no change.
  $.CGEventPost = () => { input.AXValue = 'other edit 输入🙂 tail' }
  assert.equal(send(req).inputVerified, undefined)
  $.CGEventPost = () => { app.AXFocusedUIElement = button }
  assert.equal(send(req).inputVerified, undefined)
  app.AXFocusedUIElement = input
  input.AXNumberOfCharacters = 20000
  const previous = reads
  assert.equal(send(req).inputVerified, undefined)
  assert.equal(reads, previous)
  assert.equal(context.inserted('abc', 'axc', 'x'), true) // Selection replacement.
  assert.equal(context.inserted('aaa', 'aaaa', 'a'), true)
  assert.equal(context.inserted('abc', 'abc', 'b'), false)
  assert.equal(context.inserted('abc', 'axdyc', 'x'), false)
  assert.equal(context.inserted('abc', 'ac', 'b'), false)
})

test('native drag releases the button even when interrupted mid-movement', () => {
  const { send, context, events } = nativeFixture()
  const windowId = send({ type: 'observe' }).window.id
  let checks = 0
  context.checkpoint = () => { if (++checks === 3) throw new Error('stop') }
  assert.throws(() => send({ type: 'drag', windowId, x: -10, y: 21, toX: -20, toY: 34 }), /stop/)
  assert.deepEqual(events.map(e => e.kind), [5, 1, 6, 2])
})

test('native macOS sets 0.3s AX messaging timeout on app.root and detects password fields past control truncation', () => {
  const { $, send, app, secret } = nativeFixture()
  const timeouts = []
  $.AXUIElementSetMessagingTimeout = (el, sec) => { timeouts.push([el, sec]) }
  // Build a large tree exceeding the 120-control / 480-node cap with a password box placed after the cap.
  const win = app.AXFocusedWindow
  const makeBtn = i => ({ AXRole: 'AXButton', AXTitle: `按钮${i}`, AXPosition: { x: -100, y: 20 + i }, AXSize: { width: 40, height: 12 } })
  const fillerGroups = Array.from({ length: 10 }, (_, g) => ({
    AXRole: 'AXGroup',
    AXChildren: Array.from({ length: 55 }, (_, i) => makeBtn(g * 55 + i)),
  }))
  const lateForm = { AXRole: 'AXGroup', AXChildren: [secret] }
  win.AXChildren = [...fillerGroups, lateForm]
  // Enumerate a second running app too so we verify app.root timeout is applied to background apps as well.
  const bgApp = { AXTitle: '后台应用', AXWindows: [] }
  const origCreate = $.AXUIElementCreateApplication
  $.AXUIElementCreateApplication = pid => (pid === 99 ? bgApp : origCreate(pid))
  $.NSWorkspace.sharedWorkspace.runningApplications = { js: [{ activationPolicy: 0, processIdentifier: 99 }] }

  const res = send({ type: 'observe' })
  assert.ok(timeouts.some(([el, sec]) => el === app && sec === 0.3))
  assert.ok(timeouts.some(([el, sec]) => el === bgApp && sec === 0.3))
  assert.equal(res.partial, true)
  assert.equal(res.protectedInput, true)

  // Also verify focused secure element is detected immediately even when nested in a sheet.
  win.AXChildren = fillerGroups
  win.AXSheets = [{ AXRole: 'AXSheet', AXChildren: [secret] }]
  const sheetRes = send({ type: 'observe' })
  assert.equal(sheetRes.protectedInput, true)
  assert.equal(sheetRes.partial, true)
})

test('macOS compiles and starts the bundled JXA before an immediate EOF', { skip: process.platform !== 'darwin' }, async t => {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'pilot-mac-'))
  t.after(() => rm(temp, { recursive: true, force: true }))
  for (const [exe, extra] of [['osacompile', ['-o', path.join(temp, 'driver.scpt')]], ['osascript', []]]) {
    const proc = spawnSync(`/usr/bin/${exe}`, [...extra, '-l', 'JavaScript', '-e', macProgram],
      { input: '00000000', timeout: 10000, encoding: 'utf8' })
    assert.equal(proc.status, 0, proc.stderr)
  }
})
