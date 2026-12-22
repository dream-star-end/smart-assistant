import {
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
  type TouchEvent as ReactTouchEvent,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";

export type SwipeDismissDirection = "down" | "left" | "right";

const DRAG_LOCK_SLOP_PX = 8;
const DISMISS_DISTANCE_FALLBACK_PX = 88;
const DISMISS_VELOCITY_PX_PER_MS = 0.5;
const DISMISS_VELOCITY_MIN_OFFSET_PX = 32;
const SNAP_BACK_MS = 220;

function hasScrolledVerticalAncestor(target: EventTarget | null, boundary: HTMLElement | null): boolean {
  let node: Element | null = target instanceof Element ? target : null;
  while (node) {
    if (node instanceof HTMLElement && node.scrollTop > 0) return true;
    if (node === boundary) break;
    node = node.parentElement;
  }
  return false;
}

function hasScrollableHorizontalAncestor(
  target: EventTarget | null,
  boundary: HTMLElement | null,
  direction: "left" | "right",
): boolean {
  let node: Element | null = target instanceof Element ? target : null;
  while (node) {
    if (node instanceof HTMLElement && node.scrollWidth > node.clientWidth + 1) {
      if (direction === "right" && node.scrollLeft > 0) return true;
      if (direction === "left" && node.scrollLeft + node.clientWidth < node.scrollWidth - 1) return true;
    }
    if (node === boundary) break;
    node = node.parentElement;
  }
  return false;
}

function isInteractiveDragBlocker(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  return Boolean(
    target.closest(
      "input, textarea, select, [contenteditable='true'], [role='slider'], [data-sheet-no-drag], [data-oc-select-trigger], [data-oc-select-content]",
    ),
  );
}

type SwipeDragState = {
  source: "pointer" | "touch";
  id: number;
  startX: number;
  startY: number;
  anchorAxis: number;
  lastAxis: number;
  lastTime: number;
  velocity: number;
  fromHandle: boolean;
  engaged: boolean;
  target: EventTarget | null;
};

function findTouch(
  list: TouchList | readonly { identifier?: number; clientX: number; clientY: number }[],
  id: number,
): { identifier?: number; clientX: number; clientY: number } | null {
  for (let i = 0; i < list.length; i += 1) {
    const t = list[i];
    if (t && (t.identifier ?? 0) === id) return t;
  }
  return list.length === 1 ? (list[0] ?? null) : null;
}

function axisCoord(direction: SwipeDismissDirection, clientX: number, clientY: number): number {
  return direction === "down" ? clientY : clientX;
}

function signedProgress(direction: SwipeDismissDirection, curAxis: number, originAxis: number): number {
  return direction === "left" ? originAxis - curAxis : curAxis - originAxis;
}

export function useSheetSwipeDismiss({
  enabled,
  open,
  direction,
  contentRef,
  onDismiss,
  handleSelector = '[data-testid="sheet-drag-handle"]',
  handleOnly = false,
}: {
  enabled: boolean;
  open: boolean;
  direction: SwipeDismissDirection;
  contentRef: RefObject<HTMLElement | null>;
  onDismiss: () => void;
  handleSelector?: string;
  handleOnly?: boolean;
}) {
  const dragRef = useRef<SwipeDragState | null>(null);
  const cleanupListenersRef = useRef<(() => void) | null>(null);
  const snapTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const onDismissRef = useRef(onDismiss);
  onDismissRef.current = onDismiss;

  const [dragOffset, setDragOffset] = useState(0);
  const [dragging, setDragging] = useState(false);
  const [snappingBack, setSnappingBack] = useState(false);

  const clearSnapTimer = useCallback(() => {
    if (snapTimerRef.current != null) {
      clearTimeout(snapTimerRef.current);
      snapTimerRef.current = null;
    }
  }, []);

  const detachWindowListeners = useCallback(() => {
    cleanupListenersRef.current?.();
    cleanupListenersRef.current = null;
  }, []);

  const resetGesture = useCallback(
    (animateSnapBack: boolean) => {
      dragRef.current = null;
      detachWindowListeners();
      setDragging(false);
      setDragOffset(0);
      clearSnapTimer();
      if (animateSnapBack) {
        setSnappingBack(true);
        snapTimerRef.current = setTimeout(() => {
          snapTimerRef.current = null;
          setSnappingBack(false);
        }, SNAP_BACK_MS + 20);
      } else {
        setSnappingBack(false);
      }
    },
    [clearSnapTimer, detachWindowListeners],
  );

  useEffect(() => {
    if (!open || !enabled) {
      resetGesture(false);
    }
  }, [open, enabled, resetGesture]);

  useEffect(() => () => resetGesture(false), [resetGesture]);

  const updateDragMove = useCallback(
    (clientX: number, clientY: number, nativeEvent?: Event) => {
      const drag = dragRef.current;
      if (!drag) return;
      const now = Date.now();
      const dx = clientX - drag.startX;
      const dy = clientY - drag.startY;
      const primaryDelta = direction === "down" ? dy : direction === "left" ? -dx : dx;
      const crossAbs = direction === "down" ? Math.abs(dx) : Math.abs(dy);
      const curAxis = axisCoord(direction, clientX, clientY);

      if (!drag.engaged) {
        if (drag.fromHandle) {
          if (primaryDelta <= 0) return;
          drag.engaged = true;
          drag.anchorAxis = axisCoord(direction, drag.startX, drag.startY);
          setDragging(true);
        } else {
          if (primaryDelta < -DRAG_LOCK_SLOP_PX || (crossAbs > DRAG_LOCK_SLOP_PX && crossAbs >= primaryDelta)) {
            resetGesture(false);
            return;
          }
          if (primaryDelta < DRAG_LOCK_SLOP_PX || primaryDelta <= crossAbs * 1.2) return;
          if (direction === "down" && hasScrolledVerticalAncestor(drag.target, contentRef.current)) {
            resetGesture(false);
            return;
          }
          if (
            (direction === "left" || direction === "right") &&
            hasScrollableHorizontalAncestor(drag.target, contentRef.current, direction)
          ) {
            resetGesture(false);
            return;
          }
          drag.engaged = true;
          drag.anchorAxis = curAxis;
          setDragging(true);
        }
      }

      if (nativeEvent?.cancelable) {
        nativeEvent.preventDefault();
      }
      const dt = Math.max(1, now - drag.lastTime);
      drag.velocity = signedProgress(direction, curAxis, drag.lastAxis) / dt;
      drag.lastAxis = curAxis;
      drag.lastTime = now;
      const nextOffset = Math.max(0, Math.round(signedProgress(direction, curAxis, drag.anchorAxis)));
      setDragOffset(nextOffset);
    },
    [contentRef, direction, resetGesture],
  );

  const finishDrag = useCallback(
    (clientX: number, clientY: number, cancelled: boolean) => {
      const drag = dragRef.current;
      if (!drag) return;
      if (!drag.engaged || cancelled) {
        resetGesture(drag.engaged);
        return;
      }
      const curAxis = axisCoord(direction, clientX, clientY);
      const offset = Math.max(0, signedProgress(direction, curAxis, drag.anchorAxis));
      const rect = contentRef.current?.getBoundingClientRect();
      const dim =
        direction === "down"
          ? rect?.height || contentRef.current?.offsetHeight || 0
          : rect?.width || contentRef.current?.offsetWidth || 0;
      const ratio = direction === "down" ? 0.22 : 0.25;
      const threshold =
        dim > 0 ? Math.min(120, Math.max(72, Math.round(dim * ratio))) : DISMISS_DISTANCE_FALLBACK_PX;
      const shouldDismiss =
        offset >= threshold || (offset >= DISMISS_VELOCITY_MIN_OFFSET_PX && drag.velocity >= DISMISS_VELOCITY_PX_PER_MS);
      if (shouldDismiss) {
        resetGesture(false);
        onDismissRef.current();
      } else {
        resetGesture(true);
      }
    },
    [contentRef, direction, resetGesture],
  );

  const startDrag = useCallback(
    (source: "pointer" | "touch", id: number, clientX: number, clientY: number, target: EventTarget | null) => {
      if (!enabled || dragRef.current) return;
      const fromHandle = Boolean(handleSelector && target instanceof Element && target.closest(handleSelector));
      if (handleOnly && !fromHandle) return;
      if (!fromHandle) {
        if (isInteractiveDragBlocker(target)) return;
        if (direction === "down" && hasScrolledVerticalAncestor(target, contentRef.current)) return;
        if (
          (direction === "left" || direction === "right") &&
          hasScrollableHorizontalAncestor(target, contentRef.current, direction)
        ) {
          return;
        }
      }
      clearSnapTimer();
      setSnappingBack(false);
      const now = Date.now();
      const initialAxis = axisCoord(direction, clientX, clientY);
      dragRef.current = {
        source,
        id,
        startX: clientX,
        startY: clientY,
        anchorAxis: initialAxis,
        lastAxis: initialAxis,
        lastTime: now,
        velocity: 0,
        fromHandle,
        engaged: fromHandle,
        target,
      };
      if (fromHandle) {
        setDragging(true);
      }

      detachWindowListeners();
      if (source === "pointer") {
        const onMove = (ev: PointerEvent) => {
          const cur = dragRef.current;
          if (!cur || cur.source !== "pointer" || (ev.pointerId ?? 0) !== cur.id) return;
          updateDragMove(ev.clientX, ev.clientY, ev);
        };
        const onUp = (ev: PointerEvent) => {
          const cur = dragRef.current;
          if (!cur || cur.source !== "pointer" || (ev.pointerId ?? 0) !== cur.id) return;
          finishDrag(ev.clientX, ev.clientY, false);
        };
        const onCancel = (ev: PointerEvent) => {
          const cur = dragRef.current;
          if (!cur || cur.source !== "pointer" || (ev.pointerId ?? 0) !== cur.id) return;
          finishDrag(ev.clientX, ev.clientY, true);
        };
        window.addEventListener("pointermove", onMove);
        window.addEventListener("pointerup", onUp);
        window.addEventListener("pointercancel", onCancel);
        cleanupListenersRef.current = () => {
          window.removeEventListener("pointermove", onMove);
          window.removeEventListener("pointerup", onUp);
          window.removeEventListener("pointercancel", onCancel);
        };
      } else {
        const onMove = (ev: TouchEvent) => {
          const cur = dragRef.current;
          if (!cur || cur.source !== "touch") return;
          const t = findTouch(ev.touches, cur.id);
          if (!t) return;
          updateDragMove(t.clientX, t.clientY, ev);
        };
        const onEnd = (ev: TouchEvent) => {
          const cur = dragRef.current;
          if (!cur || cur.source !== "touch") return;
          const t = findTouch(ev.changedTouches, cur.id);
          const x = t ? t.clientX : direction === "down" ? cur.startX : cur.lastAxis;
          const y = t ? t.clientY : direction === "down" ? cur.lastAxis : cur.startY;
          finishDrag(x, y, false);
        };
        const onCancel = (ev: TouchEvent) => {
          const cur = dragRef.current;
          if (!cur || cur.source !== "touch") return;
          const t = findTouch(ev.changedTouches, cur.id);
          const x = t ? t.clientX : direction === "down" ? cur.startX : cur.lastAxis;
          const y = t ? t.clientY : direction === "down" ? cur.lastAxis : cur.startY;
          finishDrag(x, y, true);
        };
        window.addEventListener("touchmove", onMove, { passive: false });
        window.addEventListener("touchend", onEnd);
        window.addEventListener("touchcancel", onCancel);
        cleanupListenersRef.current = () => {
          window.removeEventListener("touchmove", onMove);
          window.removeEventListener("touchend", onEnd);
          window.removeEventListener("touchcancel", onCancel);
        };
      }
    },
    [clearSnapTimer, contentRef, detachWindowListeners, direction, enabled, finishDrag, handleOnly, handleSelector, updateDragMove],
  );

  const handlePointerDown = useCallback(
    (e: ReactPointerEvent<HTMLElement>) => {
      if (!enabled) return;
      if (typeof e.button === "number" && e.button !== 0) return;
      const fromHandle = Boolean(handleSelector && e.target instanceof Element && e.target.closest(handleSelector));
      if (e.pointerType === "touch" && !fromHandle) return;
      startDrag("pointer", e.pointerId ?? 0, e.clientX, e.clientY, e.target);
    },
    [enabled, handleSelector, startDrag],
  );

  const handleTouchStart = useCallback(
    (e: ReactTouchEvent<HTMLElement>) => {
      if (!enabled || e.touches.length !== 1) return;
      const t = e.touches[0];
      if (!t) return;
      startDrag("touch", t.identifier ?? 0, t.clientX, t.clientY, e.target);
    },
    [enabled, startDrag],
  );

  const transform =
    direction === "down"
      ? `translate3d(0, ${dragOffset}px, 0)`
      : direction === "left"
        ? `translate3d(${dragOffset === 0 ? "0px" : `${-dragOffset}px`}, 0, 0)`
        : `translate3d(${dragOffset}px, 0, 0)`;

  const dragStyle: CSSProperties | undefined =
    enabled && (dragging || dragOffset > 0 || snappingBack)
      ? {
          animation: "none",
          transform,
          transition: dragging ? "none" : `transform ${SNAP_BACK_MS}ms cubic-bezier(0.22, 1, 0.36, 1)`,
          willChange: "transform",
        }
      : undefined;

  return {
    dragging,
    dragOffset,
    dragStyle,
    handlePointerDown,
    handleTouchStart,
  };
}
