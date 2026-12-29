// OCV5-1378 Bottom-left interactive MiniMap + bottom-center floating canvas controls bar.

import {
  Hand,
  LayoutGrid,
  Maximize,
  Minus,
  MousePointer2,
  Plus,
  Redo2,
  Undo2,
} from "lucide-react";
import { type PointerEvent as ReactPointerEvent, memo, useMemo, useRef } from "react";
import {
  WORKFLOW_NODE_SPECS,
  type WorkflowEdge,
  type WorkflowNode,
} from "../../../lib/studio/workflowTypes";
import { getNodeBounds, type Point2D, type WorkflowCamera } from "./graphLayout";

export interface WorkflowMiniMapProps {
  nodes: readonly WorkflowNode[];
  edges: readonly WorkflowEdge[];
  dragOffsets?: Readonly<Record<string, Point2D>>;
  selectedNodeIds: readonly string[];
  directorFocusNodeIds?: readonly string[];
  camera: WorkflowCamera;
  viewport: { width: number; height: number };
  handMode: boolean;
  canUndo: boolean;
  canRedo: boolean;
  onNavigate: (worldX: number, worldY: number) => void;
  onZoomIn: () => void;
  onZoomOut: () => void;
  onZoomReset: () => void;
  onFitView: () => void;
  onAutoLayout: () => void;
  onUndo: () => void;
  onRedo: () => void;
  onToggleHand: () => void;
}

const MAP_W = 176;
const MAP_H = 112;
const MAP_PAD = 80;

const MINI_CAT_COLOR: Record<string, string> = {
  source: "var(--iui-c1, var(--info))",
  generate: "var(--iui-c5, var(--accent))",
  process: "var(--iui-c2, var(--success))",
  branch: "var(--iui-c3, var(--warning))",
  compose: "var(--iui-c4, var(--accent))",
};

const TB_BTN =
  "inline-flex items-center justify-center size-7 rounded-sm text-muted cursor-pointer hover:enabled:bg-hover hover:enabled:text-fg disabled:opacity-35 disabled:cursor-default";

