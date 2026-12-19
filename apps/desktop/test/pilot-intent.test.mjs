import assert from 'node:assert/strict'
import test from 'node:test'
import { isStop, matchControls, needsStepConfirmation, parseIntent } from '../src/pilot/intent.mjs'

function expect(input, ...steps) {
  assert.deepEqual(parseIntent(input), steps, String(input))
}

test('Pilot shows and hides numbers, locates an element without clicking it', () => {
  for (const text of ['显示编号', '显示按钮编号', 'Show numbers.']) expect(text, { type: 'numbers' })
  for (const text of ['清除标注', '隐藏编号', 'Clear marks']) expect(text, { type: 'clear' })
  for (const text of ['导出按钮在哪里？', '请指出“导出”', '圈出「导出」按钮', '导出在哪儿呢？']) {
    expect(text, { type: 'mark', target: '导出', kind: 'circle' })
  }
  expect('Where is the Export button?', { type: 'mark', target: 'Export', kind: 'circle' })
  expect('请问输入框在哪儿？', { type: 'mark', target: '输入框', kind: 'circle' })
  expect('用箭头指向帮助', { type: 'mark', target: '帮助', kind: 'arrow' })
  expect('高亮搜索框', { type: 'mark', target: '搜索框', kind: 'box' })
})

test('Pilot accepts click, hover, drag, focus and scrolling with Chinese speech forms', () => {
  expect('请帮我先点一下设置按钮。', { type: 'click', target: '设置' })
  expect('双击「2026 报表」', { type: 'doubleClick', target: '2026 报表' })
  expect('把鼠标移到帮助', { type: 'move', target: '帮助' })
  expect('拖拽“文件”到“桌面”', { type: 'drag', target: '文件', to: '桌面' })
  expect('把编号3拖到第十二个', { type: 'drag', target: '#3', to: '#12' })
  expect('切换到 Excel 窗口', { type: 'focus', app: 'Excel' })
  expect('向下滚动', { type: 'scroll', delta: 3 })
  expect('往上滚五行', { type: 'scroll', delta: -5 })
  expect('scroll up 8 lines', { type: 'scroll', delta: -8 })
})

test('references to numbered overlays are separate from visible labels', () => {
  for (const text of ['点3', '点第3个', '点击编号 3', '点击３号', '点击三号按钮', 'click #3', 'click number 3']) {
    expect(text, { type: 'click', target: '#3' })
  }
  expect('点击第二十一个', { type: 'click', target: '#21' })
  expect('点击“3”', { type: 'click', target: '3' })
  for (const text of ['点击0', '点击#', '点击#-2', '点击编号 1 2', '点第十十个', '点击 10000']) expect(text)
})

test('keys use portable shortcuts or the requested native modifier, never arbitrary commands', () => {
  expect('全选，复制，再粘贴', ...['a', 'c', 'v'].map(k => ({ type: 'key', key: 'primary+' + k })))
  expect('复制并粘贴', { type: 'key', key: 'primary+c' }, { type: 'key', key: 'primary+v' })
  expect('按下 Ctrl + Shift + S', { type: 'key', key: 'ctrl+shift+s' })
  expect('按 Ctrl 加 C', { type: 'key', key: 'ctrl+c' })
  expect('press Command Shift S', { type: 'key', key: 'cmd+shift+s' })
  expect('按下 Esc 键', { type: 'key', key: 'escape' })
  expect('按回车', { type: 'key', key: 'enter' })
  expect('press Command+F', { type: 'key', key: 'cmd+f' })
  expect('press F12', { type: 'key', key: 'f12' })
  expect('撤销上一步', { type: 'undo' })
  expect('继续刚才的操作', { type: 'resume' })
  expect('继续', { type: 'resume' })
  for (const text of ['ctrl++', 'ctrl+ctrl+x', 'press xyz', 'press F13', '按回车吗', '按快捷键']) expect(text)
})

