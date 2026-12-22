import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createPilotSession } from '../src/pilot/session.mjs'
import { createWorkflowStore, recipe } from '../src/pilot/workflows.mjs'
import { marksByDisplay, barBounds } from '../src/pilot/geometry.mjs'

const item = (id, name, x = 10) => ({ id, name, role: 'button', x, y: 0, width: 40, height: 20 })
function fixture(overrides = {}) {
  const actions = [], paints = [], state = {}, records = new Map()
  const obs = { window: { id: 'a', app: 'Editor' }, controls: [item('1', '文件'), item('2', '设置')], windows: [
    { id: 'a', title: 'Editor', app: 'Editor' }, { id: 'b', title: '表格', app: 'Excel' },
  ] }
  const driver = {
    observe: async () => structuredClone(obs),
    async act(action) {
      actions.push(action)
      if (action.type === 'focus') obs.window = obs.windows.find(w => w.id === action.id)
      return { ok: true }
    },
    stop() {}, dispose() {},
  }
  const assistant = createPilotSession({
    driver, paint: data => paints.push(data), update: data => Object.assign(state, data),
    store: {
      list: async () => [...records.keys()],
      save: async (name, steps) => [...records.set(name, steps).keys()],
      get: async key => records.get(key),
      forget: async name => { records.delete(name); return [...records.keys()] },
    },
    confirm: async () => false, wait: async () => {}, ...overrides,
  })
  return { assistant, driver, actions, paints, state, records, obs }
}

test('tracks controls by identity, relocates marks, invalidates stale window and number', async () => {
  const { assistant, obs, actions, paints, state } = fixture()
  await assistant.run('显示编号')
  assert.deepEqual(paints.at(-1).map(c => c.label), ['1', '2'])
  obs.controls[1].x = 510
  await assistant.refresh()
  assert.equal(paints.at(-1)[1].x, 510)
  await assistant.run('点击 2')
  assert.equal(actions[0].x, 530)
  await assistant.run('点击 2')
  assert.equal(state.phase, 'error')
  await assistant.run('显示编号')
  obs.window.id = 'other'
  await assistant.run('点击 1')
  assert.equal(actions.length, 1)
  await assistant.run('圈出设置')
  obs.controls[1].name = '其他'
  await assistant.refresh()
  assert.deepEqual(paints.at(-1), [])
})

test('a compound local instruction gets fresh controls and restores focus across apps', async () => {
  const { assistant, actions } = fixture()
  await assistant.run('显示编号，再点击 2')
  await assistant.run('清除标注，然后点文件')
  await assistant.run('切换到 Excel，然后点文件，然后输入“季度，汇总”')
  assert.deepEqual(actions.map(a => [a.type, a.windowId]), [
    ['click', 'a'], ['click', 'a'], ['focus', 'a'], ['click', 'b'], ['type', 'b'],
  ])
  assert.equal(actions.at(-1).text, '季度，汇总')
})

test('chooser preserves the intended step, translates control roles to Chinese, and rejects a disappearing duplicate', async () => {
  const { assistant, obs, state, actions } = fixture()
  obs.controls.push(item('3', '设置', 80))
  await assistant.run('点击设置，然后向下滚动')
  assert.equal(state.choices[0].name, '设置 · 按钮')
  assert.equal(state.choices[1].name, '设置 · 按钮')
  const first = state.choices[1].id
  await assistant.select(first)
  assert.equal(actions[0].targetId, '3')
  assert.equal(actions[1].type, 'scroll')
  await assistant.run('点击设置')
  const next = state.choices[1].id
  obs.controls.pop()
  await assistant.select(first)
  await assistant.select(next)
  assert.equal(state.phase, 'error')
  assert.equal(actions.length, 2)
})

test('sleeping step interrupted by the operator can resume only in its original window', async () => {
  let paused = true
  const { assistant, obs, actions, state } = fixture({ wait: async () => {
    if (paused) assistant.stop()
  } })
  await assistant.run('点击文件，然后点击设置')
  assert.equal(actions.length, 1)
  assert.equal(state.phase, 'paused')
  paused = false
  obs.window.id = 'other'
  await assistant.run('继续')
  assert.equal(state.phase, 'error')
  assert.equal(actions.length, 1)
})

test('superseded plan cannot dispatch, stale cloud plans cannot cross windows or resume without approval', async () => {
  let publish
  const gate = new Promise(resolve => { publish = resolve })
  let started
  const ready = new Promise(resolve => { started = resolve })
  const { assistant, actions, obs, state } = fixture({
    plan: async () => { started(); return gate }, confirm: async () => { assistant.stop(); return true },
  })
  const old = assistant.run('帮我处理界面里的导航')
  await ready
  await assistant.run('点击设置')
  publish({ steps: [{ type: 'click', target: '文件' }] })
  await old
  assert.deepEqual(actions.map(a => a.targetId), ['2'])
  await assistant.run('帮我处理界面里的导航')
  assert.equal(state.phase, 'paused')
  await assistant.run('继续')
  assert.equal(actions.length, 1)
  const changed = fixture({ plan: async () => {
    changed.obs.window.id = 'switched'
    return { steps: [{ type: 'mark', target: '文件' }] }
  } })
  await changed.assistant.run('需要协助')
  assert.equal(changed.state.phase, 'error')
  assert.equal(obs.window.id, 'a')
})

