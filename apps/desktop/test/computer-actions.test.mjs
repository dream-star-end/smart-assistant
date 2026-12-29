import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { createComputerController } from '../src/pilot/computer.mjs'
import { createWindowCapture } from '../src/pilot/observe-image.mjs'

function request(args, options) {
  return { id: randomUUID(), type: 'clarvy:computer', phase: 'prepare', sessionId: 'session-a',
    turnKey: 'turn-a', toolUseId: randomUUID(), args, ...options }
}
function execute({ args: _args, ...fields }, overrides) { return { ...fields, phase: 'execute', ...overrides } }
function inspect(reply) {
  assert.equal(reply.ok, true, reply.message)
  assert.equal(reply.result.isError, false)
  return JSON.parse(reply.result.content[0].text)
}
const win = (id, app) => ({ id, title: '私人标题：user@example.test', app, bounds: { x: 80, y: 60, width: 300, height: 200 } })
const button = (name, x = 100) => ({ name, id: `native-${x}`, role: 'button', x, y: 100, width: 30, height: 24 })

function rig(options = {}) {
  const windows = [win('123:456', 'Notepad'), win('333:444', 'msedge')]
  const source = { window: windows[0], controls: [button('编辑'), button('发送', 160)], windows, activity: 8 }
  const sent = []
  const marks = []
  let captures = 0
  let pixels = 'private jpeg'
  let clock = 1
  const driver = {
    async listWindows() { return structuredClone(windows) },
    async focusWindow(id) {
      sent.push({ focus: id })
      source.window = windows.find(w => w.id === id)
      return { ok: true }
    },
    async observe() {
      if (!source.window) throw new Error('PILOT_NO_TARGET')
      return structuredClone(source)
    },
    async act(action, { signal }) {
      sent.push(action)
      if (options.act) return options.act(action, source, signal)
      source.controls[0].checked = !source.controls[0].checked
      source.activity++
      return { ok: true }
    },
    stop() {},
    dispose() {},
  }
  const capture = createWindowCapture({
    platform: 'win32', consent: async () => true,
    desktopCapturer: {
      async getSources({ types }) {
        captures++
        assert.deepEqual(types, ['window'])
        return windows.map(w => ({
          id: `window:${w.id.split(':')[1]}:0`,
          thumbnail: { isEmpty: () => false, getSize: () => ({ width: 300, height: 200 }), toJPEG: () => Buffer.from(pixels) },
        }))
      },
    },
  })
  const controller = createComputerController({
    driver, platform: 'win32', now: () => clock, wait: async () => {}, capture,
    paint: items => marks.push(items),
    launch: async app => {
      sent.push({ launch: app })
      source.window = windows[0]
      return { ok: true }
    },
  })
  async function run(args, reason = null, options = {}) {
    const message = request(args, options)
    const prepared = await controller.prepare(message)
    assert.equal(prepared.ok, true, prepared.message)
    assert.equal(prepared.approval?.reason ?? null, reason)
    return inspect(await controller.execute(execute(message)))
  }
  return { source, windows, driver, controller, run, sent, marks, get captures() { return captures },
    changeImage() { pixels = 'changed' }, advance(ms) { clock += ms } }
}

test('open/list/focus from no foreground: returns cleaned active title, never native id or other app data', async () => {
  const r = rig()
  r.source.window = null
  r.windows.push(win('99:77', '1Password'))
  const observe = request({ action: 'observe' })
  const rejected = await r.controller.prepare(observe)
  assert.equal(rejected.ok, false)
  assert.equal(rejected.approval, undefined)
  assert.match(rejected.message, /Computer\.list.*Computer\.open.*不要求用户/)
  const listed = await r.run({ action: 'list' }, 'computer-access')
  assert.deepEqual(listed.windows, [{ ref: 'w1', app: 'Notepad' }, { ref: 'w2', app: 'msedge' }])
  const focus = await r.run({ action: 'focus', frame: listed.frame, ref: 'w2' }, 'computer-access')
  assert.equal(focus.window.app, 'msedge')
  assert.equal(focus.window.title, '私人标题：user@example.test')
  r.source.window = null
  const opened = await r.run({ action: 'open', app: '记事本' }, 'computer-access')
  assert.equal(opened.window.app, 'Notepad')
  assert.equal(opened.window.title, '私人标题：user@example.test')
  assert.doesNotMatch(JSON.stringify([focus, opened]), /native-|123:456|333:444/)
  await r.run({ action: 'focus', app: 'Edge' })
  assert.deepEqual(r.sent, [{ focus: '333:444' }, { launch: '记事本' }, { focus: '333:444' }])
})

