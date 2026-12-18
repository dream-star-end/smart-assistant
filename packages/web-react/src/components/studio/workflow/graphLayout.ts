// OCV5-1378 Media Studio workflow DAG layout, port geometry, Bézier curves, and connection validation.

import {
  PORT_LABELS,
  WORKFLOW_NODE_KINDS,
  WORKFLOW_NODE_SPECS,
  portsCompatible,
  type WorkflowEdge,
  type WorkflowNode,
  type WorkflowNodeKind,
  type WorkflowNodeSpec,
  type WorkflowPortSpec,
  type WorkflowPortType,
} from "../../../lib/studio/workflowTypes";

export const NODE_WIDTH = 276;
export const NODE_HEADER_HEIGHT = 40;
export const NODE_PORTS_TOP = 44;
export const PORT_ROW_HEIGHT = 24;
export const PORT_ROW_GAP = 4;
export const PORT_ROW_PITCH = PORT_ROW_HEIGHT + PORT_ROW_GAP;

const LAYER_GAP_X = 96;
const NODE_GAP_Y = 36;
const LAYOUT_ORIGIN_X = 48;
const LAYOUT_ORIGIN_Y = 48;

export interface Point2D {
  x: number;
  y: number;
}

export interface NodeBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface WorkflowCamera {
  x: number;
  y: number;
  k: number;
}

const BODY_HEIGHT_BY_KIND: Record<WorkflowNodeKind, number> = {
  source_prompt: 128,
  source_asset: 148,
  source_music: 136,
  gen_image: 268,
  gen_video: 288,
  gen_tts: 204,
  gen_music: 204,
  gen_sfx: 176,
  proc_upscale: 164,
  proc_stt: 140,
  qa_inspect: 160,
  compare_select: 212,
  compose_cut: 224,
};

/** Estimate visual card height for auto-layout, minimap, and viewport fitting. */
export function estimateNodeHeight(
  node: Pick<WorkflowNode, "kind"> & Partial<Pick<WorkflowNode, "lastError" | "status">>,
): number {
  const spec = WORKFLOW_NODE_SPECS[node.kind];
  const portRows = Math.max(spec.inputs.length, spec.outputs.length);
  const portsHeight = portRows > 0 ? portRows * PORT_ROW_PITCH + 8 : 0;
  const bodyHeight = BODY_HEIGHT_BY_KIND[node.kind] ?? 180;
  const footerHeight = 34;
  const errorHeight = node.lastError || node.status === "failed" ? 44 : 0;
  return NODE_HEADER_HEIGHT + portsHeight + bodyHeight + footerHeight + errorHeight;
}

export function getNodeBounds(
  node: Pick<WorkflowNode, "kind" | "position"> & Partial<Pick<WorkflowNode, "lastError" | "status">>,
  offset?: Point2D,
): NodeBounds {
  return {
    x: node.position.x + (offset?.x ?? 0),
    y: node.position.y + (offset?.y ?? 0),
    width: NODE_WIDTH,
    height: estimateNodeHeight(node),
  };
}

export function getPortSpec(
  kind: WorkflowNodeKind,
  direction: "in" | "out",
  portId: string,
): WorkflowPortSpec | null {
  const spec = WORKFLOW_NODE_SPECS[kind];
  if (!spec) return null;
  const list = direction === "in" ? spec.inputs : spec.outputs;
  return list.find((p) => p.id === portId) ?? null;
}

/**
 * Exact anchor position (in world coordinates) of a node's input or output port.
 * Matches WorkflowNode.tsx header + fixed-pitch port rail so SVG edges align pixel-perfectly.
 */
export function getPortAnchor(
  node: Pick<WorkflowNode, "kind" | "position">,
  direction: "in" | "out",
  portId: string,
  offset?: Point2D,
): Point2D | null {
  const spec = WORKFLOW_NODE_SPECS[node.kind];
  if (!spec) return null;
  const list = direction === "in" ? spec.inputs : spec.outputs;
  const index = list.findIndex((p) => p.id === portId);
  if (index < 0) return null;
  const x = node.position.x + (offset?.x ?? 0) + (direction === "out" ? NODE_WIDTH : 0);
  const y =
    node.position.y +
    (offset?.y ?? 0) +
    NODE_PORTS_TOP +
    index * PORT_ROW_PITCH +
    PORT_ROW_HEIGHT / 2;
  return { x, y };
}

function round1(v: number): number {
  return Math.round(v * 10) / 10;
}

