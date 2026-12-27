import assert from 'node:assert/strict'
import test from 'node:test'

import { buildTrayMenuTemplate, tunnelStateLabel } from '../src/desktop-tray.mjs'

test('tray opens unified settings without a redundant computer menu', () => {
  const hidden = buildTrayMenuTemplate({
    windowVisible: false,
    onShow: () => {},
    onQuit: () => {},
  })
  assert.equal(hidden[0].label, '显示从简')
  assert.equal(hidden[1].type, 'separator')
  assert.equal(hidden[2].label, '设置…')
  assert.equal(hidden.at(-1).label, '退出从简')
})

test('computer state remains available to the tooltip but never adds another settings entry', () => {
  assert.equal(tunnelStateLabel('connecting'), '我的电脑：正在连接')
  assert.equal(tunnelStateLabel('registered'), '我的电脑：已连接')
  assert.equal(tunnelStateLabel('degraded'), '我的电脑：连接异常')
  assert.equal(tunnelStateLabel('offline'), '我的电脑：未开启')
  const menu = buildTrayMenuTemplate({
    windowVisible: true,
    tunnelState: 'registered',
    localModeEnabled: true,
    localMode: 'local',
  })
  assert.equal(menu[0].label, '隐藏从简')
  assert.equal(menu[2].label, '设置…')
  assert.equal(menu.some(item => item.label?.startsWith('我的电脑')), false)
  assert.equal(menu.filter((item) => item.type !== 'separator').length <= 7, true)
  assert.equal(menu.at(-1).label, '退出从简')
})
