import type { AssistantClusterSnapshot, ClusterNode } from "@openclaude/protocol/browser";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type Dispatch,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
  type SetStateAction,
} from "react";
import {
  buildEdgeCurves,
  buildObstacleRects,
  getNodeRect,
  type DraftLinkPreview,
} from "./ClusterEdgeCanvas";
import {
  computeEdgeLabelLayouts,
  computeFitTransform,
  distanceToEdgeCurve,
  pointInRect,
  rectsOverlap,
  screenToWorld,
  type CubicCurve,
  type NodeRect,
  type Point,
  type ViewportTransform,
} from "./clusterGeometry";

const MIN_SCALE = 0.35;
const MAX_SCALE = 1.8; // limit-registered: web.cluster-canvas-max-scale
const PENDING_COMMIT_TTL_MS = 8_000;

interface PendingCommitPosition {
  readonly x: number;
  readonly y: number;
  readonly expiresAt: number;
}

function clampScale(scale: number): number {
  return Math.max(MIN_SCALE, Math.min(MAX_SCALE, scale));
}

function findTargetNodeAtWorld(
  nodes: readonly ClusterNode[],
  positions: Readonly<Record<string, Point>>,
  fromNodeId: string,
  worldPt: Point,
): string | null {
  for (const n of nodes) {
    if (n.id === fromNodeId) continue;
    const r = getNodeRect(n, positions);
    if (pointInRect(worldPt, r, 10)) return n.id;
  }
  return null;
}

export function findHitEdgeAtWorld(
  snapshot: AssistantClusterSnapshot | null,
  positions: Readonly<Record<string, Point>>,
  worldPt: Point,
  scale: number,
  hubReplyBubble?: string | null,
  cachedCurves?: ReadonlyMap<string, CubicCurve>,
): string | null {
  if (!snapshot || snapshot.edges.length === 0) return null;
  const curves = cachedCurves ?? buildEdgeCurves(snapshot.nodes, snapshot.edges, positions);
  if (scale >= 0.45) {
    const { obstacleRects } = buildObstacleRects(snapshot.nodes, positions, hubReplyBubble);
    const layouts = computeEdgeLabelLayouts(snapshot.edges, curves, obstacleRects);
    const pad = 4 / scale;
    for (let i = layouts.length - 1; i >= 0; i -= 1) {
      const layout = layouts[i];
      if (layout && pointInRect(worldPt, layout.rect, pad)) return layout.edgeId;
    }
  }
  let bestId: string | null = null;
  let bestDist = 14 / scale;
  for (const [edgeId, curve] of curves.entries()) {
    const dist = distanceToEdgeCurve(curve, worldPt);
    if (dist <= bestDist) {
      bestDist = dist;
      bestId = edgeId;
    }
  }
  return bestId;
}

function clientToWorld(
  container: HTMLDivElement,
  clientX: number,
  clientY: number,
  transform: ViewportTransform,
): Point {
  const rect = container.getBoundingClientRect();
  return screenToWorld({ x: clientX - rect.left, y: clientY - rect.top }, transform);
}

function areAllNodesOutsideViewport(
  nodes: readonly ClusterNode[],
  positions: Readonly<Record<string, Point>>,
  transform: ViewportTransform,
  size: { width: number; height: number },
): boolean {
  if (nodes.length === 0) return false;
  const topLeft = screenToWorld({ x: 0, y: 0 }, transform);
  const bottomRight = screenToWorld({ x: size.width, y: size.height }, transform);
  const viewRect: NodeRect = {
    x: topLeft.x,
    y: topLeft.y,
    width: Math.max(1, bottomRight.x - topLeft.x),
    height: Math.max(1, bottomRight.y - topLeft.y),
  };
  return !nodes.some((n) => rectsOverlap(getNodeRect(n, positions), viewRect, -12));
}