test('list and focus bind the exact identity; a changed title or duplicate app is not retargeted', async () => {
  const r = rig()
  const { frame } = await r.run({ action: 'list' }, 'computer-access')
  const req = request({ action: 'focus', frame, ref: 'w2' })
  assert.equal((await r.controller.prepare(req)).approval.reason, 'computer-access')
  r.windows[1].title = 'another'
  assert.equal((await r.controller.execute(execute(req))).ok, false)
  r.windows.push(win('55:77', 'msedge'))
  assert.match((await r.controller.prepare(request({ action: 'focus', app: 'Edge' }))).message, /多个/)
  assert.deepEqual(r.sent, [])
})

test('app grant is session bound; ordinary Edit/Text/@ visible while secrets and OS handles stay private', async () => {
  const r = rig()
  r.source.controls.push(
    button('user@example.test', 220),
    { ...button('搜索框', 260), role: 'edit' },
    { ...button('1234567', 300), role: 'StaticText' },
    { ...button('sk-live-12345678', 340), role: 'edit' },
  )
  const observed = await r.run({ action: 'observe' }, 'computer-access')
  assert.deepEqual(observed.controls.map(c => c.name), ['编辑', '发送', 'user@example.test', '搜索框', '1234567'])
  for (const id of [{ sessionId: 'other' }, { turnKey: 'other' }]) {
    const msg = request({ action: 'click', ref: 'c1', frame: observed.frame }, id)
    assert.equal((await r.controller.prepare(msg)).ok, false)
  }
  await r.run({ action: 'observe' }, null, { turnKey: 'new' })
  await r.run({ action: 'observe' }, 'computer-access', { sessionId: 'other' })
  r.controller.stop()
  await r.run({ action: 'observe' }, 'computer-access')
})

test('every native mutation is prepared once, args cannot change, new observations invalidate prior references', async () => {
  const r = rig()
  const { frame } = await r.run({ action: 'observe' }, 'computer-access')
  const msg = request({ action: 'click', ref: 'c1', frame })
  assert.deepEqual(await r.controller.prepare(msg), { ok: true, approval: null })
  msg.args.ref = 'c2'
  assert.equal(r.sent.length, 0)
  const after = inspect(await r.controller.execute(execute(msg)))
  assert.equal(r.sent[0].targetId, r.source.controls[0].id)
  assert.equal(after.controls[0].checked, true)
  assert.notEqual(after.frame, frame)
  assert.equal((await r.controller.execute(execute(msg))).ok, false)
  assert.equal((await r.controller.prepare(msg)).ok, false)
  assert.equal((await r.controller.prepare(request(msg.args))).ok, false)
  assert.equal(r.sent.length, 1)
})

test('rejects modified execute, guessed identity, cancellation, concurrent requests and expired preparations', async () => {
  const r = rig()
  const { frame } = await r.run({ action: 'observe' }, 'computer-access')
  for (const overrides of [{ args: {} }, { sessionId: 'other' }, { toolUseId: 'other' }, { turnKey: 'other' }]) {
    const msg = request({ action: 'click', frame, ref: 'c2' })
    assert.equal((await r.controller.prepare(msg)).approval.reason, 'computer-critical')
    assert.equal((await r.controller.prepare(request({ action: 'list' }))).ok, false)
    assert.equal((await r.controller.execute(execute(msg, overrides))).ok, false)
    assert.equal((await r.controller.execute(execute(msg))).ok, false)
  }
  const denied = request({ action: 'open', app: '记事本' })
  await r.controller.prepare(denied)
  r.controller.cancel(denied.id)
  assert.equal((await r.controller.execute(execute(denied))).ok, false)
  const timed = request({ action: 'open', app: '记事本' })
  await r.controller.prepare(timed)
  r.advance(190000)
  assert.equal((await r.controller.execute(execute(timed))).ok, false)
  assert.equal(r.sent.length, 0)
})

