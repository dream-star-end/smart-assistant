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
import type { UseChatSocket } from "../../hooks/useChatSocket";
import type { Agent } from "../../lib/agents";
import type { AuthSession, PublicModel, User } from "../../lib/types";
import { ClusterAssistantPanel } from "./ClusterAssistantPanel";
import {
  ClusterCommandDock,
  ClusterToast,
  ClusterZoomControls,
  type ClusterSelectionChip,
} from "./ClusterCommandDock";
import { ClusterCreateNodeModal } from "./ClusterCreateNodeModal";
import { ClusterEdgeCanvas, type ClusterEdgeCanvasHandle, type DraftLinkPreview } from "./ClusterEdgeCanvas";
import { ClusterInspector } from "./ClusterInspector";
import { ClusterNodeCard } from "./ClusterNodeCard";
import { ClusterTopBar } from "./ClusterTopBar";
import type { Point, ViewportTransform } from "./clusterGeometry";
import { useClusterAssistantChat } from "./useClusterAssistantChat";
import { useClusterCanvas } from "./useClusterCanvas";
import { useClusterWorkspaceState } from "./useClusterWorkspaceState";

export interface AssistantClusterWorkspaceProps {
  readonly auth: AuthSession | null;
  readonly onBack?: () => void;
  readonly chat?: UseChatSocket;
  readonly models?: PublicModel[];
  readonly modelId?: string;
  readonly user?: User | null;
  readonly agent?: Agent;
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
  assistantPanelOpen: boolean;
  nodesById: ReadonlyMap<string, ClusterNode>;
  onCancelDraftLink: () => void;
  onCloseCreateModal: () => void;
  onCloseInspector: () => void;
  onCloseAssistantPanel: () => void;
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
  } else if (p.assistantPanelOpen) {
    e.preventDefault();
    p.onCloseAssistantPanel();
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
}) {
  const { ws, canvas, nodes, edges, effectivePositions, spacePanning } = props;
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
    </div>
  );
}

function buildSelectionChip(
  selectedNode: ClusterNode | null,
  selectedEdge: ClusterEdge | null,
  nodesById: ReadonlyMap<string, ClusterNode>,
): ClusterSelectionChip | null {
  if (selectedNode) return { kind: "node", label: selectedNode.name };
  if (selectedEdge) {
    const fromName = nodesById.get(selectedEdge.fromNodeId)?.name ?? selectedEdge.fromNodeId;
    const toName = nodesById.get(selectedEdge.toNodeId)?.name ?? selectedEdge.toNodeId;
    return { kind: "edge", label: `${fromName} → ${toName}` };
  }
  return null;
}

interface ClusterWorkspaceOverlaysProps {
  auth: AuthSession;
  models?: readonly PublicModel[];
  ws: ReturnType<typeof useClusterWorkspaceState>;
  assistant: ReturnType<typeof useClusterAssistantChat>;
  nodes: readonly ClusterNode[];
  nodesById: ReadonlyMap<string, ClusterNode>;
  selectedNode: ClusterNode | null;
  selectedEdge: ClusterEdge | null;
  scale: number;
  hubOnly: boolean;
  onZoomIn: () => void;
  onZoomOut: () => void;
  onFitView: () => void;
  onRelayout: () => void;
}