export const WorkflowMiniMap = memo(function WorkflowMiniMap(props: WorkflowMiniMapProps) {
  const {
    nodes,
    edges,
    dragOffsets,
    selectedNodeIds,
    directorFocusNodeIds,
    camera,
    viewport,
    handMode,
    canUndo,
    canRedo,
    onNavigate,
    onZoomIn,
    onZoomOut,
    onZoomReset,
    onFitView,
    onAutoLayout,
    onUndo,
    onRedo,
    onToggleHand,
  } = props;

  const svgRef = useRef<SVGSVGElement>(null);
  const draggingRef = useRef(false);
  const selectedSet = useMemo(() => new Set(selectedNodeIds), [selectedNodeIds]);
  const directorSet = useMemo(() => new Set(directorFocusNodeIds ?? []), [directorFocusNodeIds]);

  // Visible world rectangle
  const viewWorld = useMemo(() => {
    const k = Math.max(0.05, camera.k);
    return {
      x: -camera.x / k,
      y: -camera.y / k,
      width: Math.max(100, viewport.width) / k,
      height: Math.max(100, viewport.height) / k,
    };
  }, [camera, viewport]);

  const mapMetrics = useMemo(() => {
    let minX = viewWorld.x;
    let minY = viewWorld.y;
    let maxX = viewWorld.x + viewWorld.width;
    let maxY = viewWorld.y + viewWorld.height;

    const boundsList = nodes.map((n) => ({
      node: n,
      bounds: getNodeBounds(n, dragOffsets?.[n.id]),
    }));

    for (const item of boundsList) {
      minX = Math.min(minX, item.bounds.x);
      minY = Math.min(minY, item.bounds.y);
      maxX = Math.max(maxX, item.bounds.x + item.bounds.width);
      maxY = Math.max(maxY, item.bounds.y + item.bounds.height);
    }

    minX -= MAP_PAD;
    minY -= MAP_PAD;
    maxX += MAP_PAD;
    maxY += MAP_PAD;

    const worldW = Math.max(400, maxX - minX);
    const worldH = Math.max(260, maxY - minY);
    const scale = Math.min(MAP_W / worldW, MAP_H / worldH);
    const offsetX = (MAP_W - worldW * scale) / 2;
    const offsetY = (MAP_H - worldH * scale) / 2;

    const toMap = (wx: number, wy: number) => ({
      x: offsetX + (wx - minX) * scale,
      y: offsetY + (wy - minY) * scale,
    });
    const toWorld = (mx: number, my: number) => ({
      x: minX + (mx - offsetX) / scale,
      y: minY + (my - offsetY) / scale,
    });

    const boundsById = new Map(boundsList.map((b) => [b.node.id, b.bounds]));
    return { boundsList, boundsById, scale, toMap, toWorld };
  }, [nodes, dragOffsets, viewWorld]);

  const panFromClient = (clientX: number, clientY: number) => {
    const svg = svgRef.current;
    if (!svg) return;
    const rect = svg.getBoundingClientRect();
    const mx = clientX - rect.left;
    const my = clientY - rect.top;
    const w = mapMetrics.toWorld(mx, my);
    onNavigate(w.x, w.y);
  };

  const handleMiniPointerDown = (e: ReactPointerEvent<SVGSVGElement>) => {
    e.stopPropagation();
    draggingRef.current = true;
    panFromClient(e.clientX, e.clientY);
  };

  const handleMiniPointerMove = (e: ReactPointerEvent<SVGSVGElement>) => {
    if (!draggingRef.current) return;
    e.stopPropagation();
    panFromClient(e.clientX, e.clientY);
  };

  const handleMiniPointerUp = () => {
    draggingRef.current = false;
  };

  const vpOrigin = mapMetrics.toMap(viewWorld.x, viewWorld.y);
  const vpW = Math.max(8, viewWorld.width * mapMetrics.scale);
  const vpH = Math.max(6, viewWorld.height * mapMetrics.scale);
  const zoomPercent = Math.round(camera.k * 100);

  return (
    <>
      {/* Bottom-left MiniMap */}
      {nodes.length > 0 && (
        <div
          className="max-[660px]:hidden absolute left-3.5 bottom-3.5 z-[14] rounded-lg border border-border-strong bg-surface/92 backdrop-blur-md shadow-soft overflow-hidden"
          aria-label="工作流画布缩略图"
          onPointerDown={(e) => e.stopPropagation()}
        >
          <svg
            ref={svgRef}
            width={MAP_W}
            height={MAP_H}
            viewBox={`0 0 ${MAP_W} ${MAP_H}`}
            className="block cursor-crosshair"
            onPointerDown={handleMiniPointerDown}
            onPointerMove={handleMiniPointerMove}
            onPointerUp={handleMiniPointerUp}
            onPointerLeave={handleMiniPointerUp}
          >
            {/* Subtle edge lines */}
            {edges.map((edge) => {
              const b1 = mapMetrics.boundsById.get(edge.sourceNodeId);
              const b2 = mapMetrics.boundsById.get(edge.targetNodeId);
              if (!b1 || !b2) return null;
              const p1 = mapMetrics.toMap(b1.x + b1.width, b1.y + b1.height / 2);
              const p2 = mapMetrics.toMap(b2.x, b2.y + b2.height / 2);
              return (
                <line
                  key={edge.id}
                  x1={p1.x}
                  y1={p1.y}
                  x2={p2.x}
                  y2={p2.y}
                  stroke="var(--border-strong)"
                  strokeWidth={1}
                />
              );
            })}

            {/* Node blocks */}
            {mapMetrics.boundsList.map(({ node, bounds }) => {
              const p = mapMetrics.toMap(bounds.x, bounds.y);
              const w = Math.max(5, bounds.width * mapMetrics.scale);
              const h = Math.max(4, bounds.height * mapMetrics.scale);
              const spec = WORKFLOW_NODE_SPECS[node.kind];
              const isSelected = selectedSet.has(node.id);
              const isDirector = directorSet.has(node.id);
              const fill = isDirector
                ? "var(--accent)"
                : MINI_CAT_COLOR[spec.category] ?? "var(--accent)";
              return (
                <rect
                  key={node.id}
                  x={p.x}
                  y={p.y}
                  width={w}
                  height={h}
                  rx={2}
                  fill={fill}
                  fillOpacity={isSelected || isDirector ? 0.95 : 0.58}
                  stroke={isSelected ? "var(--fg)" : "none"}
                  strokeWidth={isSelected ? 1.2 : 0}
                />
              );
            })}

            {/* Current viewport rectangle */}
            <rect
              x={vpOrigin.x}
              y={vpOrigin.y}
              width={vpW}
              height={vpH}
              rx={3}
              fill="color-mix(in oklch, var(--accent) 12%, transparent)"
              stroke="var(--accent)"
              strokeWidth={1.3}
            />
          </svg>
        </div>
      )}

      {/* Bottom-center Floating Control Bar */}
      <div
        className="absolute left-1/2 bottom-3.5 -translate-x-1/2 z-[15] flex items-center gap-0.5 px-1.5 py-1 rounded-lg border border-border-strong bg-surface/94 backdrop-blur-md shadow-pop"
        role="toolbar"
        aria-label="画布视图控制栏"
        onPointerDown={(e) => e.stopPropagation()}
      >
        <button
          type="button"
          onClick={onZoomOut}
          aria-label="缩小画布"
          title="缩小"
          className={TB_BTN}
        >
          <Minus size={14} />
        </button>
        <button
          type="button"
          onClick={onZoomReset}
          aria-label="重置缩放为 100%"
          title="重置为 100%"
          className="inline-flex items-center justify-center h-7 min-w-[46px] px-1.5 rounded-sm font-mono text-meta text-fg cursor-pointer hover:bg-hover"
        >
          {zoomPercent}%
        </button>
        <button
          type="button"
          onClick={onZoomIn}
          aria-label="放大画布"
          title="放大"
          className={TB_BTN}
        >
          <Plus size={14} />
        </button>

        <i className="w-px h-4 mx-[3px] bg-border-strong" aria-hidden="true" />

        <button
          type="button"
          onClick={onFitView}
          aria-label="适配全图"
          title="适配全图"
          className={TB_BTN}
        >
          <Maximize size={14} />
        </button>
        <button
          type="button"
          disabled={nodes.length < 2}
          onClick={onAutoLayout}
          aria-label="一键自动排布"
          title="一键自动排布"
          className={TB_BTN}
        >
          <LayoutGrid size={14} />
        </button>

        <i className="w-px h-4 mx-[3px] bg-border-strong" aria-hidden="true" />

        <button
          type="button"
          disabled={!canUndo}
          onClick={onUndo}
          aria-label="撤销"
          title="撤销 (Ctrl/Cmd+Z)"
          className={TB_BTN}
        >
          <Undo2 size={14} />
        </button>
        <button
          type="button"
          disabled={!canRedo}
          onClick={onRedo}
          aria-label="重做"
          title="重做 (Ctrl/Cmd+Shift+Z)"
          className={TB_BTN}
        >
          <Redo2 size={14} />
        </button>

        <i className="w-px h-4 mx-[3px] bg-border-strong" aria-hidden="true" />

        <button
          type="button"
          aria-pressed={handMode}
          onClick={onToggleHand}
          aria-label={handMode ? "切换为选择模式" : "切换为手型平移"}
          title={handMode ? "当前：手型平移（点击切回选择）" : "切换手型平移（也可按住空格）"}
          className={`${TB_BTN} ${handMode ? "bg-accent-soft text-accent" : ""}`}
        >
          {handMode ? <Hand size={14} /> : <MousePointer2 size={14} />}
        </button>
      </div>
    </>
  );
});
