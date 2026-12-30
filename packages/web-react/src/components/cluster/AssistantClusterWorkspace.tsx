import {
  CLUSTER_DEFAULT_TEMPLATES,
  type AssistantClusterSnapshot,
  type ClusterEdge,
  type ClusterNode,
} from "@openclaude/protocol/browser";
import { ArrowLeft, RefreshCw } from "lucide-react";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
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

function isEditableKeyboardTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  return target.isContentEditable || Boolean(target.closest('[contenteditable="true"]'));
}

interface ClusterShortcutConfig {
  enabled: boolean;
  hasDraftLink: boolean;
  createModalOpen: boolean;
  selectedNodeId: string | null;
  selectedEdgeId: string | null;
  nodesById: ReadonlyMap<string, ClusterNode>;
  onCancelDraftLink: () => void;
  onCloseCreateModal: () => void;
  onCloseInspector: () => void;
  onDeleteEdge: (edgeId: string) => void;
  onDeleteNode: (nodeId: string) => void;
  onFitView: () => void;
  onZoomIn: () => void;
  onZoomOut: () => void;
  onSpacePanningChange: (active: boolean) => void;
}

function handleEscapeKey(e: KeyboardEvent, p: ClusterShortcutConfig) {
  if (p.hasDraftLink) {
    e.preventDefault();
    p.onCancelDraftLink();
  } else if (p.createModalOpen) {
    e.preventDefault();
    p.onCloseCreateModal();
  } else if (p.selectedNodeId || p.selectedEdgeId) {
    e.preventDefault();
    p.onCloseInspector();
  }
}

function handleDeleteKey(e: KeyboardEvent, p: ClusterShortcutConfig) {
  if (p.selectedEdgeId) {
    e.preventDefault();
    p.onDeleteEdge(p.selectedEdgeId);
    return;
  }
  if (!p.selectedNodeId) return;
  const node = p.nodesById.get(p.selectedNodeId);
  if (node && !node.isHub) {
    e.preventDefault();
    p.onDeleteNode(node.id);
  }
}

function useClusterKeyboardShortcuts(params: ClusterShortcutConfig) {
  const paramsRef = useRef(params);
  paramsRef.current = params;

  useEffect(() => {
    if (!params.enabled) return;

    const handleKeyDown = (e: KeyboardEvent) => {
      const p = paramsRef.current;
      if (e.key === "Escape") {
        handleEscapeKey(e, p);
        return;
      }
      if (isEditableKeyboardTarget(e.target) || p.createModalOpen) return;
      if (e.ctrlKey || e.metaKey || e.altKey) return;

      if (e.code === "Space" || e.key === " ") {
        e.preventDefault();
        p.onSpacePanningChange(true);
      } else if (e.key === "Delete" || e.key === "Backspace") {
        handleDeleteKey(e, p);
      } else if (e.key === "f" || e.key === "F" || e.key === "0") {
        e.preventDefault();
        p.onFitView();
      } else if (e.key === "+" || e.key === "=") {
        e.preventDefault();
        p.onZoomIn();
      } else if (e.key === "-" || e.key === "_") {
        e.preventDefault();
        p.onZoomOut();
      }
    };
    const handleKeyUp = (e: KeyboardEvent) => {
      if (e.code === "Space" || e.key === " ") paramsRef.current.onSpacePanningChange(false);
    };
    const handleWindowBlur = () => paramsRef.current.onSpacePanningChange(false);

    window.addEventListener("keydown", handleKeyDown);
    window.addEventListener("keyup", handleKeyUp);
    window.addEventListener("blur", handleWindowBlur);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
      window.removeEventListener("keyup", handleKeyUp);
      window.removeEventListener("blur", handleWindowBlur);
    };
  }, [params.enabled]);
}