export function bezierControlOffset(x1: number, y1: number, x2: number, y2: number): number {
  const dx = x2 - x1;
  const dy = Math.abs(y2 - y1);
  if (dx >= 0) {
    return Math.max(48, Math.min(220, dx * 0.48 + Math.min(40, dy * 0.12)));
  }
  return Math.max(88, Math.min(260, Math.abs(dx) * 0.45 + dy * 0.25 + 60));
}

/** Smooth horizontal-tangent cubic Bézier SVG path string between two port anchors. */
export function bezierEdgePath(x1: number, y1: number, x2: number, y2: number): string {
  const c = bezierControlOffset(x1, y1, x2, y2);
  const cx1 = x1 + c;
  const cx2 = x2 - c;
  return `M ${round1(x1)} ${round1(y1)} C ${round1(cx1)} ${round1(y1)}, ${round1(cx2)} ${round1(y2)}, ${round1(x2)} ${round1(y2)}`;
}

/** Midpoint (t = 0.5) on the cubic Bézier curve produced by bezierEdgePath. */
export function bezierEdgeMidpoint(x1: number, y1: number, x2: number, y2: number): Point2D {
  const c = bezierControlOffset(x1, y1, x2, y2);
  const cx1 = x1 + c;
  const cx2 = x2 - c;
  return {
    x: round1(0.125 * x1 + 0.375 * cx1 + 0.375 * cx2 + 0.125 * x2),
    y: round1((y1 + y2) / 2),
  };
}

export type PortConnectionCheck =
  | { ok: true; replaceEdgeIds?: string[] }
  | { ok: false; reason: string };

/**
 * Validate port compatibility, duplicate edge, and DAG acyclicity before creating a wire.
 * If a non-multiple target port already has incoming edges, returns their IDs in replaceEdgeIds.
 */
export function canConnectPorts(
  nodes: readonly Pick<WorkflowNode, "id" | "kind">[],
  edges: readonly Pick<WorkflowEdge, "id" | "sourceNodeId" | "sourcePort" | "targetNodeId" | "targetPort">[],
  sourceNodeId: string,
  sourcePort: string,
  targetNodeId: string,
  targetPort: string,
): PortConnectionCheck {
  if (sourceNodeId === targetNodeId) {
    return { ok: false, reason: "节点不能连接到自身" };
  }
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const src = byId.get(sourceNodeId);
  const dst = byId.get(targetNodeId);
  if (!src || !dst) {
    return { ok: false, reason: "源节点或目标节点不存在" };
  }
  const srcSpec = getPortSpec(src.kind, "out", sourcePort);
  const dstSpec = getPortSpec(dst.kind, "in", targetPort);
  if (!srcSpec || !dstSpec) {
    return { ok: false, reason: "端口定义不存在" };
  }
  if (!portsCompatible(srcSpec.type, dstSpec.type)) {
    return {
      ok: false,
      reason: `端口类型不兼容（${PORT_LABELS[srcSpec.type]} → ${PORT_LABELS[dstSpec.type]}）`,
    };
  }
  const duplicate = edges.some(
    (e) =>
      e.sourceNodeId === sourceNodeId &&
      e.sourcePort === sourcePort &&
      e.targetNodeId === targetNodeId &&
      e.targetPort === targetPort,
  );
  if (duplicate) {
    return { ok: false, reason: "该连线已存在" };
  }

  // Cycle check: if sourceNodeId is reachable downstream from targetNodeId, adding source -> target creates a cycle.
  const adj = new Map<string, string[]>();
  for (const e of edges) {
    const list = adj.get(e.sourceNodeId);
    if (list) list.push(e.targetNodeId);
    else adj.set(e.sourceNodeId, [e.targetNodeId]);
  }
  const visited = new Set<string>([targetNodeId]);
  const stack: string[] = [targetNodeId];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    for (const next of adj.get(cur) ?? []) {
      if (next === sourceNodeId) {
        return { ok: false, reason: "不能形成循环依赖" };
      }
      if (!visited.has(next)) {
        visited.add(next);
        stack.push(next);
      }
    }
  }

  if (!dstSpec.multiple) {
    const existingOnTarget = edges
      .filter((e) => e.targetNodeId === targetNodeId && e.targetPort === targetPort)
      .map((e) => e.id);
    if (existingOnTarget.length > 0) {
      return { ok: true, replaceEdgeIds: existingOnTarget };
    }
  }

  return { ok: true };
}

/**
 * Topological layered layout (Kahn's longest-path rank + parent barycenter Y-ordering to reduce crossings).
 */
