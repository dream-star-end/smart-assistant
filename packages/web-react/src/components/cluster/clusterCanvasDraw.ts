import type { ClusterEdge, ClusterNode } from "@openclaude/protocol/browser";
import {
  NODE_CARD_APPROVAL_EXTRA_HEIGHT,
  NODE_CARD_HEIGHT,
  NODE_CARD_WIDTH,
  computeEdgeCurve,
  computeEdgeLabelLayouts,
  computeParticleCapsuleAlpha,
  evalCubic,
  evalCubicTangent,
  rectsOverlap,
  truncateEdgeLabel,
  type CubicCurve,
  type NodeRect,
  type Point,
  type ViewportTransform,
} from "./clusterGeometry";

export type ClusterParticleTone = "accent" | "green" | "amber" | "red";

export interface ClusterEdgeParticleInput {
  readonly fromNodeId: string;
  readonly toNodeId: string;
  readonly edgeId?: string;
  readonly label?: string;
  readonly tone?: ClusterParticleTone;
  readonly durationMs?: number;
}

export interface ActiveParticle {
  id: number;
  fromNodeId: string;
  toNodeId: string;
  edgeId?: string;
  label: string;
  tone: ClusterParticleTone;
  startTime: number;
  durationMs: number;
}

export interface ActiveRipple {
  id: number;
  x: number;
  y: number;
  tone: ClusterParticleTone;
  startTime: number;
  durationMs: number;
}

export interface DraftLinkPreview {
  readonly fromNodeId: string;
  readonly pointerWorld: Point;
  readonly hoverTargetNodeId: string | null;
}

export interface CachedPalette {
  accent: string;
  accentFg: string;
  success: string;
  warning: string;
  danger: string;
  borderStrong: string;
  muted: string;
  faint: string;
  surface: string;
  fg: string;
  isDark: boolean;
}

export const DEFAULT_PALETTE: CachedPalette = {
  accent: "AccentColor",
  accentFg: "Canvas",
  success: "CanvasText",
  warning: "CanvasText",
  danger: "CanvasText",
  borderStrong: "GrayText",
  muted: "GrayText",
  faint: "GrayText",
  surface: "Canvas",
  fg: "CanvasText",
  isDark: false,
};

export function readCachedPalette(): CachedPalette {
  if (typeof window === "undefined" || typeof document === "undefined") {
    return DEFAULT_PALETTE;
  }
  const root = document.documentElement;
  const styles = window.getComputedStyle(root);
  const pick = (name: string, fallback: string) => styles.getPropertyValue(name).trim() || fallback;
  const isDark = root.classList.contains("dark");
  return {
    accent: pick("--accent", DEFAULT_PALETTE.accent),
    accentFg: pick("--accent-fg", DEFAULT_PALETTE.accentFg),
    success: pick("--success", DEFAULT_PALETTE.success),
    warning: pick("--warning", DEFAULT_PALETTE.warning),
    danger: pick("--danger", DEFAULT_PALETTE.danger),
    borderStrong: pick("--border-strong", pick("--border-control", DEFAULT_PALETTE.borderStrong)),
    muted: pick("--muted", DEFAULT_PALETTE.muted),
    faint: pick("--faint", DEFAULT_PALETTE.faint),
    surface: pick("--surface", DEFAULT_PALETTE.surface),
    fg: pick("--fg", DEFAULT_PALETTE.fg),
    isDark,
  };
}

export function toneColor(palette: CachedPalette, tone: ClusterParticleTone): string {
  if (tone === "green") return palette.success;
  if (tone === "amber") return palette.warning;
  if (tone === "red") return palette.danger;
  return palette.accent;
}

export function getNodeRect(
  node: ClusterNode,
  positions: Readonly<Record<string, Point>>,
): NodeRect {
  const pos = positions[node.id];
  const x = pos ? pos.x : node.x;
  const y = pos ? pos.y : node.y;
  const height = node.approval
    ? NODE_CARD_HEIGHT + NODE_CARD_APPROVAL_EXTRA_HEIGHT
    : NODE_CARD_HEIGHT;
  return { x, y, width: NODE_CARD_WIDTH, height };
}