function useContainerSize(
  containerRef: RefObject<HTMLDivElement | null>,
  enabled: boolean,
  onDrasticResize: (nextSize: { width: number; height: number }) => void,
) {
  const [size, setSize] = useState({ width: 1200, height: 760 });
  const prevSizeRef = useRef<{ width: number; height: number } | null>(null);
  const onDrasticResizeRef = useRef(onDrasticResize);
  onDrasticResizeRef.current = onDrasticResize;

  useEffect(() => {
    if (!enabled) return;
    const el = containerRef.current;
    if (!el) return;
    const sync = () => {
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      const next = { width: rect.width, height: rect.height };
      const prev = prevSizeRef.current;
      prevSizeRef.current = next;
      setSize(next);
      if (!prev) return;
      const crossedBreakpoint = (prev.width < 768) !== (next.width < 768);
      const drasticDelta =
        Math.abs(next.width - prev.width) >= 160 || Math.abs(next.height - prev.height) >= 160;
      if (crossedBreakpoint || drasticDelta) onDrasticResizeRef.current(next);
    };
    sync();
    if (typeof ResizeObserver !== "undefined") {
      const ro = new ResizeObserver(sync);
      ro.observe(el);
      return () => ro.disconnect();
    }
    window.addEventListener("resize", sync);
    return () => window.removeEventListener("resize", sync);
  }, [containerRef, enabled]);

  return size;
}

function useNativeCanvasWheel(params: {
  containerRef: RefObject<HTMLDivElement | null>;
  enabled: boolean;
  zoomAtPoint: (cx: number, cy: number, factor: number) => void;
  setTransform: Dispatch<SetStateAction<ViewportTransform>>;
}) {
  const { containerRef, enabled, zoomAtPoint, setTransform } = params;

  useEffect(() => {
    if (!enabled) return;
    const el = containerRef.current;
    if (!el) return;

    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const rect = el.getBoundingClientRect();
      const cx = e.clientX - rect.left;
      const cy = e.clientY - rect.top;

      if (e.ctrlKey || e.metaKey) {
        zoomAtPoint(cx, cy, Math.exp(-e.deltaY * 0.008));
        return;
      }

      const isMouseWheel = e.deltaMode === 1 || (Math.abs(e.deltaY) >= 50 && e.deltaX === 0);
      if (isMouseWheel) {
        const rawDelta = e.deltaMode === 1 ? e.deltaY * 24 : e.deltaY;
        const clamped = Math.max(-200, Math.min(200, rawDelta));
        zoomAtPoint(cx, cy, Math.exp(-clamped * 0.0022));
        return;
      }

      setTransform((prev) => ({
        x: prev.x - e.deltaX,
        y: prev.y - e.deltaY,
        scale: prev.scale,
      }));
    };

    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [containerRef, enabled, setTransform, zoomAtPoint]);
}

function useActiveCleanups() {
  const cleanupsRef = useRef<Set<() => void>>(new Set());
  useEffect(() => {
    const cleanups = cleanupsRef.current;
    return () => {
      for (const fn of cleanups) fn();
      cleanups.clear();
    };
  }, []);
  return cleanupsRef;
}

function bindWindowPointerSession(
  cleanupsRef: RefObject<Set<() => void>>,
  handlers: {
    onMove: (ev: PointerEvent) => void;
    onUp: (ev: PointerEvent) => void;
    onCancel: () => void;
  },
): () => void {
  const cleanup = () => {
    window.removeEventListener("pointermove", handlers.onMove);
    window.removeEventListener("pointerup", wrappedUp);
    window.removeEventListener("pointercancel", wrappedCancel);
    cleanupsRef.current.delete(cleanup);
  };
  const wrappedUp = (ev: PointerEvent) => {
    cleanup();
    handlers.onUp(ev);
  };
  const wrappedCancel = () => {
    cleanup();
    handlers.onCancel();
  };
  cleanupsRef.current.add(cleanup);
  window.addEventListener("pointermove", handlers.onMove);
  window.addEventListener("pointerup", wrappedUp);
  window.addEventListener("pointercancel", wrappedCancel);
  return wrappedCancel;
}