export function autoLayoutNodes(
  nodes: readonly Pick<WorkflowNode, "id" | "kind" | "position" | "lastError" | "status">[],
  edges: readonly Pick<WorkflowEdge, "sourceNodeId" | "targetNodeId">[],
): Record<string, Point2D> {
  if (nodes.length === 0) return {};

  const byId = new Map(nodes.map((n) => [n.id, n]));
  const inDegree = new Map<string, number>();
  const outgoing = new Map<string, string[]>();
  const incoming = new Map<string, string[]>();
  const rank = new Map<string, number>();

  for (const n of nodes) {
    inDegree.set(n.id, 0);
    outgoing.set(n.id, []);
    incoming.set(n.id, []);
    rank.set(n.id, 0);
  }

  const seenEdgePairs = new Set<string>();
  for (const e of edges) {
    if (e.sourceNodeId === e.targetNodeId) continue;
    if (!byId.has(e.sourceNodeId) || !byId.has(e.targetNodeId)) continue;
    const pairKey = `${e.sourceNodeId}->${e.targetNodeId}`;
    if (seenEdgePairs.has(pairKey)) continue;
    seenEdgePairs.add(pairKey);
    outgoing.get(e.sourceNodeId)!.push(e.targetNodeId);
    incoming.get(e.targetNodeId)!.push(e.sourceNodeId);
    inDegree.set(e.targetNodeId, (inDegree.get(e.targetNodeId) ?? 0) + 1);
  }

  const queue = nodes
    .filter((n) => (inDegree.get(n.id) ?? 0) === 0)
    .sort((a, b) => a.position.y - b.position.y || a.position.x - b.position.x)
    .map((n) => n.id);

  const visited = new Set<string>();
  let head = 0;
  while (head < queue.length) {
    const cur = queue[head++]!;
    visited.add(cur);
    const curRank = rank.get(cur) ?? 0;
    for (const next of outgoing.get(cur) ?? []) {
      const nextRank = Math.max(rank.get(next) ?? 0, curRank + 1);
      rank.set(next, nextRank);
      const deg = (inDegree.get(next) ?? 1) - 1;
      inDegree.set(next, deg);
      if (deg === 0) {
        queue.push(next);
      }
    }
  }

  // Fallback for any disconnected cycle remnants so no node is dropped.
  let maxRank = 0;
  for (const r of rank.values()) maxRank = Math.max(maxRank, r);
  for (const n of nodes) {
    if (!visited.has(n.id)) {
      rank.set(n.id, maxRank + 1);
    }
  }

  const layers = new Map<number, typeof nodes[number][]>();
  for (const n of nodes) {
    const r = rank.get(n.id) ?? 0;
    const list = layers.get(r);
    if (list) list.push(n);
    else layers.set(r, [n]);
  }

  const sortedRanks = [...layers.keys()].sort((a, b) => a - b);
  const placedCenterY = new Map<string, number>();
  const columnHeights = new Map<number, number>();
  const columnOrdered = new Map<number, typeof nodes[number][]>();

  for (const r of sortedRanks) {
    const group = [...(layers.get(r) ?? [])];
    group.sort((a, b) => {
      const bary = (node: typeof a): number => {
        const parents = incoming.get(node.id) ?? [];
        const ys = parents
          .map((pid) => placedCenterY.get(pid))
          .filter((v): v is number => typeof v === "number");
        if (ys.length > 0) {
          return ys.reduce((sum, v) => sum + v, 0) / ys.length;
        }
        return node.position.y;
      };
      return bary(a) - bary(b) || a.position.y - b.position.y || a.position.x - b.position.x;
    });
    columnOrdered.set(r, group);

    let y = LAYOUT_ORIGIN_Y;
    for (const n of group) {
      const h = estimateNodeHeight(n);
      placedCenterY.set(n.id, y + h / 2);
      y += h + NODE_GAP_Y;
    }
    columnHeights.set(r, Math.max(0, y - LAYOUT_ORIGIN_Y - NODE_GAP_Y));
  }

  let maxColHeight = 0;
  for (const h of columnHeights.values()) maxColHeight = Math.max(maxColHeight, h);

  const result: Record<string, Point2D> = {};
  for (let colIdx = 0; colIdx < sortedRanks.length; colIdx++) {
    const r = sortedRanks[colIdx]!;
    const group = columnOrdered.get(r) ?? [];
    const colH = columnHeights.get(r) ?? 0;
    const x = LAYOUT_ORIGIN_X + colIdx * (NODE_WIDTH + LAYER_GAP_X);
    let y = LAYOUT_ORIGIN_Y + Math.round((maxColHeight - colH) / 2);
    for (const n of group) {
      result[n.id] = { x: Math.round(x), y: Math.round(y) };
      y += estimateNodeHeight(n) + NODE_GAP_Y;
    }
  }

  return result;
}

