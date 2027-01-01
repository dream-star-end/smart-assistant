// OCV5-1378 Interactive node-based Media Studio workflow canvas (ComfyUI + Flora ergonomics):
// wheel zoom, pan, multi-node drag, typed port drag-to-connect, blank-drop quick add,
// undo/redo stack, auto-layout, empty onboarding, and live director focus tracking.

import { LayoutTemplate, Plus, Sparkles, Upload } from "lucide-react";
import {
  type DragEvent as ReactDragEvent,
  type PointerEvent as ReactPointerEvent,
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useDeveloperMode } from "../../../lib/developerMode";
import {
  UPLOAD_AUDIO_TYPES,
  UPLOAD_IMAGE_TYPES,
  studioErrorText,
} from "../../../lib/studio/api";
import { filmNodePaused } from "../../../lib/studio/filmState";
import { isFlowVideo, selectedVideo } from "../../../lib/studio/videoOptions";
import type { ProvidersView, StudioProjectView } from "../../../lib/studio/types";
import {
  WORKFLOW_NODE_SPECS,
  type DirectorPreview,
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
  resolveVerticalOverlaps,
  zoomWorkflowCamera,
  type Point2D,
  type WorkflowCamera,
} from "./graphLayout";
import { WorkflowTakeViewer } from "./WorkflowTakeViewer";
import { WorkflowDraft, directorCamera, layoutDraft } from "./WorkflowDraft";
import { WorkflowEdges, type DraftEdgePreview } from "./WorkflowEdges";
import { WorkflowMiniMap } from "./WorkflowMiniMap";
import {
  buildMusicChannelOptions,
  buildTtsChannelOptions,
  getNodeKindAvailability,
  WorkflowNode,
  type ConnectingWireState,
  type WorkflowNodeProps,
} from "./WorkflowNode";
import { WorkflowPaletteSidebar, WorkflowPortDropMenu } from "./WorkflowQuickAdd";
import "./WorkflowCanvas.css";

const EMPTY_OFFSETS: Readonly<Record<string, Point2D>> = {};
const SUPPORTED_UPLOAD_MIME_SET = new Set<string>([...UPLOAD_IMAGE_TYPES, ...UPLOAD_AUDIO_TYPES]);
const SUPPORTED_UPLOAD_EXT_RE = /\.(png|jpe?g|webp|mp3|wav)$/i;

function isSupportedUploadFile(file: File): boolean {
  if (file.type && SUPPORTED_UPLOAD_MIME_SET.has(file.type.toLowerCase())) return true;
  return !file.type && SUPPORTED_UPLOAD_EXT_RE.test(file.name);
}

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
  directorPreview?: DirectorPreview | null;
  focusRequest?: WorkflowFocusRequest | null;
  initialFocusIds?: readonly string[];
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
  onOpenTimeline?: (composeNodeId: string) => void;
  onOpenCompare?: (nodeId: string) => void;
  onError?: (err: unknown) => void;
}

interface HistoryEntry {
  undo: WorkflowGraphPatch;
  redo: WorkflowGraphPatch;
}

interface WireGestureStart extends ConnectingWireState {
  startClient: Point2D;
  fromWorld: Point2D;
}

interface WorkflowNodeLayerProps
  extends Omit<
    WorkflowNodeProps,
    "node" | "allNodes" | "allEdges" | "dragOffset" | "selected" | "directorActive"
  > {
  nodes: readonly WorkflowNodeModel[];
  edges: readonly WorkflowEdge[];
  dragOffsets: Readonly<Record<string, Point2D>>;
  selectedSet: ReadonlySet<string>;
  directorSet: ReadonlySet<string>;
}

/** Memoized node layer isolates camera pan/zoom and wire pointer moves from re-rendering all node cards. */
const WorkflowNodeLayer = memo(function WorkflowNodeLayer(props: WorkflowNodeLayerProps) {
  const { nodes, edges, dragOffsets, selectedSet, directorSet, ...shared } = props;
  return (
    <>
      {nodes.map((node) => (
        <WorkflowNode
          key={node.id}
          {...shared}
          node={node}
          allNodes={nodes}
          allEdges={edges}
          dragOffset={dragOffsets[node.id]}
          selected={selectedSet.has(node.id)}
          directorActive={directorSet.has(node.id)}
        />
      ))}
    </>
  );
});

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
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || tag === "VIDEO" || tag === "AUDIO") return true;
  return target.isContentEditable;
}