function useNodeDrag(params: {
  snapshotRef: RefObject<AssistantClusterSnapshot | null>;
  transformRef: RefObject<ViewportTransform>;
  localPositionsRef: RefObject<Record<string, Point>>;
  pendingCommitPositionsRef: RefObject<Map<string, PendingCommitPosition>>;
  spacePanningRef: RefObject<boolean>;
  setLocalPositions: Dispatch<SetStateAction<Record<string, Point>>>;
  onSelectNode: (nodeId: string | null) => void;
  onCommitNodePosition: (nodeId: string, pos: Point) => void;
}) {
  const {
    snapshotRef,
    transformRef,
    localPositionsRef,
    pendingCommitPositionsRef,
    spacePanningRef,
    setLocalPositions,
    onSelectNode,
    onCommitNodePosition,
  } = params;
  const [draggingNodeId, setDraggingNodeId] = useState<string | null>(null);
  const draggingNodeIdRef = useRef<string | null>(null);
  draggingNodeIdRef.current = draggingNodeId;
  const cleanupsRef = useActiveCleanups();

  const handleNodePointerDown = useCallback(
    (nodeId: string, e: ReactPointerEvent<HTMLElement>) => {
      if (e.button !== 0 || spacePanningRef.current) return;
      e.stopPropagation();
      const node = snapshotRef.current?.nodes.find((n) => n.id === nodeId);
      if (!node) return;
      const startX = e.clientX;
      const startY = e.clientY;
      const hadLocal = Boolean(localPositionsRef.current[nodeId]);
      const startPos = localPositionsRef.current[nodeId] ?? { x: node.x, y: node.y };
      let moved = false;
      let latestPos = startPos;

      bindWindowPointerSession(cleanupsRef, {
        onMove: (ev) => {
          const dx = ev.clientX - startX;
          const dy = ev.clientY - startY;
          if (!moved && Math.hypot(dx, dy) > 4) {
            moved = true;
            setDraggingNodeId(nodeId);
          }
          if (!moved) return;
          const s = transformRef.current.scale;
          latestPos = { x: startPos.x + dx / s, y: startPos.y + dy / s };
          setLocalPositions((prev) => ({ ...prev, [nodeId]: latestPos }));
        },
        onUp: () => {
          setDraggingNodeId(null);
          if (!moved) {
            onSelectNode(nodeId);
            return;
          }
          const rounded = { x: Math.round(latestPos.x), y: Math.round(latestPos.y) };
          pendingCommitPositionsRef.current.set(nodeId, {
            ...rounded,
            expiresAt: Date.now() + PENDING_COMMIT_TTL_MS,
          });
          onCommitNodePosition(nodeId, rounded);
        },
        onCancel: () => {
          setDraggingNodeId(null);
          if (!moved) return;
          setLocalPositions((prev) => {
            const next = { ...prev };
            if (hadLocal) next[nodeId] = startPos;
            else delete next[nodeId];
            return next;
          });
        },
      });
    },
    [
      cleanupsRef,
      localPositionsRef,
      onCommitNodePosition,
      onSelectNode,
      pendingCommitPositionsRef,
      setLocalPositions,
      snapshotRef,
      spacePanningRef,
      transformRef,
    ],
  );

  return { draggingNodeId, draggingNodeIdRef, handleNodePointerDown };
}

function useLinkDrag(params: {
  containerRef: RefObject<HTMLDivElement | null>;
  snapshotRef: RefObject<AssistantClusterSnapshot | null>;
  transformRef: RefObject<ViewportTransform>;
  localPositionsRef: RefObject<Record<string, Point>>;
  onCreateEdge: (fromNodeId: string, toNodeId: string) => void;
}) {
  const { containerRef, snapshotRef, transformRef, localPositionsRef, onCreateEdge } = params;
  const [draftLink, setDraftLink] = useState<DraftLinkPreview | null>(null);
  const cleanupsRef = useActiveCleanups();
  const cancelLinkCleanupRef = useRef<(() => void) | null>(null);

  const handleLinkHandlePointerDown = useCallback(
    (fromNodeId: string, e: ReactPointerEvent<HTMLButtonElement>) => {
      if (e.button !== 0 || !containerRef.current) return;
      e.stopPropagation();
      const container = containerRef.current;

      const updateLink = (clientX: number, clientY: number) => {
        const worldPt = clientToWorld(container, clientX, clientY, transformRef.current);
        const nodes = snapshotRef.current?.nodes ?? [];
        const target = findTargetNodeAtWorld(nodes, localPositionsRef.current, fromNodeId, worldPt);
        setDraftLink({ fromNodeId, pointerWorld: worldPt, hoverTargetNodeId: target });
        return target;
      };

      let latestTarget = updateLink(e.clientX, e.clientY);
      const onMove = (ev: PointerEvent) => {
        latestTarget = updateLink(ev.clientX, ev.clientY);
      };
      const cleanup = () => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        window.removeEventListener("pointercancel", onCancel);
        cleanupsRef.current.delete(cleanup);
        if (cancelLinkCleanupRef.current === onCancel) cancelLinkCleanupRef.current = null;
      };
      const onUp = () => {
        cleanup();
        setDraftLink(null);
        if (latestTarget && latestTarget !== fromNodeId) onCreateEdge(fromNodeId, latestTarget);
      };
      const onCancel = () => {
        cleanup();
        setDraftLink(null);
      };

      cancelLinkCleanupRef.current = onCancel;
      cleanupsRef.current.add(cleanup);
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
      window.addEventListener("pointercancel", onCancel);
    },
    [cleanupsRef, containerRef, localPositionsRef, onCreateEdge, snapshotRef, transformRef],
  );

  const cancelDraftLink = useCallback(() => {
    if (cancelLinkCleanupRef.current) cancelLinkCleanupRef.current();
    else setDraftLink(null);
  }, []);

  return { draftLink, cancelDraftLink, handleLinkHandlePointerDown };
}

