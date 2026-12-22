'use strict'

const bridge = window.pilot
const byId = id => document.getElementById(id)
const command = byId('command')
const library = byId('library')
const feedback = byId('feedback')
const meter = byId('meter')
const toggle = byId('continuous')
const phaseLabels = {
  idle: '', listening: '在听', thinking: '思考中', acting: '操作中', done: '完成', paused: '已暂停', error: '未完成',
}
const scheme = matchMedia('(prefers-color-scheme: dark)')
let explicitTheme = ''
function applyTheme(next) {
  if (next === 'dark' || next === 'light') explicitTheme = next
  document.documentElement.dataset.theme = explicitTheme || (scheme.matches ? 'dark' : 'light')
}
scheme.addEventListener('change', () => applyTheme(''))
applyTheme('')

const saveRow = byId('save-row')
const saveName = byId('save-name')

for (const el of byId('modes').querySelectorAll('button')) {
  el.addEventListener('click', () => {
    bridge.mode(el.dataset.mode)
    panels(false)
    command.focus()
  })
}
let active = false
let composing = false
let height = 0
let lastView
let lastChoices
let lastWorkflows

// The main process anchors the lower edge. Never measure the window itself.
new ResizeObserver(([entry]) => {
  const next = Math.max(70, Math.min(420, Math.ceil(entry.target.getBoundingClientRect().height)))
  if (height !== next) {
    height = next
    bridge.resize(next)
  }
}).observe(byId('pilot'))

function updateEditor() {
  const hasText = command.value.trim().length > 0
  byId('send').hidden = !hasText
  byId('voice').hidden = hasText
}
function closeSaveRow() {
  if (!saveRow) return
  saveRow.hidden = true
  saveName.value = ''
}
function submitSave() {
  const name = saveName?.value.trim()
  if (!name) {
    saveName?.focus()
    return
  }
  closeSaveRow()
  send('记住流程「' + name + '」')
}
function panels(open) {
  library.hidden = !open
  if (!open) closeSaveRow()
  byId('more').setAttribute('aria-expanded', String(open))
  feedback.hidden = open || (!byId('message').textContent && byId('choices').hidden && byId('mission').hidden)
}
function send(text) {
  if (!text.trim()) return
  panels(false)
  bridge.send(text.trim())
}
function submit() {
  if (composing) return
  if (saveRow && !saveRow.hidden && saveName.value.trim() && !command.value.trim()) {
    submitSave()
    return
  }
  if (!command.value.trim()) return
  const text = command.value
  command.value = ''
  updateEditor()
  send(text)
}
command.addEventListener('input', updateEditor)
command.addEventListener('compositionstart', () => { composing = true })
command.addEventListener('compositionend', () => { composing = false; updateEditor() })
command.addEventListener('keydown', event => {
  if (event.key !== 'Enter' || event.isComposing || event.keyCode === 229 || composing || event.repeat) return
  event.preventDefault()
  submit()
})
if (saveName) {
  saveName.addEventListener('keydown', event => {
    if (event.key === 'Enter' && !event.isComposing && event.keyCode !== 229 && !event.repeat) {
      event.preventDefault()
      submitSave()
    } else if (event.key === 'Escape' && !event.isComposing && !event.repeat) {
      event.preventDefault()
      event.stopPropagation()
      closeSaveRow()
      command.focus()
    }
  })
}
byId('save-confirm')?.addEventListener('click', submitSave)
byId('save-cancel')?.addEventListener('click', () => {
  closeSaveRow()
  command.focus()
})
document.addEventListener('keydown', event => {
  if (event.key !== 'Escape' || event.isComposing || composing || event.repeat) return
  event.preventDefault()
  if (active) bridge.stop()
  else if (saveRow && !saveRow.hidden) {
    closeSaveRow()
    command.focus()
  } else if (!library.hidden) {
    panels(false)
    command.focus()
  } else bridge.close()
})
window.addEventListener('focus', () => {
  if (document.activeElement === document.body) command.focus()
})
byId('more').addEventListener('click', () => panels(library.hidden))
toggle.addEventListener('click', () => bridge.continuous(toggle.getAttribute('aria-checked') !== 'true'))
byId('send').addEventListener('click', submit)
byId('voice').addEventListener('click', () => { panels(false); bridge.voice() })
byId('stop').addEventListener('click', () => bridge.stop())
byId('close').addEventListener('click', () => bridge.close())
for (const button of library.querySelectorAll('.samples button')) {
  button.addEventListener('click', () => send(button.textContent))
}
byId('record').addEventListener('click', () => send('开始录制流程'))
byId('save').addEventListener('click', () => {
  if (library.hidden) panels(true)
  saveRow.hidden = false
  saveName.value = ''
  saveName.focus()
})

