'use strict'

// The native layer already clipped the rectangles to this display, in DIPs.
const overlay = document.getElementById('overlay')
const scheme = matchMedia('(prefers-color-scheme: dark)')
let explicitTheme = ''
function applyTheme(next) {
  if (next === 'dark' || next === 'light') explicitTheme = next
  document.documentElement.dataset.theme = explicitTheme || (scheme.matches ? 'dark' : 'light')
}
scheme.addEventListener('change', () => applyTheme(''))
applyTheme('')

function svg(tag, attrs) {
  const node = document.createElementNS('http://www.w3.org/2000/svg', tag)
  for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value)
  return node
}
function outline(group, tag, attrs) {
  // A contrasting outer rim keeps the mark legible across arbitrary app colors.
  group.append(svg(tag, { ...attrs, class: 'halo' }), svg(tag, { ...attrs, class: 'ring' }))
}
// Put numbers beside controls instead of covering the first characters. Try
// all four sides before falling back to an inset on a densely packed toolbar.
function numberSpot({ x, y, width, height }, size, occupied) {
  const midX = x + (width - size) / 2
  const midY = y + (height - 22) / 2
  const positions = [
    [x - size - 5, midY], [x + width + 5, midY], [midX, y - 27], [midX, y + height + 5],
  ]
  for (const [left, top] of positions) {
    const px = Math.max(2, Math.min(left, innerWidth - size - 2))
    const py = Math.max(2, Math.min(top, innerHeight - 24))
    const overlaps = occupied.some(c =>
      px - 2 < c.x + c.width && px + size + 2 > c.x && py - 2 < c.y + c.height && py + 24 > c.y)
    if (!overlaps) return [px, py]
  }
  return [x, midY]
}
function badge(group, label, left, top, numbered, occupied) {
  const chars = Array.from(String(label))
  const maxChars = Math.max(1, Math.min(24, Math.floor((innerWidth - 16) / 14)))
  const text = chars.length > maxChars ? chars.slice(0, maxChars - 1).join('') + '…' : chars.join('')
  const width = Math.max(23, Array.from(text).reduce((w, c) => w + (/^[0-9]$/.test(c) ? 8 : 14), 12))
  if (numbered) [left, top] = numberSpot(numbered, width, occupied)
  const x = Math.max(2, Math.min(left, innerWidth - width - 2))
  const y = Math.max(2, Math.min(top, innerHeight - 24))
  if (numbered) occupied.push({ x, y, width, height: 22 })
  const caption = svg('text', { x: x + width / 2, y: y + 15.5 })
  caption.textContent = text
  group.append(svg('rect', { x, y, width, height: 22, rx: 7, class: 'badge' }), caption)
}
function drawMark(item, occupied) {
  const { x, y, width, height, kind, label } = item
  const group = svg('g', {})
  if (kind === 'number') {
    badge(group, label, x, y, item, occupied)
    return group
  }
  if (kind === 'circle') {
    outline(group, 'ellipse', { cx: x + width / 2, cy: y + height / 2, rx: width / 2 + 6, ry: height / 2 + 5 })
  } else if (kind === 'arrow') {
    const fromLeft = x > innerWidth - (x + width)
    const dx = fromLeft ? -1 : 1
    const dy = y + height / 2 > innerHeight / 2 ? -1 : 1
    const headX = fromLeft ? x : x + width
    const headY = y + height / 2
    const tailX = headX + dx * 50
    const tailY = headY + dy * 36
    const d = 'M' + tailX + ' ' + tailY + ' Q' + (tailX - dx * 16) + ' ' + headY + ' ' + headX + ' ' + headY +
      ' m' + (dx * 11) + ' -8 l' + (-dx * 11) + ' 8 l' + (dx * 11) + ' 8'
    outline(group, 'path', { d })
    if (label) badge(group, label, tailX - 12, dy < 0 ? tailY - 24 : tailY + 2)
    return group
  } else {
    outline(group, 'rect', { x: x - 4, y: y - 4, width: width + 8, height: height + 8, rx: 8 })
  }
  if (label) badge(group, label, x, y >= 34 ? y - 32 : y + height + 10)
  return group
}
window.pilot.onOverlay(({ marks, theme }) => {
  if (theme === 'dark' || theme === 'light') applyTheme(theme)
  const occupied = marks.slice()
  overlay.replaceChildren(...marks.map(item => drawMark(item, occupied)))
})
