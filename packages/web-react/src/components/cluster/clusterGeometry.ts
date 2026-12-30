/**
 * Pure geometric utilities for the Resident Agent Cluster canvas.
 * Zero DOM dependencies so curves, hit tests, and viewport fits stay deterministic and fast.
 */

export const NODE_CARD_WIDTH = 224;
export const NODE_CARD_HEIGHT = 114;
export const NODE_CARD_APPROVAL_EXTRA_HEIGHT = 62;

export interface Point {
  readonly x: number;
  readonly y: number;
}

export interface NodeRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface CubicCurve {
  readonly p0: Point;
  readonly c1: Point;
  readonly c2: Point;
  readonly p3: Point;
  readonly mid: Point;
  readonly midAngle: number;
}

export interface ViewportTransform {
  readonly x: number;
  readonly y: number;
  readonly scale: number;
}

export function rectCenter(rect: NodeRect): Point {
  return {
    x: rect.x + rect.width / 2,
    y: rect.y + rect.height / 2,
  };
}

/**
 * Compute the intersection point of the ray from `rect`'s center toward `target`
 * against the boundary of `rect` (expanded outward by `padding`).
 */
export function rectEdgePoint(rect: NodeRect, target: Point, padding = 4): Point {
  const cx = rect.x + rect.width / 2;
  const cy = rect.y + rect.height / 2;
  const hw = rect.width / 2 + padding;
  const hh = rect.height / 2 + padding;
  const dx = target.x - cx;
  const dy = target.y - cy;

  if (Math.abs(dx) < 1e-6 && Math.abs(dy) < 1e-6) {
    return { x: cx + hw, y: cy };
  }

  const tx = Math.abs(dx) > 1e-6 ? hw / Math.abs(dx) : Number.POSITIVE_INFINITY;
  const ty = Math.abs(dy) > 1e-6 ? hh / Math.abs(dy) : Number.POSITIVE_INFINITY;
  const scale = Math.min(tx, ty);

  return {
    x: cx + dx * scale,
    y: cy + dy * scale,
  };
}

/**
 * Evaluate a cubic Bézier curve at parameter `t` in [0, 1].
 */
export function evalCubic(
  curve: Pick<CubicCurve, "p0" | "c1" | "c2" | "p3">,
  t: number,
): Point {
  const clamped = Math.max(0, Math.min(1, t));
  const u = 1 - clamped;
  const uu = u * u;
  const tt = clamped * clamped;
  const uuu = uu * u;
  const ttt = tt * clamped;
  return {
    x:
      uuu * curve.p0.x +
      3 * uu * clamped * curve.c1.x +
      3 * u * tt * curve.c2.x +
      ttt * curve.p3.x,
    y:
      uuu * curve.p0.y +
      3 * uu * clamped * curve.c1.y +
      3 * u * tt * curve.c2.y +
      ttt * curve.p3.y,
  };
}

/**
 * Evaluate the first derivative (tangent vector) of a cubic Bézier curve at `t` in [0, 1].
 */
export function evalCubicTangent(
  curve: Pick<CubicCurve, "p0" | "c1" | "c2" | "p3">,
  t: number,
): Point {
  const clamped = Math.max(0, Math.min(1, t));
  const u = 1 - clamped;
  return {
    x:
      3 * u * u * (curve.c1.x - curve.p0.x) +
      6 * u * clamped * (curve.c2.x - curve.c1.x) +
      3 * clamped * clamped * (curve.p3.x - curve.c2.x),
    y:
      3 * u * u * (curve.c1.y - curve.p0.y) +
      6 * u * clamped * (curve.c2.y - curve.c1.y) +
      3 * clamped * clamped * (curve.p3.y - curve.c2.y),
  };
}

/**
 * Compute a smooth cubic Bézier curve connecting two node rectangles.
 * Pass non-zero `bidirectionalOffset` (e.g. +28 / -28) when a reverse edge exists
 * so opposing edges bow symmetrically without colliding.
 */
