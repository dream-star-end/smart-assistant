import {
  CLUSTER_DEFAULT_TEMPLATES,
  type AssistantClusterSnapshot,
  type ClusterEdge,
  type ClusterNode,
} from "@openclaude/protocol/browser";
import { ArrowLeft, RefreshCw } from "lucide-react";
import {
  useCallback,
  useMemo,
  useRef,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
} from "react";
import type { AuthSession } from "../../lib/types";
import {
  ClusterCommandDock,
  ClusterEmptyGuide,
  ClusterToast,
  ClusterZoomControls,
} from "./ClusterCommandDock";
import { ClusterCreateNodeModal } from "./ClusterCreateNodeModal";
import { ClusterEdgeCanvas, type ClusterEdgeCanvasHandle, type DraftLinkPreview } from "./ClusterEdgeCanvas";
import { ClusterInspector } from "./ClusterInspector";
import { ClusterNodeCard } from "./ClusterNodeCard";
import { ClusterTopBar } from "./ClusterTopBar";
import type { Point, ViewportTransform } from "./clusterGeometry";
import { useClusterCanvas } from "./useClusterCanvas";
import { useClusterWorkspaceState } from "./useClusterWorkspaceState";

export interface AssistantClusterWorkspaceProps {
  readonly auth: AuthSession | null;
  readonly onBack?: () => void;
}

const CLUSTER_KEYFRAMES_CSS = `
@keyframes oc-cluster-glow-running {
  0%, 100% { box-shadow: 0 0 0 0 color-mix(in srgb, var(--accent) 34%, transparent), var(--shadow-soft-val); }
  50% { box-shadow: 0 0 0 6px color-mix(in srgb, var(--accent) 12%, transparent), var(--shadow-soft-val); }
}
@keyframes oc-cluster-glow-approval {
  0%, 100% { box-shadow: 0 0 0 0 color-mix(in srgb, var(--warning) 36%, transparent), var(--shadow-soft-val); }
  50% { box-shadow: 0 0 0 6px color-mix(in srgb, var(--warning) 14%, transparent), var(--shadow-soft-val); }
}
@media (prefers-reduced-motion: no-preference) {
  .oc-cluster-node-running { animation: oc-cluster-glow-running 2s ease-in-out infinite; }
  .oc-cluster-node-approval { animation: oc-cluster-glow-approval 1.8s ease-in-out infinite; }
}
`;

function UnauthenticatedState({ onBack }: { onBack?: () => void }) {
  return (
    <div
      data-testid="cluster-workspace-unauth"
      className="flex h-full w-full flex-col items-center justify-center gap-3 bg-bg p-6 text-center text-fg"
    >
      <p className="text-[14px] font-medium text-fg">请先登录后管理你的常驻 Agent 集群</p>
      {onBack && (
        <button
          type="button"
          onClick={onBack}
          className="inline-flex items-center gap-1.5 rounded-xl border border-border-strong bg-surface px-3.5 py-2 text-[13px] font-medium text-fg hover:bg-hover"
        >
          <ArrowLeft className="h-4 w-4" />
          <span>返回对话</span>
        </button>
      )}
    </div>
  );
}

function WorkspaceStatusOverlay({
  loading,
  error,
  hasSnapshot,
  onRetry,
}: {
  loading: boolean;
  error: string | null;
  hasSnapshot: boolean;
  onRetry: () => void;
}) {
  if (hasSnapshot) return null;
  if (loading) {
    return (
      <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
        <div className="rounded-xl border border-border bg-surface/95 px-4 py-2.5 text-[13px] text-muted shadow-soft">
          正在加载常驻 Agent 集群…
        </div>
      </div>
    );
  }
  if (!error) return null;
  return (
    <div className="absolute inset-0 flex items-center justify-center p-4">
      <div className="flex flex-col items-center gap-2.5 rounded-2xl border border-danger/30 bg-surface px-5 py-4 text-center shadow-pop">
        <p className="text-[13px] font-medium text-danger">{error}</p>
        <button
          type="button"
          onClick={onRetry}
          className="inline-flex items-center gap-1.5 rounded-xl bg-accent px-3 py-1.5 text-[12px] font-medium text-accent-fg hover:bg-accent-strong"
        >
          <RefreshCw className="h-3.5 w-3.5" />
          <span>重新加载</span>
        </button>
      </div>
    </div>
  );
}

