import { crosses, type Obstacle } from "./diagramGeometry";

type Label = { x: number; y: number; text: string };
type PlacedLabel = Label & { width: number };

const VIEW_WIDTH = 320;
const VIEW_HEIGHT = 200;
const EDGE = 2;
const BOX_HEIGHT = 18; // 12 px text + vertical clearance
// Keep labels associated with their anchor: at most two rows or two em
// in logical viewBox units. Beyond that, Diagram switches to a legend.
// limit-registered: web.openui.diagram.label_max_dy
const MAX_DY = 36;
// limit-registered: web.openui.diagram.label_max_dx
const MAX_DX = 24;

function estimateWidth(text: string) {
  let width = 6; // 3 px clearance on each side
  for (const char of text) {
    if (/[ilI.,:;|'! ]/.test(char)) width += 5;
    else if (/[MWmw@%&]/.test(char)) width += 12;
    else width += char.charCodeAt(0) <= 0x7f ? 8 : 14;
  }
  return width;
}

function clamp(value: number, min: number, max: number) {
  return Math.max(min, Math.min(max, value));
}

// Try nearby anchors first. Only numbered keys may be displaced beyond
// the local neighborhood. Their original text remains in the figure legend.
export function placeLabels(input: Label[], obstacles: readonly Obstacle[] = [], compact = false): PlacedLabel[] {
  const placed: PlacedLabel[] = [];
  const minY = EDGE + BOX_HEIGHT / 2;
  const maxY = VIEW_HEIGHT - minY;
  for (const label of input) {
    const width = estimateWidth(label.text);
    const minX = EDGE + width / 2;
    const maxX = VIEW_WIDTH - minX;
    const x = clamp(label.x, minX, maxX);
    const y = clamp(label.y, minY, maxY);
    const anchor = { ...label, x, y, width };
    let best = anchor;
    let score = Infinity;
    const consider = (cx: number, cy: number) => {
      if (cx < minX || cx > maxX || cy < minY || cy > maxY) return;
      const dx = Math.abs(cx - x);
      const dy = Math.abs(cy - y);
      if (!compact && (dx > MAX_DX || dy > MAX_DY)) return;
      const distance = dx * dx + dy * dy;
      if (distance >= score) return;
      if (placed.some(p => Math.abs(p.y - cy) < BOX_HEIGHT && Math.abs(p.x - cx) < (p.width + width) / 2)) return;
      const box = { ...anchor, x: cx, y: cy };
      // In a fully painted scene choose a non-overlapping legend key
      // over occluding another key. Never shorten a measurement.
      const cost = crosses(box, obstacles) ? distance + VIEW_WIDTH ** 2 + VIEW_HEIGHT ** 2 : distance;
      if (cost < score) {
        score = cost;
        best = box;
      }
    };
    consider(x, y);
    if (score > 0) {
      const xs = new Set([x]);
      const ys = new Set([y]);
      for (const p of placed) {
        const w = (width + p.width) / 2;
        xs.add(p.x - w).add(p.x + w);
        ys.add(p.y - BOX_HEIGHT).add(p.y + BOX_HEIGHT);
      }
      if (obstacles.length) {
        for (const sign of [-1, 1]) {
          for (const n of [12, 18, 24, 36]) ys.add(y + n * sign);
          for (const n of [12, 18, 24]) xs.add(x + n * sign);
        }
      }
      for (const cx of xs) {
        for (const cy of ys) consider(cx, cy);
        // Keep a vertical series aligned until both neighboring rows fill.
        if (cx === x && score <= MAX_DY ** 2) break;
      }
      if (compact && score > MAX_DY ** 2) {
        for (let cy = minY; cy <= maxY; cy += BOX_HEIGHT) {
          for (let cx = minX; cx <= maxX; cx += width) consider(cx, cy);
        }
      }
    }
    placed.push(best);
  }
  return placed;
}

export function annotate(input: Label[], obstacles: readonly Obstacle[]) {
  const short = input.every(l => Array.from(l.text).length <= 18);
  if (short) {
    const placed = placeLabels(input, obstacles);
    const conflict = placed.some((a, i) => crosses(a, obstacles) || placed.slice(0, i).some(b =>
      Math.abs(a.y - b.y) < BOX_HEIGHT && Math.abs(a.x - b.x) < (a.width + b.width) / 2));
    if (!conflict) return { placed, legend: false };
  }
  const keys = input.map((l, i) => ({ ...l, text: String(i + 1) }));
  return { placed: placeLabels(keys, obstacles, true), legend: true };
}