export function buildEdgeCurves(
  nodes: readonly ClusterNode[],
  edges: readonly ClusterEdge[],
  positions: Readonly<Record<string, Point>>,
): Map<string, CubicCurve> {
  const rectById = new Map<string, NodeRect>();
  for (const node of nodes) rectById.set(node.id, getNodeRect(node, positions));

  const pairSet = new Set<string>();
  for (const edge of edges) pairSet.add(`${edge.fromNodeId}->${edge.toNodeId}`);

  const curves = new Map<string, CubicCurve>();
  for (const edge of edges) {
    const fromRect = rectById.get(edge.fromNodeId);
    const toRect = rectById.get(edge.toNodeId);
    if (!fromRect || !toRect) continue;
    const bidirectionalOffset = pairSet.has(`${edge.toNodeId}->${edge.fromNodeId}`) ? 24 : 0;
    curves.set(edge.id, computeEdgeCurve(fromRect, toRect, { bidirectionalOffset }));
  }
  return curves;
}

export function buildObstacleRects(
  nodes: readonly ClusterNode[],
  positions: Readonly<Record<string, Point>>,
  hubReplyBubble?: string | null,
): { rectById: Map<string, NodeRect>; obstacleRects: NodeRect[] } {
  const rectById = new Map<string, NodeRect>();
  const obstacleRects: NodeRect[] = [];
  const hasHubReply = Boolean(hubReplyBubble?.trim());
  for (const node of nodes) {
    const rect = getNodeRect(node, positions);
    rectById.set(node.id, rect);
    const hasBubble = Boolean(node.liveBubble?.trim() || (node.isHub && hasHubReply));
    obstacleRects.push(
      hasBubble
        ? { x: rect.x - 6, y: rect.y - 42, width: rect.width + 12, height: rect.height + 42 }
        : rect,
    );
  }
  return { rectById, obstacleRects };
}

export function truncateLabel(text: string, maxChars: number): string {
  return truncateEdgeLabel(text, maxChars);
}

function easeInOutCubic(t: number): number {
  return t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2;
}

function drawRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
) {
  const radius = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.lineTo(x + w - radius, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + radius);
  ctx.lineTo(x + w, y + h - radius);
  ctx.quadraticCurveTo(x + w, y + h, x + w - radius, y + h);
  ctx.lineTo(x + radius, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - radius);
  ctx.lineTo(x, y + radius);
  ctx.quadraticCurveTo(x, y, x + radius, y);
  ctx.closePath();
}

function drawArrowhead(
  ctx: CanvasRenderingContext2D,
  tip: Point,
  angle: number,
  size: number,
  color: string,
) {
  ctx.save();
  ctx.translate(tip.x, tip.y);
  ctx.rotate(angle);
  ctx.beginPath();
  ctx.moveTo(0, 0);
  ctx.lineTo(-size, -size * 0.56);
  ctx.lineTo(-size * 0.72, 0);
  ctx.lineTo(-size, size * 0.56);
  ctx.closePath();
  ctx.fillStyle = color;
  ctx.fill();
  ctx.restore();
}

function resolveParticleCurve(
  particle: ActiveParticle,
  curves: ReadonlyMap<string, CubicCurve>,
  rectById: ReadonlyMap<string, NodeRect>,
): CubicCurve | undefined {
  if (particle.edgeId) {
    const exact = curves.get(particle.edgeId);
    if (exact) return exact;
  }
  const from = rectById.get(particle.fromNodeId);
  const to = rectById.get(particle.toNodeId);
  return from && to ? computeEdgeCurve(from, to) : undefined;
}

export function advanceParticles(
  particles: ActiveParticle[],
  ripples: ActiveRipple[],
  edges: readonly ClusterEdge[],
  curves: ReadonlyMap<string, CubicCurve>,
  rectById: ReadonlyMap<string, NodeRect>,
  now: number,
  allocId: () => number,
): { remaining: ActiveParticle[]; activeEdgeTones: Map<string, ClusterParticleTone> } {
  const activeEdgeTones = new Map<string, ClusterParticleTone>();
  const remaining: ActiveParticle[] = [];

  for (const p of particles) {
    if (now - p.startTime >= p.durationMs) {
      const curve = resolveParticleCurve(p, curves, rectById);
      if (curve) {
        ripples.push({
          id: allocId(),
          x: curve.p3.x,
          y: curve.p3.y,
          tone: p.tone,
          startTime: now,
          durationMs: 560,
        });
      }
      continue;
    }
    remaining.push(p);
    markActiveEdgeTone(activeEdgeTones, p, edges);
  }
  return { remaining, activeEdgeTones };
}

function markActiveEdgeTone(
  activeEdgeTones: Map<string, ClusterParticleTone>,
  p: ActiveParticle,
  edges: readonly ClusterEdge[],
) {
  if (p.edgeId) {
    activeEdgeTones.set(p.edgeId, p.tone);
    return;
  }
  for (const e of edges) {
    if (e.fromNodeId === p.fromNodeId && e.toNodeId === p.toNodeId) {
      activeEdgeTones.set(e.id, p.tone);
    }
  }
}