function button(className, text, callback) {
  const el = document.createElement('button')
  el.type = 'button'
  el.className = className
  el.textContent = text
  el.addEventListener('click', callback)
  return el
}
function workflow(name) {
  const row = document.createElement('div')
  row.className = 'flow'
  const label = document.createElement('span')
  label.className = 'flow-name'
  label.textContent = name
  const run = button('run', '', () => send('执行流程「' + name + '」'))
  run.title = '执行流程 ' + name
  run.setAttribute('aria-label', run.title)
  run.append(label)
  const forget = button('forget', '移除', () => {
    if (forget.dataset.armed === 'true') {
      bridge.forget(name)
    } else {
      forget.dataset.armed = 'true'
      forget.textContent = '确认移除'
    }
  })
  forget.title = '移除流程 ' + name
  forget.addEventListener('blur', () => {
    delete forget.dataset.armed
    forget.textContent = '移除'
  })
  row.append(run, forget)
  return row
}
function renderLists(choices, workflows) {
  // Do not recreate focused buttons while the recorder streams level updates.
  const choiceKey = JSON.stringify(choices)
  if (lastChoices !== choiceKey) {
    const group = byId('choices')
    group.hidden = choices.length === 0
    group.replaceChildren(...choices.map(({ id, name }, index) => {
      const item = button('choice', name, () => bridge.select(id))
      const number = document.createElement('span')
      number.textContent = String(index + 1)
      item.prepend(number)
      return item
    }))
    lastChoices = choiceKey
  }
  const flowKey = JSON.stringify(workflows)
  if (lastWorkflows !== flowKey) {
    const list = byId('workflows')
    list.replaceChildren(...workflows.map(workflow))
    if (!workflows.length) {
      const hint = document.createElement('p')
      hint.className = 'flow-hint'
      hint.textContent = '完成一组操作后，点「记住刚才的操作」即可保存。'
      list.append(hint)
    }
    lastWorkflows = flowKey
  }
}
function paintLevel(level) {
  const gain = Math.min(1, Math.max(0, Number(level) || 0))
  const heights = [6, 10, 14, 9, 12, 5]
  for (const [index, rect] of Array.from(meter.children).entries()) {
    const h = Math.round(2 + heights[index] * gain)
    rect.setAttribute('height', h)
    rect.setAttribute('y', (16 - h) / 2)
  }
}
function render({ agent, guide, model = 'gpt-6.3-astra', theme, goal, progress, canContinue, phase, voiceMode, transcribing, message, transcript, level, hotkey, stopHotkey, workflows = [], choices = [], target, voiceAvailable, continuous, busy }) {
  if (theme === 'dark' || theme === 'light') applyTheme(theme)
  const listening = phase === 'listening'
  if (listening) paintLevel(level)
  const key = JSON.stringify([agent, guide, model, theme, goal, progress, canContinue, phase, voiceMode, transcribing, message, transcript, hotkey, stopHotkey, workflows, choices, target, voiceAvailable, continuous, busy])
  if (lastView === key) return
  lastView = key
  const mode = guide ? 'guide' : 'agent'
  for (const el of byId('modes').querySelectorAll('button')) {
    el.setAttribute('aria-pressed', String(el.dataset.mode === mode))
  }
  byId('brand').textContent = guide ? '从简 · 只指引' : '从简桌面助手'
  byId('mission').hidden = !goal
  byId('goal').textContent = goal || ''
  byId('goal').title = goal || ''
  const completedSteps = Number(progress?.count) || 0
  byId('cost').textContent = completedSteps > 0 ? '已完成 ' + completedSteps + ' 步' : ''
  byId('cost').title = ''
  byId('save').hidden = !!guide
  active = listening || !!busy || phase === 'thinking' || phase === 'acting' || choices.length > 0
  byId('pilot').dataset.phase = phase
  byId('phase').textContent = listening
    ? (continuous ? '连听中' : voiceMode === 'live' ? '实时听写' : '在听')
    : (transcribing ? '转写中' : phaseLabels[phase] ?? '')
  toggle.setAttribute('aria-checked', String(!!continuous))
  toggle.disabled = !voiceAvailable && !continuous
  byId('continuous-help').textContent = toggle.disabled ? '语音暂不可用，请使用键盘。' : '说完稍停即执行，按停止结束聆听。'
  byId('target').textContent = target || ''
  byId('target').title = target || ''
  byId('hotkey').textContent = hotkey || ''
  byId('hotkey').hidden = !hotkey || !!target || active
  byId('shortcut').textContent = [hotkey && (hotkey + ' 唤起'), stopHotkey && (stopHotkey + ' 停止')].filter(Boolean).join(' · ')
  byId('shortcut').title = byId('shortcut').textContent
  byId('message').textContent = ((listening || transcribing) && transcript) || message || ''
  meter.toggleAttribute('hidden', !listening)
  byId('stop').hidden = !active
  byId('stop').title = stopHotkey ? '停止 (' + stopHotkey + ')' : '停止 (Esc)'
  byId('more').hidden = active
  byId('mic').toggleAttribute('hidden', listening)
  byId('finish').toggleAttribute('hidden', !listening)
  const voice = byId('voice')
  voice.disabled = !voiceAvailable && !listening
  voice.title = listening ? '说完了，发送语音' : voice.disabled ? '语音暂不可用，请输入指令' : '开始说话'
  voice.setAttribute('aria-label', voice.title)
  command.placeholder = listening ? '说完稍停，或点勾发送' : active ? '可以随时补充或改口' :
    canContinue ? '直接回答或补充要求' : agent ? '说出目标，或输入后回车' : voice.disabled ? '输入指令，按回车发送' : '输入指令，或点麦克风说话'
  renderLists(choices, workflows)
  panels(!active && !library.hidden)
}

// Use screen coordinates: moving a transparent window changes clientX/Y.
const grip = byId('grip')
let drag
grip.addEventListener('pointerdown', event => {
  if (event.button !== 0 || drag) return
  grip.setPointerCapture(event.pointerId)
  drag = event
})
grip.addEventListener('pointermove', event => {
  if (drag?.pointerId !== event.pointerId) return
  const dx = event.screenX - drag.screenX
  const dy = event.screenY - drag.screenY
  if (dx || dy) bridge.drag(dx, dy)
  drag = event
})
grip.addEventListener('lostpointercapture', () => { drag = null })
grip.addEventListener('keydown', event => {
  const delta = { ArrowLeft: [-12, 0], ArrowRight: [12, 0], ArrowUp: [0, -12], ArrowDown: [0, 12] }[event.key]
  if (delta) { event.preventDefault(); bridge.drag(...delta) }
})
bridge.onState(render)