function ClusterWorldNodes(props: {
  nodes: readonly ClusterNode[];
  effectivePositions: Readonly<Record<string, Point>>;
  transform: ViewportTransform;
  selectedNodeId: string | null;
  draggingNodeId: string | null;
  draftLink: DraftLinkPreview | null;
  hubReplyBubble: string | null;
  busyApprovalId: string | null;
  onNodePointerDown: (nodeId: string, e: ReactPointerEvent<HTMLDivElement>) => void;
  onLinkHandlePointerDown: (nodeId: string, e: ReactPointerEvent<HTMLButtonElement>) => void;
  onSelectNode: (nodeId: string) => void;
  onResolveApproval: (confirmationId: string, action: "confirm" | "cancel") => void;
}) {
  const { transform } = props;
  return (
    <div
      style={{
        transform: `translate3d(${transform.x}px, ${transform.y}px, 0) scale(${transform.scale})`,
        transformOrigin: "0 0",
      }}
      className="pointer-events-none absolute left-0 top-0"
    >
      <div className="pointer-events-auto">
        {props.nodes.map((node) => {
          const pos = props.effectivePositions[node.id] ?? { x: node.x, y: node.y };
          return (
            <ClusterNodeCard
              key={node.id}
              node={node}
              x={pos.x}
              y={pos.y}
              liveBubbleOverride={node.isHub ? props.hubReplyBubble : null}
              selected={props.selectedNodeId === node.id}
              isDragging={props.draggingNodeId === node.id}
              isLinkTarget={props.draftLink?.hoverTargetNodeId === node.id}
              isLinkingFromHere={props.draftLink?.fromNodeId === node.id}
              busyApprovalId={props.busyApprovalId}
              onPointerDownNode={props.onNodePointerDown}
              onPointerDownLinkHandle={props.onLinkHandlePointerDown}
              onSelectNode={props.onSelectNode}
              onResolveApproval={props.onResolveApproval}
            />
          );
        })}
      </div>
    </div>
  );
}