function useCachedEdgeCurves(localPositionsRef: RefObject<Record<string, Point>>) {
  const curveCacheRef = useRef<{
    nodes: readonly ClusterNode[] | null;
    edges: AssistantClusterSnapshot["edges"] | null;
    positions: Record<string, Point> | null;
    curves: Map<string, CubicCurve>;
  }>({ nodes: null, edges: null, positions: null, curves: new Map() });

  return useCallback(
    (snapshot: AssistantClusterSnapshot | null) => {
      if (!snapshot) return undefined;
      const positions = localPositionsRef.current;
      const cache = curveCacheRef.current;
      if (
        cache.nodes === snapshot.nodes &&
        cache.edges === snapshot.edges &&
        cache.positions === positions
      ) {
        return cache.curves;
      }
      const curves = buildEdgeCurves(snapshot.nodes, snapshot.edges, positions);
      curveCacheRef.current = { nodes: snapshot.nodes, edges: snapshot.edges, positions, curves };
      return curves;
    },
    [localPositionsRef],
  );
}

function useCanvasPanAndHover(params: {
  containerRef: RefObject<HTMLDivElement | null>;
  snapshotRef: RefObject<AssistantClusterSnapshot | null>;
  transformRef: RefObject<ViewportTransform>;
  localPositionsRef: RefObject<Record<string, Point>>;
  hubReplyBubbleRef: RefObject<string | null>;
  setTransform: Dispatch<SetStateAction<ViewportTransform>>;
  draggingNodeId: string | null;
  draftLink: DraftLinkPreview | null;
  onSelectEdge: (edgeId: string | null) => void;
}) {
  const {
    containerRef,
    snapshotRef,
    transformRef,
    localPositionsRef,
    hubReplyBubbleRef,
    setTransform,
    draggingNodeId,
    draftLink,
    onSelectEdge,
  } = params;
  const [isPanning, setIsPanning] = useState(false);
  const [hoveredEdgeId, setHoveredEdgeId] = useState<string | null>(null);
  const cleanupsRef = useActiveCleanups();
  const getCachedCurves = useCachedEdgeCurves(localPositionsRef);

  const hitTestAtClient = useCallback(
    (clientX: number, clientY: number) => {
      if (!containerRef.current) return null;
      const worldPt = clientToWorld(containerRef.current, clientX, clientY, transformRef.current);
      const snap = snapshotRef.current;
      return findHitEdgeAtWorld(
        snap,
        localPositionsRef.current,
        worldPt,
        transformRef.current.scale,
        hubReplyBubbleRef.current,
        getCachedCurves(snap),
      );
    },
    [containerRef, getCachedCurves, hubReplyBubbleRef, localPositionsRef, snapshotRef, transformRef],
  );

  const handleCanvasPointerDown = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>) => {
      if (e.button !== 0 && e.button !== 1) return;
      if (e.button === 1) e.preventDefault();
      const startX = e.clientX;
      const startY = e.clientY;
      const startT = transformRef.current;
      const allowEdgeSelect = e.button === 0;
      let moved = false;
      setIsPanning(true);

      bindWindowPointerSession(cleanupsRef, {
        onMove: (ev) => {
          const dx = ev.clientX - startX;
          const dy = ev.clientY - startY;
          if (!moved && Math.hypot(dx, dy) > 4) moved = true;
          if (moved) setTransform({ x: startT.x + dx, y: startT.y + dy, scale: startT.scale });
        },
        onUp: (ev) => {
          setIsPanning(false);
          if (allowEdgeSelect && !moved) onSelectEdge(hitTestAtClient(ev.clientX, ev.clientY));
        },
        onCancel: () => setIsPanning(false),
      });
    },
    [cleanupsRef, hitTestAtClient, onSelectEdge, setTransform, transformRef],
  );

  const handleCanvasPointerMove = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>) => {
      if (isPanning || draggingNodeId || draftLink) return;
      const target = e.target as HTMLElement | null;
      if (target?.closest("[data-cluster-node-id]")) {
        if (hoveredEdgeId !== null) setHoveredEdgeId(null);
        return;
      }
      const hit = hitTestAtClient(e.clientX, e.clientY);
      if (hit !== hoveredEdgeId) setHoveredEdgeId(hit);
    },
    [draftLink, draggingNodeId, hitTestAtClient, hoveredEdgeId, isPanning],
  );

  return { isPanning, hoveredEdgeId, handleCanvasPointerDown, handleCanvasPointerMove };
}

