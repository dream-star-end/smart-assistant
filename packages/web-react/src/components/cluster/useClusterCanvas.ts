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
  type WheelEvent as ReactWheelEvent,
} from "react";
import { buildEdgeCurves, getNodeRect, type DraftLinkPreview } from "./ClusterEdgeCanvas";
import {
  computeFitTransform,
  distanceToEdgeCurve,
  screenToWorld,
  type Point,
  type ViewportTransform,
} from "./clusterGeometry";

const MIN_SCALE = 0.35;
const MAX_SCALE = 1.8; // limit-registered: web.cluster-canvas-max-scale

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
    const hitX = worldPt.x >= r.x - 10 && worldPt.x <= r.x + r.width + 10;
    const hitY = worldPt.y >= r.y - 10 && worldPt.y <= r.y + r.height + 10;
    if (hitX && hitY) return n.id;
  }
  return null;
}

function findHitEdgeAtWorld(
  snapshot: AssistantClusterSnapshot | null,
  positions: Readonly<Record<string, Point>>,
  worldPt: Point,
  scale: number,
): string | null {
  if (!snapshot || snapshot.edges.length === 0) return null;
  const curves = buildEdgeCurves(snapshot.nodes, snapshot.edges, positions);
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

function useContainerSize(containerRef: RefObject<HTMLDivElement | null>) {
  const [size, setSize] = useState({ width: 1200, height: 760 });

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const sync = () => {
      const rect = el.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) setSize({ width: rect.width, height: rect.height });
    };
    sync();
    if (typeof ResizeObserver !== "undefined") {
      const ro = new ResizeObserver(sync);
      ro.observe(el);
      return () => ro.disconnect();
    }
    window.addEventListener("resize", sync);
    return () => window.removeEventListener("resize", sync);
  }, [containerRef]);

  return size;
}

function useNodeAndLinkDrag(params: {
  containerRef: RefObject<HTMLDivElement | null>;
  snapshotRef: RefObject<AssistantClusterSnapshot | null>;
  transformRef: RefObject<ViewportTransform>;
  localPositionsRef: RefObject<Record<string, Point>>;
  setLocalPositions: Dispatch<SetStateAction<Record<string, Point>>>;
  onSelectNode: (nodeId: string | null) => void;
  onCommitNodePosition: (nodeId: string, pos: Point) => void;
  onCreateEdge: (fromNodeId: string, toNodeId: string) => void;
}) {
  const {
    containerRef,
    snapshotRef,
    transformRef,
    localPositionsRef,
    setLocalPositions,
    onSelectNode,
    onCommitNodePosition,
    onCreateEdge,
  } = params;
  const [draggingNodeId, setDraggingNodeId] = useState<string | null>(null);
  const [draftLink, setDraftLink] = useState<DraftLinkPreview | null>(null);

  const handleNodePointerDown = useCallback(
    (nodeId: string, e: ReactPointerEvent<HTMLDivElement>) => {
      if (e.button !== 0) return;
      e.stopPropagation();
      const node = snapshotRef.current?.nodes.find((n) => n.id === nodeId);
      if (!node) return;

      const startX = e.clientX;
      const startY = e.clientY;
      const startPos = localPositionsRef.current[nodeId] ?? { x: node.x, y: node.y };
      let moved = false;
      let latestPos = startPos;
      setDraggingNodeId(nodeId);

      const onMove = (ev: PointerEvent) => {
        const dx = ev.clientX - startX;
        const dy = ev.clientY - startY;
        if (!moved && Math.hypot(dx, dy) > 4) moved = true;
        if (!moved) return;
        const s = transformRef.current.scale;
        latestPos = { x: startPos.x + dx / s, y: startPos.y + dy / s };
        setLocalPositions((prev) => ({ ...prev, [nodeId]: latestPos }));
      };

      const onUp = () => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        setDraggingNodeId(null);
        if (!moved) onSelectNode(nodeId);
        else onCommitNodePosition(nodeId, latestPos);
      };

      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
    },
    [localPositionsRef, onCommitNodePosition, onSelectNode, setLocalPositions, snapshotRef, transformRef],
  );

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
      const onUp = () => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        setDraftLink(null);
        if (latestTarget && latestTarget !== fromNodeId) onCreateEdge(fromNodeId, latestTarget);
      };

      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
    },
    [containerRef, localPositionsRef, onCreateEdge, snapshotRef, transformRef],
  );

  return { draggingNodeId, draftLink, handleNodePointerDown, handleLinkHandlePointerDown };
}

