// OCV5-1378 SVG Bézier edge layer for Media Studio workflow canvas:
// port-typed coloring, active flow pulse animation, selection + midpoint delete, and draft wire preview.

import { memo } from "react";
import {
  PORT_COLORS,
  type WorkflowEdge,
  type WorkflowNode,
  type WorkflowPortType,
} from "../../../lib/studio/workflowTypes";
import {
  bezierEdgeMidpoint,
  bezierEdgePath,
  getPortAnchor,
  getPortSpec,
  type Point2D,
} from "./graphLayout";

export interface DraftEdgePreview {
  sourceNodeId: string;
  sourcePort: string;
  portType: WorkflowPortType;
  from: Point2D;
  to: Point2D;
  snapped?: boolean;
}

export interface WorkflowEdgesProps {
  nodes: readonly WorkflowNode[];
  edges: readonly WorkflowEdge[];
  dragOffsets?: Readonly<Record<string, Point2D>>;
  selectedEdgeId: string | null;
  draftEdge: DraftEdgePreview | null;
  onSelectEdge: (edgeId: string | null) => void;
  onDeleteEdge: (edgeId: string) => void;
}

export const WorkflowEdges = memo(function WorkflowEdges(props: WorkflowEdgesProps) {
  const { nodes, edges, dragOffsets, selectedEdgeId, draftEdge, onSelectEdge, onDeleteEdge } = props;
  const nodeById = new Map(nodes.map((n) => [n.id, n]));

  return (
    <svg className="absolute top-0 left-0 size-px overflow-visible pointer-events-none z-[1]" aria-label="工作流连线层">
      {edges.map((edge) => {
        const src = nodeById.get(edge.sourceNodeId);
        const dst = nodeById.get(edge.targetNodeId);
        if (!src || !dst) return null;

        const p1 = getPortAnchor(src, "out", edge.sourcePort, dragOffsets?.[src.id]);
        const p2 = getPortAnchor(dst, "in", edge.targetPort, dragOffsets?.[dst.id]);
        if (!p1 || !p2) return null;

        const srcPort = getPortSpec(src.kind, "out", edge.sourcePort);
        const color = PORT_COLORS[srcPort?.type ?? "any"];
        const d = bezierEdgePath(p1.x, p1.y, p2.x, p2.y);
        const mid = bezierEdgeMidpoint(p1.x, p1.y, p2.x, p2.y);
        const selected = selectedEdgeId === edge.id;
        const active =
          dst.status === "running" ||
          dst.status === "queued" ||
          src.status === "running";

        return (
          <g
            key={edge.id}
            className="group"
            data-edge-id={edge.id}
            data-selected={selected ? "true" : "false"}
            data-active={active ? "true" : "false"}
          >
            {/* Wide invisible hit target for effortless click selection */}
            <path
              className="[pointer-events:stroke] cursor-pointer"
              d={d}
              fill="none"
              stroke="transparent"
              strokeWidth={16}
              onPointerDown={(e) => e.stopPropagation()}
              onClick={(e) => {
                e.stopPropagation();
                onSelectEdge(selected ? null : edge.id);
              }}
            />

            {/* Soft halo when selected or actively streaming */}
            {(selected || active) && (
              <path
                d={d}
                fill="none"
                stroke={color}
                strokeWidth={selected ? 7 : 5}
                strokeOpacity={selected ? 0.28 : 0.16}
                strokeLinecap="round"
              />
            )}

            {/* Main smooth Bézier wire */}
            <path
              d={d}
              fill="none"
              stroke={color}
              strokeWidth={selected ? 3 : 2.25}
              strokeLinecap="round"
            />

            {/* Flowing data pulse when target is queued/running */}
            {active && (
              <path
                className="wf-edge-flow"
                d={d}
                fill="none"
                stroke="var(--surface)"
                strokeWidth={2.2}
                strokeDasharray="6 10"
                strokeLinecap="round"
              />
            )}

            {/* Port endpoint dots */}
            <circle cx={p1.x} cy={p1.y} r={3.5} fill={color} />
            <circle cx={p2.x} cy={p2.y} r={3.5} fill={color} />

            {/* Midpoint delete button (shown on hover or selection) */}
            <g
              className="group/del [pointer-events:all] cursor-pointer opacity-0 transition-opacity duration-150 group-hover:opacity-100 group-data-[selected=true]:opacity-100"
              transform={`translate(${mid.x}, ${mid.y})`}
              role="button"
              tabIndex={selected ? 0 : -1}
              aria-label={`删除连线 ${src.label} 到 ${dst.label}`}
              onPointerDown={(e) => e.stopPropagation()}
              onClick={(e) => {
                e.stopPropagation();
                onDeleteEdge(edge.id);
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  e.stopPropagation();
                  onDeleteEdge(edge.id);
                }
              }}
            >
              <circle
                r={10}
                className="fill-surface stroke-border-strong [stroke-width:1.2] group-hover/del:fill-danger group-hover/del:stroke-danger"
              />
              <path
                d="M -3.5 -3.5 L 3.5 3.5 M 3.5 -3.5 L -3.5 3.5"
                className="stroke-muted group-hover/del:stroke-danger-fg"
                strokeWidth={1.8}
                strokeLinecap="round"
              />
            </g>
          </g>
        );
      })}

      {/* Live drag-to-connect preview wire */}
      {draftEdge && (
        <g className="wf-edge-draft" data-snapped={draftEdge.snapped ? "true" : "false"}>
          <path
            d={bezierEdgePath(draftEdge.from.x, draftEdge.from.y, draftEdge.to.x, draftEdge.to.y)}
            fill="none"
            stroke={PORT_COLORS[draftEdge.portType]}
            strokeWidth={draftEdge.snapped ? 3 : 2.25}
            strokeDasharray={draftEdge.snapped ? undefined : "6 5"}
            strokeLinecap="round"
          />
          <circle
            cx={draftEdge.to.x}
            cy={draftEdge.to.y}
            r={draftEdge.snapped ? 5.5 : 4}
            fill={PORT_COLORS[draftEdge.portType]}
          />
        </g>
      )}
    </svg>
  );
});