function UnauthenticatedState({ onBack }: { onBack?: () => void }) {
  return (
    <div
      data-testid="cluster-workspace-unauth"
      className="flex h-full w-full flex-col items-center justify-center gap-3 bg-bg p-6 text-center text-fg"
    >
      <p className="text-title font-medium text-fg">请先登录后管理你的常驻 Agent 集群</p>
      {onBack && (
        <button
          type="button"
          onClick={onBack}
          className="inline-flex items-center gap-1.5 rounded-xl border border-border-strong bg-surface px-3.5 py-2 text-body font-medium text-fg hover:bg-hover"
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
        <div className="rounded-xl border border-border bg-surface/95 px-4 py-2.5 text-body text-muted shadow-soft">
          正在加载常驻 Agent 集群…
        </div>
      </div>
    );
  }
  if (!error) return null;
  return (
    <div className="absolute inset-0 flex items-center justify-center p-4">
      <div className="oc-callout oc-callout-danger flex flex-col items-center gap-2.5 rounded-2xl bg-surface px-5 py-4 text-center shadow-pop">
        <p className="text-body font-medium text-danger">{error}</p>
        <button
          type="button"
          onClick={onRetry}
          className="inline-flex items-center gap-1.5 rounded-xl bg-accent px-3 py-1.5 text-meta font-medium text-accent-fg hover:bg-accent-strong"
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
  onNodePointerDown: (nodeId: string, e: ReactPointerEvent<HTMLElement>) => void;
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
  spacePanning: boolean;
  hubOnly: boolean;
}) {
  const { ws, canvas, nodes, edges, effectivePositions, spacePanning, hubOnly } = props;
  const { transform } = canvas;
  const dotGap = Math.max(12, Math.round(24 * transform.scale));
  const bgPosX = ((transform.x % dotGap) + dotGap) % dotGap;
  const bgPosY = ((transform.y % dotGap) + dotGap) % dotGap;
  const cursorClass = canvas.isPanning
    ? "cursor-grabbing"
    : spacePanning
      ? "cursor-grab"
      : canvas.hoveredEdgeId
        ? "cursor-pointer"
        : "cursor-grab";

  return (
    <div
      ref={props.containerRef}
      data-testid="cluster-canvas-viewport"
      onPointerDown={canvas.handleCanvasPointerDown}
      onPointerMove={canvas.handleCanvasPointerMove}
      style={{
        backgroundImage: "radial-gradient(circle, var(--border-strong) 1px, transparent 1px)",
        backgroundSize: `${dotGap}px ${dotGap}px`,
        backgroundPosition: `${bgPosX}px ${bgPosY}px`,
      }}
      className={`relative flex-1 touch-none overflow-hidden ${cursorClass}`}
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
        hubReplyBubble={ws.hubReplyBubble}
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
  hubOnly: boolean;
  onZoomIn: () => void;
  onZoomOut: () => void;
  onFitView: () => void;
  onRelayout: () => void;
}) {
  const { ws, nodes, edges, nodesById, hubOnly } = props;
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
        busyAction={ws.busyAction}
        onZoomIn={props.onZoomIn}
        onZoomOut={props.onZoomOut}
        onFitView={props.onFitView}
        onRelayout={hubOnly ? undefined : props.onRelayout}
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
        onPatchEdge={ws.handlePatchEdge}
        onTestEdge={ws.handleTestEdge}
        onDeleteEdge={ws.handleDeleteEdge}
      />
      <ClusterCommandDock
        busy={ws.commandBusy}
        onSubmitCommand={ws.submitCommand}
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

function useClusterController(
  auth: AuthSession | null,
  containerRef: RefObject<HTMLDivElement | null>,
  canvasRef: RefObject<ClusterEdgeCanvasHandle | null>,
) {
  const [spacePanning, setSpacePanning] = useState(false);
  const canvasSyncRef = useRef<{
    fitNodesInView: (nodes: readonly ClusterNode[]) => void;
    reconcilePositions: (nodes: readonly ClusterNode[]) => void;
    resolvePendingPosition: (nodeId: string, ok: boolean) => void;
    clearAllPendingPositions: () => void;
  } | null>(null);

  const onSnapshotApplied = useCallback((next: AssistantClusterSnapshot, refit: boolean) => {
    canvasSyncRef.current?.reconcilePositions(next.nodes);
    if (refit) canvasSyncRef.current?.fitNodesInView(next.nodes);
  }, []);
  const onPositionCommitResult = useCallback((nodeId: string, ok: boolean) => {
    canvasSyncRef.current?.resolvePendingPosition(nodeId, ok);
  }, []);
  const onBeforeRelayout = useCallback(() => {
    canvasSyncRef.current?.clearAllPendingPositions();
  }, []);

  const ws = useClusterWorkspaceState({
    auth,
    canvasRef,
    onSnapshotApplied,
    onPositionCommitResult,
    onBeforeRelayout,
  });

  const canvas = useClusterCanvas({
    containerRef,
    snapshotRef: ws.snapshotRef,
    hubReplyBubble: ws.hubReplyBubble,
    spacePanning,
    enabled: Boolean(auth),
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
    resolvePendingPosition: canvas.resolvePendingPosition,
    clearAllPendingPositions: canvas.clearAllPendingPositions,
  };

  return { ws, canvas, spacePanning, setSpacePanning };
}

export function AssistantClusterWorkspace({ auth, onBack }: AssistantClusterWorkspaceProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<ClusterEdgeCanvasHandle | null>(null);
  const { ws, canvas, spacePanning, setSpacePanning } = useClusterController(
    auth,
    containerRef,
    canvasRef,
  );

  const nodes = useMemo(() => ws.snapshot?.nodes ?? [], [ws.snapshot]);
  const edges = useMemo(() => ws.snapshot?.edges ?? [], [ws.snapshot]);
  const nodesById = useMemo(() => new Map(nodes.map((n) => [n.id, n])), [nodes]);
  const effectivePositions = useMemo(() => {
    const map: Record<string, Point> = {};
    for (const n of nodes) map[n.id] = canvas.localPositions[n.id] ?? { x: n.x, y: n.y };
    return map;
  }, [canvas.localPositions, nodes]);

  useClusterKeyboardShortcuts({
    enabled: Boolean(auth),
    hasDraftLink: Boolean(canvas.draftLink),
    createModalOpen: ws.createModalOpen,
    selectedNodeId: ws.selectedNodeId,
    selectedEdgeId: ws.selectedEdgeId,
    nodesById,
    onCancelDraftLink: canvas.cancelDraftLink,
    onCloseCreateModal: () => ws.setCreateModalOpen(false),
    onCloseInspector: () => {
      ws.setSelectedNodeId(null);
      ws.setSelectedEdgeId(null);
    },
    onDeleteEdge: (edgeId) => void ws.handleDeleteEdge(edgeId),
    onDeleteNode: (nodeId) => void ws.handleDeleteNode(nodeId),
    onFitView: () => canvas.fitNodesInView(nodes, effectivePositions),
    onZoomIn: () => canvas.zoomByCenter(1.18),
    onZoomOut: () => canvas.zoomByCenter(1 / 1.18),
    onSpacePanningChange: setSpacePanning,
  });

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
        onRelayout={() => void ws.handleRelayoutCluster()}
      />
      <ClusterCanvasViewport
        containerRef={containerRef}
        canvasRef={canvasRef}
        ws={ws}
        canvas={canvas}
        nodes={nodes}
        edges={edges}
        effectivePositions={effectivePositions}
        spacePanning={spacePanning}
        hubOnly={hubOnly}
      />
      <ClusterWorkspaceOverlays
        ws={ws}
        nodes={nodes}
        edges={edges}
        nodesById={nodesById}
        scale={canvas.transform.scale}
        hubOnly={hubOnly}
        onZoomIn={() => canvas.zoomByCenter(1.18)}
        onZoomOut={() => canvas.zoomByCenter(1 / 1.18)}
        onFitView={() => canvas.fitNodesInView(nodes, effectivePositions)}
        onRelayout={() => void ws.handleRelayoutCluster()}
      />
    </div>
  );
}

export default AssistantClusterWorkspace;