export function computeEdgeCurve(
  from: NodeRect,
  to: NodeRect,
  options?: { bidirectionalOffset?: number; padding?: number },
): CubicCurve {
  const padding = options?.padding ?? 4;
  const bidi = options?.bidirectionalOffset ?? 0;
  const fromC = rectCenter(from);
  const toC = rectCenter(to);
  const rawDx = toC.x - fromC.x;
  const rawDy = toC.y - fromC.y;
  const rawDist = Math.hypot(rawDx, rawDy) || 1;

  // Unit perpendicular vector (rotated +90 deg from chord).
  const nx = -rawDy / rawDist;
  const ny = rawDx / rawDist;

  // Shift anchor aims slightly when bidirectional so entry/exit points also separate cleanly.
  const aimOffset = bidi * 0.42;
  const startTarget = { x: toC.x + nx * aimOffset, y: toC.y + ny * aimOffset };
  const endTarget = { x: fromC.x + nx * aimOffset, y: fromC.y + ny * aimOffset };

  const p0 = rectEdgePoint(from, startTarget, padding);
  const p3 = rectEdgePoint(to, endTarget, padding + 2);

  const dx = p3.x - p0.x;
  const dy = p3.y - p0.y;
  const dist = Math.hypot(dx, dy) || 1;
  const ux = dx / dist;
  const uy = dy / dist;
  const pnx = -uy;
  const pny = ux;

  // Handle length scales gracefully with distance; bow outward on bidirectional edges
  // and add a subtle organic arch even on single edges for crisp readability.
  const handleLen = Math.max(36, Math.min(130, dist * 0.34));
  const curveBow = bidi !== 0 ? bidi * 1.15 : Math.min(14, dist * 0.045);

  const horizontalDominant = Math.abs(dx) >= Math.abs(dy) * 0.75;
  let c1: Point;
  let c2: Point;

  if (bidi !== 0) {
    c1 = {
      x: p0.x + ux * handleLen + pnx * curveBow,
      y: p0.y + uy * handleLen + pny * curveBow,
    };
    c2 = {
      x: p3.x - ux * handleLen + pnx * curveBow,
      y: p3.y - uy * handleLen + pny * curveBow,
    };
  } else if (horizontalDominant) {
    const sx = dx >= 0 ? 1 : -1;
    c1 = { x: p0.x + sx * handleLen, y: p0.y + pny * curveBow * 0.5 };
    c2 = { x: p3.x - sx * handleLen, y: p3.y + pny * curveBow * 0.5 };
  } else {
    const sy = dy >= 0 ? 1 : -1;
    c1 = { x: p0.x + pnx * curveBow * 0.5, y: p0.y + sy * handleLen };
    c2 = { x: p3.x + pnx * curveBow * 0.5, y: p3.y - sy * handleLen };
  }

  const mid = evalCubic({ p0, c1, c2, p3 }, 0.5);
  const tan = evalCubicTangent({ p0, c1, c2, p3 }, 0.5);
  const midAngle = Math.atan2(tan.y, tan.x);

  return { p0, c1, c2, p3, mid, midAngle };
}

function pointToSegmentDistance(p: Point, a: Point, b: Point): number {
  const vx = b.x - a.x;
  const vy = b.y - a.y;
  const wx = p.x - a.x;
  const wy = p.y - a.y;
  const lenSq = vx * vx + vy * vy;
  if (lenSq < 1e-8) {
    return Math.hypot(p.x - a.x, p.y - a.y);
  }
  const t = Math.max(0, Math.min(1, (wx * vx + wy * vy) / lenSq));
  const projX = a.x + t * vx;
  const projY = a.y + t * vy;
  return Math.hypot(p.x - projX, p.y - projY);
}

/**
 * Compute minimum Euclidean distance from `point` to a sampled piecewise-linear
 * approximation of `curve`.
 */
export function distanceToEdgeCurve(
  curve: Pick<CubicCurve, "p0" | "c1" | "c2" | "p3">,
  point: Point,
  samples = 24,
): number {
  const count = Math.max(4, samples);
  let minDist = Number.POSITIVE_INFINITY;
  let prev = evalCubic(curve, 0);
  for (let i = 1; i <= count; i += 1) {
    const curr = evalCubic(curve, i / count);
    const d = pointToSegmentDistance(point, prev, curr);
    if (d < minDist) minDist = d;
    prev = curr;
  }
  return minDist;
}

/**
 * Hit-test whether `point` (in world coordinates) lies within `threshold` px of `curve`.
 */
export function hitTestEdge(
  curve: Pick<CubicCurve, "p0" | "c1" | "c2" | "p3">,
  point: Point,
  threshold = 12,
  samples = 24,
): boolean {
  return distanceToEdgeCurve(curve, point, samples) <= threshold;
}

/**
 * Compute a pan + scale transform that fits all `rects` cleanly inside `viewport`.
 */
