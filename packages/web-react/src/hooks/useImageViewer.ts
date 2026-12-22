import { useCallback, useEffect, useRef, useState } from "react";

const SWIPE_DISMISS_THRESHOLD_PX = 90;
const VIEWER_ZOOM_CEILING = 5;
const DOUBLE_TAP_WINDOW_MS = 300;
const DOUBLE_TAP_MAX_DIST_PX = 32;

/** Viewer-local zoom, pinch-to-zoom, swipe-down dismiss, and pointer capture. Never carry a drag across images or modes. */
export function useImageViewerZoom(
  src: string,
  mode: string,
  open: boolean,
  opts?: { onSwipeDismiss?: () => void },
) {
  const [zoom, setZoom] = useState({ scale: 1, x: 0, y: 0 });
  const [dragging, setDragging] = useState(false);
  const [dismissOffsetY, setDismissOffsetY] = useState(0);

  const zoomRef = useRef(zoom);
  zoomRef.current = zoom;
  const onSwipeDismissRef = useRef(opts?.onSwipeDismiss);
  onSwipeDismissRef.current = opts?.onSwipeDismiss;

  const activePointersRef = useRef<Map<number, { x: number; y: number }>>(new Map());
  const dragRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    originX: number;
    originY: number;
  } | null>(null);
  const pinchRef = useRef<{
    p1: number;
    p2: number;
    startDist: number;
    startScale: number;
    startMidX: number;
    startMidY: number;
    originX: number;
    originY: number;
  } | null>(null);
  const dismissRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    active: boolean;
    currentY: number;
  } | null>(null);
  const lastTapRef = useRef<{ time: number; x: number; y: number } | null>(null);
  const lastTouchDoubleTapAtRef = useRef(0);

  const resetZoom = useCallback(() => {
    setZoom({ scale: 1, x: 0, y: 0 });
    setDragging(false);
    setDismissOffsetY(0);
    activePointersRef.current.clear();
    dragRef.current = null;
    pinchRef.current = null;
    dismissRef.current = null;
    lastTapRef.current = null;
  }, []);

  const toggleZoomAtPoint = useCallback((rect: DOMRect, clientX: number, clientY: number) => {
    setZoom((cur) => {
      if (cur.scale > 1.05) return { scale: 1, x: 0, y: 0 };
      if (rect.width > 0 && rect.height > 0 && (clientX !== 0 || clientY !== 0)) {
        const dx = Math.max(-rect.width * 0.5, Math.min(rect.width * 0.5, rect.left + rect.width / 2 - clientX));
        const dy = Math.max(-rect.height * 0.5, Math.min(rect.height * 0.5, rect.top + rect.height / 2 - clientY));
        return { scale: 2, x: dx, y: dy };
      }
      return { scale: 2, x: 0, y: 0 };
    });
  }, []);

  const toggleDoubleClickZoom = useCallback(
    (e: React.MouseEvent<HTMLElement>) => {
      if (Date.now() - lastTouchDoubleTapAtRef.current < 400) return;
      toggleZoomAtPoint(e.currentTarget.getBoundingClientRect(), e.clientX, e.clientY);
    },
    [toggleZoomAtPoint],
  );

  const handleStageWheel = useCallback((e: React.WheelEvent<HTMLDivElement>) => {
    e.preventDefault();
    const factor = e.deltaY < 0 ? 1.15 : 1 / 1.15;
    setZoom((cur) => {
      const nextScale = Math.max(1, Math.min(VIEWER_ZOOM_CEILING, cur.scale * factor));
      if (nextScale <= 1.02) return { scale: 1, x: 0, y: 0 };
      const ratio = nextScale / cur.scale;
      return { scale: nextScale, x: cur.x * ratio, y: cur.y * ratio };
    });
  }, []);

  const handleStagePointerDown = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    if (e.pointerType === "mouse" && e.button !== 0) return;
    const pointers = activePointersRef.current;
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // best-effort: synthetic/touch pointer events may reject pointer capture
    }

    if (pointers.size >= 2) {
      dragRef.current = null;
      dismissRef.current = null;
      lastTapRef.current = null;
      setDismissOffsetY(0);
      const entries = Array.from(pointers.entries());
      const [p1, a] = entries[0];
      const [p2, b] = entries[1];
      const startDist = Math.max(1, Math.hypot(b.x - a.x, b.y - a.y));
      const cur = zoomRef.current;
      pinchRef.current = {
        p1,
        p2,
        startDist,
        startScale: cur.scale,
        startMidX: (a.x + b.x) / 2,
        startMidY: (a.y + b.y) / 2,
        originX: cur.x,
        originY: cur.y,
      };
      setDragging(true);
      return;
    }

    const cur = zoomRef.current;
    if (cur.scale > 1.02) {
      dragRef.current = {
        pointerId: e.pointerId,
        startX: e.clientX,
        startY: e.clientY,
        originX: cur.x,
        originY: cur.y,
      };
      setDragging(true);
    } else if (onSwipeDismissRef.current) {
      dismissRef.current = {
        pointerId: e.pointerId,
        startX: e.clientX,
        startY: e.clientY,
        active: false,
        currentY: 0,
      };
    }
  }, []);

  const handleStagePointerMove = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    const pointers = activePointersRef.current;
    if (!pointers.has(e.pointerId)) return;
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

    const pinch = pinchRef.current;
    if (pinch) {
      const a = pointers.get(pinch.p1);
      const b = pointers.get(pinch.p2);
      if (!a || !b) return;
      const curDist = Math.max(1, Math.hypot(b.x - a.x, b.y - a.y));
      const nextScale = Math.max(1, Math.min(VIEWER_ZOOM_CEILING, pinch.startScale * (curDist / pinch.startDist)));
      if (nextScale <= 1.02) {
        setZoom({ scale: 1, x: 0, y: 0 });
        return;
      }
      const curMidX = (a.x + b.x) / 2;
      const curMidY = (a.y + b.y) / 2;
      const rect = e.currentTarget.getBoundingClientRect();
      const cx = rect.width > 0 ? rect.left + rect.width / 2 : pinch.startMidX;
      const cy = rect.height > 0 ? rect.top + rect.height / 2 : pinch.startMidY;
      const ratio = nextScale / pinch.startScale;
      const mx0 = pinch.startMidX - cx;
      const my0 = pinch.startMidY - cy;
      const mx1 = curMidX - cx;
      const my1 = curMidY - cy;
      setZoom({
        scale: nextScale,
        x: mx1 - (mx0 - pinch.originX) * ratio,
        y: my1 - (my0 - pinch.originY) * ratio,
      });
      return;
    }

    const drag = dragRef.current;
    if (drag && drag.pointerId === e.pointerId) {
      const dx = e.clientX - drag.startX;
      const dy = e.clientY - drag.startY;
      setZoom((cur) => ({ ...cur, x: drag.originX + dx, y: drag.originY + dy }));
      return;
    }

    const dismiss = dismissRef.current;
    if (dismiss && dismiss.pointerId === e.pointerId) {
      const dx = e.clientX - dismiss.startX;
      const dy = e.clientY - dismiss.startY;
      if (!dismiss.active) {
        if (dy > 8 && dy > Math.abs(dx) * 1.15) {
          dismiss.active = true;
          setDragging(true);
        } else if (Math.hypot(dx, dy) > 12 && Math.abs(dx) >= dy) {
          dismissRef.current = null;
          return;
        }
      }
      if (dismiss.active) {
        const clamped = Math.max(0, dy);
        dismiss.currentY = clamped;
        setDismissOffsetY(clamped);
      }
    }
  }, []);

  const handleStagePointerEnd = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      const isCancel = e.type === "pointercancel";
      const pointers = activePointersRef.current;
      const hadPointer = pointers.delete(e.pointerId);

      try {
        e.currentTarget.releasePointerCapture(e.pointerId);
      } catch {
        // best-effort: pointer capture may already have been released on blur/cancel
      }

      const pinch = pinchRef.current;
      if (pinch && (pinch.p1 === e.pointerId || pinch.p2 === e.pointerId)) {
        pinchRef.current = null;
        if (pointers.size === 1 && zoomRef.current.scale > 1.02) {
          const [[remId, remPt]] = Array.from(pointers.entries());
          dragRef.current = {
            pointerId: remId,
            startX: remPt.x,
            startY: remPt.y,
            originX: zoomRef.current.x,
            originY: zoomRef.current.y,
          };
          return;
        }
        setDragging(false);
        return;
      }

      const maybeHandleTouchDoubleTap = (movedDist: number) => {
        if (isCancel || e.pointerType !== "touch" || movedDist >= 10 || pointers.size > 0) return;
        const now = Date.now();
        const prev = lastTapRef.current;
        if (
          prev &&
          now - prev.time <= DOUBLE_TAP_WINDOW_MS &&
          Math.hypot(e.clientX - prev.x, e.clientY - prev.y) <= DOUBLE_TAP_MAX_DIST_PX
        ) {
          lastTapRef.current = null;
          lastTouchDoubleTapAtRef.current = now;
          toggleZoomAtPoint(e.currentTarget.getBoundingClientRect(), e.clientX, e.clientY);
        } else {
          lastTapRef.current = { time: now, x: e.clientX, y: e.clientY };
        }
      };

      const drag = dragRef.current;
      if (drag && drag.pointerId === e.pointerId) {
        const movedDist = Math.hypot(e.clientX - drag.startX, e.clientY - drag.startY);
        dragRef.current = null;
        setDragging(false);
        maybeHandleTouchDoubleTap(movedDist);
        return;
      }

      const dismiss = dismissRef.current;
      if (dismiss && dismiss.pointerId === e.pointerId) {
        const movedDist = Math.hypot(e.clientX - dismiss.startX, e.clientY - dismiss.startY);
        dismissRef.current = null;
        setDragging(false);
        if (!isCancel && dismiss.active && dismiss.currentY >= SWIPE_DISMISS_THRESHOLD_PX) {
          setDismissOffsetY(0);
          onSwipeDismissRef.current?.();
          return;
        }
        setDismissOffsetY(0);
        if (!dismiss.active) {
          maybeHandleTouchDoubleTap(movedDist);
        }
        return;
      }

      if (hadPointer && pointers.size === 0) {
        setDragging(false);
        maybeHandleTouchDoubleTap(0);
      }
    },
    [toggleZoomAtPoint],
  );

  const previous = useRef({ src, mode, open });
  useEffect(() => {
    const last = previous.current;
    if (last.src === src && last.mode === mode && last.open === open) return;
    previous.current = { src, mode, open };
    resetZoom();
  }, [src, mode, open, resetZoom]);

  return {
    zoom,
    dragging,
    dismissOffsetY,
    resetZoom,
    zoomIn: () => setZoom({ scale: 2, x: 0, y: 0 }),
    toggleDoubleClickZoom,
    handleStageWheel,
    handleStagePointerDown,
    handleStagePointerMove,
    handleStagePointerEnd,
  };
}
