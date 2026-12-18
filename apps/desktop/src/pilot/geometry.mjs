// UIA uses physical pixels; Electron windows and AX use device-independent points.
// Convert both corners (including for displays on the left of the primary).
export function marksByDisplay(screen, marks, platform = process.platform) {
  const convert = (x, y) => {
    const point = { x: Math.round(x), y: Math.round(y) }
    return platform === 'win32' ? screen.screenToDipPoint(point) : point
  }
  const result = new Map()
  for (const m of marks) {
    if (![m.x, m.y, m.width, m.height].every(Number.isFinite) || m.width <= 0 || m.height <= 0) continue
    const a = convert(m.x, m.y), b = convert(m.x + m.width - 1, m.y + m.height - 1)
    for (const display of screen.getAllDisplays()) {
      const { x, y, width, height } = display.bounds
      const left = Math.max(a.x - x, 0), top = Math.max(a.y - y, 0)
      const w = Math.min(width, b.x - x + 1) - left, h = Math.min(height, b.y - y + 1) - top
      if (w < 1 || h < 1) continue
      if (!result.has(display.id)) result.set(display.id, { display, marks: [] })
      result.get(display.id).marks.push({ x: left, y: top, width: w, height: h, kind: m.kind, label: m.label })
    }
  }
  return result
}

export function barBounds(area, height, current) {
  const w = Math.min(460, area.width)
  const h = Math.min(area.height, Math.max(70, Math.min(420, Math.round(height))))
  const x = current?.x ?? area.x + (area.width - w) / 2
  const bottom = current ? current.y + current.height : area.y + area.height - 32
  return {
    x: Math.round(Math.max(area.x, Math.min(x, area.x + area.width - w))),
    y: Math.round(Math.max(area.y, Math.min(bottom - h, area.y + area.height - h))),
    width: w, height: h,
  }
}