test('an entire mixed plan parses or none of it does', () => {
  expect('切换到 Excel，然后再点击搜索，输入“Q4”，按下回车',
    { type: 'focus', app: 'Excel' }, { type: 'click', target: '搜索' },
    { type: 'type', text: 'Q4' }, { type: 'key', key: 'enter' })
  expect('Please double click Notes, then type "Hello" and press Enter.',
    { type: 'doubleClick', target: 'Notes' }, { type: 'type', text: 'Hello' }, { type: 'key', key: 'enter' })
  for (const text of [
    '点导出然后', '点击文件，', '点击文件，继续', '点导出，然后按', '点击新建，帮我做个表格',
    '执行流程 早报，再点击设置', '打开Excel，然后全选', '点导出然后点…', 'copy then do the rest',
    '点击保存……', '点击保存...', '点击保存，输入：', '点击帮助，点哪里？',
  ]) expect(text)
})

test('quoted contents retain punctuation, connectors and text resembling commands', () => {
  expect('输入“上午，开会；然后暂停！”', { type: 'type', text: '上午，开会；然后暂停！' })
  expect('输入文字：你好', { type: 'type', text: '你好' })
  expect('输入 A     B', { type: 'type', text: 'A     B' })
  expect('点击' + ' '.repeat(4000) + '工具', { type: 'click', target: '工具' })
  expect('type: "Don’t click, then press OK?"', { type: 'type', text: 'Don’t click, then press OK?' })
  expect('请点击「保存、关闭」', { type: 'click', target: '保存、关闭' })
  expect('click "Save and close"', { type: 'click', target: 'Save and close' })
  expect('点击“暂停”', { type: 'click', target: '暂停' })
  for (const text of ['输入“你好', '输入 "Stop', '点“帮助”或者“文件”', 'type ""', '输入“”']) expect(text)
})

test('voice withdrawal dominates queued actions; corrections replace only the last step', () => {
  for (const text of ['停', '请暂停一下。', '停止', '暂停', '等等，我自己来', '先别动', '点文件，不，别点', 'stop now']) {
    assert.equal(isStop(text), true, text)
    expect(text, { type: 'stop' })
  }
  for (const text of ['点击停止按钮', '输入“测试，暂停”', '不停', '应该停止吗？', 'click stop', '输入暂停']) {
    assert.equal(isStop(text), false, text)
  }
  expect('点设置，不对，点帮助', { type: 'click', target: '帮助' })
  expect('点设置，不对点帮助', { type: 'click', target: '帮助' })
  expect('点设置，改成帮助', { type: 'click', target: '帮助' })
  expect('点「设置」，暂停', { type: 'stop' })
  expect('切换到微信，点击文件，不对，改成帮助',
    { type: 'focus', app: '微信' }, { type: 'click', target: '帮助' })
  expect('click Save, no, click Cancel', { type: 'click', target: 'Cancel' })
  expect('点击帮助，不对')
  expect('点击设置，不对，改成')
  expect('点击设置，不对，我说的是右边那个')
})

test('workflow requests are isolated from ordinary commands, names keep their original casing', () => {
  expect('记住这个流程', { type: 'remember' })
  expect('记住流程 XX', { type: 'remember', name: 'XX' })
  expect('记住这个流程，叫做日报', { type: 'remember', name: '日报' })
  expect('执行流程 XX', { type: 'replay', name: 'XX' })
  expect('运行工作流「复制，然后粘贴」', { type: 'replay', name: '复制，然后粘贴' })
  expect('run workflow Daily Report', { type: 'replay', name: 'Daily Report' })
  expect('执行流程')
  expect('执行流程，点击设置')
  expect('记住工作流“打卡」再点设置”')
})

test('a fragment, question or ambiguous deictic is not a local action', () => {
  for (const text of [
    null, {}, 123, '', '   ', '输入', '输入：', '输入了什么', '输入法怎么切换', '点击', '点一下',
    '点这里', '点这个', '切换到', '点击导出会发生什么', '点这个按钮吗', '点击设置还是帮助？',
    '我要点击保存吗', '不要点确认', '不要点击设置，然后点保存', '把完成率低于 80% 的标黄',
    'What will happen if I click this?', 'click Save or Cancel', 'click\uE0000\uE001', 'type ' + 'A'.repeat(4096),
  ]) expect(text)
})