function resolveEdgeStrokeColor(
  palette: CachedPalette,
  activeTone: ClusterParticleTone | undefined,
  highlighted: boolean,
): string {
  if (activeTone) return toneColor(palette, activeTone);
  if (highlighted) return palette.accent;
  return palette.borderStrong;
}

function drawEdgeLabelPill(
  ctx: CanvasRenderingContext2D,
  center: Point,
  pillW: number,
  pillH: number,
  labelText: string,
  palette: CachedPalette,
  strokeColor: string,
  emphasize: boolean,
  isSelected: boolean,
) {
  ctx.save();
  ctx.font = '500 10.5px "Inter Variable", system-ui, -apple-system, "PingFang SC", sans-serif';
  drawRoundedRect(ctx, center.x - pillW / 2, center.y - pillH / 2, pillW, pillH, 10);
  ctx.fillStyle = palette.surface;
  ctx.globalAlpha = emphasize ? 0.98 : 0.92;
  ctx.fill();
  ctx.lineWidth = isSelected ? 1.3 : 1;
  ctx.strokeStyle = emphasize ? strokeColor : palette.borderStrong;
  ctx.stroke();
  ctx.fillStyle = emphasize ? strokeColor : palette.muted;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(labelText, center.x, center.y + 0.5);
  ctx.restore();
}

interface EdgePillStyle {
  readonly strokeColor: string;
  readonly emphasize: boolean;
  readonly isSelected: boolean;
}

function drawEdgeLabelPills(
  ctx: CanvasRenderingContext2D,
  edges: readonly ClusterEdge[],
  curves: ReadonlyMap<string, CubicCurve>,
  pillStyleByEdgeId: ReadonlyMap<string, EdgePillStyle>,
  palette: CachedPalette,
  obstacleRects: readonly NodeRect[],
) {
  if (pillStyleByEdgeId.size === 0) return;
  ctx.save();
  ctx.font = '500 10.5px "Inter Variable", system-ui, -apple-system, "PingFang SC", sans-serif';
  const layouts = computeEdgeLabelLayouts(
    edges,
    curves,
    obstacleRects,
    (text) => ctx.measureText(text).width + 14,
  );
  for (const layout of layouts) {
    const style = pillStyleByEdgeId.get(layout.edgeId);
    if (!style) continue;
    drawEdgeLabelPill(
      ctx,
      layout.center,
      layout.rect.width,
      layout.rect.height,
      layout.labelText,
      palette,
      style.strokeColor,
      style.emphasize,
      style.isSelected,
    );
  }
  ctx.restore();
}

export function drawPersistentEdges(
  ctx: CanvasRenderingContext2D,
  edges: readonly ClusterEdge[],
  curves: ReadonlyMap<string, CubicCurve>,
  activeEdgeTones: ReadonlyMap<string, ClusterParticleTone>,
  palette: CachedPalette,
  scale: number,
  selection: {
    selectedEdgeId: string | null;
    selectedNodeId: string | null;
    hoveredEdgeId: string | null;
  },
  obstacleRects: readonly NodeRect[] = [],
) {
  const pillStyleByEdgeId = new Map<string, EdgePillStyle>();

  for (const edge of edges) {
    const curve = curves.get(edge.id);
    if (!curve) continue;
    const activeTone = activeEdgeTones.get(edge.id);
    const isSelected = edge.id === selection.selectedEdgeId;
    const isHovered = edge.id === selection.hoveredEdgeId;
    const connected =
      selection.selectedNodeId !== null &&
      (edge.fromNodeId === selection.selectedNodeId || edge.toNodeId === selection.selectedNodeId);
    const highlighted = isSelected || isHovered || connected || Boolean(activeTone);
    const strokeColor = resolveEdgeStrokeColor(palette, activeTone, highlighted);

    ctx.save();
    ctx.beginPath();
    ctx.moveTo(curve.p0.x, curve.p0.y);
    ctx.bezierCurveTo(curve.c1.x, curve.c1.y, curve.c2.x, curve.c2.y, curve.p3.x, curve.p3.y);
    ctx.lineCap = "round";
    ctx.setLineDash(highlighted ? [] : [5, 5]);
    ctx.lineWidth = isSelected || activeTone ? 2.4 : highlighted ? 1.9 : 1.45;
    ctx.globalAlpha = isSelected || activeTone ? 0.96 : highlighted ? 0.78 : 0.85;
    ctx.strokeStyle = strokeColor;
    ctx.stroke();
    ctx.restore();

    const endTan = evalCubicTangent(curve, 0.98);
    drawArrowhead(ctx, curve.p3, Math.atan2(endTan.y, endTan.x), highlighted ? 9 : 7.5, strokeColor);

    if (edge.label && scale >= 0.45) {
      pillStyleByEdgeId.set(edge.id, {
        strokeColor,
        emphasize: isSelected || isHovered || Boolean(activeTone),
        isSelected,
      });
    }
  }

  drawEdgeLabelPills(ctx, edges, curves, pillStyleByEdgeId, palette, obstacleRects);
}