export function computeFitTransform(
  rects: readonly NodeRect[],
  viewport: { width: number; height: number },
  options?: { padding?: number; minScale?: number; maxScale?: number },
): ViewportTransform {
  const width = Math.max(1, viewport.width);
  const height = Math.max(1, viewport.height);
  const padding = options?.padding ?? 96;
  const minScale = options?.minScale ?? 0.45;
  const maxScale = options?.maxScale ?? 1.1;

  if (rects.length === 0) {
    return { x: Math.round(width / 2), y: Math.round(height / 2), scale: 1 };
  }

  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;

  for (const r of rects) {
    if (r.x < minX) minX = r.x;
    if (r.y < minY) minY = r.y;
    if (r.x + r.width > maxX) maxX = r.x + r.width;
    if (r.y + r.height > maxY) maxY = r.y + r.height;
  }

  const contentW = Math.max(1, maxX - minX);
  const contentH = Math.max(1, maxY - minY);
  const availW = Math.max(120, width - padding * 2);
  const availH = Math.max(120, height - padding * 2);

  const rawScale = Math.min(availW / contentW, availH / contentH);
  const scale = Math.max(minScale, Math.min(maxScale, rawScale));

  const contentCenterX = (minX + maxX) / 2;
  const contentCenterY = (minY + maxY) / 2;

  return {
    x: width / 2 - contentCenterX * scale,
    y: height / 2 - contentCenterY * scale,
    scale,
  };
}

export function screenToWorld(point: Point, transform: ViewportTransform): Point {
  return {
    x: (point.x - transform.x) / transform.scale,
    y: (point.y - transform.y) / transform.scale,
  };
}

export function worldToScreen(point: Point, transform: ViewportTransform): Point {
  return {
    x: point.x * transform.scale + transform.x,
    y: point.y * transform.scale + transform.y,
  };
}

export function rectsOverlap(a: NodeRect, b: NodeRect, pad = 0): boolean {
  return (
    a.x - pad < b.x + b.width &&
    a.x + a.width + pad > b.x &&
    a.y - pad < b.y + b.height &&
    a.y + a.height + pad > b.y
  );
}

export function pointInRect(point: Point, rect: NodeRect, pad = 0): boolean {
  return (
    point.x >= rect.x - pad &&
    point.x <= rect.x + rect.width + pad &&
    point.y >= rect.y - pad &&
    point.y <= rect.y + rect.height + pad
  );
}

export function rectOverlapArea(a: NodeRect, b: NodeRect, pad = 0): number {
  const ox = Math.min(a.x + a.width + pad, b.x + b.width) - Math.max(a.x - pad, b.x);
  if (ox <= 0) return 0;
  const oy = Math.min(a.y + a.height + pad, b.y + b.height) - Math.max(a.y - pad, b.y);
  if (oy <= 0) return 0;
  return ox * oy;
}

export function truncateEdgeLabel(text: string, maxChars = 14): string {
  const clean = text.trim();
  return clean.length <= maxChars ? clean : `${clean.slice(0, maxChars - 1)}…`;
}

export function estimateEdgeLabelWidth(labelText: string): number {
  let width = 0;
  for (const ch of labelText) {
    width += ch.charCodeAt(0) > 0x7f ? 10.6 : 6.2;
  }
  return Math.max(24, width) + 14;
}

const EDGE_LABEL_SAMPLE_TS = [0.5, 0.36, 0.64, 0.26, 0.74] as const;
const EDGE_LABEL_MID_NORMAL_OFFSETS = [-24, 24, -42, 42, -62, 62] as const;
const EDGE_LABEL_SIDE_TS = [0.35, 0.65] as const;
const EDGE_LABEL_SIDE_OFFSETS = [-26, 26, -46, 46] as const;
const EDGE_LABEL_AXIS_SHIFTS: readonly Point[] = [
  { x: 0, y: -30 },
  { x: 0, y: 30 },
  { x: 0, y: -52 },
  { x: 0, y: 52 },
  { x: -44, y: 0 },
  { x: 44, y: 0 },
];