function usePositionReconciler(params: {
  draggingNodeIdRef: RefObject<string | null>;
  pendingCommitPositionsRef: RefObject<Map<string, PendingCommitPosition>>;
  setLocalPositions: Dispatch<SetStateAction<Record<string, Point>>>;
}) {
  const { draggingNodeIdRef, pendingCommitPositionsRef, setLocalPositions } = params;

  const reconcilePositions = useCallback(
    (nextNodes: readonly ClusterNode[]) => {
      const now = Date.now();
      const pendingMap = pendingCommitPositionsRef.current;
      setLocalPositions((prev) => {
        const kept: Record<string, Point> = {};
        for (const node of nextNodes) {
          if (draggingNodeIdRef.current === node.id && prev[node.id]) {
            kept[node.id] = prev[node.id];
            continue;
          }
          const pending = pendingMap.get(node.id);
          if (!pending) continue;
          const aligned =
            Math.abs(node.x - pending.x) <= 2 && Math.abs(node.y - pending.y) <= 2;
          if (aligned || now > pending.expiresAt) {
            pendingMap.delete(node.id);
          } else if (prev[node.id]) {
            kept[node.id] = prev[node.id];
          }
        }
        return kept;
      });
    },
    [draggingNodeIdRef, pendingCommitPositionsRef, setLocalPositions],
  );

  const resolvePendingPosition = useCallback(
    (nodeId: string, ok: boolean) => {
      if (ok) return;
      pendingCommitPositionsRef.current.delete(nodeId);
      setLocalPositions((prev) => {
        if (!(nodeId in prev)) return prev;
        const next = { ...prev };
        delete next[nodeId];
        return next;
      });
    },
    [pendingCommitPositionsRef, setLocalPositions],
  );

  const clearAllPendingPositions = useCallback(() => {
    pendingCommitPositionsRef.current.clear();
    setLocalPositions({});
  }, [pendingCommitPositionsRef, setLocalPositions]);

  return { reconcilePositions, resolvePendingPosition, clearAllPendingPositions };
}

export interface UseClusterCanvasParams {
  readonly containerRef: RefObject<HTMLDivElement | null>;
  readonly snapshotRef: RefObject<AssistantClusterSnapshot | null>;
  readonly hubReplyBubble: string | null;
  readonly spacePanning: boolean;
  readonly enabled: boolean;
  readonly onSelectNode: (nodeId: string | null) => void;
  readonly onSelectEdge: (edgeId: string | null) => void;
  readonly onCommitNodePosition: (nodeId: string, pos: Point) => void;
  readonly onCreateEdge: (fromNodeId: string, toNodeId: string) => void;
}

