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
function theme() {
  document.documentElement.dataset.theme = scheme.matches ? 'dark' : 'light'
}
scheme.addEventListener('change', theme)
theme()

for (const el of byId('modes').querySelectorAll('button')) {
  el.addEventListener('click', () => {
    // In cloud modes leave the panel open so the model is immediately discoverable.
    panels(el.dataset.mode !== 'legacy')
    bridge.mode(el.dataset.mode)
  })
}
for (const el of byId('models').querySelectorAll('button')) {
  el.addEventListener('click', () => {
    bridge.model(el.dataset.model)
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
function panels(open) {
  library.hidden = !open
  byId('more').setAttribute('aria-expanded', String(open))
  feedback.hidden = open || (!byId('message').textContent && byId('choices').hidden && byId('mission').hidden)
}
function send(text) {
  if (!text.trim()) return
  panels(false)
  bridge.send(text.trim())
}
function submit() {
  if (composing || !command.value.trim()) return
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
document.addEventListener('keydown', event => {
  if (event.key !== 'Escape' || event.isComposing || composing || event.repeat) return
  event.preventDefault()
  if (active) bridge.stop()
  else if (!library.hidden) {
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
  panels(false)
  command.value = '记住流程「流程名称」'
  updateEditor()
  command.focus()
  command.setSelectionRange(5, command.value.length - 1)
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
      hint.textContent = '完成一组操作后，输入「记住流程」加上名称。'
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
function render({ agent, guide, model = 'gpt-6.3-astra', goal, progress, canContinue, phase, voiceMode, transcribing, message, transcript, level, hotkey, stopHotkey, workflows = [], choices = [], target, voiceAvailable, continuous, busy }) {
  const listening = phase === 'listening'
  if (listening) paintLevel(level)
  const key = JSON.stringify([agent, guide, model, goal, progress, canContinue, phase, voiceMode, transcribing, message, transcript, hotkey, stopHotkey, workflows, choices, target, voiceAvailable, continuous, busy])
  if (lastView === key) return
  lastView = key
  const mode = !agent ? 'legacy' : guide ? 'guide' : 'agent'
  for (const el of byId('modes').querySelectorAll('button')) {
    el.setAttribute('aria-pressed', String(el.dataset.mode === mode))
  }
  byId('models').hidden = !agent
  for (const el of byId('models').querySelectorAll('button')) {
    el.setAttribute('aria-pressed', String(el.dataset.model === model))
  }
  byId('brand').textContent = !agent ? '从简 Pilot' : guide ? '只指引' : '通用代理'
  const selected = byId('models').querySelector('[aria-pressed=true]')
  byId('selected-model').hidden = !agent
  byId('selected-model').textContent = selected?.textContent.replace('Gemini ', '') || ''
  byId('selected-model').title = selected?.textContent || ''
  byId('mission').hidden = !agent || !goal
  byId('goal').textContent = goal || ''
  byId('goal').title = goal || ''
  const u = progress?.usage
  byId('cost').textContent = u ? [progress.seq+'/'+progress.max+' 次决策',progress.count+' 步',
    (u.input+u.output).toLocaleString()+' tokens', (progress.ms/1000).toFixed(1)+' 秒',
    progress.warning ? '接近预算' : ''].filter(Boolean).join(' · ') : ''
  byId('cost').title = u ? '输入 '+u.input+'（缓存 '+u.cached+'） · 输出 '+u.output+'（推理 '+u.reasoning+'）' : ''
  for (const el of library.querySelectorAll('#examples,.samples,#quota,#record,#workflows')) el.hidden = !!agent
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