function buildEdgeLabelCandidates(curve: CubicCurve): Array<{ center: Point; penalty: number }> {
  const candidates: Array<{ center: Point; penalty: number }> = EDGE_LABEL_SAMPLE_TS.map((t) => ({
    center: evalCubic(curve, t),
    penalty: Math.abs(t - 0.5) * 36,
  }));
  const nx = -Math.sin(curve.midAngle);
  const ny = Math.cos(curve.midAngle);
  for (const offset of EDGE_LABEL_MID_NORMAL_OFFSETS) {
    candidates.push({
      center: { x: curve.mid.x + nx * offset, y: curve.mid.y + ny * offset },
      penalty: 24 + Math.abs(offset),
    });
  }
  for (const shift of EDGE_LABEL_AXIS_SHIFTS) {
    candidates.push({
      center: { x: curve.mid.x + shift.x, y: curve.mid.y + shift.y },
      penalty: 34 + Math.hypot(shift.x, shift.y),
    });
  }
  for (const t of EDGE_LABEL_SIDE_TS) {
    const pt = evalCubic(curve, t);
    const tan = evalCubicTangent(curve, t);
    const len = Math.hypot(tan.x, tan.y) || 1;
    const snx = -tan.y / len;
    const sny = tan.x / len;
    for (const offset of EDGE_LABEL_SIDE_OFFSETS) {
      candidates.push({
        center: { x: pt.x + snx * offset, y: pt.y + sny * offset },
        penalty: 44 + Math.abs(offset),
      });
    }
  }
  return candidates;
}

/**
 * Pick a label pill position along `curve` that avoids already-placed edge pills
 * and nearby node cards (including optional bubble headroom).
 */
export function chooseEdgeLabelCenter(
  curve: CubicCurve,
  pillWidth: number,
  pillHeight: number,
  placedPillRects: readonly NodeRect[],
  obstacleRects: readonly NodeRect[],
): { center: Point; rect: NodeRect } {
  let bestCenter = curve.mid;
  let bestRect: NodeRect = {
    x: curve.mid.x - pillWidth / 2,
    y: curve.mid.y - pillHeight / 2,
    width: pillWidth,
    height: pillHeight,
  };
  let bestScore = Number.POSITIVE_INFINITY;

  for (const cand of buildEdgeLabelCandidates(curve)) {
    const rect: NodeRect = {
      x: cand.center.x - pillWidth / 2,
      y: cand.center.y - pillHeight / 2,
      width: pillWidth,
      height: pillHeight,
    };
    let score = cand.penalty;
    for (const placed of placedPillRects) {
      const area = rectOverlapArea(rect, placed, 5);
      if (area > 0) score += 1200 + area * 0.25;
    }
    for (const obstacle of obstacleRects) {
      const area = rectOverlapArea(rect, obstacle, 8);
      if (area > 0) score += 1600 + area * 0.25;
    }
    if (score < bestScore) {
      bestScore = score;
      bestCenter = cand.center;
      bestRect = rect;
      if (score === 0) break;
    }
  }
  return { center: bestCenter, rect: bestRect };
}

export interface EdgeLabelLayout {
  readonly edgeId: string;
  readonly labelText: string;
  readonly center: Point;
  readonly rect: NodeRect;
}

export const EDGE_LABEL_PILL_HEIGHT = 20;

/**
 * Compute deterministic non-overlapping label pill layouts for all labeled edges.
 * Shared by canvas rendering and pointer hit-testing so clicking an offset pill selects its edge.
 */
export function computeEdgeLabelLayouts(
  edges: readonly { readonly id: string; readonly label?: string | null }[],
  curves: ReadonlyMap<string, CubicCurve>,
  obstacleRects: readonly NodeRect[],
  measurePillWidth?: (labelText: string) => number,
): EdgeLabelLayout[] {
  const placedRects: NodeRect[] = [];
  const layouts: EdgeLabelLayout[] = [];
  for (const edge of edges) {
    const rawLabel = edge.label?.trim();
    if (!rawLabel) continue;
    const curve = curves.get(edge.id);
    if (!curve) continue;
    const labelText = truncateEdgeLabel(rawLabel, 14);
    const pillWidth = measurePillWidth
      ? measurePillWidth(labelText)
      : estimateEdgeLabelWidth(labelText);
    const placed = chooseEdgeLabelCenter(
      curve,
      pillWidth,
      EDGE_LABEL_PILL_HEIGHT,
      placedRects,
      obstacleRects,
    );
    placedRects.push(placed.rect);
    layouts.push({
      edgeId: edge.id,
      labelText,
      center: placed.center,
      rect: placed.rect,
    });
  }
  return layouts;
}

/**
 * Smoothly fade a traveling particle capsule in/out away from source & target cards
 * so the canvas layer never gets half-clipped behind DOM node boundaries.
 */
export function computeParticleCapsuleAlpha(easedT: number): number {
  if (easedT <= 0.16 || easedT >= 0.8) return 0;
  if (easedT < 0.28) return (easedT - 0.16) / 0.12;
  if (easedT > 0.66) return (0.8 - easedT) / 0.14;
  return 1;
}