test('one-time high-risk decisions, scoped keyboard approval and safe summaries', async () => {
  const r = rig()
  const { frame } = await r.run({ action: 'observe' }, 'computer-access')
  const msg = request({ action: 'type', text: 'private input', frame })
  const { approval } = await r.controller.prepare(msg)
  assert.equal(approval.reason, 'computer-risk')
  assert.doesNotMatch(approval.summary, /private|example|user/)
  const a = inspect(await r.controller.execute(execute(msg)))
  const b = await r.run({ action: 'key', key: 'primary+v', frame: a.frame }, 'computer-risk')
  const c = await r.run({ action: 'key', key: 'enter', frame: b.frame }, 'computer-critical')
  const d = await r.run({ action: 'drag', ref: 'c1', to: 'c2', frame: c.frame }, 'computer-critical')
  assert.equal(r.sent[3].toX, 175)
  await r.run({ action: 'click', ref: 'c2', frame: d.frame }, 'computer-critical')
  assert.equal(r.sent.length, 5)
})

test('application metadata and keyboard/mouse payloads never accept commands, arbitrary keys or hidden fields', async () => {
  const r = rig()
  const { frame } = await r.run({ action: 'observe' }, 'computer-access')
  for (const args of [
    { action: 'open', app: 'cmd' }, { action: 'open', app: 'Firefox -private' },
    { action: 'open', app: 'notepad.exe' }, { action: 'focus', app: 'C:/Windows/cmd.exe' },
    { action: 'list', foo: true }, { action: 'exec', text: 'start' },
    { action: 'click', ref: 'c1', x: 1, y: 2, frame }, { action: 'mark', ref: 'c10', frame },
    { action: 'drag', ref: 'c1', to: 'c1', frame }, { action: 'scroll', delta: 0, frame },
    { action: 'key', key: 'primary+q', frame }, { action: 'type', frame, text: 'a\x00b' },
    { action: 'type', frame, text: 'password=secret' }, { action: 'type', frame, text: 'sk-ant-api03-1234567890' },
    { action: 'type', frame, text: 'Bearer eyJhbGciOiJIUzI1NiJ9' },
    { action: 'type', frame, text: '-----BEGIN RSA PRIVATE KEY-----\nMIIE' },
    { action: 'type', frame, text: 'x'.repeat(2001) },
    { action: 'click', x: 22, y: 199, frame }, { action: 'click', windowId: '123:456', ref: 'c1', frame },
  ]) assert.equal((await r.controller.prepare(request(args))).ok, false, args.action)
  assert.deepEqual(r.sent, [])
})

test('protected windows and newly focused secure fields block capture and all input', async () => {
  for (const protect of [
    obs => { obs.window.app = '1Password' }, obs => { obs.protectedInput = true },
    obs => { obs.controls.push({ ...button('secret'), secure: true }) },
  ]) {
    const r = rig()
    const { frame } = await r.run({ action: 'observe' }, 'computer-access')
    const msg = request({ action: 'screenshot', frame })
    assert.equal((await r.controller.prepare(msg)).approval.reason, 'computer-capture')
    protect(r.source)
    assert.equal((await r.controller.execute(execute(msg))).ok, false)
    assert.equal((await r.controller.prepare(request({ action: 'observe' }))).ok, false)
    assert.equal(r.captures, 0)
    assert.deepEqual(r.sent, [])
  }
})