function useCanvasPanAndHover(params: {
  containerRef: RefObject<HTMLDivElement | null>;
  snapshotRef: RefObject<AssistantClusterSnapshot | null>;
  transformRef: RefObject<ViewportTransform>;
  localPositionsRef: RefObject<Record<string, Point>>;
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
    setTransform,
    draggingNodeId,
    draftLink,
    onSelectEdge,
  } = params;
  const [isPanning, setIsPanning] = useState(false);
  const [hoveredEdgeId, setHoveredEdgeId] = useState<string | null>(null);

  const handleCanvasPointerDown = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>) => {
      if (e.button !== 0) return;
      const startX = e.clientX;
      const startY = e.clientY;
      const startT = transformRef.current;
      let moved = false;
      setIsPanning(true);

      const onMove = (ev: PointerEvent) => {
        const dx = ev.clientX - startX;
        const dy = ev.clientY - startY;
        if (!moved && Math.hypot(dx, dy) > 4) moved = true;
        if (moved) setTransform({ x: startT.x + dx, y: startT.y + dy, scale: startT.scale });
      };

      const onUp = (ev: PointerEvent) => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        setIsPanning(false);
        if (moved || !containerRef.current) return;
        const worldPt = clientToWorld(containerRef.current, ev.clientX, ev.clientY, transformRef.current);
        onSelectEdge(
          findHitEdgeAtWorld(snapshotRef.current, localPositionsRef.current, worldPt, transformRef.current.scale),
        );
      };

      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
    },
    [containerRef, localPositionsRef, onSelectEdge, setTransform, snapshotRef, transformRef],
  );

  const handleCanvasPointerMove = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>) => {
      if (isPanning || draggingNodeId || draftLink || !containerRef.current) return;
      const target = e.target as HTMLElement | null;
      if (target?.closest("[data-cluster-node-id]")) {
        if (hoveredEdgeId !== null) setHoveredEdgeId(null);
        return;
      }
      const worldPt = clientToWorld(containerRef.current, e.clientX, e.clientY, transformRef.current);
      const hit = findHitEdgeAtWorld(
        snapshotRef.current,
        localPositionsRef.current,
        worldPt,
        transformRef.current.scale,
      );
      if (hit !== hoveredEdgeId) setHoveredEdgeId(hit);
    },
    [containerRef, draggingNodeId, draftLink, hoveredEdgeId, isPanning, localPositionsRef, snapshotRef, transformRef],
  );

  return { isPanning, hoveredEdgeId, handleCanvasPointerDown, handleCanvasPointerMove };
}

export interface UseClusterCanvasParams {
  readonly containerRef: RefObject<HTMLDivElement | null>;
  readonly snapshotRef: RefObject<AssistantClusterSnapshot | null>;
  readonly onSelectNode: (nodeId: string | null) => void;
  readonly onSelectEdge: (edgeId: string | null) => void;
  readonly onCommitNodePosition: (nodeId: string, pos: Point) => void;
  readonly onCreateEdge: (fromNodeId: string, toNodeId: string) => void;
}

export function useClusterCanvas(params: UseClusterCanvasParams) {
  const { containerRef } = params;
  const viewportSize = useContainerSize(containerRef);
  const [transform, setTransform] = useState<ViewportTransform>({ x: 80, y: 80, scale: 1 });
  const [localPositions, setLocalPositions] = useState<Record<string, Point>>({});
  const transformRef = useRef(transform);
  transformRef.current = transform;
  const localPositionsRef = useRef(localPositions);
  localPositionsRef.current = localPositions;

  const drag = useNodeAndLinkDrag({
    ...params,
    transformRef,
    localPositionsRef,
    setLocalPositions,
  });

  const pan = useCanvasPanAndHover({
    containerRef,
    snapshotRef: params.snapshotRef,
    transformRef,
    localPositionsRef,
    setTransform,
    draggingNodeId: drag.draggingNodeId,
    draftLink: drag.draftLink,
    onSelectEdge: params.onSelectEdge,
  });

  const fitNodesInView = useCallback(
    (nodesToFit: readonly ClusterNode[], positions: Readonly<Record<string, Point>> = {}) => {
      const rect = containerRef.current?.getBoundingClientRect();
      const size = rect && rect.width > 0 && rect.height > 0 ? rect : viewportSize;
      const rects = nodesToFit.map((n) => getNodeRect(n, positions));
      setTransform(computeFitTransform(rects, size, { padding: 112, minScale: 0.45, maxScale: 1.05 }));
    },
    [containerRef, viewportSize],
  );

  const reconcilePositions = useCallback(
    (nextNodes: readonly ClusterNode[]) => {
      setLocalPositions((prev) => {
        const kept: Record<string, Point> = {};
        for (const node of nextNodes) {
          if (drag.draggingNodeId === node.id && prev[node.id]) kept[node.id] = prev[node.id];
        }
        return kept;
      });
    },
    [drag.draggingNodeId],
  );

  const zoomAtPoint = useCallback((cx: number, cy: number, factor: number) => {
    setTransform((prev) => {
      const nextScale = clampScale(prev.scale * factor);
      const worldX = (cx - prev.x) / prev.scale;
      const worldY = (cy - prev.y) / prev.scale;
      return { x: cx - worldX * nextScale, y: cy - worldY * nextScale, scale: nextScale };
    });
  }, []);

  const handleWheel = useCallback(
    (e: ReactWheelEvent<HTMLDivElement>) => {
      const el = containerRef.current;
      if (!el) return;
      const rect = el.getBoundingClientRect();
      zoomAtPoint(e.clientX - rect.left, e.clientY - rect.top, e.deltaY < 0 ? 1.09 : 1 / 1.09);
    },
    [containerRef, zoomAtPoint],
  );

  const zoomByCenter = useCallback(
    (factor: number) => zoomAtPoint(viewportSize.width / 2, viewportSize.height / 2, factor),
    [viewportSize.height, viewportSize.width, zoomAtPoint],
  );

  return {
    viewportSize,
    transform,
    localPositions,
    ...drag,
    ...pan,
    fitNodesInView,
    reconcilePositions,
    handleWheel,
    zoomByCenter,
  };
}