function ClusterWorkspaceOverlays(props: ClusterWorkspaceOverlaysProps) {
  const { auth, models, ws, assistant, nodes, nodesById, selectedNode, selectedEdge, hubOnly } = props;
  const templates = ws.snapshot?.templates?.length ? ws.snapshot.templates : CLUSTER_DEFAULT_TEMPLATES;
  const closeInspector = () => {
    ws.setSelectedNodeId(null);
    ws.setSelectedEdgeId(null);
  };
  const selectionChip = buildSelectionChip(selectedNode, selectedEdge, nodesById);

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
        auth={auth}
        node={selectedNode}
        edge={selectedEdge}
        nodesById={nodesById}
        models={models}
        snapshotRevision={ws.snapshot?.revision ?? 0}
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
        onApplySnapshot={ws.applySnapshot}
        onShowToast={ws.showToast}
      />
      <ClusterCommandDock
        busy={assistant.preparing || (!assistant.liveEnabled && ws.commandBusy)}
        streaming={assistant.liveEnabled && assistant.isStreaming}
        hubOnly={hubOnly}
        assistantPanelOpen={assistant.panelOpen}
        selectionChip={selectionChip}
        onClearSelection={closeInspector}
        onSubmitCommand={assistant.send}
        onStopAssistant={assistant.liveEnabled ? assistant.stop : undefined}
        topSlot={
          <ClusterAssistantPanel
            open={assistant.panelOpen}
            liveEnabled={assistant.liveEnabled}
            sessionId={assistant.sessionId}
            messages={assistant.messages}
            messageRevision={assistant.messageRevision}
            sending={assistant.isStreaming}
            preparing={assistant.preparing}
            activeToolLabel={assistant.activeToolLabel}
            latestSummary={assistant.latestSummary}
            showCollapsedPill={assistant.showCollapsedPill}
            error={assistant.error}
            liveTurnUsage={assistant.liveTurnUsage}
            transientNotice={assistant.transientNotice}
            cb={assistant.cardCallbacks}
            onRespondPermission={assistant.onRespondPermission}
            onSendText={assistant.send}
            onExpand={assistant.openPanel}
            onCollapse={assistant.closePanel}
            onStop={assistant.stop}
          />
        }
      />
      <ClusterToast toast={ws.toast} onUndo={() => void ws.handleUndoDelete()} onDismiss={ws.dismissToast} />
      <ClusterCreateNodeModal
        open={ws.createModalOpen}
        templates={templates}
        nodes={nodes}
        models={models}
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

function areAllNonHubNodesPaused(nodes: readonly ClusterNode[]): boolean {
  let nonHubCount = 0;
  for (const node of nodes) {
    if (node.isHub) continue;
    nonHubCount += 1;
    if (node.status !== "paused") return false;
  }
  return nonHubCount > 0;
}

function useClusterDerivedState(
  ws: ReturnType<typeof useClusterWorkspaceState>,
  localPositions: Readonly<Record<string, Point>>,
) {
  const nodes = useMemo(() => ws.snapshot?.nodes ?? [], [ws.snapshot]);
  const edges = useMemo(() => ws.snapshot?.edges ?? [], [ws.snapshot]);
  const nodesById = useMemo(() => new Map(nodes.map((n) => [n.id, n])), [nodes]);
  const selectedNode = ws.selectedNodeId ? nodesById.get(ws.selectedNodeId) ?? null : null;
  const selectedEdge = ws.selectedEdgeId
    ? edges.find((e) => e.id === ws.selectedEdgeId) ?? null
    : null;
  const effectivePositions = useMemo(() => {
    const map: Record<string, Point> = {};
    for (const n of nodes) map[n.id] = localPositions[n.id] ?? { x: n.x, y: n.y };
    return map;
  }, [localPositions, nodes]);
  return { nodes, edges, nodesById, selectedNode, selectedEdge, effectivePositions };
}

export function AssistantClusterWorkspace({
  auth, onBack, chat, models, modelId, user, agent,
}: AssistantClusterWorkspaceProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<ClusterEdgeCanvasHandle | null>(null);
  const { ws, canvas, spacePanning, setSpacePanning } = useClusterController(auth, containerRef, canvasRef);
  const { nodes, edges, nodesById, selectedNode, selectedEdge, effectivePositions } =
    useClusterDerivedState(ws, canvas.localPositions);
  const assistant = useClusterAssistantChat({
    auth, chat, models, modelId, user, agent, selectedNode, selectedEdge, nodesById,
    onFallbackSubmit: ws.submitCommand, fallbackBusy: ws.commandBusy, onShowToast: ws.showToast,
  });

  const closeInspector = () => {
    ws.setSelectedNodeId(null);
    ws.setSelectedEdgeId(null);
  };
  const zoomIn = () => canvas.zoomByCenter(1.18);
  const zoomOut = () => canvas.zoomByCenter(1 / 1.18);
  const fitView = () => canvas.fitNodesInView(nodes, effectivePositions);

  useClusterKeyboardShortcuts({
    enabled: Boolean(auth), hasDraftLink: Boolean(canvas.draftLink),
    createModalOpen: ws.createModalOpen, selectedNodeId: ws.selectedNodeId,
    selectedEdgeId: ws.selectedEdgeId, assistantPanelOpen: assistant.panelOpen, nodesById,
    onCancelDraftLink: canvas.cancelDraftLink, onCloseCreateModal: () => ws.setCreateModalOpen(false),
    onCloseInspector: closeInspector, onCloseAssistantPanel: assistant.closePanel,
    onDeleteEdge: (edgeId) => void ws.handleDeleteEdge(edgeId),
    onDeleteNode: (nodeId) => void ws.handleDeleteNode(nodeId),
    onFitView: fitView, onZoomIn: zoomIn, onZoomOut: zoomOut, onSpacePanningChange: setSpacePanning,
  });

  if (!auth) return <UnauthenticatedState onBack={onBack} />;

  const hubOnly = Boolean(ws.snapshot && nodes.length <= 1);
  const allPaused = areAllNonHubNodesPaused(nodes);

  return (
    <div
      data-testid="assistant-cluster-workspace"
      className="relative flex h-full w-full flex-col overflow-hidden bg-bg text-fg select-none"
    >
      <style>{CLUSTER_KEYFRAMES_CSS}</style>
      <ClusterTopBar
        stats={ws.snapshot?.stats}
        hubOnly={hubOnly}
        allPaused={allPaused}
        busyAction={ws.busyAction}
        assistantOpen={assistant.panelOpen}
        assistantStreaming={assistant.liveEnabled && assistant.isStreaming}
        onBack={onBack}
        onOpenCreateModal={() => ws.setCreateModalOpen(true)}
        onRelayout={() => void ws.handleRelayoutCluster()}
        onTogglePauseAll={() => void ws.handleTogglePauseAll(allPaused)}
        onRefresh={() => void ws.refreshSnapshot(true)}
        onToggleAssistant={assistant.togglePanel}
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
      />
      <ClusterWorkspaceOverlays
        auth={auth}
        models={models}
        ws={ws}
        assistant={assistant}
        nodes={nodes}
        nodesById={nodesById}
        selectedNode={selectedNode}
        selectedEdge={selectedEdge}
        scale={canvas.transform.scale}
        hubOnly={hubOnly}
        onZoomIn={zoomIn}
        onZoomOut={zoomOut}
        onFitView={fitView}
        onRelayout={() => void ws.handleRelayoutCluster()}
      />
    </div>
  );
}

export default AssistantClusterWorkspace;
