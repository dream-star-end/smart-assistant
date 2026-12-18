// OCV5-1378 Interactive node-based Media Studio workflow canvas (ComfyUI + Flora ergonomics):
// wheel zoom, pan, multi-node drag, typed port drag-to-connect, blank-drop quick add,
// undo/redo stack, auto-layout, empty onboarding, and live director focus tracking.

import { LayoutTemplate, Plus, Sparkles } from "lucide-react";
import {
  type DragEvent as ReactDragEvent,
  type PointerEvent as ReactPointerEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { ProvidersView, StudioProjectView } from "../../../lib/studio/types";
import {
  WORKFLOW_NODE_SPECS,
  type WorkflowEdge,
  type WorkflowGraphPatch,
  type WorkflowNode as WorkflowNodeModel,
  type WorkflowNodeKind,
  type WorkflowPortType,
  type WorkflowTemplate,
} from "../../../lib/studio/workflowTypes";
import type { AuthSession } from "../../../lib/types";
import {
  NODE_WIDTH,
  autoLayoutNodes,
  canConnectPorts,
  fitWorkflowCamera,
  getPortAnchor,
  zoomWorkflowCamera,
  type Point2D,
  type WorkflowCamera,
} from "./graphLayout";
import { WorkflowEdges, type DraftEdgePreview } from "./WorkflowEdges";
import { WorkflowMiniMap } from "./WorkflowMiniMap";
import { WorkflowNode, type ConnectingWireState } from "./WorkflowNode";
import { WorkflowPaletteSidebar, WorkflowPortDropMenu } from "./WorkflowQuickAdd";
import "./WorkflowCanvas.css";

export interface WorkflowFocusRequest {
  nodeIds?: string[];
  nodeId?: string;
  seq: number;
}

export interface WorkflowCanvasProps {
  auth: AuthSession;
  view: StudioProjectView;
  providers?: ProvidersView;
  nodes: readonly WorkflowNodeModel[];
  edges: readonly WorkflowEdge[];
  templates?: readonly WorkflowTemplate[];
  selectedNodeIds: readonly string[];
  directorFocusNodeIds?: readonly string[];
  focusRequest?: WorkflowFocusRequest | null;
  onSelectNodes: (nodeIds: string[]) => void;
  onPatchGraph: (patch: WorkflowGraphPatch) => Promise<unknown> | void;
  onRunNodes: (
    mode: "single" | "downstream" | "dirty",
    nodeIds?: string[],
  ) => Promise<unknown> | void;
  onSelectTake?: (nodeId: string, takeId: string) => Promise<unknown> | void;
  onApplyTemplate?: (templateId: string, replace?: boolean) => Promise<unknown> | void;
  onSaveTemplate?: (name: string, description?: string) => Promise<unknown> | void;
  onDeleteTemplate?: (templateId: string) => Promise<unknown> | void;
  onUploadAsset?: (file: File) => Promise<unknown> | void;
  onAskDirector?: (input: { nodeId?: string; label?: string; prompt?: string }) => void;
  onOpenTimeline?: () => void;
  onOpenCompare?: (nodeId: string) => void;
}

interface HistoryEntry {
  undo: WorkflowGraphPatch;
  redo: WorkflowGraphPatch;
}

interface WireDragState extends ConnectingWireState {
  startClient: Point2D;
  fromWorld: Point2D;
  currentWorld: Point2D;
}

interface PortDropState {
  sourceNodeId: string;
  sourcePort: string;
  sourcePortType: WorkflowPortType;
  worldPosition: Point2D;
  screenPosition: Point2D;
}

function nextUuid(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    return (c === "x" ? r : (r & 0x3) | 0x8).toString(16);
  });
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  return target.isContentEditable;
}