test('separate screen grant, 0..1000 mapping and point policy; JPEG is not reused across windows', async () => {
  const r = rig()
  const { frame } = await r.run({ action: 'observe' }, 'computer-access')
  const msg = request({ action: 'screenshot', frame })
  const prepared = await r.controller.prepare(msg)
  assert.equal(prepared.approval.reason, 'computer-capture')
  assert.equal(r.captures, 0)
  const reply = await r.controller.execute(execute(msg))
  const screenshot = inspect(reply)
  assert.equal(reply.result.content[1].mimeType, 'image/jpeg')
  const mark = await r.run({ action: 'mark', frame: screenshot.frame, x: 500, y: 500 })
  assert.equal(r.marks[0][0].x, 218)
  assert.equal(r.sent.length, 0)
  await r.run({ action: 'clear' })
  assert.deepEqual(r.marks.at(-1), [])
  const shot = await r.run({ action: 'screenshot', frame: mark.frame })
  const after = await r.run({ action: 'doubleClick', frame: shot.frame, x: 300, y: 250 }, 'computer-critical')
  assert.deepEqual(r.sent[0], { type: 'doubleClick', windowId: '123:456', x: 170, y: 110 })
  const shot2 = await r.run({ action: 'screenshot', frame: after.frame })
  await r.run({ action: 'drag', frame: shot2.frame, x: 0, y: 0, toX: 1000, toY: 1000 }, 'computer-risk')
  assert.deepEqual(r.sent[1], { type: 'drag', windowId: '123:456', x: 80, y: 60, toX: 379, toY: 259 })
  // Changing tab/document title in the same window keeps the capture grant without re-prompting.
  r.source.window.title = 'another'
  const next = await r.run({ action: 'observe' })
  assert.equal(next.window.title, 'another')
  await r.run({ action: 'screenshot', frame: next.frame }, null)
  // Switching to a different window still requires its own capture grant.
  const other = await r.run({ action: 'focus', app: 'Edge' }, 'computer-access')
  await r.run({ action: 'screenshot', frame: other.frame }, 'computer-capture')
})

test('screen changes during decision and physical activity cancel a stale input before dispatch', async () => {
  for (const change of [r => r.source.activity++, r => r.source.controls.reverse(), r => r.changeImage()]) {
    const r = rig()
    const a = await r.run({ action: 'observe' }, 'computer-access')
    const b = await r.run({ action: 'screenshot', frame: a.frame }, 'computer-capture')
    const req = request({ action: 'click', frame: b.frame, x: 500, y: 500 })
    assert.equal((await r.controller.prepare(req)).approval.reason, 'computer-risk')
    change(r)
    assert.equal((await r.controller.execute(execute(req))).ok, false)
    assert.deepEqual(r.sent, [])
  }
})

test('restoring focus after approval tolerates the approval click but never a mutated target', async () => {
  for (const changed of [false, true]) {
    const r = rig()
    const { frame } = await r.run({ action: 'observe' }, 'computer-access')
    const req = request({ action: 'click', frame, ref: 'c2' })
    await r.controller.prepare(req)
    r.driver.restore = async id => {
      assert.equal(id, '123:456')
      r.source.activity++
      if (changed) r.source.controls[1].x++
      return { ok: true }
    }
    r.advance(170000)
    const reply = await r.controller.execute(execute(req))
    assert.equal(reply.ok, !changed)
    assert.equal(r.sent.length, changed ? 0 : 1)
  }
})

test('lost receipts and unchanged UI never count as success; observe allowed, no replay in the same turn', async () => {
  for (const act of [async () => ({ ok: true }), async () => { throw new Error('private') }]) {
    const r = rig({ act })
    const { frame } = await r.run({ action: 'observe' }, 'computer-access')
    const msg = request({ action: 'click', frame, ref: 'c1' })
    await r.controller.prepare(msg)
    assert.match((await r.controller.execute(execute(msg))).message, /可能已生效/)
    const after = await r.run({ action: 'observe' })
    assert.equal((await r.controller.prepare(request({ action: 'click', frame: after.frame, ref: 'c1' }))).ok, false)
    assert.equal(r.sent.length, 1)
  }
})