function ClusterCanvasViewport(props: {
  containerRef: RefObject<HTMLDivElement | null>;
  canvasRef: RefObject<ClusterEdgeCanvasHandle | null>;
  ws: ReturnType<typeof useClusterWorkspaceState>;
  canvas: ReturnType<typeof useClusterCanvas>;
  nodes: readonly ClusterNode[];
  edges: readonly ClusterEdge[];
  effectivePositions: Readonly<Record<string, Point>>;
  hubOnly: boolean;
}) {
  const { ws, canvas, nodes, edges, effectivePositions, hubOnly } = props;
  const { transform } = canvas;
  const dotGap = Math.max(12, Math.round(24 * transform.scale));
  const bgPosX = ((transform.x % dotGap) + dotGap) % dotGap;
  const bgPosY = ((transform.y % dotGap) + dotGap) % dotGap;
  const cursorClass = canvas.isPanning
    ? "cursor-grabbing"
    : canvas.hoveredEdgeId
      ? "cursor-pointer"
      : "cursor-grab";

  return (
    <div
      ref={props.containerRef}
      data-testid="cluster-canvas-viewport"
      onPointerDown={canvas.handleCanvasPointerDown}
      onPointerMove={canvas.handleCanvasPointerMove}
      onWheel={canvas.handleWheel}
      style={{
        backgroundImage: "radial-gradient(circle, var(--border-strong) 1px, transparent 1px)",
        backgroundSize: `${dotGap}px ${dotGap}px`,
        backgroundPosition: `${bgPosX}px ${bgPosY}px`,
      }}
      className={`relative flex-1 overflow-hidden ${cursorClass}`}
    >
      <ClusterEdgeCanvas
        ref={props.canvasRef}
        nodes={nodes}
        edges={edges}
        nodePositions={effectivePositions}
        transform={transform}
        width={canvas.viewportSize.width}
        height={canvas.viewportSize.height}
        selectedEdgeId={ws.selectedEdgeId}
        selectedNodeId={ws.selectedNodeId}
        hoveredEdgeId={canvas.hoveredEdgeId}
        draftLink={canvas.draftLink}
      />
      <ClusterWorldNodes
        nodes={nodes}
        effectivePositions={effectivePositions}
        transform={transform}
        selectedNodeId={ws.selectedNodeId}
        draggingNodeId={canvas.draggingNodeId}
        draftLink={canvas.draftLink}
        hubReplyBubble={ws.hubReplyBubble}
        busyApprovalId={ws.busyApprovalId}
        onNodePointerDown={canvas.handleNodePointerDown}
        onLinkHandlePointerDown={canvas.handleLinkHandlePointerDown}
        onSelectNode={(id) => {
          ws.setSelectedNodeId(id);
          ws.setSelectedEdgeId(null);
        }}
        onResolveApproval={(id, action) => void ws.handleResolveApproval(id, action)}
      />
      <WorkspaceStatusOverlay
        loading={ws.loading}
        error={ws.error}
        hasSnapshot={Boolean(ws.snapshot)}
        onRetry={() => void ws.refreshSnapshot(true)}
      />
      {hubOnly && !ws.loading && (
        <ClusterEmptyGuide busy={ws.busyAction} onSeedStarter={() => void ws.handleSeedStarter()} />
      )}
    </div>
  );
}

function ClusterWorkspaceOverlays(props: {
  ws: ReturnType<typeof useClusterWorkspaceState>;
  nodes: readonly ClusterNode[];
  edges: readonly ClusterEdge[];
  nodesById: ReadonlyMap<string, ClusterNode>;
  scale: number;
  onZoomIn: () => void;
  onZoomOut: () => void;
  onFitView: () => void;
}) {
  const { ws, nodes, edges, nodesById } = props;
  const templates = ws.snapshot?.templates?.length ? ws.snapshot.templates : CLUSTER_DEFAULT_TEMPLATES;
  const selectedNode = ws.selectedNodeId ? nodesById.get(ws.selectedNodeId) ?? null : null;
  const selectedEdge = ws.selectedEdgeId ? edges.find((e) => e.id === ws.selectedEdgeId) ?? null : null;
  const closeInspector = () => {
    ws.setSelectedNodeId(null);
    ws.setSelectedEdgeId(null);
  };

  return (
    <>
      <ClusterZoomControls
        scale={props.scale}
        onZoomIn={props.onZoomIn}
        onZoomOut={props.onZoomOut}
        onFitView={props.onFitView}
      />
      <ClusterInspector
        node={selectedNode}
        edge={selectedEdge}
        nodesById={nodesById}
        busy={ws.busyAction}
        onClose={closeInspector}
        onPatchNode={ws.handlePatchNode}
        onWakeNode={ws.handleWakeNode}
        onSteerNode={ws.handleSteerNode}
        onDeleteNode={ws.handleDeleteNode}
        onResolveApproval={ws.handleResolveApproval}
        onTestEdge={ws.handleTestEdge}
        onDeleteEdge={ws.handleDeleteEdge}
      />
      <ClusterCommandDock
        value={ws.commandInput}
        busy={ws.commandBusy}
        onChange={ws.setCommandInput}
        onSubmitCommand={(text) => void ws.submitCommand(text)}
        onPlayDemoFlow={ws.playDemoFlow}
        onRefresh={() => void ws.refreshSnapshot(true)}
      />
      <ClusterToast toast={ws.toast} onUndo={() => void ws.handleUndoDelete()} onDismiss={ws.dismissToast} />
      <ClusterCreateNodeModal
        open={ws.createModalOpen}
        templates={templates}
        nodes={nodes}
        busy={ws.busyAction}
        onClose={() => ws.setCreateModalOpen(false)}
        onRecruitTemplate={ws.handleRecruitTemplate}
        onCreateCustom={ws.handleCreateCustomNode}
      />
    </>
  );
}