export interface RecommendedDownstreamNode {
  kind: WorkflowNodeKind;
  spec: WorkflowNodeSpec;
  targetPort: string;
  targetPortLabel: string;
  targetPortType: WorkflowPortType;
}

const RECOMMENDED_PRIORITY: Record<WorkflowPortType, readonly WorkflowNodeKind[]> = {
  text: ["gen_image", "gen_video", "gen_tts", "gen_music", "gen_sfx", "qa_inspect", "compare_select"],
  image: ["gen_video", "proc_upscale", "gen_image", "compare_select", "qa_inspect"],
  video: ["compose_cut", "proc_upscale", "proc_stt", "qa_inspect", "gen_video", "compare_select"],
  audio: ["compose_cut", "proc_stt", "compare_select"],
  cues: ["compose_cut", "compare_select"],
  any: ["gen_video", "gen_image", "proc_upscale", "qa_inspect", "compose_cut", "compare_select"],
};

/** Recommend compatible downstream node types when dropping a wire onto blank canvas. */
export function recommendedNodesForPort(portType: WorkflowPortType): RecommendedDownstreamNode[] {
  const priority = RECOMMENDED_PRIORITY[portType] ?? [];
  const orderIndex = new Map<WorkflowNodeKind, number>(priority.map((k, idx) => [k, idx]));

  const items: RecommendedDownstreamNode[] = [];
  for (const kind of WORKFLOW_NODE_KINDS) {
    const spec = WORKFLOW_NODE_SPECS[kind];
    if (spec.inputs.length === 0) continue;
    const exactMatch = spec.inputs.find((p) => p.type === portType);
    const compatibleMatch = exactMatch ?? spec.inputs.find((p) => portsCompatible(portType, p.type));
    if (!compatibleMatch) continue;
    items.push({
      kind,
      spec,
      targetPort: compatibleMatch.id,
      targetPortLabel: compatibleMatch.label,
      targetPortType: compatibleMatch.type,
    });
  }

  items.sort((a, b) => {
    const pa = orderIndex.get(a.kind) ?? 99;
    const pb = orderIndex.get(b.kind) ?? 99;
    return pa - pb;
  });
  return items;
}

/** Fit camera to show all target nodes cleanly inside the viewport. */
export function fitWorkflowCamera(
  nodes: readonly Pick<WorkflowNode, "kind" | "position" | "lastError" | "status">[],
  viewport: { width: number; height: number },
  padding = { top: 56, right: 56, bottom: 96, left: 56 },
): WorkflowCamera {
  if (nodes.length === 0 || viewport.width <= 0 || viewport.height <= 0) {
    return { x: 40, y: 40, k: 1 };
  }
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  for (const n of nodes) {
    const b = getNodeBounds(n);
    minX = Math.min(minX, b.x);
    minY = Math.min(minY, b.y);
    maxX = Math.max(maxX, b.x + b.width);
    maxY = Math.max(maxY, b.y + b.height);
  }
  const availW = Math.max(120, viewport.width - padding.left - padding.right);
  const availH = Math.max(120, viewport.height - padding.top - padding.bottom);
  const spanW = Math.max(1, maxX - minX);
  const spanH = Math.max(1, maxY - minY);
  const k = Math.max(0.25, Math.min(1.15, availW / spanW, availH / spanH));
  const x = padding.left + (availW - (minX + maxX) * k) / 2;
  const y = padding.top + (availH - (minY + maxY) * k) / 2;
  return { x, y, k };
}

/** Zoom camera around a fixed screen point. */
export function zoomWorkflowCamera(
  cam: WorkflowCamera,
  screenPoint: Point2D,
  nextScale: number,
  minScale = 0.2,
  maxScale = 2.4,
): WorkflowCamera {
  const k = Math.max(minScale, Math.min(maxScale, nextScale));
  const worldX = (screenPoint.x - cam.x) / cam.k;
  const worldY = (screenPoint.y - cam.y) / cam.k;
  return {
    x: screenPoint.x - worldX * k,
    y: screenPoint.y - worldY * k,
    k,
  };
}
