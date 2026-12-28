'use strict'

const bridge = window.pilot
const byId = id => document.getElementById(id)
const command = byId('command')
const library = byId('library')
const feedback = byId('feedback')
const meter = byId('meter')
const voice = byId('voice')
const more = byId('more')
const phaseLabels = {
  idle: '', listening: '在听', transcribing: '转写中', sending: '发送中', error: '请检查',
}
const scheme = matchMedia('(prefers-color-scheme: dark)')
let explicitTheme = ''
function applyTheme(next) {
  if (next === 'dark' || next === 'light') explicitTheme = next
  document.documentElement.dataset.theme = explicitTheme || (scheme.matches ? 'dark' : 'light')
}
scheme.addEventListener('change', () => applyTheme(''))
applyTheme('')

let phase = 'idle'
let busy = false
let composing = false
let editing = false
let height = 0

// The main process anchors the lower edge. Never measure the window itself.
new ResizeObserver(([entry]) => {
  const next = Math.max(70, Math.min(420, Math.ceil(entry.target.getBoundingClientRect().height)))
  if (height !== next) {
    height = next
    bridge.resize(next)
  }
}).observe(byId('pilot'))

function panels(open) {
  library.hidden = !open
  more.setAttribute('aria-expanded', String(open))
  feedback.hidden = open || !byId('message').textContent
}
function updateEditor() {
  const hasText = !!command.value.trim()
  if (editing !== hasText) {
    editing = hasText
    bridge.editing(hasText)
  }
  command.readOnly = busy
  more.hidden = busy || hasText
  byId('send').hidden = busy || !hasText
  voice.hidden = phase !== 'listening' && (busy || hasText)
  byId('stop').hidden = !busy
  if (!more.hidden && !library.hidden) return
  panels(false)
}
function edit() {
  if (!busy) byId('message').textContent = ''
  updateEditor()
}
function submit() {
  const text = command.value.trim()
  if (!text || busy || composing) return
  if (text.length > 4096) {
    byId('message').textContent = '请分段发送，每次不超过 4096 个字符。'
    panels(false)
    return
  }
  // Keep the exact input until the main chat acknowledges ownership. Do
  // not race double Enter presses against the round trip to the main process.
  busy = true
  updateEditor()
  bridge.send(text)
}
command.addEventListener('input', edit)
command.addEventListener('compositionstart', () => { composing = true })
command.addEventListener('compositionend', () => { composing = false; edit() })
command.addEventListener('keydown', event => {
  if (event.key !== 'Enter' || event.shiftKey || event.isComposing || event.keyCode === 229) return
  event.preventDefault()
  if (composing || event.repeat) return
  if (phase === 'listening') bridge.voice()
  else submit()
})
document.addEventListener('keydown', event => {
  if (event.key !== 'Escape' || event.isComposing || composing || event.repeat) return
  event.preventDefault()
  if (busy) bridge.stop()
  else if (!library.hidden) {
    panels(false)
    command.focus()
  } else bridge.close()
})
window.addEventListener('focus', () => {
  if (document.activeElement === document.body) command.focus()
})
more.addEventListener('click', () => panels(library.hidden))
voice.addEventListener('click', () => {
  panels(false)
  command.focus()
  bridge.voice()
})
byId('send').addEventListener('click', submit)
byId('stop').addEventListener('click', () => bridge.stop())
byId('close').addEventListener('click', () => bridge.close())
for (const button of library.querySelectorAll('.samples button')) {
  button.addEventListener('click', () => {
    if (busy || editing) return
    command.value = button.textContent
    edit()
    command.focus()
    command.select()
  })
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
let lastView
function render({ theme, phase: next = 'idle', message, transcript, level, hotkey, draft }) {
  applyTheme(theme)
  const listening = next === 'listening'
  if (listening) paintLevel(level)
  const key = JSON.stringify([next, message, transcript, hotkey])
  const active = listening || next === 'transcribing' || next === 'sending'
  if (lastView === key && !draft && active === busy) return
  lastView = key
  phase = next
  busy = active
  byId('pilot').dataset.phase = phase
  byId('phase').textContent = phaseLabels[phase] || ''
  byId('hotkey').textContent = hotkey || ''
  byId('hotkey').hidden = !hotkey || busy || phase === 'error'
  byId('message').textContent = ((listening || phase === 'transcribing') && transcript) || message || ''
  meter.toggleAttribute('hidden', !listening)
  byId('mic').toggleAttribute('hidden', listening)
  byId('finish').toggleAttribute('hidden', !listening)
  voice.disabled = busy && !listening
  voice.title = listening ? '说完了，发送到对话' : '开始说话'
  voice.setAttribute('aria-label', voice.title)
  command.placeholder = listening ? '说完点勾发送，Esc 取消' : '输入任务，回车发送到对话'
  if (draft && !command.value.trim()) command.value = draft
  updateEditor()
  if (!busy && (draft || phase === 'error')) command.focus()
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
