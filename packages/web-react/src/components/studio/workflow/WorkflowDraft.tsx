import { FileText, Film, Image, Workflow } from "lucide-react";
import { WORKFLOW_NODE_SPECS, type DirectorPreview, type WorkflowNode } from "../../../lib/studio/workflowTypes";
import { NODE_WIDTH, bezierEdgePath, fitWorkflowCamera, resolveVerticalOverlaps, type Point2D } from "./graphLayout";

const DRAFT_HEIGHT = 160;

// Only on a blank board: keep the proposed columns and rows, but collapse the empty
// space reserved for parameter controls. Never change the persisted layout.
function compactAxis(values: number[], gap: number) {
  const positions = new Map<number, number>();
  let pos = 0;
  let prev = 0;
  for (const value of [...new Set(values)].sort((a, b) => a - b)) {
    pos = positions.size ? pos + Math.min(value - prev, gap) : value;
    positions.set(value, pos);
    prev = value;
  }
  return positions;
}

export function layoutDraft(preview: DirectorPreview, committed: readonly WorkflowNode[]): DirectorPreview {
  const offsets = resolveVerticalOverlaps([...committed, ...preview.nodes], 48);
  const nodes = preview.nodes.map(n => ({
    ...n, position: { x: n.position.x, y: n.position.y + (offsets[n.id]?.y ?? 0) },
  }));
  if (!committed.length) {
    const x = compactAxis(nodes.map(n => n.position.x), NODE_WIDTH + 36);
    const y = compactAxis(nodes.map(n => n.position.y), DRAFT_HEIGHT + 40);
    for (const n of nodes) n.position = { x: x.get(n.position.x)!, y: y.get(n.position.y)! };
  }
  return { ...preview, nodes };
}

/** Keep the newest part of a draft readable. On commit start at the first shot rather
 * than shrinking a long film to postage stamps. The Fit button still shows the full graph. */
export function directorCamera(
  nodes: Parameters<typeof fitWorkflowCamera>[0],
  viewport: { width: number; height: number },
  offsets?: Readonly<Record<string, Point2D>>,
) {
  const draft = offsets === undefined;
  const padding = { top: 64, right: 24, bottom: 92, left: 24 };
  const fit = (items: typeof nodes) => fitWorkflowCamera(items, viewport, padding, offsets, draft ? DRAFT_HEIGHT : undefined);
  const overview = fit(nodes);
  if (overview.k >= (draft ? 0.76 : 0.56) || nodes.length <= 1) return overview;
  const order = draft ? [...nodes].reverse() : [...nodes].sort(
    (a, b) => a.position.y - b.position.y || a.position.x - b.position.x,
  );
  let camera = fit(order.slice(0, 1));
  for (let i = 2; i <= order.length; i++) {
    const next = fit(order.slice(0, i));
    if (next.k < 0.72) break;
    camera = next;
  }
  return camera;
}

/** This layer deliberately has no handles, editable config, selection or task callbacks. */
export function WorkflowDraft({ preview }: { preview: DirectorPreview }) {
  const byRef = new Map(preview.nodes.map(n => [n.refId, n.position]));
  return (
    <div className="pointer-events-none absolute top-0 left-0 z-10" aria-label="导演正在编排的节点">
      <svg className="absolute top-0 left-0 size-px overflow-visible text-accent" aria-hidden="true">
        {preview.edges.map(({ sourceRef, targetRef }, i) => {
          const from = byRef.get(sourceRef);
          const to = byRef.get(targetRef);
          return from && to ? (
            <path key={i} d={bezierEdgePath(from.x + NODE_WIDTH, from.y + DRAFT_HEIGHT / 2, to.x, to.y + DRAFT_HEIGHT / 2)}
              fill="none" stroke="currentColor" strokeDasharray="6 5" strokeWidth={2} />
          ) : null;
        })}
      </svg>
      {preview.nodes.map((node, index) => {
        const Icon = node.kind === "gen_image" ? Image : node.kind === "gen_video" ? Film :
          node.kind === "source_prompt" ? FileText : Workflow;
        return (
          <div key={node.id} data-testid="workflow-draft-node"
            className="absolute top-0 left-0 flex flex-col justify-center gap-3 rounded-lg border-2 border-dashed border-accent/60 bg-elevated p-4 shadow-soft"
            style={{ width: NODE_WIDTH, height: DRAFT_HEIGHT, transform: `translate(${node.position.x}px, ${node.position.y}px)` }}>
            <div className="flex items-center gap-2 text-meta text-muted">
              <Icon size={18} className="text-accent" />
              {WORKFLOW_NODE_SPECS[node.kind].label}
              <span className="ml-auto font-mono">#{index + 1}</span>
            </div>
            <strong className="line-clamp-2 text-section break-words">{node.label}</strong>
            <span className="truncate text-meta text-muted">{node.detail || "编排草稿"}</span>
          </div>
        );
      })}
    </div>
  );
}
