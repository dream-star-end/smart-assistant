import * as RD from "@radix-ui/react-dialog";
import { cva } from "class-variance-authority";
import { X } from "lucide-react";
import {
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type TouchEvent as ReactTouchEvent,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import { cn } from "../../lib/utils";
import { revealFocusedElement } from "./a11y";
import { IconButton } from "./IconButton";
import { useModalStackRegistration } from "./Modal";
import { guardSelectPortalOutside } from "./selectPortal";

/**
 * 抽屉方向。left / right = 侧边栏(存量);bottom = 贴底抽屉。
 *
 * bottom 为什么进原语:ContainerWebPreview 的评论面板早就在 styles.css(`.preview-comments-modal`)
 * 里手写了一个贴底抽屉 —— 顶部圆角 + `max-height` + `padding-bottom: env(safe-area-inset-bottom)`
 * + md 起变右侧抽屉。需求是真实存在的,只是没进原语层,于是每个想要贴底面板的界面都得
 * 重抄一遍(还会各自漏掉安全区或滑动手感提示)。
 */
export type SheetSide = "left" | "right" | "bottom";

const sheetVariants = cva(
  "fixed z-[var(--z-drawer)] flex flex-col bg-sidebar shadow-float outline-none",
  {
    variants: {
      side: {
        left: "inset-y-0 left-0 w-[19rem] max-w-[84vw] border-r border-border pl-[env(safe-area-inset-left)] pt-[env(safe-area-inset-top)] [--oc-sheet-safe-t:0px] data-[state=open]:oc-sheet-in-left data-[state=closed]:oc-sheet-out-left",
        right:
          "inset-y-0 right-0 w-[19rem] max-w-[84vw] border-l border-border pr-[env(safe-area-inset-right)] pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)] [--oc-sheet-safe-t:0px] data-[state=open]:oc-sheet-in-right data-[state=closed]:oc-sheet-out-right",
        // 贴底:高度按内容自适应到 85dvh 封顶(dvh 收口移动端动态工具栏);顶部圆角 22px(--radius-2xl),
        // 底部补安全区并声明 --oc-sheet-safe-b:0px 防内部底栏重复叠加,底色取 elevated + 雕塑感浮面顶缘高光区分浮层与画布。
        bottom:
          "oc-surface-popover inset-x-0 bottom-0 max-h-[85dvh] w-full overflow-y-auto overscroll-contain rounded-t-2xl border-t border-border bg-elevated pb-[env(safe-area-inset-bottom)] [--oc-sheet-safe-b:0px] data-[state=open]:oc-sheet-in-bottom data-[state=closed]:oc-sheet-out-bottom",
      },
    },
    defaultVariants: { side: "left" },
  },
);

const DRAG_LOCK_SLOP_PX = 8;
const DISMISS_DISTANCE_FALLBACK_PX = 88;
const DISMISS_VELOCITY_PX_PER_MS = 0.5;
const DISMISS_VELOCITY_MIN_OFFSET_PX = 32;
const SNAP_BACK_MS = 220;

function hasCustomMaxHeight(className?: string): boolean {
  if (!className) return false;
  return /(?:^|\s)max-h-/.test(className) || /\bmodel-picker-sheet\b/.test(className);
}

function hasScrolledVerticalAncestor(target: EventTarget | null, boundary: HTMLElement | null): boolean {
  let node: Element | null = target instanceof Element ? target : null;
  while (node) {
    if (node instanceof HTMLElement && node.scrollTop > 0) return true;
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
  anchorY: number;
  lastY: number;
  lastTime: number;
  velocityY: number;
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

/**
 * 侧边 / 贴底抽屉。基于 Radix Dialog,用于移动端导航、侧栏与贴底面板。
 * 替换 App.tsx 中手写的 mobileNavOpen 覆盖层(免费焦点陷阱 + Escape)。
 * 贴底抽屉（side="bottom"）支持顶部抓握条及正文顶部平滑下滑关闭手势，且不与内部滚动冲突。
 */
export function Sheet({
  open,
  onOpenChange,
  side = "left",
  srTitle = "侧边面板",
  className,
  overlayClassName,
  closeButton = false,
  closeLabel = "关闭",
  swipeToDismiss,
  hideHandle = false,
  children,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  side?: SheetSide;
  srTitle?: string;
  className?: string;
  /** 遮罩附加类。窄屏专属抽屉应传 md:hidden,避免移动→桌面 resize 后遮罩残留挡屏。 */
  overlayClassName?: string;
  /**
   * 右上角显式关闭钮(media 审计 M-04 / X-M3)。窄屏下 84vw 宽的抽屉只剩 ~6vw 遮罩可点、
   * 贴底抽屉更是只有 Esc 与遮罩两条退路 —— 内容自己不带关闭控件的抽屉应开启它,
   * 别再各自手写(MediaTaskCenter 之前就是这么补的)。关闭钮走 Radix Close,与遮罩 / Esc 同一条
   * onOpenChange(false) 路径;可访问名由 closeLabel 给,默认「关闭」。
   */
  closeButton?: boolean;
  closeLabel?: string;
  /** 贴底抽屉是否启用下滑关闭手势（默认 side="bottom" 时开启）。 */
  swipeToDismiss?: boolean;
  /** 隐藏贴底抽屉顶部的视觉抓握条（如全屏展开态）。 */
  hideHandle?: boolean;
  children?: ReactNode;
}) {
  const canSwipe = side === "bottom" && (swipeToDismiss ?? true);
  useModalStackRegistration(open);
  const contentRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<SwipeDragState | null>(null);
  const cleanupListenersRef = useRef<(() => void) | null>(null);
  const snapTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const onOpenChangeRef = useRef(onOpenChange);
  onOpenChangeRef.current = onOpenChange;

  const [dragOffsetY, setDragOffsetY] = useState(0);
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
      setDragOffsetY(0);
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
    if (!open || !canSwipe) {
      resetGesture(false);
    }
  }, [open, canSwipe, resetGesture]);

  useEffect(() => () => resetGesture(false), [resetGesture]);

  const updateDragMove = useCallback(
    (clientX: number, clientY: number, nativeEvent?: Event) => {
      const drag = dragRef.current;
      if (!drag) return;
      const now = Date.now();
      const dx = clientX - drag.startX;
      const dy = clientY - drag.startY;

      if (!drag.engaged) {
        if (drag.fromHandle) {
          if (dy <= 0) return;
          drag.engaged = true;
          drag.anchorY = drag.startY;
          setDragging(true);
        } else {
          // 向上滑动或水平滑动优先归还内部正文滚动，避免冲突。
          if (dy < -DRAG_LOCK_SLOP_PX || (Math.abs(dx) > DRAG_LOCK_SLOP_PX && Math.abs(dx) >= dy)) {
            resetGesture(false);
            return;
          }
          if (dy < DRAG_LOCK_SLOP_PX || dy <= Math.abs(dx) * 1.2) return;
          if (hasScrolledVerticalAncestor(drag.target, contentRef.current)) {
            resetGesture(false);
            return;
          }
          drag.engaged = true;
          drag.anchorY = clientY;
          setDragging(true);
        }
      }

      if (nativeEvent?.cancelable) {
        nativeEvent.preventDefault();
      }
      const dt = Math.max(1, now - drag.lastTime);
      drag.velocityY = (clientY - drag.lastY) / dt;
      drag.lastY = clientY;
      drag.lastTime = now;
      const nextOffset = Math.max(0, Math.round(clientY - drag.anchorY));
      setDragOffsetY(nextOffset);
    },
    [resetGesture],
  );

  const finishDrag = useCallback(
    (clientY: number, cancelled: boolean) => {
      const drag = dragRef.current;
      if (!drag) return;
      if (!drag.engaged || cancelled) {
        resetGesture(drag.engaged);
        return;
      }
      const offset = Math.max(0, clientY - drag.anchorY);
      const rectHeight = contentRef.current?.getBoundingClientRect().height || contentRef.current?.offsetHeight || 0;
      const threshold =
        rectHeight > 0 ? Math.min(120, Math.max(72, Math.round(rectHeight * 0.22))) : DISMISS_DISTANCE_FALLBACK_PX;
      const shouldDismiss =
        offset >= threshold || (offset >= DISMISS_VELOCITY_MIN_OFFSET_PX && drag.velocityY >= DISMISS_VELOCITY_PX_PER_MS);
      if (shouldDismiss) {
        resetGesture(false);
        onOpenChangeRef.current(false);
      } else {
        resetGesture(true);
      }
    },
    [resetGesture],
  );

  const startDrag = useCallback(
    (source: "pointer" | "touch", id: number, clientX: number, clientY: number, target: EventTarget | null) => {
      if (!canSwipe || dragRef.current) return;
      const fromHandle = Boolean(target instanceof Element && target.closest('[data-testid="sheet-drag-handle"]'));
      if (!fromHandle) {
        if (isInteractiveDragBlocker(target)) return;
        if (hasScrolledVerticalAncestor(target, contentRef.current)) return;
      }
      clearSnapTimer();
      setSnappingBack(false);
      const now = Date.now();
      dragRef.current = {
        source,
        id,
        startX: clientX,
        startY: clientY,
        anchorY: clientY,
        lastY: clientY,
        lastTime: now,
        velocityY: 0,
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
          finishDrag(ev.clientY, false);
        };
        const onCancel = (ev: PointerEvent) => {
          const cur = dragRef.current;
          if (!cur || cur.source !== "pointer" || (ev.pointerId ?? 0) !== cur.id) return;
          finishDrag(ev.clientY, true);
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
          finishDrag(t ? t.clientY : cur.lastY, false);
        };
        const onCancel = (ev: TouchEvent) => {
          const cur = dragRef.current;
          if (!cur || cur.source !== "touch") return;
          const t = findTouch(ev.changedTouches, cur.id);
          finishDrag(t ? t.clientY : cur.lastY, true);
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
    [canSwipe, clearSnapTimer, detachWindowListeners, finishDrag, updateDragMove],
  );

  const handlePointerDown = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>) => {
      if (!canSwipe) return;
      if (typeof e.button === "number" && e.button !== 0) return;
      const fromHandle = Boolean(e.target instanceof Element && e.target.closest('[data-testid="sheet-drag-handle"]'));
      // 正文区域的触摸手势交由 touch 事件监听处理（支持非 passive touchmove 阻止橡皮筋且不被浏览器 pointercancel 打断）。
      if (e.pointerType === "touch" && !fromHandle) return;
      startDrag("pointer", e.pointerId ?? 0, e.clientX, e.clientY, e.target);
    },
    [canSwipe, startDrag],
  );

  const handleTouchStart = useCallback(
    (e: ReactTouchEvent<HTMLDivElement>) => {
      if (!canSwipe || e.touches.length !== 1) return;
      const t = e.touches[0];
      if (!t) return;
      startDrag("touch", t.identifier ?? 0, t.clientX, t.clientY, e.target);
    },
    [canSwipe, startDrag],
  );

  const dragStyle =
    canSwipe && (dragging || dragOffsetY > 0 || snappingBack)
      ? {
          animation: "none",
          transform: `translate3d(0, ${dragOffsetY}px, 0)`,
          transition: dragging ? "none" : `transform ${SNAP_BACK_MS}ms cubic-bezier(0.22, 1, 0.36, 1)`,
          willChange: "transform" as const,
        }
      : undefined;
  const bottomVisualMaxHeight =
    side === "bottom" && !hasCustomMaxHeight(className)
      ? "min(85dvh, calc(var(--oc-visual-height, 100dvh) - 0.5rem))"
      : undefined;
  const contentStyle: CSSProperties | undefined =
    dragStyle || bottomVisualMaxHeight
      ? {
          ...(bottomVisualMaxHeight ? { maxHeight: bottomVisualMaxHeight } : {}),
          ...dragStyle,
        }
      : undefined;

  return (
    <RD.Root open={open} onOpenChange={onOpenChange}>
      <RD.Portal>
        <RD.Overlay
          className={cn(
            "fixed inset-0 z-[var(--z-drawer)] bg-black/40 backdrop-blur-sm data-[state=open]:animate-fade",
            overlayClassName,
          )}
        />
        <RD.Content
          ref={contentRef}
          aria-describedby={undefined}
          onPointerDownOutside={guardSelectPortalOutside()}
          onFocusOutside={guardSelectPortalOutside()}
          onInteractOutside={guardSelectPortalOutside()}
          // 抽屉常把 header 与列表放在同一个滚动容器里(MediaTaskCenter 直接给 Content 加 overflow-y-auto);
          // 列表滚到底后 Tab 回绕到 header 的按钮时,Radix 用 preventScroll 聚焦 → 焦点落在视口外
          // (a11y 走查 media#1 实测「刷新」rect.y = −432)。这里在 Content 上兜底:目标越出可视区就滚回来。
          onFocusCapture={revealFocusedElement}
          onPointerDown={canSwipe ? handlePointerDown : undefined}
          onTouchStart={canSwipe ? handleTouchStart : undefined}
          style={contentStyle}
          data-dragging={dragging ? "true" : undefined}
          className={cn(sheetVariants({ side }), className)}
        >
          <RD.Title className="sr-only text-ellipsis">{srTitle}</RD.Title>
          {closeButton && (
            // 绝对定位在面板右上:Content 是 fixed 容器,不占内容流;贴底抽屉的抓握条居中,与它不打架。
            <RD.Close asChild>
              <IconButton
                aria-label={closeLabel}
                title={closeLabel}
                className={cn(
                  "absolute right-2 z-10",
                  side === "bottom" ? "top-2" : "top-[calc(0.5rem+env(safe-area-inset-top,0px))]",
                )}
              >
                <X size={18} />
              </IconButton>
            </RD.Close>
          )}
          {side === "bottom" && !hideHandle && (
            <div
              aria-hidden
              data-testid="sheet-drag-handle"
              className={cn(
                "flex w-full shrink-0 items-center justify-center pt-2.5 pb-1.5",
                canSwipe && "cursor-grab touch-none select-none active:cursor-grabbing",
              )}
            >
              <span className="h-1 w-10 rounded-full bg-border-strong/80" />
            </div>
          )}
          {children}
        </RD.Content>
      </RD.Portal>
    </RD.Root>
  );
}