function useCanvasFitAndZoom(params: {
  containerRef: RefObject<HTMLDivElement | null>;
  snapshotRef: RefObject<AssistantClusterSnapshot | null>;
  transformRef: RefObject<ViewportTransform>;
  localPositionsRef: RefObject<Record<string, Point>>;
  enabled: boolean;
  setTransform: Dispatch<SetStateAction<ViewportTransform>>;
}) {
  const { containerRef, snapshotRef, transformRef, localPositionsRef, enabled, setTransform } = params;

  const fitNodesInView = useCallback(
    (
      nodesToFit: readonly ClusterNode[],
      positions?: Readonly<Record<string, Point>>,
      sizeOverride?: { width: number; height: number },
    ) => {
      const rect = containerRef.current?.getBoundingClientRect();
      const size =
        sizeOverride ??
        (rect && rect.width > 0 && rect.height > 0 ? { width: rect.width, height: rect.height } : null) ??
        { width: 1200, height: 760 };
      const narrow = size.width < 640;
      const posMap = positions ?? {};
      const rects = nodesToFit.map((n) => getNodeRect(n, posMap));
      setTransform(
        computeFitTransform(rects, size, {
          padding: narrow ? 48 : 112,
          minScale: narrow ? 0.35 : 0.45,
          maxScale: 1.05,
        }),
      );
    },
    [containerRef, setTransform],
  );

  const handleDrasticResize = useCallback(
    (nextSize: { width: number; height: number }) => {
      const nodes = snapshotRef.current?.nodes;
      if (!nodes || nodes.length === 0) return;
      if (
        nextSize.width < 768 ||
        areAllNodesOutsideViewport(nodes, localPositionsRef.current, transformRef.current, nextSize)
      ) {
        fitNodesInView(nodes, localPositionsRef.current, nextSize);
      }
    },
    [fitNodesInView, localPositionsRef, snapshotRef, transformRef],
  );

  const viewportSize = useContainerSize(containerRef, enabled, handleDrasticResize);

  const zoomAtPoint = useCallback(
    (cx: number, cy: number, factor: number) => {
      setTransform((prev) => {
        const nextScale = clampScale(prev.scale * factor);
        const worldX = (cx - prev.x) / prev.scale;
        const worldY = (cy - prev.y) / prev.scale;
        return { x: cx - worldX * nextScale, y: cy - worldY * nextScale, scale: nextScale };
      });
    },
    [setTransform],
  );

  useNativeCanvasWheel({ containerRef, enabled, zoomAtPoint, setTransform });

  const zoomByCenter = useCallback(
    (factor: number) => zoomAtPoint(viewportSize.width / 2, viewportSize.height / 2, factor),
    [viewportSize.height, viewportSize.width, zoomAtPoint],
  );

  return { viewportSize, fitNodesInView, zoomByCenter };
}

export function useClusterCanvas(params: UseClusterCanvasParams) {
  const { containerRef, snapshotRef, hubReplyBubble, spacePanning, enabled } = params;
  const [transform, setTransform] = useState<ViewportTransform>({ x: 80, y: 80, scale: 1 });
  const [localPositions, setLocalPositions] = useState<Record<string, Point>>({});
  const transformRef = useRef(transform);
  transformRef.current = transform;
  const localPositionsRef = useRef(localPositions);
  localPositionsRef.current = localPositions;
  const hubReplyBubbleRef = useRef<string | null>(hubReplyBubble);
  hubReplyBubbleRef.current = hubReplyBubble;
  const spacePanningRef = useRef(spacePanning);
  spacePanningRef.current = spacePanning;
  const pendingCommitPositionsRef = useRef<Map<string, PendingCommitPosition>>(new Map());

  const { viewportSize, fitNodesInView, zoomByCenter } = useCanvasFitAndZoom({
    containerRef,
    snapshotRef,
    transformRef,
    localPositionsRef,
    enabled,
    setTransform,
  });
  const nodeDrag = useNodeDrag({
    snapshotRef,
    transformRef,
    localPositionsRef,
    pendingCommitPositionsRef,
    spacePanningRef,
    setLocalPositions,
    onSelectNode: params.onSelectNode,
    onCommitNodePosition: params.onCommitNodePosition,
  });
  const linkDrag = useLinkDrag({
    containerRef,
    snapshotRef,
    transformRef,
    localPositionsRef,
    onCreateEdge: params.onCreateEdge,
  });
  const pan = useCanvasPanAndHover({
    containerRef,
    snapshotRef,
    transformRef,
    localPositionsRef,
    hubReplyBubbleRef,
    setTransform,
    draggingNodeId: nodeDrag.draggingNodeId,
    draftLink: linkDrag.draftLink,
    onSelectEdge: params.onSelectEdge,
  });
  const positionsSync = usePositionReconciler({
    draggingNodeIdRef: nodeDrag.draggingNodeIdRef,
    pendingCommitPositionsRef,
    setLocalPositions,
  });

  return {
    viewportSize,
    transform,
    localPositions,
    ...nodeDrag,
    ...linkDrag,
    ...pan,
    ...positionsSync,
    fitNodesInView,
    zoomByCenter,
  };
}