export function WorkflowCanvas(props: WorkflowCanvasProps) {
  const {
    auth,
    view,
    providers,
    nodes,
    edges,
    templates: rawTemplates = [],
    selectedNodeIds,
    directorFocusNodeIds = [],
    directorPreview,
    focusRequest,
    initialFocusIds,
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
    onError,
  } = props;

  // Hints apply to the same palette and empty-canvas tiles. Keep editing
  // possible even if the selected channel cannot be dispatched right now.
  const templates = useMemo(() => {
    if (!providers || !rawTemplates.length) return rawTemplates;
    const speech = buildTtsChannelOptions(providers).stateByValue;
    const music = buildMusicChannelOptions(providers).stateByValue;
    return rawTemplates.filter(t => !t.graph.nodes.some(n => filmNodePaused(n.kind, providers.filmFeatures))).map(template => {
      const notices = new Set<string>();
      for (const { kind, config } of template.graph.nodes) {
        if (kind === "gen_tts" && speech.get(String(config.channel || "minimax")) !== "ready") {
          notices.add("需重选配音");
        } else if (kind === "gen_music" && !config.trackId &&
          music.get(config.channel === "api" ? "lyria" : String(config.channel || "flow-music")) !== "ready") {
          notices.add("需重选配乐");
        } else if (kind === "proc_stt" && providers.creative &&
            (!providers.creative.engine || providers.creative.audioOnly)) {
          notices.add("字幕识别暂不可用");
        } else if (!getNodeKindAvailability(kind, providers).available) {
          notices.add(WORKFLOW_NODE_SPECS[kind].shortLabel + "暂不可用");
        }
      }
      return notices.size ? { ...template, description: [...notices, template.description].join(" · ") } : template;
    });
  }, [rawTemplates, providers]);

  const [developerMode] = useDeveloperMode();
  const rootRef = useRef<HTMLDivElement>(null);
  const viewportRef = useRef<HTMLDivElement>(null);

  const [viewport, setViewport] = useState({ width: 0, height: 0 });
  const [camera, setCamera] = useState<WorkflowCamera>({ x: 64, y: 56, k: 0.92 });
  const [animateCamera, setAnimateCamera] = useState(false);
  const [paletteCollapsed, setPaletteCollapsed] = useState<boolean>(
    () => typeof window !== "undefined" && window.innerWidth < 768,
  );
  const [handMode, setHandMode] = useState(false);
  const [spacePanning, setSpacePanning] = useState(false);
  const [grabbing, setGrabbing] = useState(false);
  const [fileDragOver, setFileDragOver] = useState(false);

  const [selectedEdgeId, setSelectedEdgeId] = useState<string | null>(null);
  const [dragOffsets, setDragOffsets] = useState<Record<string, Point2D>>({});
  const [optimisticPositions, setOptimisticPositions] = useState<Record<string, Point2D>>({});
  const [connectingSource, setConnectingSource] = useState<ConnectingWireState | null>(null);
  const [wireCurrentWorld, setWireCurrentWorld] = useState<Point2D | null>(null);
  const [hoveredTargetPort, setHoveredTargetPort] = useState<{
    nodeId: string;
    portId: string;
  } | null>(null);
  const [portDropMenu, setPortDropMenu] = useState<PortDropState | null>(null);
  const [toast, setToast] = useState<{ msg: string; canUndo?: boolean } | null>(null);

  const [history, setHistory] = useState<{ past: HistoryEntry[]; future: HistoryEntry[] }>({
    past: [],
    future: [],
  });

  // Live refs for smooth pointer handlers & stable callbacks without stale closures
  const cameraRef = useRef(camera);
  cameraRef.current = camera;
  const nodesRef = useRef(nodes);
  nodesRef.current = nodes;
  const edgesRef = useRef(edges);
  edgesRef.current = edges;
  const selectedNodeIdsRef = useRef(selectedNodeIds);
  selectedNodeIdsRef.current = selectedNodeIds;
  const historyRef = useRef(history);
  historyRef.current = history;
  const wireStartRef = useRef<WireGestureStart | null>(null);
  const wireCurrentRef = useRef<Point2D | null>(null);
  const hoveredTargetRef = useRef(hoveredTargetPort);
  hoveredTargetRef.current = hoveredTargetPort;
  const initialFitDoneRef = useRef(false);

  const panGestureRef = useRef<{
    startClient: Point2D;
    startCam: WorkflowCamera;
    latestCam: WorkflowCamera;
  } | null>(null);

  const nodeDragRef = useRef<{
    movingIds: string[];
    startVisualPos: Record<string, Point2D>;
    startClient: Point2D;
    moved: boolean;
    delta: Point2D;
  } | null>(null);

  const showToast = useCallback((msg: string, opts?: { canUndo?: boolean }) => {
    setToast({ msg, canUndo: opts?.canUndo });
  }, []);

  const reportError = useCallback(
    (err: unknown) => {
      if (onError) {
        onError(err);
      } else {
        showToast(studioErrorText(err));
      }
    },
    [onError, showToast],
  );

  const runSafe = useCallback(
    (fn: () => unknown) => {
      try {
        const res = fn();
        if (res && typeof (res as Promise<unknown>).catch === "function") {
          void (res as Promise<unknown>).catch(reportError);
        }
      } catch (err) {
        reportError(err);
      }
    },
    [reportError],
  );

  const safePatchGraph = useCallback(
    async (patch: WorkflowGraphPatch): Promise<boolean> => {
      try {
        await onPatchGraph(patch);
        return true;
      } catch (err) {
        reportError(err);
        return false;
      }
    },
    [onPatchGraph, reportError],
  );

  const safeRunNodes = useCallback(
    (mode: "single" | "downstream" | "dirty", nodeIds?: string[]) =>
      runSafe(() => onRunNodes(mode, nodeIds)),
    [onRunNodes, runSafe],
  );

  const [preview, setPreview] = useState<{ nodeId: string; takeId?: string; opener: HTMLElement | null } | null>(null);
  const previewNode = preview ? nodes.find(n => n.id === preview.nodeId) : undefined;
  const openPreview = useCallback((nodeId: string, takeId?: string) => {
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const playing = opener?.closest(".wf-node")?.querySelector("video");
    if (playing && !playing.paused) playing.pause();
    setPreview({ nodeId, takeId, opener });
  }, []);

  const safeApplyTemplate = useCallback(
    (templateId: string, replace?: boolean) => {
      if (!onApplyTemplate) return;
      setOptimisticPositions({});
      runSafe(() => onApplyTemplate(templateId, replace));
    },
    [onApplyTemplate, runSafe],
  );

  const safeSaveTemplate = useCallback(
    async (name: string, description?: string) => {
      if (!onSaveTemplate) return;
      try {
        await onSaveTemplate(name, description);
      } catch (err) {
        reportError(err);
        throw err;
      }
    },
    [onSaveTemplate, reportError],
  );

  const safeDeleteTemplate = useCallback(
    (templateId: string) => {
      if (onDeleteTemplate) runSafe(() => onDeleteTemplate(templateId));
    },
    [onDeleteTemplate, runSafe],
  );

  const safeUploadAsset = useCallback(
    (file: File) => {
      if (onUploadAsset) runSafe(() => onUploadAsset(file));
    },
    [onUploadAsset, runSafe],
  );

  // Prune optimistic node positions once server nodes catch up (or node removed)
  useEffect(() => {
    setOptimisticPositions((prev) => {
      const keys = Object.keys(prev);
      if (keys.length === 0) return prev;
      const byId = new Map(nodes.map((n) => [n.id, n]));
      let changed = false;
      const next: Record<string, Point2D> = {};
      for (const id of keys) {
        const node = byId.get(id);
        const opt = prev[id]!;
        if (!node || (Math.round(node.position.x) === opt.x && Math.round(node.position.y) === opt.y)) {
          changed = true;
        } else {
          next[id] = opt;
        }
      }
      return changed ? next : prev;
    });
  }, [nodes]);

  // Compute overlap-avoidance + optimistic + live drag offsets relative to server node.position
  const effectiveOffsets = useMemo<Readonly<Record<string, Point2D>>>(() => {
    const hasOpt = Object.keys(optimisticPositions).length > 0;
    const baseNodes = hasOpt
      ? nodes.map((n) => (optimisticPositions[n.id] ? { ...n, position: optimisticPositions[n.id]! } : n))
      : nodes;
    const overlap = resolveVerticalOverlaps(baseNodes, 48);
    const hasOverlap = Object.keys(overlap).length > 0;
    const hasDrag = Object.keys(dragOffsets).length > 0;
    if (!hasOpt && !hasOverlap && !hasDrag) return EMPTY_OFFSETS;

    const merged: Record<string, Point2D> = {};
    for (const n of nodes) {
      const opt = optimisticPositions[n.id];
      const ov = overlap[n.id];
      const dr = dragOffsets[n.id];
      const dx = (opt ? opt.x - n.position.x : 0) + (ov?.x ?? 0) + (dr?.x ?? 0);
      const dy = (opt ? opt.y - n.position.y : 0) + (ov?.y ?? 0) + (dr?.y ?? 0);
      if (dx !== 0 || dy !== 0) {
        merged[n.id] = { x: dx, y: dy };
      }
    }
    return Object.keys(merged).length > 0 ? merged : EMPTY_OFFSETS;
  }, [nodes, optimisticPositions, dragOffsets]);

  const effectiveOffsetsRef = useRef(effectiveOffsets);
  effectiveOffsetsRef.current = effectiveOffsets;

  useEffect(() => {
    if (!toast) return;
    const t = window.setTimeout(() => setToast(null), toast.canUndo ? 4500 : 2600);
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

  // The draft is just a camera target. Never put tentative IDs in graph/history/minimap.
  const draft = useMemo(() => directorPreview ? layoutDraft(directorPreview, nodes) : null,
    [directorPreview, nodes]);
  const draftCamera = useRef<{
    id: string; prior: WorkflowCamera; count: number; seen: number; manual: boolean;
  } | null>(null);
  const skipDirectorFocus = useRef(false);
  const pauseDraftFollow = () => {
    if (draftCamera.current) {
      draftCamera.current.manual = true;
      skipDirectorFocus.current = true;
    }
  };
  useEffect(() => {
    const prior = draftCamera.current;
    if (!draft) {
      if (prior && !prior.manual && prior.seen && prior.count === nodes.length) triggerAnimatedCamera(prior.prior);
      if (prior?.manual && nodes.length > prior.count) initialFitDoneRef.current = true;
      draftCamera.current = null;
      return;
    }
    if (!prior || prior.id !== draft.previewId) {
      skipDirectorFocus.current = false;
      draftCamera.current = { id: draft.previewId, prior: cameraRef.current, count: nodes.length, seen: 0, manual: false };
    }
    const follow = draftCamera.current!;
    if (!viewport.width || follow.manual || follow.seen === draft.nodes.length) return;
    follow.seen = draft.nodes.length;
    if (draft.nodes.length) triggerAnimatedCamera(directorCamera(draft.nodes, viewport));
  }, [draft, nodes.length, viewport, triggerAnimatedCamera]);

  // Initial auto-fit once when nodes first appear
  useEffect(() => {
    // The director and palette can leave much less than the desktop width.
    // Wait for the actual canvas measurement before consuming the first fit.
    if (!viewport.width || initialFitDoneRef.current || nodes.length === 0) return;
    initialFitDoneRef.current = true;
    const initial = initialFocusIds?.length ? nodes.filter(n => initialFocusIds.includes(n.id)) : nodes;
    const fitted = directorCamera(initial.length ? initial : nodes, viewport, effectiveOffsetsRef.current);
    setCamera(fitted);
  }, [initialFocusIds, nodes, viewport]);

  // Smooth camera focus when directorFocusNodeIds changes
  const directorFocusKey = directorFocusNodeIds.join(",");
  const prevDirectorKeyRef = useRef("");
  useEffect(() => {
    if (!directorFocusKey) {
      prevDirectorKeyRef.current = "";
      if (!draftCamera.current) skipDirectorFocus.current = false;
      return;
    }
    if (!viewport.width || directorFocusKey === prevDirectorKeyRef.current || skipDirectorFocus.current || draft?.nodes.length) return;
    const focusSet = new Set(directorFocusNodeIds);
    const targets = nodesRef.current.filter((n) => focusSet.has(n.id));
    if (targets.length === 0) return;
    prevDirectorKeyRef.current = directorFocusKey;
    const fitted = directorCamera(targets, viewport, effectiveOffsetsRef.current);
    triggerAnimatedCamera(fitted);
  }, [directorFocusKey, directorFocusNodeIds, viewport, triggerAnimatedCamera, nodes, draft]);

  // Smooth camera focus on explicit focusRequest
  const lastFocusSeqRef = useRef<number>(-1);
  useEffect(() => {
    if (!viewport.width || !focusRequest || focusRequest.seq === lastFocusSeqRef.current) return;
    const ids = focusRequest.nodeIds?.length
      ? focusRequest.nodeIds
      : focusRequest.nodeId
        ? [focusRequest.nodeId]
        : [];
    if (ids.length === 0) return;
    const idSet = new Set(ids);
    const targets = nodesRef.current.filter((n) => idSet.has(n.id));
    if (targets.length === 0) return;
    lastFocusSeqRef.current = focusRequest.seq;
    const fitted = fitWorkflowCamera(targets, viewport, undefined, effectiveOffsetsRef.current);
    triggerAnimatedCamera(fitted);
  }, [focusRequest, viewport, triggerAnimatedCamera, nodes]);

  const pushHistory = useCallback((entry: HistoryEntry) => {
    setHistory((prev) => ({
      past: [...prev.past.slice(-39), entry],
      future: [],
    }));
  }, []);

  const handleUndo = useCallback(() => {
    const prev = historyRef.current;
    if (prev.past.length === 0) return;
    const entry = prev.past[prev.past.length - 1]!;
    setHistory((cur) => {
      if (cur.past.length === 0) return cur;
      const top = cur.past[cur.past.length - 1]!;
      return {
        past: cur.past.slice(0, -1),
        future: [...cur.future, top],
      };
    });
    if (entry.undo.upsertNodes?.some((n) => n.position)) {
      setOptimisticPositions({});
    }
    void safePatchGraph(entry.undo);
  }, [safePatchGraph]);

  const handleRedo = useCallback(() => {
    const prev = historyRef.current;
    if (prev.future.length === 0) return;
    const entry = prev.future[prev.future.length - 1]!;
    setHistory((cur) => {
      if (cur.future.length === 0) return cur;
      const top = cur.future[cur.future.length - 1]!;
      return {
        past: [...cur.past, top],
        future: cur.future.slice(0, -1),
      };
    });
    if (entry.redo.upsertNodes?.some((n) => n.position)) {
      setOptimisticPositions({});
    }
    void safePatchGraph(entry.redo);
  }, [safePatchGraph]);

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

  // Wheel zoom centered at cursor (rAF-coalesced; allows scrolling inside textarea, palette, and menus)
  useEffect(() => {
    const el = viewportRef.current;
    if (!el) return;
    let rafId = 0;
    let pendingDeltaY = 0;
    let pendingScreenPt: Point2D = { x: 0, y: 0 };

    const flushWheel = () => {
      rafId = 0;
      const dy = pendingDeltaY;
      const pt = pendingScreenPt;
      pendingDeltaY = 0;
      if (dy === 0) return;
      const factor = Math.exp(-dy * 0.0014);
      setAnimateCamera(false);
      setCamera((prev) => zoomWorkflowCamera(prev, pt, prev.k * factor));
    };

    const onWheel = (e: WheelEvent) => {
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.closest("textarea") ||
          target.closest(".wf-palette-body") ||
          target.closest('[role="menu"]'))
      ) {
        return;
      }
      e.preventDefault();
      const rect = el.getBoundingClientRect();
      pendingScreenPt = { x: e.clientX - rect.left, y: e.clientY - rect.top };
      pendingDeltaY += e.deltaY;
      if (!rafId) {
        rafId = window.requestAnimationFrame(flushWheel);
      }
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      el.removeEventListener("wheel", onWheel);
      if (rafId) window.cancelAnimationFrame(rafId);
    };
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
      onSelectNodes(selectedNodeIdsRef.current.filter((id) => !idSet.has(id)));
      void safePatchGraph(redo);
      showToast(
        removedNodes.length === 1
          ? `已删除节点「${removedNodes[0]!.label}」`
          : `已删除 ${removedNodes.length} 个节点`,
        { canUndo: true },
      );
    },
    [onSelectNodes, pushHistory, safePatchGraph, showToast],
  );

  const handleDeleteNode = useCallback(
    (id: string) => {
      handleDeleteNodes([id]);
    },
    [handleDeleteNodes],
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
      setSelectedEdgeId((cur) => (cur === edgeId ? null : cur));
      void safePatchGraph(redo);
    },
    [pushHistory, safePatchGraph],
  );

  // Global keyboard shortcuts (Delete, Cmd/Ctrl+A, Cmd/Ctrl+Z, Shift+Z, Space hand mode, Escape)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || isEditableTarget(e.target)) return;
      // Space, undo and Delete in the director or a modal must not mutate the canvas.
      if (e.target instanceof Element && e.target !== document.body && !rootRef.current?.contains(e.target)) return;
      if (e.key === " " && e.target instanceof Element && e.target.closest("button, a, [role=button]")) return;
      const mod = e.metaKey || e.ctrlKey;
      const lower = e.key.toLowerCase();
      if (mod && lower === "a") {
        e.preventDefault();
        if (nodesRef.current.length > 0) {
          onSelectNodes(nodesRef.current.map((n) => n.id));
        }
        return;
      }
      if (mod && lower === "z") {
        e.preventDefault();
        if (e.shiftKey) handleRedo();
        else handleUndo();
        return;
      }
      if (mod && lower === "y") {
        e.preventDefault();
        handleRedo();
        return;
      }
      if (e.key === "Delete" || e.key === "Backspace") {
        if (selectedEdgeId) {
          e.preventDefault();
          handleDeleteEdge(selectedEdgeId);
        } else if (selectedNodeIdsRef.current.length > 0) {
          e.preventDefault();
          handleDeleteNodes(selectedNodeIdsRef.current);
        }
        return;
      }
      if (e.key === " ") {
        e.preventDefault();
        if (!e.repeat) setSpacePanning(true);
        return;
      }
      if (e.key === "Escape") {
        wireStartRef.current = null;
        wireCurrentRef.current = null;
        setConnectingSource(null);
        setWireCurrentWorld(null);
        setPortDropMenu(null);
        setSelectedEdgeId(null);
      }
    };
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.key === " ") setSpacePanning(false);
    };
    const onWindowBlur = () => {
      setSpacePanning(false);
    };
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    window.addEventListener("blur", onWindowBlur);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
      window.removeEventListener("blur", onWindowBlur);
    };
  }, [handleDeleteEdge, handleDeleteNodes, handleRedo, handleUndo, onSelectNodes, selectedEdgeId]);

  const handleAddNode = useCallback(
    (
      kind: WorkflowNodeKind,
      configOverride?: Record<string, unknown>,
      labelOverride?: string,
      worldPos?: Point2D,
    ) => {
      if (filmNodePaused(kind, providers?.filmFeatures)) return;
      const spec = WORKFLOW_NODE_SPECS[kind];
      const id = nextUuid();
      const cam = cameraRef.current;
      const offsetJitter = (nodesRef.current.length % 5) * 24;
      const position = worldPos ?? {
        x: Math.round((viewport.width / 2 - cam.x) / cam.k - NODE_WIDTH / 2 + offsetJitter),
        y: Math.round((viewport.height / 2 - cam.y) / cam.k - 100 + offsetJitter),
      };
      const defaultSfxAmbient =
        kind === "gen_sfx" &&
        providers?.creative &&
        !providers.creative.sfx &&
        configOverride?.mode === undefined
          ? { mode: "ambient", sound: "rain", seconds: 5 }
          : null;
      const nodeUpsert = {
        id,
        kind,
        label: labelOverride || spec.label,
        position,
        config: { ...spec.defaultConfig, ...(defaultSfxAmbient ?? {}), ...(configOverride ?? {}) },
      };
      const redo: WorkflowGraphPatch = { upsertNodes: [nodeUpsert] };
      const undo: WorkflowGraphPatch = { deleteNodeIds: [id] };
      pushHistory({ undo, redo });
      onSelectNodes([id]);
      void safePatchGraph(redo);
    },
    [onSelectNodes, providers?.creative, providers?.filmFeatures, pushHistory, safePatchGraph, viewport.height, viewport.width],
  );

  const handleUpdateNode = useCallback(
    (nodeId: string, patch: { label?: string; config?: Record<string, unknown> }) => {
      const cur = nodesRef.current.find((n) => n.id === nodeId);
      const redo: WorkflowGraphPatch = {
        upsertNodes: [{ id: nodeId, ...patch }],
        autoStale: Boolean(patch.config),
      };
      if (cur) {
        const undoNode: { id: string; label?: string; config?: Record<string, unknown> } = {
          id: nodeId,
        };
        if (patch.label !== undefined) undoNode.label = cur.label;
        if (patch.config !== undefined) undoNode.config = { ...cur.config };
        pushHistory({
          undo: { upsertNodes: [undoNode], autoStale: Boolean(patch.config) },
          redo,
        });
      }
      return safePatchGraph(redo);
    },
    [pushHistory, safePatchGraph],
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

  const usesFlow = useCallback((node: WorkflowNodeModel) => {
    const provider = typeof node.config.provider === "string" ? node.config.provider : "";
    const model = typeof node.config.model === "string" ? node.config.model : "";
    return isFlowVideo(selectedVideo(providers, view.project.settings, provider, model), provider);
  }, [providers, view.project.settings]);

  const completeConnect = useCallback(
    (targetNodeId: string, targetPortId: string) => {
      const active = wireStartRef.current;
      if (!active) return;
      wireStartRef.current = null;
      wireCurrentRef.current = null;
      setConnectingSource(null);
      setWireCurrentWorld(null);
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

      const target = nodesRef.current.find(node => node.id === targetNodeId);
      if (target && filmNodePaused(target.kind, providers?.filmFeatures)) {
        showToast("此功能已暂停，保留原有连线。");
        return;
      }
      if (target?.kind === "gen_video" && usesFlow(target)) {
        const framePorts = ["image", "image_end"];
        const conflicts = targetPortId === "image_ref" ? framePorts : framePorts.includes(targetPortId) ? ["image_ref"] : [];
        if (edgesRef.current.some(edge => edge.targetNodeId === targetNodeId && conflicts.includes(edge.targetPort))) {
          showToast("Flow 的首尾帧与参考图不能混接。先用角色图制作首帧，再连接首帧。");
          return;
        }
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
      void safePatchGraph(redo);
    },
    [pushHistory, safePatchGraph, showToast, usesFlow, providers?.filmFeatures],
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
      const fromWorld = getPortAnchor(src, "out", sourcePort, effectiveOffsetsRef.current[src.id]);
      if (!fromWorld) return;
      setPortDropMenu(null);
      setSelectedEdgeId(null);
      wireStartRef.current = {
        sourceNodeId,
        sourcePort,
        portType,
        startClient: { x: e.clientX, y: e.clientY },
        fromWorld,
      };
      wireCurrentRef.current = fromWorld;
      setConnectingSource({ sourceNodeId, sourcePort, portType });
      setWireCurrentWorld(fromWorld);
    },
    [],
  );

  // Global pointer tracking for wire drag, node drag, and background pan (rAF-coalesced)
  useEffect(() => {
    let moveRaf = 0;

    const flushPointerMove = () => {
      moveRaf = 0;
      if (wireStartRef.current && wireCurrentRef.current) {
        setWireCurrentWorld(wireCurrentRef.current);
        return;
      }
      if (nodeDragRef.current?.moved) {
        const drag = nodeDragRef.current;
        const offsets: Record<string, Point2D> = {};
        for (const id of drag.movingIds) {
          offsets[id] = { x: drag.delta.x, y: drag.delta.y };
        }
        setDragOffsets(offsets);
        return;
      }
      if (panGestureRef.current) {
        setAnimateCamera(false);
        setCamera(panGestureRef.current.latestCam);
      }
    };

    const scheduleMoveFlush = () => {
      if (!moveRaf) {
        moveRaf = window.requestAnimationFrame(flushPointerMove);
      }
    };

    const onPointerMove = (e: PointerEvent) => {
      if (wireStartRef.current) {
        wireCurrentRef.current = clientToWorld(e.clientX, e.clientY);
        scheduleMoveFlush();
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
        scheduleMoveFlush();
        return;
      }
      if (panGestureRef.current) {
        const pan = panGestureRef.current;
        pan.latestCam = {
          x: pan.startCam.x + (e.clientX - pan.startClient.x),
          y: pan.startCam.y + (e.clientY - pan.startClient.y),
          k: pan.startCam.k,
        };
        scheduleMoveFlush();
      }
    };

    const onPointerUp = (e: PointerEvent) => {
      if (moveRaf) {
        window.cancelAnimationFrame(moveRaf);
        moveRaf = 0;
      }

      if (wireStartRef.current) {
        const active = wireStartRef.current;
        let hovered = hoveredTargetRef.current;
        if (!hovered) {
          const hitEl =
            (e.target instanceof Element ? e.target.closest('[data-port-dir="in"]') : null) ??
            (typeof document.elementFromPoint === "function"
              ? document.elementFromPoint(e.clientX, e.clientY)?.closest('[data-port-dir="in"]')
              : null);
          const hitNodeEl = hitEl?.closest("[data-node-id]");
          const hitNodeId = hitNodeEl?.getAttribute("data-node-id");
          const hitPortId = hitEl?.getAttribute("data-port-id");
          if (hitNodeId && hitPortId) {
            hovered = { nodeId: hitNodeId, portId: hitPortId };
          }
        }
        if (hovered) {
          completeConnect(hovered.nodeId, hovered.portId);
          return;
        }
        const dist = Math.hypot(
          e.clientX - active.startClient.x,
          e.clientY - active.startClient.y,
        );
        wireStartRef.current = null;
        wireCurrentRef.current = null;
        setConnectingSource(null);
        setWireCurrentWorld(null);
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
        if (drag.moved && (Math.abs(drag.delta.x) >= 1 || Math.abs(drag.delta.y) >= 1)) {
          const prevMap = new Map(nodesRef.current.map((n) => [n.id, n.position]));
          const redoNodes = drag.movingIds
            .map((id) => {
              const base = drag.startVisualPos[id] ?? prevMap.get(id);
              if (!base) return null;
              return {
                id,
                position: {
                  x: Math.round(base.x + drag.delta.x),
                  y: Math.round(base.y + drag.delta.y),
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
            // Keep optimistic target positions so nodes never snap back before PATCH resolves
            setOptimisticPositions((prev) => {
              const next = { ...prev };
              for (const item of redoNodes) next[item.id] = item.position;
              return next;
            });
            setDragOffsets({});
            pushHistory({
              undo: { upsertNodes: undoNodes },
              redo: { upsertNodes: redoNodes },
            });
            const committedIds = redoNodes.map((item) => item.id);
            void safePatchGraph({ upsertNodes: redoNodes }).then((ok) => {
              if (!ok) {
                setOptimisticPositions((prev) => {
                  const next = { ...prev };
                  for (const id of committedIds) delete next[id];
                  return next;
                });
              }
            });
            return;
          }
        }
        setDragOffsets({});
        return;
      }

      if (panGestureRef.current) {
        const finalCam = panGestureRef.current.latestCam;
        panGestureRef.current = null;
        setCamera(finalCam);
        setGrabbing(false);
      }
    };

    window.addEventListener("pointermove", onPointerMove);
    window.addEventListener("pointerup", onPointerUp);
    return () => {
      if (moveRaf) window.cancelAnimationFrame(moveRaf);
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("pointerup", onPointerUp);
    };
  }, [clientToScreen, clientToWorld, completeConnect, pushHistory, safePatchGraph]);

  const handleViewportPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 && e.button !== 1) return;
    setPortDropMenu(null);
    setSelectedEdgeId(null);
    if (!e.shiftKey && !handMode && !spacePanning && e.button === 0) {
      if (selectedNodeIdsRef.current.length > 0) onSelectNodes([]);
    }
    panGestureRef.current = {
      startClient: { x: e.clientX, y: e.clientY },
      startCam: cameraRef.current,
      latestCam: cameraRef.current,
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

      const curSelected = selectedNodeIdsRef.current;
      let nextSelected: string[];
      if (e.shiftKey) {
        nextSelected = curSelected.includes(nodeId)
          ? curSelected.filter((id) => id !== nodeId)
          : [...curSelected, nodeId];
      } else if (curSelected.includes(nodeId)) {
        nextSelected = [...curSelected];
      } else {
        nextSelected = [nodeId];
      }
      onSelectNodes(nextSelected);

      const movingIds = nextSelected.includes(nodeId) ? nextSelected : [nodeId];
      const byId = new Map(nodesRef.current.map((n) => [n.id, n.position]));
      const curOffsets = effectiveOffsetsRef.current;
      const startVisualPos: Record<string, Point2D> = {};
      for (const id of movingIds) {
        const p = byId.get(id);
        if (p) {
          startVisualPos[id] = {
            x: p.x + (curOffsets[id]?.x ?? 0),
            y: p.y + (curOffsets[id]?.y ?? 0),
          };
        }
      }
      nodeDragRef.current = {
        movingIds,
        startVisualPos,
        startClient: { x: e.clientX, y: e.clientY },
        moved: false,
        delta: { x: 0, y: 0 },
      };
    },
    [handMode, onSelectNodes, spacePanning],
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
      const defaultSfxAmbient =
        kind === "gen_sfx" && providers?.creative && !providers.creative.sfx
          ? { mode: "ambient", sound: "rain", seconds: 5 }
          : null;
      const redo: WorkflowGraphPatch = {
        upsertNodes: [
          {
            id: newNodeId,
            kind,
            label: spec.label,
            position: pos,
            config: { ...spec.defaultConfig, ...(defaultSfxAmbient ?? {}) },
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
      void safePatchGraph(redo);
    },
    [onSelectNodes, portDropMenu, providers?.creative, pushHistory, safePatchGraph],
  );

  const handleContinueFromLastFrame = useCallback(
    (videoNodeId: string) => {
      const videoNode = nodesRef.current.find((n) => n.id === videoNodeId);
      if (!videoNode) return;

      const offset = effectiveOffsetsRef.current[videoNode.id];
      const baseX = Math.round(videoNode.position.x + (offset?.x ?? 0));
      const baseY = Math.round(videoNode.position.y + (offset?.y ?? 0));
      const stepX = NODE_WIDTH + 104;
      const extractPos = { x: baseX + stepX, y: baseY };
      const nextVideoPos = { x: baseX + stepX * 2, y: baseY };

      const extractNodeId = nextUuid();
      const nextVideoNodeId = nextUuid();

      const inheritedVideoConfig: Record<string, unknown> = {
        ...WORKFLOW_NODE_SPECS.gen_video.defaultConfig,
        prompt: "",
        mode: "i2v",
      };
      for (const key of ["aspect", "provider", "model", "durationSec"] as const) {
        if (videoNode.config[key] !== undefined) {
          inheritedVideoConfig[key] = videoNode.config[key];
        }
      }

      // Flow treats any image_ref as r2v and would ignore the relay frame.
      const inheritedRefEdges = usesFlow(videoNode) ? [] : edgesRef.current.filter(
        (e) => e.targetNodeId === videoNode.id && e.targetPort === "image_ref",
      );

      const newEdges = [
        {
          id: nextUuid(),
          sourceNodeId: videoNode.id,
          sourcePort: "video",
          targetNodeId: extractNodeId,
          targetPort: "video",
        },
        {
          id: nextUuid(),
          sourceNodeId: extractNodeId,
          sourcePort: "image",
          targetNodeId: nextVideoNodeId,
          targetPort: "image",
        },
        ...inheritedRefEdges.map((refEdge) => ({
          id: nextUuid(),
          sourceNodeId: refEdge.sourceNodeId,
          sourcePort: refEdge.sourcePort,
          targetNodeId: nextVideoNodeId,
          targetPort: "image_ref",
        })),
      ];

      const redo: WorkflowGraphPatch = {
        upsertNodes: [
          {
            id: extractNodeId,
            kind: "proc_extract_frame",
            label: "提取尾帧",
            position: extractPos,
            config: { ...WORKFLOW_NODE_SPECS.proc_extract_frame.defaultConfig },
          },
          {
            id: nextVideoNodeId,
            kind: "gen_video",
            label: "续拍镜头",
            position: nextVideoPos,
            config: inheritedVideoConfig,
          },
        ],
        upsertEdges: newEdges,
        autoStale: true,
      };
      const undo: WorkflowGraphPatch = {
        deleteEdgeIds: newEdges.map((e) => e.id),
        deleteNodeIds: [extractNodeId, nextVideoNodeId],
      };

      pushHistory({ undo, redo });
      onSelectNodes([nextVideoNodeId]);
      void safePatchGraph(redo);

      const fitted = fitWorkflowCamera(
        [
          { kind: "proc_extract_frame", position: extractPos, status: "idle", lastError: null },
          { kind: "gen_video", position: nextVideoPos, status: "idle", lastError: null },
        ],
        viewport,
      );
      triggerAnimatedCamera(fitted);
      showToast(
        inheritedRefEdges.length > 0
          ? `已创建尾帧续拍链路，并继承 ${inheritedRefEdges.length} 个角色/场景锚点`
          : "已创建尾帧续拍链路",
      );
    },
    [onSelectNodes, pushHistory, safePatchGraph, showToast, triggerAnimatedCamera, usesFlow, viewport],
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
    setOptimisticPositions(nextPositions);
    pushHistory({
      undo: { upsertNodes: undoNodes },
      redo: { upsertNodes: redoNodes },
    });
    void safePatchGraph({ upsertNodes: redoNodes }).then((ok) => {
      if (!ok) setOptimisticPositions({});
    });
    const laidOutNodes = nodesRef.current.map((n) => ({
      ...n,
      position: nextPositions[n.id] ?? n.position,
    }));
    triggerAnimatedCamera(fitWorkflowCamera(laidOutNodes, viewport));
    showToast(developerMode ? "已按拓扑层级自动排布节点" : "已按流程顺序自动排布节点");
  }, [developerMode, pushHistory, safePatchGraph, showToast, triggerAnimatedCamera, viewport]);

  const handleFitView = useCallback(() => {
    triggerAnimatedCamera(
      fitWorkflowCamera([...nodesRef.current, ...(draft?.nodes ?? [])], viewport, undefined, effectiveOffsetsRef.current),
    );
  }, [triggerAnimatedCamera, viewport, draft]);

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
    const types = Array.from(e.dataTransfer.types);
    if (types.includes("application/x-studio-node-kind")) {
      e.preventDefault();
      e.dataTransfer.dropEffect = "copy";
      return;
    }
    if (onUploadAsset && types.includes("Files")) {
      e.preventDefault();
      e.dataTransfer.dropEffect = "copy";
      if (!fileDragOver) setFileDragOver(true);
    }
  };

  const handleCanvasDragLeave = (e: ReactDragEvent<HTMLDivElement>) => {
    if (e.currentTarget === e.target || !e.currentTarget.contains(e.relatedTarget as Node | null)) {
      setFileDragOver(false);
    }
  };

  const handleCanvasDrop = (e: ReactDragEvent<HTMLDivElement>) => {
    setFileDragOver(false);
    const kind = e.dataTransfer.getData("application/x-studio-node-kind") as WorkflowNodeKind;
    if (kind && WORKFLOW_NODE_SPECS[kind]) {
      e.preventDefault();
      const worldPos = clientToWorld(e.clientX, e.clientY);
      handleAddNode(kind, undefined, undefined, {
        x: Math.round(worldPos.x - NODE_WIDTH / 2),
        y: Math.round(worldPos.y - 40),
      });
      return;
    }

    const files = Array.from(e.dataTransfer.files ?? []);
    if (files.length > 0 && onUploadAsset) {
      e.preventDefault();
      const supported = files.filter(isSupportedUploadFile);
      if (supported.length < files.length) {
        showToast("仅支持拖入 PNG/JPEG/WebP 图片或 MP3/WAV 音频");
      }
      for (const file of supported) {
        void safeUploadAsset(file);
      }
    }
  };

  const isPortCompatible = useCallback(
    (targetNodeId: string, targetPortId: string): boolean => {
      if (!connectingSource) return false;
      if (nodesRef.current.some(n => n.id === targetNodeId && filmNodePaused(n.kind, providers?.filmFeatures))) return false;
      return canConnectPorts(
        nodesRef.current,
        edgesRef.current,
        connectingSource.sourceNodeId,
        connectingSource.sourcePort,
        targetNodeId,
        targetPortId,
      ).ok;
    },
    [connectingSource, providers?.filmFeatures],
  );

  const draftEdge: DraftEdgePreview | null = useMemo(() => {
    const start = wireStartRef.current;
    if (!connectingSource || !start || !wireCurrentWorld) return null;
    let to = wireCurrentWorld;
    let snapped = false;
    if (hoveredTargetPort) {
      const targetNode = nodes.find((n) => n.id === hoveredTargetPort.nodeId);
      if (targetNode && isPortCompatible(hoveredTargetPort.nodeId, hoveredTargetPort.portId)) {
        const anchor = getPortAnchor(
          targetNode,
          "in",
          hoveredTargetPort.portId,
          effectiveOffsets[targetNode.id],
        );
        if (anchor) {
          to = anchor;
          snapped = true;
        }
      }
    }
    return {
      sourceNodeId: connectingSource.sourceNodeId,
      sourcePort: connectingSource.sourcePort,
      portType: connectingSource.portType,
      from: start.fromWorld,
      to,
      snapped,
    };
  }, [connectingSource, wireCurrentWorld, hoveredTargetPort, nodes, effectiveOffsets, isPortCompatible]);

  const selectedSet = useMemo(() => new Set(selectedNodeIds), [selectedNodeIds]);
  const directorSet = useMemo(() => new Set(directorFocusNodeIds), [directorFocusNodeIds]);

  const handleRunNode = useCallback(
    (nodeId: string, mode: "single" | "downstream") => {
      safeRunNodes(mode, [nodeId]);
    },
    [safeRunNodes],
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
      data-connecting={connectingSource ? "true" : "false"}
    >
      {preview && previewNode && (
        <WorkflowTakeViewer key={previewNode.id} auth={auth} view={view} node={previewNode}
          initialId={preview.takeId} opener={preview.opener} onClose={() => setPreview(null)} onAdopt={onSelectTake} />
      )}
      {/* Left Collapsible Palette Drawer (Nodes / Assets / Templates) */}
      <WorkflowPaletteSidebar
        auth={auth}
        assets={view.assets}
        templates={templates}
        providers={providers}
        collapsed={paletteCollapsed}
        hasNodes={nodes.length > 0}
        onToggleCollapsed={() => setPaletteCollapsed((v) => !v)}
        onAddNode={(kind, cfg, lbl) => handleAddNode(kind, cfg, lbl)}
        onApplyTemplate={onApplyTemplate ? safeApplyTemplate : undefined}
        onSaveTemplate={onSaveTemplate ? safeSaveTemplate : undefined}
        onDeleteTemplate={onDeleteTemplate ? safeDeleteTemplate : undefined}
        onUploadAsset={onUploadAsset ? safeUploadAsset : undefined}
      />

      {/* Interactive Infinite Viewport */}
      <div
        ref={viewportRef}
        className={`relative flex-1 min-w-0 h-full overflow-hidden touch-none [background-image:radial-gradient(circle,color-mix(in_oklch,var(--fg)_15%,transparent)_1px,transparent_1.1px)] ${grabbing ? "cursor-grabbing" : handMode || spacePanning ? "cursor-grab" : ""}`}
        style={{
          backgroundSize: `${gridSize}px ${gridSize}px`,
          backgroundPosition: `${camera.x}px ${camera.y}px`,
        }}
        onPointerDownCapture={pauseDraftFollow}
        onWheelCapture={pauseDraftFollow}
        onPointerDown={handleViewportPointerDown}
        onDragOver={handleCanvasDragOver}
        onDragLeave={handleCanvasDragLeave}
        onDrop={handleCanvasDrop}
      >
        <div
          className={`absolute top-0 left-0 origin-top-left will-change-transform ${animateCamera ? "transition-transform duration-300 ease-standard motion-reduce:transition-none" : ""}`}
          style={{
            transform: `translate3d(${camera.x}px, ${camera.y}px, 0) scale(${camera.k})`,
          }}
        >
          {draft && <WorkflowDraft preview={draft} />}
          {/* SVG Bézier Connections */}
          <WorkflowEdges
            nodes={nodes}
            edges={edges}
            dragOffsets={effectiveOffsets}
            selectedEdgeId={selectedEdgeId}
            draftEdge={draftEdge}
            onSelectEdge={setSelectedEdgeId}
            onDeleteEdge={handleDeleteEdge}
          />

          {/* Memoized Workflow Node Cards Layer */}
          <WorkflowNodeLayer
            auth={auth}
            nodes={nodes}
            edges={edges}
            takes={view.takes}
            moreTakesPossible={view.moreTakesPossible}
            assets={view.assets}
            providers={providers}
            projectSettings={view.project.settings}
            dragOffsets={effectiveOffsets}
            selectedSet={selectedSet}
            directorSet={directorSet}
            connectingFrom={connectingSource}
            hoveredTargetPort={hoveredTargetPort}
            isPortCompatible={isPortCompatible}
            onPointerDownNode={handlePointerDownNode}
            onStartConnect={handleStartConnect}
            onHoverTargetPort={setHoveredTargetPort}
            onCompleteConnect={completeConnect}
            onUpdateNode={handleUpdateNode}
            onRunNode={handleRunNode}
            onOpenPreview={openPreview}
            onDuplicateNode={handleDuplicateNode}
            onDeleteNode={handleDeleteNode}
            onAskDirector={onAskDirector ? handleAskDirectorNode : undefined}
            onOpenTimeline={onOpenTimeline}
            onOpenCompare={onOpenCompare}
            onContinueFromLastFrame={handleContinueFromLastFrame}
          />
        </div>

        {/* Desktop File Drag-and-Drop Overlay */}
        {fileDragOver && (
          <div className="pointer-events-none absolute inset-3 z-20 flex flex-col items-center justify-center gap-2 rounded-2xl border-2 border-dashed border-accent bg-accent-soft/25 backdrop-blur-[2px] text-accent">
            <Upload size={26} />
            <span className="text-body font-semibold">松手上传图片或音频素材到画布</span>
            <span className="text-caption text-muted">支持 PNG / JPEG / WebP / MP3 / WAV</span>
          </div>
        )}

        {draft && (
          <div role="status" className="pointer-events-none absolute left-1/2 top-3 z-20 flex max-w-[92%] -translate-x-1/2 items-center gap-2 whitespace-nowrap rounded-full border border-border bg-elevated px-3 py-1.5 text-meta text-fg shadow-soft">
            <Sparkles size={14} className="text-accent" />
            {draft.nodes.length ? `编排预览 · ${draft.nodes.length} 个节点` : "导演正在搭建画布…"}
            {draft.edges.length > 0 && ` · ${draft.edges.length} 条连线`}
          </div>
        )}
        {/* Empty Canvas Onboarding Guide Card */}
        {nodes.length === 0 && !draft && (
          <WorkflowEmptyOnboarding
            templates={templates}
            onApplyTemplate={onApplyTemplate ? (id) => void safeApplyTemplate(id, true) : undefined}
            onAskDirector={onAskDirector}
            onAddPromptNode={() => handleAddNode("source_prompt")}
          />
        )}

        {/* Blank-drop Smart Downstream Node Menu */}
        {portDropMenu && (
          <WorkflowPortDropMenu
            filmFeatures={providers?.filmFeatures}
            sourcePortType={portDropMenu.sourcePortType}
            screenPosition={portDropMenu.screenPosition}
            viewport={viewport}
            onPick={handlePortDropPick}
            onClose={() => setPortDropMenu(null)}
          />
        )}

        {/* Validation / Status Toast */}
        {toast && (
          <output
            className="absolute top-3.5 left-1/2 -translate-x-1/2 z-[35] inline-flex items-center gap-2 px-3.5 py-1.5 rounded-full border border-border-strong bg-elevated text-fg text-meta font-medium shadow-pop"
            aria-live="polite"
          >
            <span>{toast.msg}</span>
            {toast.canUndo && history.past.length > 0 && (
              <button
                type="button"
                onClick={() => {
                  handleUndo();
                  setToast(null);
                }}
                className="rounded-full bg-accent-soft px-2 py-0.5 text-caption font-semibold text-accent hover:bg-accent hover:text-accent-fg cursor-pointer"
              >
                撤销
              </button>
            )}
          </output>
        )}

        {/* MiniMap & Bottom-center Floating Controls */}
        <WorkflowMiniMap
          nodes={nodes}
          edges={edges}
          dragOffsets={effectiveOffsets}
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

function WorkflowEmptyOnboarding({
  templates,
  onApplyTemplate,
  onAskDirector,
  onAddPromptNode,
}: {
  templates: readonly WorkflowTemplate[];
  onApplyTemplate?: (templateId: string) => void;
  onAskDirector?: (opts: { prompt: string }) => void;
  onAddPromptNode: () => void;
}) {
  return (
    <div
      className="absolute inset-0 z-10 grid place-items-center p-6 pointer-events-none"
      onPointerDown={(e) => e.stopPropagation()}
    >
      <div className="pointer-events-auto flex flex-col items-center gap-2.5 w-[min(540px,100%)] p-6 rounded-2xl border border-border-strong bg-surface/94 backdrop-blur-md shadow-float text-center">
        <div className="inline-flex h-10 w-10 items-center justify-center rounded-xl bg-accent-soft text-accent">
          <Sparkles size={20} />
        </div>
        <h3 className="text-title font-semibold text-fg">开始搭建你的 AI 创作工作流</h3>
        <p className="text-body text-muted max-w-[420px]">
          一键套用热门工作流模板、从左侧拖入积木连线，或直接让导演为你规划全流程分镜与配乐。
        </p>

        {templates.length > 0 && onApplyTemplate && (
          <div className="grid w-full grid-cols-1 sm:grid-cols-2 gap-2 pt-1 text-left">
            {templates.slice(0, 4).map((tpl) => (
              <button
                key={tpl.id}
                type="button"
                onClick={() => onApplyTemplate(tpl.id)}
                className="group rounded-xl border border-border bg-bg/70 p-2.5 text-left transition-all hover:border-accent hover:bg-accent-soft/30"
              >
                <div className="flex items-center justify-between gap-1">
                  <span className="inline-flex items-center gap-1.5 text-body font-semibold text-fg group-hover:text-accent">
                    <LayoutTemplate size={13} />
                    {tpl.name}
                  </span>
                  <span className="text-micro text-faint">{tpl.graph.nodes.length} 节点</span>
                </div>
                <p className="mt-1 line-clamp-2 text-caption text-muted">{tpl.description}</p>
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
              className="inline-flex items-center gap-1.5 rounded-full bg-accent px-4 py-2 text-body font-semibold text-accent-fg shadow-soft transition-opacity hover:opacity-95"
            >
              <Sparkles size={14} />
              让导演生成工作流
            </button>
          )}
          <button
            type="button"
            onClick={onAddPromptNode}
            className="inline-flex items-center gap-1.5 rounded-full border border-border-strong bg-surface px-3.5 py-2 text-body font-medium text-fg hover:bg-hover"
          >
            <Plus size={14} />
            新建空白提示词节点
          </button>
        </div>
      </div>
    </div>
  );
}
