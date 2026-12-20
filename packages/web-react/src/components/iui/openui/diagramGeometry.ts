// Geometry used for both drawing and label clearance. Coordinates stay in
// logical viewBox units: no layout reads, mutable SVG nodes or model paths.
export type Segment = [number, number, number, number];
export type Obstacle = Segment | { x: number; y: number; r: number; filled: boolean };
type Box = { x: number; y: number; width: number };

export function crosses(box: Box, obstacles: readonly Obstacle[]) {
  const w = box.width / 2 + 1;
  const h = 10; // 12px glyph, 3px halo, stroke and breathing room
  for (const item of obstacles) {
    if (!Array.isArray(item)) {
      const dx = Math.abs(box.x - item.x);
      const dy = Math.abs(box.y - item.y);
      if (dx > w + item.r || dy > h + item.r) continue;
      if (Math.max(0, dx - w) ** 2 + Math.max(0, dy - h) ** 2 > item.r ** 2) continue;
      // A ring may safely enclose a label; a solid point may not.
      if (item.filled || (dx + w) ** 2 + (dy + h) ** 2 >= item.r ** 2) return true;
      continue;
    }
    const [x, y, u, v] = item;
    if (box.x + w < Math.min(x, u) || box.x - w > Math.max(x, u)
      || box.y + h < Math.min(y, v) || box.y - h > Math.max(y, v)) continue;
    // Separating axis perpendicular to the segment, after testing X/Y.
    const dx = u - x;
    const dy = v - y;
    if (Math.abs(dx * (box.y - y) - dy * (box.x - x)) <= Math.abs(dx) * h + Math.abs(dy) * w) return true;
  }
  return false;
}

// The middle point is ON the curve (t=1/2), not a Bézier handle. A
// handle outside the canvas is fine; a visible extremum outside is not.
function axis(start: number, mid: number, end: number, limit: number) {
  const handle = 2 * mid - (start + end) / 2;
  const at = (t: number) => (1 - t) ** 2 * start + 2 * t * (1 - t) * handle + t * t * end;
  const k = start - 2 * handle + end;
  if (k) {
    const t = (start - handle) / k;
    if (t > 0 && t < 1 && (at(t) < 0 || at(t) > limit)) return null;
  }
  return { handle, at };
}

export function throughPoint(x: number, y: number, mx: number, my: number, u: number, v: number) {
  const a = axis(x, mx, u, 320);
  const b = axis(y, my, v, 200);
  if (!a || !b) return null;
  // Collision proxy only. The host paints a single exact quadratic.
  const chords: Segment[] = [];
  for (let i = 0; i < 20; i++) {
    const t = i / 20;
    const next = (i + 1) / 20;
    chords.push([a.at(t), b.at(t), a.at(next), b.at(next)]);
  }
  return { chords, path: ["M", x, y, "Q", a.handle, b.handle, u, v].join(" ") };
}
