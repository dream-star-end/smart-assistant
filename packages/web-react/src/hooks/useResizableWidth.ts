import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";

/**
 * 可拖宽的边栏宽度(侧栏 / 详情面板共用):Pointer Events 拖拽 + 键盘(← → 步进,Home/End 最小/最大,
 * Shift 大步)+ 双击复位 + localStorage 持久化(读写都 try/catch,隐私模式下退回默认宽)。
 * `edge` = 把手在栏的哪一侧:左侧栏把手在右边(往右拖变宽),右侧面板把手在左边(往左拖变宽)。
 * 支持动态 `min` / `max` 实时收敛，返回宽度与拖拽/键盘边界始终保持单一真相源，消除回拖死区。
 */
export type ResizableWidthOptions = {
  storageKey: string;
  defaultWidth: number;
  min: number;
  max: number;
  edge: "left" | "right";
  keyStep?: number;
  keyStepLarge?: number;
};

export type ResizableWidth = {
  width: number;
  min: number;
  max: number;
  resizing: boolean;
  onResizeStart: (e: ReactPointerEvent) => void;
  /** 把手的键盘处理（separator 模式要求键盘可调）。 */
  onResizeKeyDown: (e: ReactKeyboardEvent) => void;
};

const PERSIST_THROTTLE_MS = 80;

// 轻量实时宽度订阅表（按 storageKey 索引）：允许右侧面板同步感知左侧栏实时拖宽，
// 无需在 App.tsx 额外透传胶水，卸载自动清理避免测试串态。
const liveWidths = new Map<string, number>();
const liveListeners = new Map<string, Set<() => void>>();

function notifyLiveWidth(storageKey: string): void {
  const set = liveListeners.get(storageKey);
  if (!set) return;
  for (const listener of set) {
    listener();
  }
}

export function getLiveResizableWidth(storageKey: string): number | undefined {
  return liveWidths.get(storageKey);
}

export function subscribeResizableWidth(storageKey: string, listener: () => void): () => void {
  let set = liveListeners.get(storageKey);
  if (!set) {
    set = new Set();
    liveListeners.set(storageKey, set);
  }
  set.add(listener);
  return () => {
    set?.delete(listener);
    if (set && set.size === 0) {
      liveListeners.delete(storageKey);
    }
  };
}

function effectiveBounds(opts: ResizableWidthOptions): { min: number; max: number } {
  const min = Number.isFinite(opts.min) ? Math.round(opts.min) : 0;
  const rawMax = Number.isFinite(opts.max) ? Math.round(opts.max) : min;
  return { min, max: Math.max(min, rawMax) };
}

function clampWidth(opts: ResizableWidthOptions, n: number): number {
  const { min, max } = effectiveBounds(opts);
  const fallback = Number.isFinite(opts.defaultWidth) ? opts.defaultWidth : min;
  const val = Number.isFinite(n) ? n : fallback;
  return Math.min(max, Math.max(min, Math.round(val)));
}

function readStoredWidth(opts: ResizableWidthOptions): number {
  try {
    const raw = localStorage.getItem(opts.storageKey);
    if (raw == null || raw === "") return opts.defaultWidth;
    const parsed = Number(raw);
    return Number.isFinite(parsed) ? Math.round(parsed) : opts.defaultWidth;
  } catch {
    return opts.defaultWidth;
  }
}

function writeStoredWidth(opts: ResizableWidthOptions, width: number): void {
  try {
    localStorage.setItem(opts.storageKey, String(clampWidth(opts, width)));
  } catch {
    /* private mode / quota */
  }
}