export function WorkflowCanvas(props: WorkflowCanvasProps) {
  const {
    auth,
    view,
    providers,
    nodes,
    edges,
    templates = [],
    selectedNodeIds,
    directorFocusNodeIds = [],
    focusRequest,
    onSelectNodes,
    onPatchGraph,
    onRunNodes,
    onSelectTake,
    onApplyTemplate,
    onSaveTemplate,
    onDeleteTemplate,
    onUploadAsset,
    onAskDirector,
    onOpenTimeline,
    onOpenCompare,
  } = props;

  const rootRef = useRef<HTMLDivElement>(null);
  const viewportRef = useRef<HTMLDivElement>(null);

  const [viewport, setViewport] = useState({ width: 1080, height: 680 });
  const [camera, setCamera] = useState<WorkflowCamera>({ x: 64, y: 56, k: 0.92 });
  const [animateCamera, setAnimateCamera] = useState(false);
  const [paletteCollapsed, setPaletteCollapsed] = useState(false);
  const [handMode, setHandMode] = useState(false);
  const [spacePanning, setSpacePanning] = useState(false);
  const [grabbing, setGrabbing] = useState(false);

  const [selectedEdgeId, setSelectedEdgeId] = useState<string | null>(null);
  const [dragOffsets, setDragOffsets] = useState<Record<string, Point2D>>({});
  const [wireDrag, setWireDrag] = useState<WireDragState | null>(null);
  const [hoveredTargetPort, setHoveredTargetPort] = useState<{
    nodeId: string;
    portId: string;
  } | null>(null);
  const [portDropMenu, setPortDropMenu] = useState<PortDropState | null>(null);
  const [toast, setToast] = useState<string | null>(null);

  const [history, setHistory] = useState<{ past: HistoryEntry[]; future: HistoryEntry[] }>({
    past: [],
    future: [],
  });

  // Live refs for smooth pointer handlers without stale closures
  const cameraRef = useRef(camera);
  cameraRef.current = camera;
  const nodesRef = useRef(nodes);
  nodesRef.current = nodes;
  const edgesRef = useRef(edges);
  edgesRef.current = edges;
  const wireDragRef = useRef(wireDrag);
  wireDragRef.current = wireDrag;
  const hoveredTargetRef = useRef(hoveredTargetPort);
  hoveredTargetRef.current = hoveredTargetPort;
  const initialFitDoneRef = useRef(false);

  const panGestureRef = useRef<{
    startClient: Point2D;
    startCam: WorkflowCamera;
  } | null>(null);

  const nodeDragRef = useRef<{
    movingIds: string[];
    startClient: Point2D;
    moved: boolean;
    delta: Point2D;
  } | null>(null);

  const showToast = useCallback((msg: string) => {
    setToast(msg);
  }, []);

  useEffect(() => {
    if (!toast) return;
    const t = window.setTimeout(() => setToast(null), 2600);
    return () => window.clearTimeout(t);
  }, [toast]);

  // Measure canvas viewport
  useEffect(() => {
    const el = viewportRef.current;
    if (!el) return;
    const measure = () => {
      const rect = el.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        setViewport({ width: rect.width, height: rect.height });
      }
    };
    measure();
    if (typeof ResizeObserver === "function") {
      const ro = new ResizeObserver(measure);
      ro.observe(el);
      return () => ro.disconnect();
    }
    return undefined;
  }, []);

  const triggerAnimatedCamera = useCallback((next: WorkflowCamera) => {
    setAnimateCamera(true);
    setCamera(next);
  }, []);

  useEffect(() => {
    if (!animateCamera) return;
    const t = window.setTimeout(() => setAnimateCamera(false), 300);
    return () => window.clearTimeout(t);
  }, [animateCamera, camera]);

  // Initial auto-fit once when nodes first appear
  useEffect(() => {
    if (initialFitDoneRef.current || nodes.length === 0) return;
    initialFitDoneRef.current = true;
    const fitted = fitWorkflowCamera(nodes, viewport);
    setCamera(fitted);
  }, [nodes, viewport]);

  // Smooth camera focus when directorFocusNodeIds changes
  const directorFocusKey = directorFocusNodeIds.join(",");
  const prevDirectorKeyRef = useRef("");
  useEffect(() => {
    if (!directorFocusKey || directorFocusKey === prevDirectorKeyRef.current) return;
    prevDirectorKeyRef.current = directorFocusKey;
    const focusSet = new Set(directorFocusNodeIds);
    const targets = nodesRef.current.filter((n) => focusSet.has(n.id));
    if (targets.length === 0) return;
    const fitted = fitWorkflowCamera(targets, viewport);
    triggerAnimatedCamera({ ...fitted, k: Math.min(1.05, fitted.k) });
  }, [directorFocusKey, directorFocusNodeIds, viewport, triggerAnimatedCamera]);

  // Smooth camera focus on explicit focusRequest
  const lastFocusSeqRef = useRef<number>(-1);
  useEffect(() => {
    if (!focusRequest || focusRequest.seq === lastFocusSeqRef.current) return;
    lastFocusSeqRef.current = focusRequest.seq;
    const ids = focusRequest.nodeIds?.length
      ? focusRequest.nodeIds
      : focusRequest.nodeId
        ? [focusRequest.nodeId]
        : [];
    if (ids.length === 0) return;
    const idSet = new Set(ids);
    const targets = nodesRef.current.filter((n) => idSet.has(n.id));
    if (targets.length === 0) return;
    const fitted = fitWorkflowCamera(targets, viewport);
    triggerAnimatedCamera({ ...fitted, k: Math.min(1.08, fitted.k) });
  }, [focusRequest, viewport, triggerAnimatedCamera]);

  const pushHistory = useCallback((entry: HistoryEntry) => {
    setHistory((prev) => ({
      past: [...prev.past.slice(-39), entry],
      future: [],
    }));
  }, []);

  const handleUndo = useCallback(() => {
    setHistory((prev) => {
      if (prev.past.length === 0) return prev;
      const entry = prev.past[prev.past.length - 1]!;
      void onPatchGraph(entry.undo);
      return {
        past: prev.past.slice(0, -1),
        future: [...prev.future, entry],
      };
    });
  }, [onPatchGraph]);

  const handleRedo = useCallback(() => {
    setHistory((prev) => {
      if (prev.future.length === 0) return prev;
      const entry = prev.future[prev.future.length - 1]!;
      void onPatchGraph(entry.redo);
      return {
        past: [...prev.past, entry],
        future: prev.future.slice(0, -1),
      };
    });
  }, [onPatchGraph]);

  const clientToScreen = useCallback((clientX: number, clientY: number): Point2D => {
    const rect = viewportRef.current?.getBoundingClientRect();
    if (!rect) return { x: clientX, y: clientY };
    return { x: clientX - rect.left, y: clientY - rect.top };
  }, []);

  const clientToWorld = useCallback(
    (clientX: number, clientY: number): Point2D => {
      const screen = clientToScreen(clientX, clientY);
      const cam = cameraRef.current;
      return {
        x: (screen.x - cam.x) / cam.k,
        y: (screen.y - cam.y) / cam.k,
      };
    },
    [clientToScreen],
  );

  // Wheel zoom centered at cursor
  useEffect(() => {
    const el = viewportRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      const target = e.target as HTMLElement | null;
      if (target && (target.closest("textarea") || target.closest(".wf-palette-body"))) {
        return;
      }
      e.preventDefault();
      const rect = el.getBoundingClientRect();
      const screenPt = { x: e.clientX - rect.left, y: e.clientY - rect.top };
      const factor = Math.exp(-e.deltaY * 0.0014);
      setAnimateCamera(false);
      setCamera((prev) => zoomWorkflowCamera(prev, screenPt, prev.k * factor));
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, []);

  const handleDeleteNodes = useCallback(
    (ids: readonly string[]) => {
      if (ids.length === 0) return;
      const idSet = new Set(ids);
      const removedNodes = nodesRef.current.filter((n) => idSet.has(n.id));
      if (removedNodes.length === 0) return;
      const removedEdges = edgesRef.current.filter(
        (e) => idSet.has(e.sourceNodeId) || idSet.has(e.targetNodeId),
      );
      const redo: WorkflowGraphPatch = { deleteNodeIds: removedNodes.map((n) => n.id) };
      const undo: WorkflowGraphPatch = {
        upsertNodes: removedNodes.map((n) => ({
          id: n.id,
          kind: n.kind,
          label: n.label,
          position: n.position,
          config: n.config,
          groupId: n.groupId,
          activeTakeId: n.activeTakeId,
        })),
        upsertEdges: removedEdges.map((e) => ({
          id: e.id,
          sourceNodeId: e.sourceNodeId,
          sourcePort: e.sourcePort,
          targetNodeId: e.targetNodeId,
          targetPort: e.targetPort,
        })),
      };
      pushHistory({ undo, redo });
      onSelectNodes(selectedNodeIds.filter((id) => !idSet.has(id)));
      void onPatchGraph(redo);
    },
    [onPatchGraph, onSelectNodes, pushHistory, selectedNodeIds],
  );

  const handleDeleteEdge = useCallback(
    (edgeId: string) => {
      const target = edgesRef.current.find((e) => e.id === edgeId);
      if (!target) return;
      const redo: WorkflowGraphPatch = { deleteEdgeIds: [edgeId] };
      const undo: WorkflowGraphPatch = {
        upsertEdges: [
          {
            id: target.id,
            sourceNodeId: target.sourceNodeId,
            sourcePort: target.sourcePort,
            targetNodeId: target.targetNodeId,
            targetPort: target.targetPort,
          },
        ],
      };
      pushHistory({ undo, redo });
      if (selectedEdgeId === edgeId) setSelectedEdgeId(null);
      void onPatchGraph(redo);
    },
    [onPatchGraph, pushHistory, selectedEdgeId],
  );

  // Global keyboard shortcuts (Delete, Cmd/Ctrl+Z, Shift+Z, Space hand mode, Escape)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (isEditableTarget(e.target)) return;
      const mod = e.metaKey || e.ctrlKey;
      if (mod && e.key.toLowerCase() === "z") {
        e.preventDefault();
        if (e.shiftKey) handleRedo();
        else handleUndo();
        return;
      }
      if (mod && e.key.toLowerCase() === "y") {
        e.preventDefault();
        handleRedo();
        return;
      }
      if (e.key === "Delete" || e.key === "Backspace") {
        if (selectedEdgeId) {
          e.preventDefault();
          handleDeleteEdge(selectedEdgeId);
        } else if (selectedNodeIds.length > 0) {
          e.preventDefault();
          handleDeleteNodes(selectedNodeIds);
        }
        return;
      }
      if (e.key === " " && !e.repeat) {
        setSpacePanning(true);
        return;
      }
      if (e.key === "Escape") {
        setWireDrag(null);
        setPortDropMenu(null);
        setSelectedEdgeId(null);
      }
    };
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.key === " ") setSpacePanning(false);
    };
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
    };
  }, [handleDeleteEdge, handleDeleteNodes, handleRedo, handleUndo, selectedEdgeId, selectedNodeIds]);

  const handleAddNode = useCallback(
    (
      kind: WorkflowNodeKind,
      configOverride?: Record<string, unknown>,
      labelOverride?: string,
      worldPos?: Point2D,
    ) => {
      const spec = WORKFLOW_NODE_SPECS[kind];
      const id = nextUuid();
      const cam = cameraRef.current;
      const offsetJitter = (nodesRef.current.length % 5) * 24;
      const position = worldPos ?? {
        x: Math.round((viewport.width / 2 - cam.x) / cam.k - NODE_WIDTH / 2 + offsetJitter),
        y: Math.round((viewport.height / 2 - cam.y) / cam.k - 100 + offsetJitter),
      };
      const nodeUpsert = {
        id,
        kind,
        label: labelOverride || spec.label,
        position,
        config: { ...spec.defaultConfig, ...(configOverride ?? {}) },
      };
      const redo: WorkflowGraphPatch = { upsertNodes: [nodeUpsert] };
      const undo: WorkflowGraphPatch = { deleteNodeIds: [id] };
      pushHistory({ undo, redo });
      onSelectNodes([id]);
      void onPatchGraph(redo);
    },
    [onPatchGraph, onSelectNodes, pushHistory, viewport.height, viewport.width],
  );

  const handleUpdateNode = useCallback(
    (nodeId: string, patch: { label?: string; config?: Record<string, unknown> }) => {
      void onPatchGraph({
        upsertNodes: [{ id: nodeId, ...patch }],
        autoStale: Boolean(patch.config),
      });
    },
    [onPatchGraph],
  );

  const handleDuplicateNode = useCallback(
    (nodeId: string) => {
      const src = nodesRef.current.find((n) => n.id === nodeId);
      if (!src) return;
      handleAddNode(
        src.kind,
        { ...src.config },
        `${src.label} 副本`,
        { x: src.position.x + 40, y: src.position.y + 40 },
      );
    },
    [handleAddNode],
  );

  const completeConnect = useCallback(
    (targetNodeId: string, targetPortId: string) => {
      const active = wireDragRef.current;
      if (!active) return;
      setWireDrag(null);
      setHoveredTargetPort(null);

      const check = canConnectPorts(
        nodesRef.current,
        edgesRef.current,
        active.sourceNodeId,
        active.sourcePort,
        targetNodeId,
        targetPortId,
      );
      if (!check.ok) {
        showToast(check.reason);
        return;
      }

      const newEdgeId = nextUuid();
      const replacedEdges = (check.replaceEdgeIds ?? [])
        .map((eid) => edgesRef.current.find((e) => e.id === eid))
        .filter((e): e is WorkflowEdge => Boolean(e));

      const redo: WorkflowGraphPatch = {
        upsertEdges: [
          {
            id: newEdgeId,
            sourceNodeId: active.sourceNodeId,
            sourcePort: active.sourcePort,
            targetNodeId,
            targetPort: targetPortId,
          },
        ],
        ...(check.replaceEdgeIds?.length ? { deleteEdgeIds: check.replaceEdgeIds } : {}),
        autoStale: true,
      };
      const undo: WorkflowGraphPatch = {
        deleteEdgeIds: [newEdgeId],
        ...(replacedEdges.length
          ? {
              upsertEdges: replacedEdges.map((e) => ({
                id: e.id,
                sourceNodeId: e.sourceNodeId,
                sourcePort: e.sourcePort,
                targetNodeId: e.targetNodeId,
                targetPort: e.targetPort,
              })),
            }
          : {}),
      };
      pushHistory({ undo, redo });
      void onPatchGraph(redo);
    },
    [onPatchGraph, pushHistory, showToast],
  );

  const handleStartConnect = useCallback(
    (
      sourceNodeId: string,
      sourcePort: string,
      portType: WorkflowPortType,
      e: ReactPointerEvent<HTMLButtonElement>,
    ) => {
      const src = nodesRef.current.find((n) => n.id === sourceNodeId);
      if (!src) return;
      const fromWorld = getPortAnchor(src, "out", sourcePort);
      if (!fromWorld) return;
      setPortDropMenu(null);
      setSelectedEdgeId(null);
      setWireDrag({
        sourceNodeId,
        sourcePort,
        portType,
        startClient: { x: e.clientX, y: e.clientY },
        fromWorld,
        currentWorld: fromWorld,
      });
    },
    [],
  );

  // Global pointer tracking for wire drag, node drag, and background pan
  useEffect(() => {
    const onPointerMove = (e: PointerEvent) => {
      if (wireDragRef.current) {
        const currentWorld = clientToWorld(e.clientX, e.clientY);
        setWireDrag((prev) => (prev ? { ...prev, currentWorld } : null));
        return;
      }
      if (nodeDragRef.current) {
        const drag = nodeDragRef.current;
        const k = cameraRef.current.k;
        const dx = (e.clientX - drag.startClient.x) / k;
        const dy = (e.clientY - drag.startClient.y) / k;
        if (!drag.moved && Math.hypot(dx * k, dy * k) < 3) return;
        drag.moved = true;
        drag.delta = { x: dx, y: dy };
        const offsets: Record<string, Point2D> = {};
        for (const id of drag.movingIds) {
          offsets[id] = { x: dx, y: dy };
        }
        setDragOffsets(offsets);
        return;
      }
      if (panGestureRef.current) {
        const pan = panGestureRef.current;
        setAnimateCamera(false);
        setCamera({
          x: pan.startCam.x + (e.clientX - pan.startClient.x),
          y: pan.startCam.y + (e.clientY - pan.startClient.y),
          k: pan.startCam.k,
        });
      }
    };

    const onPointerUp = (e: PointerEvent) => {
      if (wireDragRef.current) {
        const active = wireDragRef.current;
        const hovered = hoveredTargetRef.current;
        if (hovered) {
          completeConnect(hovered.nodeId, hovered.portId);
          return;
        }
        const dist = Math.hypot(
          e.clientX - active.startClient.x,
          e.clientY - active.startClient.y,
        );
        setWireDrag(null);
        setHoveredTargetPort(null);
        if (dist >= 16) {
          setPortDropMenu({
            sourceNodeId: active.sourceNodeId,
            sourcePort: active.sourcePort,
            sourcePortType: active.portType,
            worldPosition: clientToWorld(e.clientX, e.clientY),
            screenPosition: clientToScreen(e.clientX, e.clientY),
          });
        }
        return;
      }

      if (nodeDragRef.current) {
        const drag = nodeDragRef.current;
        nodeDragRef.current = null;
        setDragOffsets({});
        if (drag.moved && (Math.abs(drag.delta.x) >= 1 || Math.abs(drag.delta.y) >= 1)) {
          const prevMap = new Map(nodesRef.current.map((n) => [n.id, n.position]));
          const redoNodes = drag.movingIds
            .map((id) => {
              const p = prevMap.get(id);
              if (!p) return null;
              return {
                id,
                position: {
                  x: Math.round(p.x + drag.delta.x),
                  y: Math.round(p.y + drag.delta.y),
                },
              };
            })
            .filter((x): x is { id: string; position: Point2D } => x !== null);
          const undoNodes = drag.movingIds
            .map((id) => {
              const p = prevMap.get(id);
              if (!p) return null;
              return { id, position: { x: p.x, y: p.y } };
            })
            .filter((x): x is { id: string; position: Point2D } => x !== null);
          if (redoNodes.length > 0) {
            pushHistory({
              undo: { upsertNodes: undoNodes },
              redo: { upsertNodes: redoNodes },
            });
            void onPatchGraph({ upsertNodes: redoNodes });
          }
        }
        return;
      }

      if (panGestureRef.current) {
        panGestureRef.current = null;
        setGrabbing(false);
      }
    };

    window.addEventListener("pointermove", onPointerMove);
    window.addEventListener("pointerup", onPointerUp);
    return () => {
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("pointerup", onPointerUp);
    };
  }, [clientToScreen, clientToWorld, completeConnect, onPatchGraph, pushHistory]);

  const handleViewportPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 && e.button !== 1) return;
    setPortDropMenu(null);
    setSelectedEdgeId(null);
    if (!e.shiftKey && !handMode && !spacePanning && e.button === 0) {
      if (selectedNodeIds.length > 0) onSelectNodes([]);
    }
    panGestureRef.current = {
      startClient: { x: e.clientX, y: e.clientY },
      startCam: cameraRef.current,
    };
    setGrabbing(true);
  };

  const handlePointerDownNode = useCallback(
    (nodeId: string, e: ReactPointerEvent<HTMLDivElement>) => {
      if (e.button !== 0) return;
      if (handMode || spacePanning) {
        return;
      }
      e.stopPropagation();
      setPortDropMenu(null);
      setSelectedEdgeId(null);

      let nextSelected: string[];
      if (e.shiftKey) {
        nextSelected = selectedNodeIds.includes(nodeId)
          ? selectedNodeIds.filter((id) => id !== nodeId)
          : [...selectedNodeIds, nodeId];
      } else if (selectedNodeIds.includes(nodeId)) {
        nextSelected = [...selectedNodeIds];
      } else {
        nextSelected = [nodeId];
      }
      onSelectNodes(nextSelected);

      const movingIds = nextSelected.includes(nodeId) ? nextSelected : [nodeId];
      nodeDragRef.current = {
        movingIds,
        startClient: { x: e.clientX, y: e.clientY },
        moved: false,
        delta: { x: 0, y: 0 },
      };
    },
    [handMode, onSelectNodes, selectedNodeIds, spacePanning],
  );

  const handlePortDropPick = useCallback(
    (kind: WorkflowNodeKind, targetPort: string) => {
      if (!portDropMenu) return;
      const spec = WORKFLOW_NODE_SPECS[kind];
      const newNodeId = nextUuid();
      const newEdgeId = nextUuid();
      const pos = {
        x: Math.round(portDropMenu.worldPosition.x),
        y: Math.round(portDropMenu.worldPosition.y - 56),
      };
      const redo: WorkflowGraphPatch = {
        upsertNodes: [
          {
            id: newNodeId,
            kind,
            label: spec.label,
            position: pos,
            config: { ...spec.defaultConfig },
          },
        ],
        upsertEdges: [
          {
            id: newEdgeId,
            sourceNodeId: portDropMenu.sourceNodeId,
            sourcePort: portDropMenu.sourcePort,
            targetNodeId: newNodeId,
            targetPort,
          },
        ],
        autoStale: true,
      };
      const undo: WorkflowGraphPatch = {
        deleteEdgeIds: [newEdgeId],
        deleteNodeIds: [newNodeId],
      };
      setPortDropMenu(null);
      pushHistory({ undo, redo });
      onSelectNodes([newNodeId]);
      void onPatchGraph(redo);
    },
    [onPatchGraph, onSelectNodes, portDropMenu, pushHistory],
  );

  const handleAutoLayout = useCallback(() => {
    if (nodesRef.current.length < 2) return;
    const nextPositions = autoLayoutNodes(nodesRef.current, edgesRef.current);
    const redoNodes = nodesRef.current.map((n) => ({
      id: n.id,
      position: nextPositions[n.id] ?? n.position,
    }));
    const undoNodes = nodesRef.current.map((n) => ({
      id: n.id,
      position: n.position,
    }));
    pushHistory({
      undo: { upsertNodes: undoNodes },
      redo: { upsertNodes: redoNodes },
    });
    void onPatchGraph({ upsertNodes: redoNodes });
    const laidOutNodes = nodesRef.current.map((n) => ({
      ...n,
      position: nextPositions[n.id] ?? n.position,
    }));
    triggerAnimatedCamera(fitWorkflowCamera(laidOutNodes, viewport));
    showToast("已按拓扑层级自动排布节点");
  }, [onPatchGraph, pushHistory, showToast, triggerAnimatedCamera, viewport]);

  const handleFitView = useCallback(() => {
    triggerAnimatedCamera(fitWorkflowCamera(nodesRef.current, viewport));
  }, [triggerAnimatedCamera, viewport]);

  const handleZoomBy = useCallback(
    (factor: number) => {
      const center = { x: viewport.width / 2, y: viewport.height / 2 };
      setAnimateCamera(true);
      setCamera((prev) => zoomWorkflowCamera(prev, center, prev.k * factor));
    },
    [viewport.height, viewport.width],
  );

  const handleZoomReset = useCallback(() => {
    const center = { x: viewport.width / 2, y: viewport.height / 2 };
    setAnimateCamera(true);
    setCamera((prev) => zoomWorkflowCamera(prev, center, 1));
  }, [viewport.height, viewport.width]);

  const handleMiniMapNavigate = useCallback(
    (worldX: number, worldY: number) => {
      setAnimateCamera(false);
      setCamera((prev) => ({
        ...prev,
        x: viewport.width / 2 - worldX * prev.k,
        y: viewport.height / 2 - worldY * prev.k,
      }));
    },
    [viewport.height, viewport.width],
  );

  const handleCanvasDragOver = (e: ReactDragEvent<HTMLDivElement>) => {
    if (e.dataTransfer.types.includes("application/x-studio-node-kind")) {
      e.preventDefault();
      e.dataTransfer.dropEffect = "copy";
    }
  };

  const handleCanvasDrop = (e: ReactDragEvent<HTMLDivElement>) => {
    const kind = e.dataTransfer.getData("application/x-studio-node-kind") as WorkflowNodeKind;
    if (!kind || !WORKFLOW_NODE_SPECS[kind]) return;
    e.preventDefault();
    const worldPos = clientToWorld(e.clientX, e.clientY);
    handleAddNode(kind, undefined, undefined, {
      x: Math.round(worldPos.x - NODE_WIDTH / 2),
      y: Math.round(worldPos.y - 40),
    });
  };

  const isPortCompatible = useCallback(
    (targetNodeId: string, targetPortId: string): boolean => {
      if (!wireDrag) return false;
      return canConnectPorts(
        nodesRef.current,
        edgesRef.current,
        wireDrag.sourceNodeId,
        wireDrag.sourcePort,
        targetNodeId,
        targetPortId,
      ).ok;
    },
    [wireDrag],
  );

  const draftEdge: DraftEdgePreview | null = useMemo(() => {
    if (!wireDrag) return null;
    let to = wireDrag.currentWorld;
    let snapped = false;
    if (hoveredTargetPort) {
      const targetNode = nodes.find((n) => n.id === hoveredTargetPort.nodeId);
      if (targetNode && isPortCompatible(hoveredTargetPort.nodeId, hoveredTargetPort.portId)) {
        const anchor = getPortAnchor(targetNode, "in", hoveredTargetPort.portId);
        if (anchor) {
          to = anchor;
          snapped = true;
        }
      }
    }
    return {
      sourceNodeId: wireDrag.sourceNodeId,
      sourcePort: wireDrag.sourcePort,
      portType: wireDrag.portType,
      from: wireDrag.fromWorld,
      to,
      snapped,
    };
  }, [wireDrag, hoveredTargetPort, nodes, isPortCompatible]);

  const selectedSet = useMemo(() => new Set(selectedNodeIds), [selectedNodeIds]);
  const directorSet = useMemo(() => new Set(directorFocusNodeIds), [directorFocusNodeIds]);

  const handleRunNode = useCallback(
    (nodeId: string, mode: "single" | "downstream") => {
      void onRunNodes(mode, [nodeId]);
    },
    [onRunNodes],
  );

  const handleAskDirectorNode = useCallback(
    (node: WorkflowNodeModel) => {
      onAskDirector?.({ nodeId: node.id, label: node.label });
    },
    [onAskDirector],
  );

  const gridSize = Math.max(12, 24 * camera.k);

  return (
    <div
      ref={rootRef}
      className="relative flex size-full min-h-0 overflow-hidden select-none bg-[color-mix(in_oklch,var(--sidebar)_46%,var(--bg))] text-fg"
      data-testid="workflow-canvas"
      data-hand={handMode || spacePanning ? "true" : "false"}
      data-grabbing={grabbing ? "true" : "false"}
      data-connecting={wireDrag ? "true" : "false"}
    >
      {/* Left Collapsible Palette Drawer (Nodes / Assets / Templates) */}
      <WorkflowPaletteSidebar
        auth={auth}
        assets={view.assets}
        templates={templates}
        collapsed={paletteCollapsed}
        hasNodes={nodes.length > 0}
        onToggleCollapsed={() => setPaletteCollapsed((v) => !v)}
        onAddNode={(kind, cfg, lbl) => handleAddNode(kind, cfg, lbl)}
        onApplyTemplate={onApplyTemplate}
        onSaveTemplate={onSaveTemplate}
        onDeleteTemplate={onDeleteTemplate}
        onUploadAsset={onUploadAsset}
      />

      {/* Interactive Infinite Viewport */}
      <div
        ref={viewportRef}
        className={`relative flex-1 min-w-0 h-full overflow-hidden touch-none [background-image:radial-gradient(circle,color-mix(in_oklch,var(--fg)_15%,transparent)_1px,transparent_1.1px)] ${grabbing ? "cursor-grabbing" : handMode || spacePanning ? "cursor-grab" : ""}`}
        style={{
          backgroundSize: `${gridSize}px ${gridSize}px`,
          backgroundPosition: `${camera.x}px ${camera.y}px`,
        }}
        onPointerDown={handleViewportPointerDown}
        onDragOver={handleCanvasDragOver}
        onDrop={handleCanvasDrop}
      >
        <div
          className={`absolute top-0 left-0 origin-top-left will-change-transform ${animateCamera ? "transition-transform duration-300 ease-standard motion-reduce:transition-none" : ""}`}
          style={{
            transform: `translate3d(${camera.x}px, ${camera.y}px, 0) scale(${camera.k})`,
          }}
        >
          {/* SVG Bézier Connections */}
          <WorkflowEdges
            nodes={nodes}
            edges={edges}
            dragOffsets={dragOffsets}
            selectedEdgeId={selectedEdgeId}
            draftEdge={draftEdge}
            onSelectEdge={setSelectedEdgeId}
            onDeleteEdge={handleDeleteEdge}
          />

          {/* Workflow Node Cards */}
          {nodes.map((node) => (
            <WorkflowNode
              key={node.id}
              auth={auth}
              node={node}
              allNodes={nodes}
              allEdges={edges}
              takes={view.takes}
              providers={providers}
              dragOffset={dragOffsets[node.id]}
              selected={selectedSet.has(node.id)}
              directorActive={directorSet.has(node.id)}
              connectingFrom={wireDrag}
              hoveredTargetPort={hoveredTargetPort}
              isPortCompatible={isPortCompatible}
              onPointerDownNode={handlePointerDownNode}
              onStartConnect={handleStartConnect}
              onHoverTargetPort={setHoveredTargetPort}
              onCompleteConnect={completeConnect}
              onUpdateNode={handleUpdateNode}
              onRunNode={handleRunNode}
              onSelectTake={onSelectTake}
              onDuplicateNode={handleDuplicateNode}
              onDeleteNode={(id) => handleDeleteNodes([id])}
              onAskDirector={onAskDirector ? handleAskDirectorNode : undefined}
              onOpenTimeline={onOpenTimeline}
              onOpenCompare={onOpenCompare}
            />
          ))}
        </div>

        {/* Empty Canvas Onboarding Guide Card */}
        {nodes.length === 0 && (
          <div
            className="absolute inset-0 z-10 grid place-items-center p-6 pointer-events-none"
            onPointerDown={(e) => e.stopPropagation()}
          >
            <div className="pointer-events-auto flex flex-col items-center gap-2.5 w-[min(540px,100%)] p-6 rounded-[18px] border border-border-strong bg-surface/94 backdrop-blur-md shadow-float text-center">
              <div className="inline-flex h-10 w-10 items-center justify-center rounded-xl bg-accent-soft text-accent">
                <Sparkles size={20} />
              </div>
              <h3 className="text-[16px] font-semibold text-fg">开始搭建你的 AI 创作工作流</h3>
              <p className="text-[12.5px] text-muted max-w-[420px]">
                一键套用热门工作流模板、从左侧拖入积木连线，或直接让导演为你规划全流程分镜与配乐。
              </p>

              {templates.length > 0 && onApplyTemplate && (
                <div className="grid w-full grid-cols-1 sm:grid-cols-2 gap-2 pt-1 text-left">
                  {templates.slice(0, 4).map((tpl) => (
                    <button
                      key={tpl.id}
                      type="button"
                      onClick={() => void onApplyTemplate(tpl.id, true)}
                      className="group rounded-xl border border-border bg-bg/70 p-2.5 text-left transition-all hover:border-accent hover:bg-accent-soft/30"
                    >
                      <div className="flex items-center justify-between gap-1">
                        <span className="inline-flex items-center gap-1.5 text-[12.5px] font-semibold text-fg group-hover:text-accent">
                          <LayoutTemplate size={13} />
                          {tpl.name}
                        </span>
                        <span className="text-[10px] text-faint">
                          {tpl.graph.nodes.length} 节点
                        </span>
                      </div>
                      <p className="mt-1 line-clamp-2 text-[11px] text-muted">{tpl.description}</p>
                    </button>
                  ))}
                </div>
              )}

              <div className="flex flex-wrap items-center justify-center gap-2 pt-2">
                {onAskDirector && (
                  <button
                    type="button"
                    onClick={() =>
                      onAskDirector({
                        prompt: "请根据本项目需求帮我规划并搭建一套完整的多节点创作工作流",
                      })
                    }
                    className="inline-flex items-center gap-1.5 rounded-full bg-accent px-4 py-2 text-[12.5px] font-semibold text-accent-fg shadow-soft transition-opacity hover:opacity-95"
                  >
                    <Sparkles size={14} />
                    让导演生成工作流
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => handleAddNode("source_prompt")}
                  className="inline-flex items-center gap-1.5 rounded-full border border-border-strong bg-surface px-3.5 py-2 text-[12.5px] font-medium text-fg hover:bg-hover"
                >
                  <Plus size={14} />
                  新建空白提示词节点
                </button>
              </div>
            </div>
          </div>
        )}

        {/* Blank-drop Smart Downstream Node Menu */}
        {portDropMenu && (
          <WorkflowPortDropMenu
            sourcePortType={portDropMenu.sourcePortType}
            screenPosition={portDropMenu.screenPosition}
            viewport={viewport}
            onPick={handlePortDropPick}
            onClose={() => setPortDropMenu(null)}
          />
        )}

        {/* Validation / Status Toast */}
        {toast && (
          <div
            className="absolute top-3.5 left-1/2 -translate-x-1/2 z-[35] px-3.5 py-1.5 rounded-full border border-border-strong bg-elevated text-fg text-meta font-medium shadow-pop"
            role="status"
            aria-live="polite"
          >
            {toast}
          </div>
        )}

        {/* MiniMap & Bottom-center Floating Controls */}
        <WorkflowMiniMap
          nodes={nodes}
          edges={edges}
          selectedNodeIds={selectedNodeIds}
          directorFocusNodeIds={directorFocusNodeIds}
          camera={camera}
          viewport={viewport}
          handMode={handMode || spacePanning}
          canUndo={history.past.length > 0}
          canRedo={history.future.length > 0}
          onNavigate={handleMiniMapNavigate}
          onZoomIn={() => handleZoomBy(1.18)}
          onZoomOut={() => handleZoomBy(1 / 1.18)}
          onZoomReset={handleZoomReset}
          onFitView={handleFitView}
          onAutoLayout={handleAutoLayout}
          onUndo={handleUndo}
          onRedo={handleRedo}
          onToggleHand={() => setHandMode((v) => !v)}
        />
      </div>
    </div>
  );
}
