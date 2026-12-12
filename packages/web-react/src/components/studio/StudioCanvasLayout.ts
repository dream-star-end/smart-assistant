// World coordinates are independent of the camera. Manual layouts are keyed by shot,
// never ordinal; the automatic layout reflows until the first drag.
export type Point = { x: number; y: number }
export type Camera = Point & { k: number }
export type Size = { width: number; height: number; compact: boolean }
export type Positions = Map<string, Point>
export type Layout = Positions | null
export const cardWidth = 320
export const cardHeight = 213
const stepX = cardWidth + 32
const stepY = cardHeight + 36

function area({ width, height, compact }: Size) {
  const left = compact ? 13 : 83
  return {
    x: left,
    y: compact ? 62 : 61,
    w: Math.max(1, width - left - (compact ? 13 : 30)),
    h: Math.max(1, height - (compact ? 128 : 123)),
  }
}

export function arrange(ids: string[], size: Size, saved: Layout): Positions {
  const { w, h } = area(size)
  let cols = 1
  let best = 0
  for (let n = 1; n <= Math.min(ids.length, 8); n++) {
    const rows = Math.ceil(ids.length / n)
    const k = Math.min(w / (stepX * n - 32), h / (stepY * rows - 36))
    const score = ids.length === 6 && n === 3 && !size.compact ? k * 1.22 : k
    if (score > best) {
      best = score
      cols = n
    }
  }
  const result: Positions = new Map()
  const occupied: Point[] = []
  for (const id of ids) {
    const p = saved?.get(id)
    if (p) occupied.push(p)
  }
  // Fill gaps for newly added shots, without stacking them on hand-placed cards.
  let slot = 0
  for (const id of ids) {
    let p = saved?.get(id)
    if (!p) {
      do {
        const x = (slot % cols) * stepX
        const y = Math.floor(slot++ / cols) * stepY
        p = { x, y }
      } while (
        occupied.some(
          (q) => Math.abs(q.x - p!.x) < cardWidth + 8 && Math.abs(q.y - p!.y) < cardHeight + 8,
        )
      )
    }
    result.set(id, p)
  }
  return result
}

export function fitCamera(positions: Positions, size: Size): Camera {
  if (!positions.size || !size.width || !size.height) return { x: 0, y: 0, k: 1 }
  const a = area(size)
  let left = Number.POSITIVE_INFINITY
  let top = Number.POSITIVE_INFINITY
  let right = Number.NEGATIVE_INFINITY
  let bottom = Number.NEGATIVE_INFINITY
  for (const { x, y } of positions.values()) {
    left = Math.min(left, x)
    top = Math.min(top, y)
    right = Math.max(right, x + cardWidth)
    bottom = Math.max(bottom, y + cardHeight)
  }
  const k = Math.min(a.w / (right - left), a.h / (bottom - top), 1.65)
  return {
    x: a.x + (a.w - (left + right) * k) / 2,
    y: a.y + (a.h - (top + bottom) * k) / 2,
    k,
  }
}

export function locate(p: Point, size: Size): Camera {
  const a = area(size)
  const k = Math.min(size.width / 590, size.height / 395, a.w / cardWidth, a.h / cardHeight, 1.45)
  return {
    x: size.width / 2 - (p.x + cardWidth / 2) * k,
    y: size.height / 2 - (p.y + cardHeight / 2) * k,
    k,
  }
}

// Same anchor math for wheel, buttons and two-finger pinch + translation.
export function zoomAt(cam: Camera, start: Point, end: Point, scale: number, fit: number): Camera {
  const k = Math.max(Math.min(0.15, fit), Math.min(3.2, scale))
  return {
    x: end.x - ((start.x - cam.x) * k) / cam.k,
    y: end.y - ((start.y - cam.y) * k) / cam.k,
    k,
  }
}

export function rectangle(a: Point, b: Point) {
  return {
    left: Math.min(a.x, b.x),
    top: Math.min(a.y, b.y),
    width: Math.abs(a.x - b.x),
    height: Math.abs(a.y - b.y),
  }
}

export function intersecting(positions: Positions, cam: Camera, box: ReturnType<typeof rectangle>) {
  const hits: string[] = []
  for (const [id, p] of positions) {
    const x = cam.x + p.x * cam.k
    const y = cam.y + p.y * cam.k
    if (
      x < box.left + box.width &&
      x + cardWidth * cam.k > box.left &&
      y + 33 * cam.k < box.top + box.height &&
      y + cardHeight * cam.k > box.top
    )
      hits.push(id)
  }
  return hits
}

export function moveCards(positions: Positions, ids: string[], delta: Point): Positions {
  const next = new Map(positions)
  for (const id of ids) {
    const p = positions.get(id)
    if (p) next.set(id, { x: p.x + delta.x, y: p.y + delta.y })
  }
  return next
}

export type History = { past: Layout[]; present: Layout; future: Layout[] }
export function edit(history: History, action: Layout | 'undo' | 'redo'): History {
  const { past, present, future } = history
  if (action === 'undo') {
    if (!past.length) return history
    return { past: past.slice(0, -1), present: past.at(-1)!, future: [...future, present] }
  }
  if (action === 'redo') {
    if (!future.length) return history
    return { past: [...past, present], present: future.at(-1)!, future: future.slice(0, -1) }
  }
  if (present === action) return history
  return { past: [...past.slice(-49), present], present: action, future: [] }
}

// Access tokens never leave memory. The JWT subject is only a local namespace, not
// authentication. An unavailable/opaque identity must not share a persisted fallback.
export function layoutKey(token: string, project: string): string | null {
  try {
    const parts = token.split('.')
    if (parts.length !== 3) return null
    const body = parts[1].replace(/-/g, '+').replace(/_/g, '/')
    const { sub } = JSON.parse(atob(body))
    return typeof sub === 'string' && /^\d+$/.test(sub) && project
      ? `studio:canvas:v1:${sub}:${project}`
      : null
  } catch {
    return null
  }
}

export function readLayout(key: string | null): Layout {
  if (!key) return null
  try {
    const entries: unknown = JSON.parse(localStorage.getItem(key) ?? 'null')
    if (!Array.isArray(entries)) return null
    const positions: Positions = new Map()
    for (const row of entries) {
      if (!Array.isArray(row)) continue
      const [id, x, y] = row
      if (
        typeof id === 'string' &&
        Number.isFinite(x) &&
        Number.isFinite(y) &&
        Math.abs(x) < 1e8 &&
        Math.abs(y) < 1e8
      )
        positions.set(id, { x, y })
    }
    return positions.size ? positions : null
  } catch {
    return null
  }
}

export function writeLayout(key: string | null, positions: Layout) {
  if (!key) return
  try {
    if (!positions) localStorage.removeItem(key)
    else localStorage.setItem(key, JSON.stringify([...positions].map(([id, p]) => [id, p.x, p.y])))
  } catch {
    // Private browsing / quota: the in-memory history still works.
  }
}