export function useResizableWidth(options: ResizableWidthOptions): ResizableWidth {
  // 每次渲染刷新 optsRef，确保动态 min/max 变化立即同步到拖拽与键盘回调，消除回拖死区。
  const optsRef = useRef(options);
  optsRef.current = options;

  const [rawWidth, setRawWidth] = useState(() => readStoredWidth(options));
  const [resizing, setResizing] = useState(false);

  const { min, max } = effectiveBounds(options);
  const width = clampWidth(options, rawWidth);
  const widthRef = useRef(width);
  widthRef.current = width;

  useEffect(() => {
    const key = options.storageKey;
    if (liveWidths.get(key) !== width) {
      liveWidths.set(key, width);
      notifyLiveWidth(key);
    }
  }, [options.storageKey, width]);

  useEffect(() => {
    const key = options.storageKey;
    return () => {
      if (liveWidths.has(key)) {
        liveWidths.delete(key);
        notifyLiveWidth(key);
      }
    };
  }, [options.storageKey]);

  const dragRef = useRef<{
    pointerId: number;
    startX: number;
    startWidth: number;
    target: HTMLElement | null;
  } | null>(null);
  const persistTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const prevBodyRef = useRef<{ cursor: string; userSelect: string } | null>(null);
  const listenersRef = useRef<{
    move: (ev: PointerEvent) => void;
    up: (ev: PointerEvent) => void;
    cancel: (ev: PointerEvent) => void;
  } | null>(null);

  const clearPersistTimer = () => {
    if (persistTimerRef.current != null) {
      clearTimeout(persistTimerRef.current);
      persistTimerRef.current = null;
    }
  };

  const restoreBody = () => {
    const prev = prevBodyRef.current;
    if (!prev) return;
    document.body.style.cursor = prev.cursor;
    document.body.style.userSelect = prev.userSelect;
    prevBodyRef.current = null;
  };

  const detachListeners = () => {
    const l = listenersRef.current;
    if (!l) return;
    document.removeEventListener("pointermove", l.move);
    document.removeEventListener("pointerup", l.up);
    document.removeEventListener("pointercancel", l.cancel);
    listenersRef.current = null;
  };

  const endDrag = (persist: boolean) => {
    const drag = dragRef.current;
    if (drag) {
      dragRef.current = null;
      if (drag.target) {
        try {
          drag.target.releasePointerCapture(drag.pointerId);
        } catch {
          /* jsdom / already released */
        }
      }
    }
    detachListeners();
    restoreBody();
    setResizing(false);
    if (persist) {
      clearPersistTimer();
      writeStoredWidth(optsRef.current, widthRef.current);
    } else {
      clearPersistTimer();
    }
  };

  const applyWidth = (next: number, persist: "throttle" | "flush") => {
    const clamped = clampWidth(optsRef.current, next);
    widthRef.current = clamped;
    setRawWidth(clamped);
    if (persist === "flush") {
      clearPersistTimer();
      writeStoredWidth(optsRef.current, clamped);
      return;
    }
    clearPersistTimer();
    persistTimerRef.current = setTimeout(() => {
      persistTimerRef.current = null;
      writeStoredWidth(optsRef.current, widthRef.current);
    }, PERSIST_THROTTLE_MS);
  };

  const onResizeStart = useCallback((e: ReactPointerEvent) => {
    if (e.button !== 0) return;
    e.preventDefault();

    if (e.detail >= 2) {
      endDrag(false);
      applyWidth(optsRef.current.defaultWidth, "flush");
      return;
    }

    const target = e.currentTarget instanceof HTMLElement ? e.currentTarget : null;
    try {
      target?.setPointerCapture(e.pointerId);
    } catch {
      /* jsdom */
    }

    dragRef.current = {
      pointerId: e.pointerId,
      startX: e.clientX,
      // 始终以当前已收敛的视觉宽度为拖拽起点，杜绝回拖死区。
      startWidth: widthRef.current,
      target,
    };
    setResizing(true);

    if (!prevBodyRef.current) {
      prevBodyRef.current = {
        cursor: document.body.style.cursor,
        userSelect: document.body.style.userSelect,
      };
    }
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";

    const move = (ev: PointerEvent) => {
      const drag = dragRef.current;
      if (!drag || ev.pointerId !== drag.pointerId) return;
      const delta = ev.clientX - drag.startX;
      applyWidth(drag.startWidth + (optsRef.current.edge === "right" ? delta : -delta), "throttle");
    };
    const up = (ev: PointerEvent) => {
      const drag = dragRef.current;
      if (drag && ev.pointerId !== drag.pointerId) return;
      endDrag(true);
    };
    const cancel = (ev: PointerEvent) => {
      const drag = dragRef.current;
      if (drag && ev.pointerId !== drag.pointerId) return;
      endDrag(true);
    };

    detachListeners();
    listenersRef.current = { move, up, cancel };
    document.addEventListener("pointermove", move);
    document.addEventListener("pointerup", up);
    document.addEventListener("pointercancel", cancel);
  }, []);

  const onResizeKeyDown = useCallback((e: ReactKeyboardEvent) => {
    const bounds = effectiveBounds(optsRef.current);
    const step = e.shiftKey ? (optsRef.current.keyStepLarge ?? 64) : (optsRef.current.keyStep ?? 16);
    // 往把手外侧方向按 = 变宽(左侧栏 →,右侧面板 ←)。
    const grow = optsRef.current.edge === "right" ? "ArrowRight" : "ArrowLeft";
    const shrink = optsRef.current.edge === "right" ? "ArrowLeft" : "ArrowRight";
    let next: number;
    switch (e.key) {
      case shrink:
        next = widthRef.current - step;
        break;
      case grow:
        next = widthRef.current + step;
        break;
      case "Home":
        next = bounds.min;
        break;
      case "End":
        next = bounds.max;
        break;
      default:
        return;
    }
    e.preventDefault();
    endDrag(false);
    applyWidth(next, "flush");
  }, []);

  useEffect(
    () => () => {
      endDrag(dragRef.current !== null);
    },
    [],
  );

  return { width, min, max, resizing, onResizeStart, onResizeKeyDown };
}
