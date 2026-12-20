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

/**
 * Positions 12 px SVG text with text-anchor="middle" and dominant-baseline="central".
 * Each estimated collision box is centered at (x, y), width × 18, including clearance.
 * Keeps input order; if no nearby slot is available, leaves the label at its
 * clamped anchor so the caller can detect overlap. Text is never shortened.
 */
export function placeLabels(input: { x: number; y: number; text: string }[]): PlacedLabel[] {
  const placed: PlacedLabel[] = [];
  const minY = EDGE + BOX_HEIGHT / 2;
  const maxY = VIEW_HEIGHT - minY;
  for (const label of input) {
    const width = estimateWidth(label.text);
    const minX = EDGE + width / 2;
    const maxX = VIEW_WIDTH - minX;
    const x = clamp(label.x, minX, maxX);
    const y = clamp(label.y, minY, maxY);
    const xs = [x];
    const ys = [y];

    // Free intervals begin/end at an obstacle edge; no pixel-by-pixel search.
    for (const other of placed) {
      const halfWidths = (width + other.width) / 2;
      xs.push(other.x - halfWidths, other.x + halfWidths);
      ys.push(other.y - BOX_HEIGHT, other.y + BOX_HEIGHT);
    }
    const free = (cx: number, cy: number) => placed.every((other) => {
      const halfWidths = (width + other.width) / 2;
      return cx <= other.x - halfWidths || cx >= other.x + halfWidths
        || cy <= other.y - BOX_HEIGHT || cy >= other.y + BOX_HEIGHT;
    });

    let bestX = x;
    let bestY = y;
    let bestDistance = Infinity;
    for (const cx of xs) {
      const dx = Math.abs(cx - x);
      if (cx < minX || cx > maxX || dx > MAX_DX) continue;
      for (const cy of ys) {
        const dy = Math.abs(cy - y);
        if (cy < minY || cy > maxY || dy > MAX_DY) continue;
        const distance = dx * dx + dy * dy;
        if (distance >= bestDistance || !free(cx, cy)) continue;
        bestX = cx;
        bestY = cy;
        bestDistance = distance;
      }
      // Prefer a free vertical slot even when a horizontal shift is shorter.
      if (cx === x && bestDistance !== Infinity) break;
    }
    placed.push({ x: bestX, y: bestY, text: label.text, width });
  }
  return placed;
}