test('stop aborts an in-flight write, no subsequent observations or grants survive; dispose cannot resume', async () => {
  let resolve
  const ready = new Promise(done => { resolve = done })
  const r = rig({ act: async (_a, _obs, signal) => {
    resolve()
    await new Promise(done => signal.addEventListener('abort', done, { once: true }))
    return { ok: true }
  } })
  const { frame } = await r.run({ action: 'observe' }, 'computer-access')
  const req = request({ action: 'click', frame, ref: 'c1' })
  await r.controller.prepare(req)
  const running = r.controller.execute(execute(req))
  await ready
  r.controller.stop()
  assert.match((await running).message, /可能已生效/)
  await r.run({ action: 'observe' }, 'computer-access', { turnKey: 'next' })
  r.controller.dispose()
  assert.equal((await r.controller.prepare(request({ action: 'list' }))).ok, false)
})

test('local text receipt plus foreground re-check accepts an unchanged privacy-filtered accessibility tree', async () => {
  const r = rig({ act: async () => ({ ok: true, inputVerified: true }) })
  const { frame } = await r.run({ action: 'observe' }, 'computer-access')
  const after = await r.run({ action: 'type', text: '部署计划', frame }, 'computer-risk')
  assert.equal(r.sent[0].verifyInput, true)
  assert.match(after.status, /核实输入框/)
  assert.doesNotMatch(JSON.stringify(after), /部署计划/)
})

test('slow launch re-reads, never re-launches or emits the intervening foreground application', async () => {
  const r = rig()
  let reads = 0
  r.driver.observe = async () => {
    reads++
    if (reads < 3) throw new Error('PILOT_NO_TARGET')
    if (reads === 3) return { ...r.source, window: r.windows[1] }
    return r.source
  }
  const after = await r.run({ action: 'open', app: 'Notepad' }, 'computer-access')
  assert.equal(reads, 4)
  assert.equal(r.sent.length, 1)
  assert.equal(after.window.app, 'Notepad')
  assert.doesNotMatch(JSON.stringify(after), /msedge/)
})

test('unapproved low-risk actions still expire; no stale usage through a reused driver object', async () => {
  const r = rig()
  r.driver.observe = async () => r.source
  const { frame } = await r.run({ action: 'observe' }, 'computer-access')
  const req = request({ action: 'click', ref: 'c1', frame })
  await r.controller.prepare(req)
  r.source.controls[0].x++
  assert.equal((await r.controller.execute(execute(req))).ok, false)
  const next = await r.run({ action: 'observe' })
  r.advance(31000)
  assert.equal((await r.controller.prepare(request({ action: 'move', ref: 'c1', frame: next.frame }))).ok, false)
  assert.deepEqual(r.sent, [])
})

test('important actions use static categories even for raw points; no private button label enters the summary', async () => {
  for (const [name, category] of [['发送', '发送'], ['删除', '删除'], ['Pay', '支付'], ['Submit', '提交'], ['授 權', '授权']]) {
    const r = rig()
    r.source.controls[1].name = `${name} PrivateContent`
    const observed = await r.run({ action: 'observe' }, 'computer-access')
    const shot = await r.run({ action: 'screenshot', frame: observed.frame }, 'computer-capture')
    const msg = request({ action: 'click', x: 300, y: 250, frame: shot.frame })
    const { approval } = await r.controller.prepare(msg)
    assert.equal(approval.reason, 'computer-critical')
    assert.ok(approval.summary.includes(category))
    assert.doesNotMatch(approval.summary, /PrivateContent/)
    assert.match(approval.summary, /300, 250/)
    r.controller.cancel(msg.id)
    assert.deepEqual(r.sent, [])
  }
})

test('unnamed points show normalized positions including both drag endpoints', async () => {
  const r = rig()
  const observed = await r.run({ action: 'observe' }, 'computer-access')
  const shot = await r.run({ action: 'screenshot', frame: observed.frame }, 'computer-capture')
  const msg = request({ action: 'drag', x: 12, y: 34, toX: 956, toY: 999, frame: shot.frame })
  const { approval } = await r.controller.prepare(msg)
  assert.equal(approval.reason, 'computer-risk')
  assert.match(approval.summary, /12, 34.*956, 999/)
  r.controller.cancel(msg.id)
  assert.deepEqual(r.sent, [])
})

