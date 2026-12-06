import * as RD from "@radix-ui/react-dialog";
import { X, ZoomIn, ZoomOut } from "lucide-react";
import type React from "react";
import { useCallback, useEffect, useRef, useState } from "react";
import type { ChangelogMedia } from "../lib/api";
import { cn } from "../lib/utils";

const MIN_ZOOM = 1;
const MAX_ZOOM = 4;
const QUICK_ZOOM = 2;
const ZOOM_STEP = 0.75;
const DRAG_THRESHOLD_PX = 4;
const DOUBLE_TAP_MS = 300;
const DOUBLE_TAP_DISTANCE_PX = 36;

type ZoomState = { scale: number; x: number; y: number };
type Point = { x: number; y: number };

const INITIAL_ZOOM: ZoomState = { scale: 1, x: 0, y: 0 };

function distanceBetween(a: Point, b: Point): number {
  return Math.hypot(b.x - a.x, b.y - a.y);
}

function midpointBetween(a: Point, b: Point): Point {
  return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
}

export function ChangelogLightbox({
  media,
  onClose,
}: {
  media: ChangelogMedia;
  onClose: () => void;
}) {
  const [zoom, setZoom] = useState<ZoomState>(INITIAL_ZOOM);
  const [interacting, setInteracting] = useState(false);
  const [stageEl, setStageEl] = useState<HTMLDivElement | null>(null);

  const imgRef = useRef<HTMLImageElement | null>(null);
  const headerRef = useRef<HTMLElement | null>(null);
  const footerRef = useRef<HTMLElement | null>(null);
  const zoomRef = useRef<ZoomState>(zoom);
  zoomRef.current = zoom;

  const activePointersRef = useRef<Map<number, Point>>(new Map());
  const dragRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    originX: number;
    originY: number;
    moved: boolean;
  } | null>(null);
  const pinchRef = useRef<{
    startDist: number;
    startMid: Point;
    startZoom: ZoomState;
  } | null>(null);
  const lastTouchTapRef = useRef<{ time: number; x: number; y: number } | null>(null);
  const suppressNextClickRef = useRef(false);
  const suppressTimerRef = useRef<number | null>(null);

  const scheduleClearSuppressClick = useCallback(() => {
    if (suppressTimerRef.current !== null) {
      window.clearTimeout(suppressTimerRef.current);
    }
    suppressTimerRef.current = window.setTimeout(() => {
      suppressNextClickRef.current = false;
      suppressTimerRef.current = null;
    }, 140);
  }, []);

  useEffect(() => {
    return () => {
      if (suppressTimerRef.current !== null) {
        window.clearTimeout(suppressTimerRef.current);
      }
    };
  }, []);

  const clampZoom = useCallback(
    (next: ZoomState): ZoomState => {
      const clampedScale = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, next.scale));
      if (clampedScale <= MIN_ZOOM + 0.01) {
        return INITIAL_ZOOM;
      }
      const img = imgRef.current;
      if (!stageEl || !img) {
        return { scale: clampedScale, x: next.x, y: next.y };
      }
      const baseW = img.offsetWidth;
      const baseH = img.offsetHeight;
      const stageW = stageEl.clientWidth;
      const stageH = stageEl.clientHeight;
      if (baseW <= 0 || baseH <= 0 || stageW <= 0 || stageH <= 0) {
        return { scale: clampedScale, x: next.x, y: next.y };
      }
      const maxX = Math.max(0, (baseW * clampedScale - stageW) / 2);
      const maxY = Math.max(0, (baseH * clampedScale - stageH) / 2);
      return {
        scale: clampedScale,
        x: Math.max(-maxX, Math.min(maxX, next.x)),
        y: Math.max(-maxY, Math.min(maxY, next.y)),
      };
    },
    [stageEl],
  );

  const resetZoom = useCallback(() => {
    setZoom(INITIAL_ZOOM);
    setInteracting(false);
    dragRef.current = null;
    pinchRef.current = null;
  }, []);

  const applyScaleAtPoint = useCallback(
    (targetScale: number, clientX?: number, clientY?: number) => {
      setZoom((cur) => {
        const nextScale = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, targetScale));
        if (nextScale <= MIN_ZOOM + 0.01) return INITIAL_ZOOM;
        if (stageEl && clientX !== undefined && clientY !== undefined) {
          const rect = stageEl.getBoundingClientRect();
          if (rect.width > 0 && rect.height > 0) {
            const px = clientX - (rect.left + rect.width / 2);
            const py = clientY - (rect.top + rect.height / 2);
            const ratio = nextScale / cur.scale;
            return clampZoom({
              scale: nextScale,
              x: px - (px - cur.x) * ratio,
              y: py - (py - cur.y) * ratio,
            });
          }
        }
        const ratio = nextScale / cur.scale;
        return clampZoom({
          scale: nextScale,
          x: cur.x * ratio,
          y: cur.y * ratio,
        });
      });
    },
    [clampZoom, stageEl],
  );

  const toggleQuickZoomAt = useCallback(
    (clientX?: number, clientY?: number) => {
      if (zoomRef.current.scale > MIN_ZOOM + 0.05) {
        resetZoom();
      } else {
        applyScaleAtPoint(QUICK_ZOOM, clientX, clientY);
      }
    },
    [applyScaleAtPoint, resetZoom],
  );

  const zoomInStep = useCallback(() => {
    applyScaleAtPoint(zoomRef.current.scale + ZOOM_STEP);
  }, [applyScaleAtPoint]);

  const zoomOutStep = useCallback(() => {
    const next = zoomRef.current.scale - ZOOM_STEP;
    if (next <= MIN_ZOOM + 0.05) {
      resetZoom();
    } else {
      applyScaleAtPoint(next);
    }
  }, [applyScaleAtPoint, resetZoom]);

  // 切换图片时归零缩放与手势状态。
  // biome-ignore lint/correctness/useExhaustiveDependencies: media.src 变化即代表切换了展示配图
  useEffect(() => {
    resetZoom();
    activePointersRef.current.clear();
    lastTouchTapRef.current = null;
  }, [media.src, resetZoom]);

  // 窗口旋转/缩放时重新约束平移边界，防止图片偏移出视口。
  useEffect(() => {
    const onResize = () => {
      setZoom((cur) => clampZoom(cur));
    };
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [clampZoom]);

  // 非 passive wheel 监听：避免 React 合成事件下 preventDefault 报 passive 警告。
  useEffect(() => {
    if (!stageEl) return;
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      const factor = event.deltaY < 0 ? 1.18 : 1 / 1.18;
      applyScaleAtPoint(zoomRef.current.scale * factor, event.clientX, event.clientY);
    };
    stageEl.addEventListener("wheel", onWheel, { passive: false });
    return () => stageEl.removeEventListener("wheel", onWheel);
  }, [stageEl, applyScaleAtPoint]);

  const handleStagePointerDown = useCallback((event: React.PointerEvent<HTMLDivElement>) => {
    if (event.pointerType === "mouse" && event.button !== 0) return;

    activePointersRef.current.set(event.pointerId, { x: event.clientX, y: event.clientY });

    if (activePointersRef.current.size === 2) {
      const [p1, p2] = Array.from(activePointersRef.current.values());
      const startDist = Math.max(10, distanceBetween(p1, p2));
      pinchRef.current = {
        startDist,
        startMid: midpointBetween(p1, p2),
        startZoom: zoomRef.current,
      };
      dragRef.current = null;
      lastTouchTapRef.current = null;
      suppressNextClickRef.current = true;
      setInteracting(true);
      return;
    }

    if (activePointersRef.current.size === 1 && zoomRef.current.scale > MIN_ZOOM + 0.02) {
      dragRef.current = {
        pointerId: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        originX: zoomRef.current.x,
        originY: zoomRef.current.y,
        moved: false,
      };
    }
  }, []);

  const handleStagePointerMove = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      if (!activePointersRef.current.has(event.pointerId)) return;
      activePointersRef.current.set(event.pointerId, { x: event.clientX, y: event.clientY });

      if (pinchRef.current && activePointersRef.current.size >= 2) {
        const [p1, p2] = Array.from(activePointersRef.current.values());
        const dist = Math.max(10, distanceBetween(p1, p2));
        const mid = midpointBetween(p1, p2);
        const { startDist, startMid, startZoom } = pinchRef.current;
        const rawScale = startZoom.scale * (dist / startDist);
        const nextScale = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, rawScale));

        if (stageEl) {
          const rect = stageEl.getBoundingClientRect();
          const cx = rect.left + rect.width / 2;
          const cy = rect.top + rect.height / 2;
          const startPx = startMid.x - cx;
          const startPy = startMid.y - cy;
          const curPx = mid.x - cx;
          const curPy = mid.y - cy;
          const ratio = nextScale / startZoom.scale;
          setZoom(
            clampZoom({
              scale: nextScale,
              x: curPx - (startPx - startZoom.x) * ratio,
              y: curPy - (startPy - startZoom.y) * ratio,
            }),
          );
        } else {
          setZoom(clampZoom({ scale: nextScale, x: startZoom.x, y: startZoom.y }));
        }
        return;
      }

      const drag = dragRef.current;
      if (!drag || drag.pointerId !== event.pointerId) return;
      const dx = event.clientX - drag.startX;
      const dy = event.clientY - drag.startY;
      if (!drag.moved) {
        if (Math.hypot(dx, dy) <= DRAG_THRESHOLD_PX) return;
        drag.moved = true;
        suppressNextClickRef.current = true;
        setInteracting(true);
        try {
          event.currentTarget.setPointerCapture(event.pointerId);
        } catch {
          // 忽略不支持 pointer capture 的测试或虚拟环境
        }
      }
      setZoom(
        clampZoom({
          scale: zoomRef.current.scale,
          x: drag.originX + dx,
          y: drag.originY + dy,
        }),
      );
    },
    [clampZoom, stageEl],
  );

  const handleStagePointerEnd = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      const wasPinch = pinchRef.current !== null;
      const drag = dragRef.current;
      const didDrag = Boolean(drag && drag.pointerId === event.pointerId && drag.moved);

      activePointersRef.current.delete(event.pointerId);

      if (drag && drag.pointerId === event.pointerId) {
        dragRef.current = null;
      }
      if (activePointersRef.current.size < 2) {
        pinchRef.current = null;
      }
      if (activePointersRef.current.size === 0) {
        setInteracting(false);
        if (suppressNextClickRef.current) {
          scheduleClearSuppressClick();
        }
      }

      // 移动端双击图片快捷缩放（touch-none 下原生 dblclick 在 iOS Safari 可能被抑制）。
      if (
        event.type === "pointerup" &&
        event.pointerType === "touch" &&
        !wasPinch &&
        !didDrag &&
        activePointersRef.current.size === 0 &&
        event.target === imgRef.current
      ) {
        const now = Date.now();
        const prev = lastTouchTapRef.current;
        if (
          prev &&
          now - prev.time <= DOUBLE_TAP_MS &&
          Math.hypot(event.clientX - prev.x, event.clientY - prev.y) <= DOUBLE_TAP_DISTANCE_PX
        ) {
          lastTouchTapRef.current = null;
          suppressNextClickRef.current = true;
          scheduleClearSuppressClick();
          toggleQuickZoomAt(event.clientX, event.clientY);
        } else {
          lastTouchTapRef.current = { time: now, x: event.clientX, y: event.clientY };
        }
      }
    },
    [scheduleClearSuppressClick, toggleQuickZoomAt],
  );

  const handleImageDoubleClick = useCallback(
    (event: React.MouseEvent<HTMLImageElement>) => {
      if (suppressNextClickRef.current) return;
      toggleQuickZoomAt(event.clientX, event.clientY);
    },
    [toggleQuickZoomAt],
  );

  const handleContentClick = useCallback(
    (event: React.MouseEvent<HTMLDivElement>) => {
      if (suppressNextClickRef.current) {
        suppressNextClickRef.current = false;
        return;
      }
      const target = event.target;
      if (
        target === event.currentTarget ||
        target === stageEl ||
        target === headerRef.current ||
        target === footerRef.current
      ) {
        onClose();
      }
    },
    [onClose, stageEl],
  );

  const handleKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLDivElement>) => {
      if (event.key === "+" || event.key === "=") {
        event.preventDefault();
        zoomInStep();
      } else if (event.key === "-" || event.key === "_") {
        event.preventDefault();
        zoomOutStep();
      } else if (event.key === "0") {
        event.preventDefault();
        resetZoom();
      }
    },
    [resetZoom, zoomInStep, zoomOutStep],
  );

  const isZoomed = zoom.scale > MIN_ZOOM + 0.02;
  const zoomPercent = Math.round(zoom.scale * 100);
  const canZoomIn = zoom.scale < MAX_ZOOM - 0.01;
  const canZoomOut = zoom.scale > MIN_ZOOM + 0.01;

  return (
    <RD.Root open onOpenChange={(next) => !next && onClose()}>
      <RD.Portal>
        <RD.Overlay
          data-testid="changelog-lightbox-overlay"
          onClick={onClose}
          className="fixed inset-0 z-[var(--z-viewer)] cursor-pointer bg-black/80 backdrop-blur-sm data-[state=open]:oc-backdrop-in data-[state=closed]:oc-backdrop-out"
        />
        <RD.Content
          aria-describedby={undefined}
          data-testid="changelog-lightbox"
          onClick={handleContentClick}
          onKeyDown={handleKeyDown}
          className="dark fixed inset-0 z-[var(--z-viewer)] flex select-none flex-col text-fg outline-none"
        >
          <RD.Title className="sr-only">{media.alt || "大图预览"}</RD.Title>

          {/* 顶部浮动工具栏：左侧/居中缩放控制，右侧关闭按钮 */}
          <header
            ref={headerRef}
            className="relative z-20 flex shrink-0 items-center justify-between gap-2 px-3 pt-[env(safe-area-inset-top)] sm:px-6"
          >
            <div className="hidden sm:block sm:w-11" aria-hidden="true" />
            <div className="my-3 flex items-center gap-0.5 rounded-full border border-white/15 bg-black/65 p-1 text-white shadow-pop backdrop-blur">
              <button
                type="button"
                aria-label="缩小图片"
                title="缩小 (-)"
                disabled={!canZoomOut}
                onClick={zoomOutStep}
                className="oc-spring-press inline-flex size-9 items-center justify-center rounded-full text-white/85 outline-none transition-colors hover:bg-white/20 focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-40 [@media(hover:none)]:size-11"
              >
                <ZoomOut size={16} strokeWidth={1.85} />
              </button>
              <button
                type="button"
                data-testid="changelog-lightbox-zoom-pill"
                aria-label={isZoomed ? "还原适应屏幕" : "放大至 200%"}
                title={isZoomed ? "点击还原适应屏幕 (0)" : "点击放大细节，也可双击或双指缩放"}
                onClick={() => toggleQuickZoomAt()}
                className="oc-spring-press inline-flex min-h-9 items-center gap-1.5 rounded-full px-3 text-caption font-medium tabular-nums text-white outline-none transition-colors hover:bg-white/20 focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11"
              >
                <span>{zoomPercent}%</span>
                {isZoomed && (
                  <>
                    <span aria-hidden="true" className="text-white/25">
                      ·
                    </span>
                    <span className="text-white/85">还原</span>
                  </>
                )}
              </button>
              <button
                type="button"
                aria-label="放大图片"
                title="放大 (+)"
                disabled={!canZoomIn}
                onClick={zoomInStep}
                className="oc-spring-press inline-flex size-9 items-center justify-center rounded-full text-white/85 outline-none transition-colors hover:bg-white/20 focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-40 [@media(hover:none)]:size-11"
              >
                <ZoomIn size={16} strokeWidth={1.85} />
              </button>
            </div>
            <RD.Close asChild>
              <button
                type="button"
                aria-label="关闭大图预览"
                title="关闭 (Esc)"
                className="oc-spring-press my-3 inline-flex min-h-11 min-w-11 items-center justify-center rounded-full border border-white/15 bg-black/65 text-white shadow-pop outline-none backdrop-blur transition-colors hover:bg-white/20 focus-visible:ring-2 focus-visible:ring-ring"
              >
                <X size={19} strokeWidth={1.9} />
              </button>
            </RD.Close>
          </header>

          {/* 全视口居中图片画布：默认铺满可用空间，支持双击/双指捏合/滚轮缩放与拖拽平移 */}
          <div
            ref={setStageEl}
            data-testid="changelog-lightbox-stage"
            onPointerDown={handleStagePointerDown}
            onPointerMove={handleStagePointerMove}
            onPointerUp={handleStagePointerEnd}
            onPointerCancel={handleStagePointerEnd}
            className="relative flex min-h-0 w-full flex-1 touch-none items-center justify-center overflow-hidden px-1.5 py-2 sm:px-6 sm:py-3"
          >
            <img
              ref={imgRef}
              src={media.src}
              alt={media.alt}
              draggable={false}
              onDoubleClick={handleImageDoubleClick}
              style={{
                transform: `translate3d(${zoom.x}px, ${zoom.y}px, 0) scale(${zoom.scale})`,
              }}
              className={cn(
                "h-auto max-h-full w-auto max-w-full origin-center rounded-lg border border-white/10 bg-surface object-contain shadow-float sm:rounded-xl",
                !interacting && "transition-transform duration-150 ease-out",
                isZoomed ? (interacting ? "cursor-grabbing" : "cursor-grab") : "cursor-zoom-in",
              )}
            />
          </div>

          {/* 底部说明条与轻提示 */}
          <footer
            ref={footerRef}
            className="relative z-20 flex shrink-0 flex-col items-center gap-1.5 px-4 pb-[max(1rem,env(safe-area-inset-bottom))] pt-2"
          >
            {(media.caption || media.alt) && (
              <p className="max-w-2xl rounded-xl border border-white/15 bg-black/65 px-3.5 py-2 text-center text-meta leading-relaxed text-white shadow-soft backdrop-blur">
                {media.caption || media.alt}
              </p>
            )}
            <span className="pointer-events-none text-micro text-white/75">
              {isZoomed
                ? "拖动浏览细节 · 双击或点「还原」恢复"
                : "双指捏合、双击或点「+」可放大细节 · 点空白处关闭"}
            </span>
          </footer>
        </RD.Content>
      </RD.Portal>
    </RD.Root>
  );
}
