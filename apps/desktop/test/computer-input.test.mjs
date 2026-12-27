import assert from 'node:assert/strict'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import { createComputerInput } from '../src/computer-input.mjs'
import { PINNED_APP_ORIGIN as origin } from '../src/security-policy.mjs'

function fixture() {
  const window = new EventTarget()
  const sent = []
  const state = { sessionId: 'active', showCount: 0 }
  const frame = {
    async executeJavaScript(code) {
      const document = { getElementById: () => ({ dataset: state }) }
      return runInNewContext(code, { window, document, location: { origin }, CustomEvent, setTimeout, clearTimeout })
    },
  }
  const page = { mainFrame: frame, getURL: () => origin, isDestroyed: () => false }
  const view = { origin, page, account: { user: '12', auth: 'NOT-FOR-PAGE' }, device: 'pc', enrollment: {} }
  const input = createComputerInput({ owner: () => view, show: () => { state.showCount++ } })
  window.addEventListener('clarvy:computer-input', ({ detail }) => {
    sent.push(detail)
    for (const requestId of ['forged', detail.requestId]) {
      window.dispatchEvent(new CustomEvent('clarvy:computer-receipt', {
        detail: { requestId, status: requestId === 'forged' ? 'sent' : 'staged', message: '已预填' },
      }))
    }
  })
  return { input, view, sent, state }
}

test('only current pinned chat receives literal input once; never transfer login or workspace identity material', async () => {
  const { input, sent, state } = fixture()
  const text = '打开计算器，输入 "</script> \u2028 \n"'
  const receipt = await input.submit({ text }, new AbortController().signal, input.capture())
  assert.equal(receipt.status, 'staged')
  assert.equal(state.showCount, 1)
  assert.equal(sent.length, 1)
  assert.equal(sent[0].text, text)
  assert.equal(sent[0].deviceId, 'pc')
  assert.equal(sent[0].account, '12')
  assert.doesNotMatch(JSON.stringify(sent), /NOT-FOR-PAGE/)
})

test('switching device, login, active conversation, navigation or cancelling never submits the old draft', async () => {
  for (const change of [
    ({ view }) => { view.account = { user: '12' } },
    ({ view }) => { view.device = 'new' },
    ({ view }) => { view.enrollment = {} },
    ({ state }) => { state.sessionId = 'other' },
    ({ view }) => { view.page.mainFrame = { ...view.page.mainFrame } },
    ({ view }) => { view.page.getURL = () => 'https://other.invalid' },
    (_f, ctrl) => ctrl.abort(),
  ]) {
    const f = fixture()
    const ctrl = new AbortController()
    const opened = f.input.capture()
    change(f, ctrl)
    assert.equal((await f.input.submit({ text: '不应发出' }, ctrl.signal, opened)).status, 'rejected')
    assert.equal(f.sent.length, 0)
  }
})