test('canvas-only change is described, not claimed as success; no post-action pixels leave the controller', async () => {
  for (const changed of [true, false]) {
    const r = rig({ act: async () => {
      if (changed) r.changeImage()
      return { ok: true }
    } })
    r.source.controls = []
    const observed = await r.run({ action: 'observe' }, 'computer-access')
    const shot = await r.run({ action: 'screenshot', frame: observed.frame }, 'computer-capture')
    const msg = request({ action: 'click', x: 500, y: 500, frame: shot.frame })
    assert.equal((await r.controller.prepare(msg)).approval.reason, 'computer-risk')
    const reply = await r.controller.execute(execute(msg))
    if (changed) {
      assert.match(inspect(reply).status, /画面有变化，结果未核实/)
      assert.equal(reply.result.content.length, 1)
    } else assert.match(reply.message, /可能已生效/)
    assert.equal(r.captures, 3)
    assert.equal(r.sent.length, 1)
  }
})

test('ordinary Edit/AXTextField/StaticText and >48 controls stay visible; password fields and sensitive titles stay protected', async () => {
  const r = rig()
  r.source.controls = [
    ...Array.from({ length: 105 }, (_, i) => ({
      name: i === 0 ? '地址栏' : i === 1 ? '4200000' : `条目${i + 1}`,
      id: `native-item-${i + 1}`,
      role: i === 0 ? 'AXTextField' : i === 1 ? 'AXStaticText' : 'button',
      x: 10 + i * 2, y: 10, width: 30, height: 20,
    })),
  ]
  const observed = await r.run({ action: 'observe' }, 'computer-access')
  assert.equal(observed.controls.length, 105)
  assert.equal(observed.controls[0].name, '地址栏')
  assert.equal(observed.controls[0].role, 'AXTextField')
  assert.equal(observed.controls[1].name, '4200000')
  assert.equal(observed.controls[1].role, 'AXStaticText')
  assert.equal(observed.controls[104].ref, 'c105')
  // Clicking ref >= c100 works cleanly.
  const clicked = await r.run({ action: 'click', ref: 'c105', frame: observed.frame })
  assert.equal(r.sent[0].targetId, 'native-item-105')
  assert.ok(clicked.frame)

  // Sensitive window title (containing sk- key) is omitted instead of leaked.
  r.source.window.title = 'config sk-prod-1234567890 - Notepad'
  const cleanObs = await r.run({ action: 'observe' })
  assert.equal(cleanObs.window.title, undefined)

  // Password box still blocks observation.
  r.source.window.title = '登录'
  r.source.controls = [{ name: '密码', id: 'pw-1', role: 'AXTextField', x: 10, y: 10, width: 80, height: 24 }]
  assert.equal((await r.controller.prepare(request({ action: 'observe' }))).ok, false)
})

test('Computer.type allows URL, email, date, numbers, generic token word and multiline text; expanded keys work', async () => {
  const r = rig({
    act: async (action, source) => {
      source.controls[0].checked = !source.controls[0].checked
      source.activity++
      return action.type === 'type' ? { ok: true, inputVerified: true } : { ok: true }
    },
  })
  let current = await r.run({ action: 'observe' }, 'computer-access')
  const validPayloads = [
    'https://github.com/openclaude/v5/pull/2230',
    'alice@example.com',
    '20261229',
    'token usage: 1000000',
    '第一行内容\n第二行\t缩进',
    '{"quote":"你好「世界」"}',
  ]
  for (const text of validPayloads) {
    current = await r.run({ action: 'type', text, frame: current.frame }, 'computer-risk')
    assert.equal(r.sent.at(-1).text, text)
  }
  const expandedKeys = ['backspace', 'delete', 'space', 'home', 'end', 'pageup', 'pagedown', 'primary+z', 'primary+t', 'primary+w', 'primary+l']
  for (const key of expandedKeys) {
    current = await r.run({ action: 'key', key, frame: current.frame }, 'computer-risk')
    assert.equal(r.sent.at(-1).key, key)
  }
})