test('Excel correction and undo have application context; direct launch works with no target', async () => {
  const apps = []
  const { assistant, obs, actions, driver, state } = fixture({ platform: 'win32', launch: async app => apps.push(app) })
  obs.window.app = 'EXCEL'
  await assistant.run('按完成率从高到低排序')
  await assistant.run('低于80%的标黄')
  await assistant.run('不对，改成90%')
  await assistant.run('再加一列进度条')
  await assistant.run('撤销上一步')
  assert.deepEqual(actions.map(a => a.op), ['sort', 'highlight', 'highlight', 'bars', 'undo'])
  assert.equal(actions[2].threshold, 90)
  driver.observe = async () => { throw new Error('PILOT_NO_TARGET') }
  await assistant.run('打开记事本')
  assert.deepEqual(apps, ['记事本'])
  assert.equal(state.phase, 'done')
})

test('workflow persists semantic references only; execution re-queries elements', async () => {
  const { assistant, actions, obs, records, state } = fixture()
  await assistant.run('点击文件，然后点设置')
  await assistant.run('记住流程「日常」')
  assert.equal(records.size, 1)
  assert.equal(records.get('日常')[0].targetId, undefined)
  obs.controls[0].id = 'new'
  await assistant.run('执行流程「日常」')
  assert.equal(actions[2].targetId, 'new')
  await assistant.run('输入“私人文字”')
  await assistant.run('记住流程「私人」')
  assert.equal(state.phase, 'error')
  assert.equal(records.size, 1)
  await assistant.forget('日常')
  assert.equal(records.size, 0)
  assert.equal(recipe([{ type: 'click', target: '#1' }]), null)
})

test('disk workflow store serializes mutations, reopens encrypted data, refuses plaintext fallback', async t => {
  const root = await mkdtemp(join(tmpdir(), 'pilot-flow-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const safeStorage = {
    isEncryptionAvailable: () => true,
    encryptString: s => Buffer.from(s).reverse(),
    decryptString: b => b.reverse().toString(),
  }
  const store = createWorkflowStore({ root, safeStorage })
  const action = [{ type: 'click', target: 'settings', rawValue: 'DO_NOT_STORE' }]
  await Promise.all(['one', 'two'].map(name => store.save(name, action)))
  assert.deepEqual(await store.list(), ['one', 'two'])
  const next = createWorkflowStore({ root, safeStorage })
  assert.deepEqual(await next.get('one'), [{ type: 'click', target: 'settings' }])
  const disk = await readFile(join(root, 'pilot-workflows.v1'))
  assert.equal(disk.includes('settings'), false)
  await next.forget('two')
  assert.deepEqual(await store.list(), ['one'])
  safeStorage.isEncryptionAvailable = () => false
  await assert.rejects(store.save('three', action), /PILOT_STORAGE/)
})

test('DIP translation clips negative display origins and keeps resizing bottom anchored', () => {
  const left = { id: 1, bounds: { x: -800, y: 0, width: 800, height: 600 } }
  const main = { id: 2, bounds: { x: 0, y: 0, width: 1024, height: 800 } }
  const screen = { getAllDisplays: () => [left, main], screenToDipPoint: p => ({ x: Math.floor(p.x / 2), y: Math.floor(p.y / 2) }) }
  const result = marksByDisplay(screen, [{ x: -20, y: 60, width: 40, height: 60 }], 'win32')
  assert.equal(result.get(1).marks[0].x, 790)
  assert.equal(result.get(2).marks[0].width, 10)
  assert.equal(result.get(2).marks[0].height, 30)
  const bar = barBounds(left.bounds, 84)
  const larger = barBounds(left.bounds, 380, bar)
  assert.equal(bar.y + bar.height, larger.y + larger.height)
})

test('multi-utterance recording replays Excel intent and the amended threshold, never raw text', async () => {
  const { assistant, obs, actions, records } = fixture({ platform: 'win32' })
  obs.window.app = 'EXCEL'
  await assistant.run('开始录制流程')
  await assistant.run('按完成率从高到低排序')
  await assistant.run('低于80%的标黄')
  await assistant.run('不对，改成90%')
  await assistant.run('再加一列进度条')
  await assistant.run('记住流程「复盘」')
  assert.equal(records.get('复盘').at(-2).threshold, 90)
  await assistant.run('执行流程「复盘」')
  assert.equal(actions.at(-1).op, 'bars')
  await assistant.run('开始录制流程')
  await assistant.run('输入“个人数据”')
  await assistant.run('记住流程「打字」')
  assert.equal(records.has('打字'), false)
})

test('local shortcuts confirm high-risk purchases, trash drags, and permanent delete keys while leaving normal enter/paste frictionless', async () => {
  const prompted = []
  const { assistant, obs, actions } = fixture({
    confirm: async ({ detail }) => { prompted.push(detail); return false },
  })
  obs.controls.push(item('3', '购买'), item('4', '回收站', 120))
  await assistant.run('点击购买')
  await assistant.run('把文件拖到回收站')
  await assistant.run('按 Shift+Delete')
  assert.deepEqual(prompted, ['点击 购买', '拖动 文件 到 回收站', '按键 shift+delete'])
  assert.equal(actions.length, 0)
  // Routine keys execute smoothly without confirmation dialogs.
  await assistant.run('按回车')
  await assistant.run('粘贴')
  assert.equal(prompted.length, 3)
  assert.deepEqual(actions.map(a => a.key), ['enter', 'primary+v'])
})