test('control matching normalizes labels, preserves ties and never guesses substrings or stale numbers', () => {
  const a = { name: '保存(&S)...\tCtrl+S', id: '1' }
  const b = { name: '保存', id: '2' }
  const c = { name: ' &Save… ', id: '3' }
  const d = { name: '不保存', id: '4' }
  const controls = [a, b, c, d]
  assert.deepEqual(matchControls(controls, '保存'), [a, b])
  assert.deepEqual(matchControls(controls, 'SAVE'), [c])
  assert.deepEqual(matchControls([d, c], '保存'), [c])
  assert.deepEqual(matchControls([d], '保存'), [])
  assert.deepEqual(matchControls([{ name: '保存副本' }], '保存'), [])
  assert.deepEqual(matchControls([null, { name: '#3' }], '#3'), [])
  assert.deepEqual(matchControls([{ name: 'Search   here' }], 'search here'), [{ name: 'Search   here' }])
  assert.deepEqual(matchControls(controls, ''), [])
})

test('high-risk confirmation catches simplified Chinese/English destructive terms, trash drops and destructive delete keys without nagging normal editing', () => {
  expect('按 Shift 加删除', { type: 'key', key: 'shift+delete' })
  const editorObs = { window: { app: 'Editor', title: 'notes.txt' }, controls: [{ name: '正文', role: 'edit', focused: true }] }
  const finderObs = { window: { app: 'Finder', title: '下载' }, controls: [{ name: '报告.pdf', role: 'listitem', focused: true }] }
  const finderSearchObs = { window: { app: 'Finder', title: '下载' }, controls: [{ name: '搜索', role: 'edit', focused: true }] }
  for (const name of ['立即购买', '确认支付', '提交下单', '清空缓存', '卸载软件', '注销账号', '解绑设备', '退订会员',
    'Buy Now', 'Purchase', 'Checkout', 'Transfer', 'Remove', 'Uninstall', 'Reset', 'Revoke']) {
    assert.equal(needsStepConfirmation({ remote: false, action: { type: 'click' }, item: { name }, obs: editorObs }), true, name)
  }
  for (const name of ['设置', '保存', 'Display', 'Preset']) {
    assert.equal(needsStepConfirmation({ remote: false, action: { type: 'click' }, item: { name }, obs: editorObs }), false, name)
  }
  for (const destName of ['回收站', '废纸篓', 'Trash', 'Recycle Bin', '删除']) {
    assert.equal(needsStepConfirmation({ remote: false, action: { type: 'drag' }, item: { name: '文档' }, dest: { name: destName }, obs: finderObs }), true, destName)
  }
  assert.equal(needsStepConfirmation({ remote: false, action: { type: 'drag' }, item: { name: '文档' }, dest: { name: '桌面' }, obs: finderObs }), false)
  // Routine keys NEVER prompt confirmation, even in Finder.
  for (const key of ['enter', 'backspace', 'primary+v', 'primary+c', 'primary+s', 'tab']) {
    assert.equal(needsStepConfirmation({ remote: false, action: { type: 'key', key }, obs: finderObs }), false, key)
    assert.equal(needsStepConfirmation({ remote: false, action: { type: 'key', key }, obs: editorObs }), false, key)
  }
  // Destructive delete shortcuts confirm in file-manager/permanent contexts, not normal editing.
  assert.equal(needsStepConfirmation({ remote: false, action: { type: 'key', key: 'delete' }, obs: editorObs }), false)
  assert.equal(needsStepConfirmation({ remote: false, action: { type: 'key', key: 'delete' }, obs: finderSearchObs }), false)
  assert.equal(needsStepConfirmation({ remote: false, action: { type: 'key', key: 'delete' }, obs: finderObs }), true)
  assert.equal(needsStepConfirmation({ remote: false, action: { type: 'key', key: 'primary+backspace' }, obs: finderObs }), true)
  assert.equal(needsStepConfirmation({ remote: false, action: { type: 'key', key: 'shift+delete' }, obs: editorObs }), true)
  assert.equal(needsStepConfirmation({ remote: false, action: { type: 'key', key: 'primary+shift+backspace' }, obs: editorObs }), true)
})