export function drawDraftLink(
  ctx: CanvasRenderingContext2D,
  draftLink: DraftLinkPreview | null,
  rectById: ReadonlyMap<string, NodeRect>,
  palette: CachedPalette,
) {
  if (!draftLink) return;
  const fromRect = rectById.get(draftLink.fromNodeId);
  if (!fromRect) return;
  const targetRect = draftLink.hoverTargetNodeId
    ? rectById.get(draftLink.hoverTargetNodeId)
    : undefined;
  const draftCurve = targetRect
    ? computeEdgeCurve(fromRect, targetRect)
    : computeEdgeCurve(
        {
          x: fromRect.x + fromRect.width - 1,
          y: fromRect.y + fromRect.height / 2 - 1,
          width: 2,
          height: 2,
        },
        {
          x: draftLink.pointerWorld.x - 1,
          y: draftLink.pointerWorld.y - 1,
          width: 2,
          height: 2,
        },
        { padding: 0 },
      );

  ctx.save();
  ctx.beginPath();
  ctx.moveTo(draftCurve.p0.x, draftCurve.p0.y);
  ctx.bezierCurveTo(
    draftCurve.c1.x,
    draftCurve.c1.y,
    draftCurve.c2.x,
    draftCurve.c2.y,
    draftCurve.p3.x,
    draftCurve.p3.y,
  );
  ctx.setLineDash([6, 5]);
  ctx.lineWidth = 2.2;
  ctx.strokeStyle = palette.accent;
  ctx.lineCap = "round";
  ctx.stroke();
  ctx.restore();

  const tan = evalCubicTangent(draftCurve, 0.98);
  drawArrowhead(ctx, draftCurve.p3, Math.atan2(tan.y, tan.x), 9, palette.accent);
}

function drawParticleCapsule(
  ctx: CanvasRenderingContext2D,
  head: Point,
  label: string,
  color: string,
  palette: CachedPalette,
  alpha: number,
  obstacleRects: readonly NodeRect[],
) {
  if (alpha <= 0.02) return;
  ctx.save();
  ctx.font = '600 10px "Inter Variable", system-ui, -apple-system, "PingFang SC", sans-serif';
  const bw = ctx.measureText(label).width + 12;
  const bh = 18;
  const bx = head.x - bw / 2;
  const by = head.y - 26;
  const capsuleRect: NodeRect = { x: bx, y: by, width: bw, height: bh };
  if (obstacleRects.some((r) => rectsOverlap(capsuleRect, r, 4))) {
    ctx.restore();
    return;
  }
  drawRoundedRect(ctx, bx, by, bw, bh, 9);
  ctx.fillStyle = palette.surface;
  ctx.globalAlpha = 0.96 * alpha;
  ctx.fill();
  ctx.lineWidth = 1.2;
  ctx.strokeStyle = color;
  ctx.stroke();
  ctx.fillStyle = color;
  ctx.globalAlpha = alpha;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(label, head.x, by + bh / 2 + 0.5);
  ctx.restore();
}