export function AssistantClusterWorkspace({ auth, onBack }: AssistantClusterWorkspaceProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<ClusterEdgeCanvasHandle | null>(null);
  const canvasSyncRef = useRef<{
    fitNodesInView: (nodes: readonly ClusterNode[]) => void;
    reconcilePositions: (nodes: readonly ClusterNode[]) => void;
  } | null>(null);

  const onSnapshotApplied = useCallback((next: AssistantClusterSnapshot, refit: boolean) => {
    canvasSyncRef.current?.reconcilePositions(next.nodes);
    if (refit) canvasSyncRef.current?.fitNodesInView(next.nodes);
  }, []);

  const ws = useClusterWorkspaceState({ auth, canvasRef, onSnapshotApplied });
  const canvas = useClusterCanvas({
    containerRef,
    snapshotRef: ws.snapshotRef,
    onSelectNode: (id) => {
      ws.setSelectedNodeId(id);
      ws.setSelectedEdgeId(null);
    },
    onSelectEdge: (id) => {
      ws.setSelectedEdgeId(id);
      ws.setSelectedNodeId(null);
    },
    onCommitNodePosition: ws.commitNodePosition,
    onCreateEdge: (fromId, toId) => void ws.handleCreateEdge(fromId, toId),
  });
  canvasSyncRef.current = {
    fitNodesInView: canvas.fitNodesInView,
    reconcilePositions: canvas.reconcilePositions,
  };

  const nodes = useMemo(() => ws.snapshot?.nodes ?? [], [ws.snapshot]);
  const edges = useMemo(() => ws.snapshot?.edges ?? [], [ws.snapshot]);
  const nodesById = useMemo(() => new Map(nodes.map((n) => [n.id, n])), [nodes]);
  const effectivePositions = useMemo(() => {
    const map: Record<string, Point> = {};
    for (const n of nodes) map[n.id] = canvas.localPositions[n.id] ?? { x: n.x, y: n.y };
    return map;
  }, [canvas.localPositions, nodes]);

  if (!auth) return <UnauthenticatedState onBack={onBack} />;

  const hubOnly = Boolean(ws.snapshot && nodes.length <= 1);
  return (
    <div
      data-testid="assistant-cluster-workspace"
      className="relative flex h-full w-full flex-col overflow-hidden bg-bg text-fg select-none"
    >
      <style>{CLUSTER_KEYFRAMES_CSS}</style>
      <ClusterTopBar
        stats={ws.snapshot?.stats}
        hubOnly={hubOnly}
        busyAction={ws.busyAction}
        onBack={onBack}
        onOpenCreateModal={() => ws.setCreateModalOpen(true)}
        onPlayDemoFlow={ws.playDemoFlow}
        onSeedStarter={() => void ws.handleSeedStarter()}
      />
      <ClusterCanvasViewport
        containerRef={containerRef}
        canvasRef={canvasRef}
        ws={ws}
        canvas={canvas}
        nodes={nodes}
        edges={edges}
        effectivePositions={effectivePositions}
        hubOnly={hubOnly}
      />
      <ClusterWorkspaceOverlays
        ws={ws}
        nodes={nodes}
        edges={edges}
        nodesById={nodesById}
        scale={canvas.transform.scale}
        onZoomIn={() => canvas.zoomByCenter(1.18)}
        onZoomOut={() => canvas.zoomByCenter(1 / 1.18)}
        onFitView={() => canvas.fitNodesInView(nodes, effectivePositions)}
      />
    </div>
  );
}

export default AssistantClusterWorkspace;