export function drawParticles(
  ctx: CanvasRenderingContext2D,
  particles: readonly ActiveParticle[],
  curves: ReadonlyMap<string, CubicCurve>,
  rectById: ReadonlyMap<string, NodeRect>,
  palette: CachedPalette,
  now: number,
  edgeLabelById?: ReadonlyMap<string, string>,
  obstacleRects: readonly NodeRect[] = [],
) {
  for (const p of particles) {
    const curve = resolveParticleCurve(p, curves, rectById);
    if (!curve) continue;
    const raw = Math.max(0, Math.min(1, (now - p.startTime) / p.durationMs));
    const eased = easeInOutCubic(raw);
    const color = toneColor(palette, p.tone);
    const head = evalCubic(curve, eased);

    for (let i = 10; i >= 1; i -= 1) {
      const frac = i / 10;
      const pt = evalCubic(curve, Math.max(0, eased - 0.14 * frac));
      ctx.save();
      ctx.beginPath();
      ctx.arc(pt.x, pt.y, 4.2 * (1 - frac * 0.72), 0, Math.PI * 2);
      ctx.fillStyle = color;
      ctx.globalAlpha = (1 - frac) * 0.42;
      ctx.fill();
      ctx.restore();
    }

    ctx.save();
    ctx.beginPath();
    ctx.arc(head.x, head.y, 9.5, 0, Math.PI * 2);
    ctx.fillStyle = color;
    ctx.globalAlpha = 0.22;
    ctx.fill();
    ctx.beginPath();
    ctx.arc(head.x, head.y, 4.4, 0, Math.PI * 2);
    ctx.globalAlpha = 1;
    ctx.fill();
    ctx.beginPath();
    ctx.arc(head.x, head.y, 1.9, 0, Math.PI * 2);
    ctx.fillStyle = palette.accentFg;
    ctx.globalAlpha = 0.92;
    ctx.fill();
    ctx.restore();

    const staticLabel = p.edgeId ? edgeLabelById?.get(p.edgeId) : undefined;
    if (p.label && p.label !== staticLabel) {
      drawParticleCapsule(
        ctx,
        head,
        p.label,
        color,
        palette,
        computeParticleCapsuleAlpha(eased),
        obstacleRects,
      );
    }
  }
}

export function drawRipples(
  ctx: CanvasRenderingContext2D,
  ripples: ActiveRipple[],
  palette: CachedPalette,
  now: number,
): ActiveRipple[] {
  const remaining: ActiveRipple[] = [];
  for (const r of ripples) {
    const progress = (now - r.startTime) / r.durationMs;
    if (progress >= 1) continue;
    remaining.push(r);
    ctx.save();
    ctx.beginPath();
    ctx.arc(r.x, r.y, 5 + progress * 22, 0, Math.PI * 2);
    ctx.strokeStyle = toneColor(palette, r.tone);
    ctx.lineWidth = 2 * (1 - progress * 0.5);
    ctx.globalAlpha = (1 - progress) * 0.72;
    ctx.stroke();
    ctx.restore();
  }
  return remaining;
}

export function renderClusterCanvasFrame(
  canvas: HTMLCanvasElement,
  state: {
    nodes: readonly ClusterNode[];
    edges: readonly ClusterEdge[];
    nodePositions: Readonly<Record<string, Point>>;
    transform: ViewportTransform;
    width: number;
    height: number;
    selectedEdgeId: string | null;
    selectedNodeId: string | null;
    hoveredEdgeId: string | null;
    draftLink: DraftLinkPreview | null;
    hubReplyBubble?: string | null;
  },
  palette: CachedPalette,
  particles: ActiveParticle[],
  ripples: ActiveRipple[],
  now: number,
  allocId: () => number,
): { particles: ActiveParticle[]; ripples: ActiveRipple[] } {
  const ctx = canvas.getContext("2d");
  if (!ctx) return { particles, ripples };

  const dpr = Math.min(2, typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1);
  const pixelW = Math.max(1, Math.floor(state.width * dpr));
  const pixelH = Math.max(1, Math.floor(state.height * dpr));
  if (canvas.width !== pixelW || canvas.height !== pixelH) {
    canvas.width = pixelW;
    canvas.height = pixelH;
  }

  ctx.save();
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, state.width, state.height);
  ctx.translate(state.transform.x, state.transform.y);
  ctx.scale(state.transform.scale, state.transform.scale);

  const curves = buildEdgeCurves(state.nodes, state.edges, state.nodePositions);
  const { rectById, obstacleRects } = buildObstacleRects(
    state.nodes,
    state.nodePositions,
    state.hubReplyBubble,
  );
  const edgeLabelById = new Map<string, string>();
  for (const edge of state.edges) {
    if (edge.label) edgeLabelById.set(edge.id, truncateLabel(edge.label, 12));
  }

  const nextRipples = [...ripples];
  const { remaining, activeEdgeTones } = advanceParticles(
    particles,
    nextRipples,
    state.edges,
    curves,
    rectById,
    now,
    allocId,
  );
  drawPersistentEdges(
    ctx,
    state.edges,
    curves,
    activeEdgeTones,
    palette,
    state.transform.scale,
    {
      selectedEdgeId: state.selectedEdgeId,
      selectedNodeId: state.selectedNodeId,
      hoveredEdgeId: state.hoveredEdgeId,
    },
    obstacleRects,
  );
  drawDraftLink(ctx, state.draftLink, rectById, palette);
  drawParticles(ctx, remaining, curves, rectById, palette, now, edgeLabelById, obstacleRects);
  const survivingRipples = drawRipples(ctx, nextRipples, palette, now);

  ctx.restore();
  return { particles: remaining, ripples: survivingRipples };
}
