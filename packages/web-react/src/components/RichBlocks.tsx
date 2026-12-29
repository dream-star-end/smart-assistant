/**
 * Markdown 富块（对齐设计稿 ⑧）：mermaid 流程图 + HTML 无缝嵌入(实现在 ./HtmlEmbed)。
 * 二者都在 MarkdownImpl(懒加载 chunk)内按需用：mermaid 库再经 dynamic import 拆成
 * 独立 chunk(只有真出现 ```mermaid 才下载,不拖累首屏与普通对话)。
 */
import { ZoomIn, ZoomOut } from "lucide-react";
import {
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { RichBlockToolbar, RichFullscreenModal, readCssToken, useIsDark } from "./chat/RichBlockShell";

/** 流式防抖：避免 ```mermaid 流式输出期间每个 chunk 都触发 parse/render 与骨架闪烁。 */
const MERMAID_RENDER_DEBOUNCE_MS = 160;
const MERMAID_ZOOM_STEPS = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 2, 2.5, 3, 4] as const;
const MERMAID_MAX_ZOOM = 4;
const MERMAID_AUTO_FIT_MAX = 2;
const MERMAID_FIT_MIN = 0.1;

export interface SvgIntrinsicSize {
  width: number;
  height: number;
}

/**
 * 解析 Mermaid 产出 SVG 的真实几何宽高（优先 viewBox，其次非百分比 width/height 属性）。
 * Mermaid 默认写 width="100%" + style="max-width: Npx"，若不提取真实尺寸直接塞进 flex 子项，
 * 浏览器会按无固有宽度的替换元素塌缩成 300px。
 */
export function parseSvgIntrinsicSize(svgMarkup: string): SvgIntrinsicSize | null {
  const openTag = svgMarkup.match(/<svg\b[\s\S]*?>/i)?.[0];
  if (!openTag) return null;

  const vbMatch = openTag.match(/(?:^|\s)viewBox\s*=\s*["']\s*([^"']+)\s*["']/i);
  if (vbMatch) {
    const parts = vbMatch[1].trim().split(/[\s,]+/).map(Number);
    if (parts.length === 4 && parts.every(Number.isFinite) && parts[2] > 0 && parts[3] > 0) {
      return { width: parts[2], height: parts[3] };
    }
  }

  const wMatch = openTag.match(/(?:^|\s)width\s*=\s*["']\s*([\d.]+)(?:px)?\s*["']/i);
  const hMatch = openTag.match(/(?:^|\s)height\s*=\s*["']\s*([\d.]+)(?:px)?\s*["']/i);
  if (wMatch && hMatch) {
    const width = Number(wMatch[1]);
    const height = Number(hMatch[1]);
    if (Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0) {
      return { width, height };
    }
  }

  return null;
}

/**
 * 为全屏预览整理 Mermaid SVG：
 * 1) 重命名根 id / #id 引用，避免与页面上行内流程图同时存在时 <marker>/样式 ID 冲突；
 * 2) 剥离 Mermaid 注入的 max-width / max-height 内联上限，改由外层画布精确像素尺寸驱动矢量缩放。
 */
export function prepareFullscreenMermaidSvg(
  svgMarkup: string,
  baseId?: string,
): { svg: string; size: SvgIntrinsicSize | null } {
  const size = parseSvgIntrinsicSize(svgMarkup);
  let out = svgMarkup;

  if (baseId) {
    const fsId = `${baseId}fs`;
    const escaped = baseId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    out = out.replace(new RegExp(`((?:^|[\\s])id=["']|#)${escaped}(?=["'\\s_\\-{:.#)\\],])`, "g"), `$1${fsId}`);
  }

  out = out.replace(/<svg\b([\s\S]*?)>/i, (_full, attrs: string) => {
    let next = attrs
      .replace(/(^|\s)width\s*=\s*["'][^"']*["']/gi, "$1")
      .replace(/(^|\s)height\s*=\s*["'][^"']*["']/gi, "$1")
      .replace(/(^|\s)style\s*=\s*(["'])([\s\S]*?)\2/gi, (_m, lead: string, quote: string, css: string) => {
        const cleaned = css
          .replace(/(?:^|;)\s*max-(?:width|height)\s*:[^;]*/gi, "")
          .replace(/^\s*;+\s*|\s*;+\s*$/g, "")
          .trim();
        return cleaned ? `${lead}style=${quote}${cleaned}${quote}` : lead;
      });
    if (!/(?:^|\s)viewBox\s*=/i.test(next) && size) {
      next += ` viewBox="0 0 ${size.width} ${size.height}"`;
    }
    if (!/(?:^|\s)preserveAspectRatio\s*=/i.test(next)) {
      next += ' preserveAspectRatio="xMidYMid meet"';
    }
    next += ' width="100%" height="100%"';
    return `<svg${next}>`;
  });

  return { svg: out, size };
}

/** 根据弹窗可视区与 SVG 真实尺寸计算初始/适应窗口缩放比。 */
export function computeMermaidFitScale(
  viewportWidth: number,
  viewportHeight: number,
  naturalWidth: number,
  naturalHeight: number,
): number {
  if (naturalWidth <= 0 || naturalHeight <= 0) return 1;
  const pad = viewportWidth < 640 ? 32 : 48;
  const availW = Math.max(120, viewportWidth - pad);
  const availH = Math.max(120, viewportHeight - pad);
  const raw = Math.min(availW / naturalWidth, availH / naturalHeight);
  if (!Number.isFinite(raw) || raw <= 0) return 1;
  return Math.min(MERMAID_AUTO_FIT_MAX, Math.max(MERMAID_FIT_MIN, raw));
}

function getFallbackViewportSize(): { width: number; height: number } {
  if (typeof window !== "undefined" && window.innerWidth > 0 && window.innerHeight > 0) {
    return {
      width: Math.max(240, window.innerWidth - 48),
      height: Math.max(200, window.innerHeight - 104),
    };
  }
  return { width: 1024, height: 680 };
}

const modalZoomBtnCls =
  "oc-spring-press inline-flex h-8 min-w-8 items-center justify-center rounded-md px-1.5 text-muted outline-none transition-colors hover:bg-hover hover:text-fg focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-40 [@media(hover:none)]:min-h-10 [@media(hover:none)]:min-w-10";

interface ZoomAnchor {
  rx: number;
  ry: number;
  clientX: number;
  clientY: number;
  targetScale: number;
}

function MermaidFullscreenCanvas({
  open,
  onOpenChange,
  svg,
  baseId,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  svg: string;
  baseId: string;
}) {
  const prepared = useMemo(() => prepareFullscreenMermaidSvg(svg, baseId), [svg, baseId]);
  const [measuredSize, setMeasuredSize] = useState<SvgIntrinsicSize | null>(prepared.size);
  const naturalSize = prepared.size ?? measuredSize;

  const viewportRef = useRef<HTMLDivElement | null>(null);
  const [viewportEl, setViewportEl] = useState<HTMLDivElement | null>(null);
  const bindViewport = useCallback((el: HTMLDivElement | null) => {
    viewportRef.current = el;
    setViewportEl(el);
  }, []);
  const stageRef = useRef<HTMLDivElement>(null);
  const pendingAnchorRef = useRef<ZoomAnchor | null>(null);
  const dragCleanupRef = useRef<(() => void) | null>(null);

  const [fitScale, setFitScale] = useState<number>(() => {
    if (!naturalSize) return 1;
    const fb = getFallbackViewportSize();
    return computeMermaidFitScale(fb.width, fb.height, naturalSize.width, naturalSize.height);
  });
  const [scale, setScale] = useState<number>(fitScale);
  const [mode, setMode] = useState<"fit" | "manual">("fit");
  const [dragging, setDragging] = useState(false);

  const scaleRef = useRef(scale);
  scaleRef.current = scale;
  const modeRef = useRef(mode);
  modeRef.current = mode;

  const minZoom = Math.min(0.25, fitScale);

  const clampZoom = useCallback(
    (next: number) => Math.min(MERMAID_MAX_ZOOM, Math.max(minZoom, next)),
    [minZoom],
  );

  // 打开或更换 SVG 时重新进入自适应模式
  useEffect(() => {
    setMeasuredSize(prepared.size);
    setMode("fit");
    modeRef.current = "fit";
  }, [prepared]);

  // 无 viewBox 的极少数 SVG 兜底从真实 DOM 量尺寸
  useLayoutEffect(() => {
    if (prepared.size || !viewportEl || !stageRef.current) return;
    const svgEl = stageRef.current.querySelector("svg");
    if (!svgEl) return;
    let w = 0;
    let h = 0;
    try {
      const box = svgEl.getBBox();
      w = box.width;
      h = box.height;
    } catch {
      /* jsdom or hidden */
    }
    if (w <= 0 || h <= 0) {
      const rect = svgEl.getBoundingClientRect();
      w = rect.width;
      h = rect.height;
    }
    if (w > 0 && h > 0) {
      if (!svgEl.getAttribute("viewBox")) {
        svgEl.setAttribute("viewBox", `0 0 ${w} ${h}`);
      }
      setMeasuredSize({ width: w, height: h });
    }
  }, [prepared, viewportEl]);

  // 测量弹窗可视区并同步自适应缩放比（含窗口尺寸变化）
  useLayoutEffect(() => {
    if (!naturalSize) return;
    const measure = () => {
      const vp = viewportEl;
      const vpW = vp && vp.clientWidth > 0 ? vp.clientWidth : getFallbackViewportSize().width;
      const vpH = vp && vp.clientHeight > 0 ? vp.clientHeight : getFallbackViewportSize().height;
      const nextFit = computeMermaidFitScale(vpW, vpH, naturalSize.width, naturalSize.height);
      setFitScale(nextFit);
      if (modeRef.current === "fit") {
        setScale(nextFit);
      }
    };
    measure();
    if (!viewportEl || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(viewportEl);
    return () => ro.disconnect();
  }, [naturalSize, viewportEl]);

  const applyManualScale = useCallback(
    (nextRaw: number, anchorClient?: { clientX: number; clientY: number }) => {
      const next = clampZoom(nextRaw);
      const vp = viewportRef.current;
      const stage = stageRef.current;
      if (vp && stage) {
        const vpRect = vp.getBoundingClientRect();
        const stageRect = stage.getBoundingClientRect();
        if (stageRect.width > 0 && stageRect.height > 0) {
          const clientX = anchorClient?.clientX ?? vpRect.left + vpRect.width / 2;
          const clientY = anchorClient?.clientY ?? vpRect.top + vpRect.height / 2;
          pendingAnchorRef.current = {
            rx: (clientX - stageRect.left) / stageRect.width,
            ry: (clientY - stageRect.top) / stageRect.height,
            clientX,
            clientY,
            targetScale: next,
          };
        }
      }
      setMode("manual");
      modeRef.current = "manual";
      setScale(next);
    },
    [clampZoom],
  );

  // 缩放后保持锚点（视口中心或鼠标指针处）不跳动
  useLayoutEffect(() => {
    const anchor = pendingAnchorRef.current;
    if (!anchor || anchor.targetScale !== scale) return;
    pendingAnchorRef.current = null;
    const vp = viewportRef.current;
    const stage = stageRef.current;
    if (!vp || !stage) return;
    const newRect = stage.getBoundingClientRect();
    if (newRect.width > 0 && newRect.height > 0) {
      vp.scrollLeft += newRect.left + anchor.rx * newRect.width - anchor.clientX;
      vp.scrollTop += newRect.top + anchor.ry * newRect.height - anchor.clientY;
    }
  }, [scale]);

  const handleZoomIn = useCallback(() => {
    const cur = scaleRef.current;
    const next = MERMAID_ZOOM_STEPS.find((s) => s > cur + 0.01) ?? Math.min(MERMAID_MAX_ZOOM, cur * 1.25);
    applyManualScale(next);
  }, [applyManualScale]);

  const handleZoomOut = useCallback(() => {
    const cur = scaleRef.current;
    let prev: number | undefined;
    for (let i = MERMAID_ZOOM_STEPS.length - 1; i >= 0; i--) {
      if (MERMAID_ZOOM_STEPS[i] < cur - 0.01) {
        prev = MERMAID_ZOOM_STEPS[i];
        break;
      }
    }
    applyManualScale(prev ?? Math.max(minZoom, cur / 1.25));
  }, [applyManualScale, minZoom]);

  const handleReset100 = useCallback(() => {
    applyManualScale(1);
  }, [applyManualScale]);

  const handleFit = useCallback(() => {
    pendingAnchorRef.current = null;
    setMode("fit");
    modeRef.current = "fit";
    setScale(fitScale);
    if (viewportRef.current) {
      viewportRef.current.scrollLeft = 0;
      viewportRef.current.scrollTop = 0;
    }
  }, [fitScale]);

  // Ctrl/Cmd + 滚轮（含触控板捏合）围绕鼠标指针缩放
  useEffect(() => {
    if (!viewportEl) return;
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      const clampedDelta = Math.max(-240, Math.min(240, e.deltaY));
      const factor = Math.exp(-clampedDelta * 0.0025);
      applyManualScale(scaleRef.current * factor, { clientX: e.clientX, clientY: e.clientY });
    };
    viewportEl.addEventListener("wheel", onWheel, { passive: false });
    return () => viewportEl.removeEventListener("wheel", onWheel);
  }, [applyManualScale, viewportEl]);

  const activePointersRef = useRef<Map<number, { x: number; y: number }>>(new Map());
  const singleDragRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    startScrollLeft: number;
    startScrollTop: number;
    moved: boolean;
  } | null>(null);
  const pinchRef = useRef<{
    p1: number;
    p2: number;
    startDist: number;
    startScale: number;
  } | null>(null);

  // 卸载时确保清理拖拽与多指缩放监听
  useEffect(
    () => () => {
      dragCleanupRef.current?.();
      dragCleanupRef.current = null;
      activePointersRef.current.clear();
      singleDragRef.current = null;
      pinchRef.current = null;
    },
    [],
  );

  const handlePointerDown = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>) => {
      if (e.pointerType === "mouse" && e.button !== 0) return;
      const vp = viewportRef.current;
      if (!vp) return;
      const rect = vp.getBoundingClientRect();
      if (e.clientX - rect.left >= vp.clientWidth || e.clientY - rect.top >= vp.clientHeight) {
        return; // 点在原生滚动条轨道上，交还给浏览器处理
      }

      const pointers = activePointersRef.current;
      pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

      if (pointers.size >= 2) {
        singleDragRef.current = null;
        setDragging(false);
        const entries = Array.from(pointers.entries());
        const [p1, a] = entries[0];
        const [p2, b] = entries[1];
        pinchRef.current = {
          p1,
          p2,
          startDist: Math.max(1, Math.hypot(b.x - a.x, b.y - a.y)),
          startScale: scaleRef.current,
        };
      } else {
        pinchRef.current = null;
        singleDragRef.current = {
          pointerId: e.pointerId,
          startX: e.clientX,
          startY: e.clientY,
          startScrollLeft: vp.scrollLeft,
          startScrollTop: vp.scrollTop,
          moved: false,
        };
      }

      if (dragCleanupRef.current) return;

      const onMove = (ev: PointerEvent) => {
        if (!pointers.has(ev.pointerId)) return;
        pointers.set(ev.pointerId, { x: ev.clientX, y: ev.clientY });

        const pinch = pinchRef.current;
        if (pinch) {
          const a = pointers.get(pinch.p1);
          const b = pointers.get(pinch.p2);
          if (!a || !b) return;
          const dist = Math.max(1, Math.hypot(b.x - a.x, b.y - a.y));
          applyManualScale(pinch.startScale * (dist / pinch.startDist), {
            clientX: (a.x + b.x) / 2,
            clientY: (a.y + b.y) / 2,
          });
          return;
        }

        const drag = singleDragRef.current;
        const curVp = viewportRef.current;
        if (!drag || !curVp || drag.pointerId !== ev.pointerId) return;
        const dx = ev.clientX - drag.startX;
        const dy = ev.clientY - drag.startY;
        if (!drag.moved && Math.hypot(dx, dy) > 3) {
          drag.moved = true;
          setDragging(true);
        }
        if (drag.moved) {
          curVp.scrollLeft = drag.startScrollLeft - dx;
          curVp.scrollTop = drag.startScrollTop - dy;
        }
      };

      const onEnd = (ev: PointerEvent) => {
        if (!pointers.has(ev.pointerId)) return;
        pointers.delete(ev.pointerId);

        const pinch = pinchRef.current;
        if (pinch && (pinch.p1 === ev.pointerId || pinch.p2 === ev.pointerId)) {
          pinchRef.current = null;
          if (pointers.size === 1 && viewportRef.current) {
            const [[remId, remPt]] = Array.from(pointers.entries());
            singleDragRef.current = {
              pointerId: remId,
              startX: remPt.x,
              startY: remPt.y,
              startScrollLeft: viewportRef.current.scrollLeft,
              startScrollTop: viewportRef.current.scrollTop,
              moved: false,
            };
          }
        }

        if (singleDragRef.current?.pointerId === ev.pointerId) {
          singleDragRef.current = null;
          setDragging(false);
        }

        if (pointers.size === 0) {
          cleanup();
        }
      };

      const cleanup = () => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onEnd);
        window.removeEventListener("pointercancel", onEnd);
        dragCleanupRef.current = null;
        pointers.clear();
        singleDragRef.current = null;
        pinchRef.current = null;
        setDragging(false);
      };

      dragCleanupRef.current = cleanup;
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onEnd);
      window.addEventListener("pointercancel", onEnd);
    },
    [applyManualScale],
  );

  const handleDoubleClick = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      if (modeRef.current === "fit" || Math.abs(scaleRef.current - fitScale) < 0.03) {
        const target = fitScale < 0.95 ? 1 : Math.min(MERMAID_MAX_ZOOM, Math.max(1.5, fitScale * 1.5));
        applyManualScale(target, { clientX: e.clientX, clientY: e.clientY });
      } else {
        handleFit();
      }
    },
    [applyManualScale, fitScale, handleFit],
  );

  const handleKeyDown = useCallback(
    (e: ReactKeyboardEvent<HTMLDivElement>) => {
      if (e.key === "+" || e.key === "=") {
        e.preventDefault();
        handleZoomIn();
      } else if (e.key === "-" || e.key === "_") {
        e.preventDefault();
        handleZoomOut();
      } else if (e.key === "0") {
        e.preventDefault();
        handleFit();
      } else if (e.key === "1") {
        e.preventDefault();
        handleReset100();
      }
    },
    [handleFit, handleReset100, handleZoomIn, handleZoomOut],
  );

  const zoomPercent = Math.round(scale * 100);
  const stageStyle = naturalSize
    ? {
        width: `${Math.max(1, Math.round(naturalSize.width * scale))}px`,
        height: `${Math.max(1, Math.round(naturalSize.height * scale))}px`,
      }
    : { width: "100%" };

  const headerActions = (
    <div className="flex items-center gap-0.5 rounded-lg border border-border/80 bg-bg/70 p-0.5">
      <button
        type="button"
        aria-label="缩小"
        title="缩小 (-)"
        disabled={scale <= minZoom + 0.005}
        onClick={handleZoomOut}
        className={modalZoomBtnCls}
      >
        <ZoomOut size={15} />
      </button>
      <button
        type="button"
        data-testid="mermaid-zoom-percent"
        aria-label="重置为 100%"
        title="重置为 100% (1)"
        onClick={handleReset100}
        className="oc-spring-press inline-flex h-8 min-w-[3.25rem] items-center justify-center rounded-md px-1.5 text-caption font-medium tabular-nums text-fg outline-none transition-colors hover:bg-hover focus-visible:ring-2 focus-visible:ring-ring"
      >
        {zoomPercent}%
      </button>
      <button
        type="button"
        aria-label="放大"
        title="放大 (+)"
        disabled={scale >= MERMAID_MAX_ZOOM - 0.005}
        onClick={handleZoomIn}
        className={modalZoomBtnCls}
      >
        <ZoomIn size={15} />
      </button>
      <span aria-hidden className="mx-0.5 h-4 w-px bg-border/80" />
      <button
        type="button"
        aria-label="适应窗口"
        title="适应窗口 (0)"
        onClick={handleFit}
        className={`oc-spring-press inline-flex h-8 items-center justify-center rounded-md px-2 text-caption font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring ${
          mode === "fit" ? "bg-hover text-fg" : "text-muted hover:bg-hover hover:text-fg"
        }`}
      >
        适应
      </button>
    </div>
  );

  return (
    <RichFullscreenModal
      open={open}
      onOpenChange={onOpenChange}
      title="流程图预览"
      headerActions={headerActions}
      bodyClassName="flex min-h-0 flex-1 flex-col overflow-hidden"
      onKeyDown={handleKeyDown}
    >
      <div
        ref={bindViewport}
        data-testid="mermaid-fullscreen-viewport"
        onPointerDown={handlePointerDown}
        onDoubleClick={handleDoubleClick}
        className={`flex min-h-0 flex-1 touch-none overflow-auto select-none ${dragging ? "cursor-grabbing" : "cursor-grab"}`}
      >
        <div className="m-auto shrink-0 p-4 sm:p-6">
          <div
            ref={stageRef}
            data-testid="mermaid-fullscreen-stage"
            style={stageStyle}
            className="[&_svg]:block [&_svg]:h-full [&_svg]:w-full [&_svg]:max-h-none [&_svg]:max-w-none"
            // biome-ignore lint/security/noDangerouslySetInnerHtml: mermaid strict-sanitized SVG
            dangerouslySetInnerHTML={{ __html: prepared.svg }}
          />
        </div>
      </div>
    </RichFullscreenModal>
  );
}

/** ```mermaid 代码块 → 渲染成 SVG 流程图;失败回退源码。 */
export function MermaidBlock({ code }: { code: string }) {
  const [svg, setSvg] = useState<string | null>(null);
  const [err, setErr] = useState(false);
  const [showSource, setShowSource] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);
  const rawId = useId();
  const svgBaseId = useMemo(() => `mmd${rawId.replace(/[^a-zA-Z0-9]/g, "")}`, [rawId]);
  const isDark = useIsDark();
  const prevCodeRef = useRef(code);

  useEffect(() => {
    let alive = true;
    const codeChanged = prevCodeRef.current !== code;
    prevCodeRef.current = code;
    const delay = codeChanged ? MERMAID_RENDER_DEBOUNCE_MS : 0;

    const run = async () => {
      try {
        const mermaid = (await import("mermaid")).default;
        const accent = readCssToken("--accent", isDark ? "hsl(16, 68%, 61%)" : "hsl(16, 71%, 38%)");
        const fg = readCssToken("--fg", isDark ? "hsl(40, 18%, 94%)" : "hsl(240, 6%, 10%)");
        const surface = readCssToken("--surface", isDark ? "hsl(240, 7%, 11%)" : "hsl(0, 0%, 100%)");
        const bg = readCssToken("--bg", isDark ? "hsl(240, 5%, 8%)" : "hsl(45, 25%, 97%)");
        const bubble = readCssToken("--bubble", isDark ? "hsl(240, 7%, 14%)" : "hsl(43, 21%, 93%)");
        const borderControl = readCssToken("--border-control", isDark ? "hsl(40, 4%, 44%)" : "hsl(40, 5%, 51%)");
        const fontFamily = readCssToken("--font-sans", "sans-serif");
        mermaid.initialize({
          startOnLoad: false,
          securityLevel: "strict",
          theme: "base",
          themeVariables: {
            darkMode: isDark,
            background: surface,
            primaryColor: bubble,
            primaryTextColor: fg,
            primaryBorderColor: accent,
            lineColor: accent,
            secondaryColor: bg,
            secondaryTextColor: fg,
            secondaryBorderColor: borderControl,
            tertiaryColor: surface,
            tertiaryTextColor: fg,
            mainBkg: bubble,
            nodeBorder: accent,
            clusterBkg: bg,
            clusterBorder: borderControl,
            edgeLabelBackground: surface,
            titleColor: fg,
            textColor: fg,
            fontFamily,
          },
        });
        // 先 parse 校验(suppressErrors→只返 bool,不向 document.body 注入错误图)。
        // 流式时代码常是半截 → parse=false → 回退源码,绝不调 render(render 对坏输入会把
        // "Syntax error" SVG 注入 body 残留)。代码写完变有效后,effect 重跑再真正 render。
        const ok = await mermaid.parse(code, { suppressErrors: true });
        if (!ok) {
          if (alive) {
            setSvg(null);
            setErr(true);
          }
          return;
        }
        const out = await mermaid.render(svgBaseId, code);
        if (alive) {
          setErr(false);
          setSvg(out.svg);
        }
      } catch {
        if (alive) {
          setSvg(null);
          setErr(true);
        }
      }
    };

    const timer = window.setTimeout(() => {
      void run();
    }, delay);

    return () => {
      alive = false;
      window.clearTimeout(timer);
    };
  }, [code, svgBaseId, isDark]);

  if (err) {
    return <RichBlockErrorCard kind="流程图" code={code} />;
  }
  if (!svg) {
    return (
      <div
        role="status"
        aria-live="polite"
        className="oc-surface-card my-3 flex flex-col items-center gap-3 rounded-xl px-5 py-6"
      >
        <div aria-hidden className="flex w-full max-w-sm items-center justify-center gap-3">
          <span className="oc-img-skeleton h-9 flex-1 rounded-lg" />
          <span className="h-0.5 w-6 rounded-full bg-border-strong" />
          <span className="oc-img-skeleton h-9 flex-1 rounded-lg" />
          <span className="h-0.5 w-6 rounded-full bg-border-strong" />
          <span className="oc-img-skeleton h-9 flex-1 rounded-lg" />
        </div>
        <span className="text-caption text-faint">图表渲染中…</span>
      </div>
    );
  }
  return (
    <div className="group/rich relative my-3 not-prose">
      <RichBlockToolbar
        code={code}
        showSource={showSource}
        onToggleSource={() => setShowSource((v) => !v)}
        onExpand={() => setFullscreen(true)}
      />
      {showSource ? (
        <pre className="oc-code-shell overflow-auto rounded-xl bg-code px-3.5 py-3 pr-28 font-mono text-meta text-fg">
          {code}
        </pre>
      ) : (
        <div
          data-testid="mermaid-diagram"
          className="oc-surface-card overflow-x-auto rounded-xl p-4 [&>svg]:mx-auto [&>svg]:block"
          // biome-ignore lint/security/noDangerouslySetInnerHtml: mermaid strict-sanitized SVG
          dangerouslySetInnerHTML={{ __html: svg }}
        />
      )}
      {fullscreen && (
        <MermaidFullscreenCanvas
          open={fullscreen}
          onOpenChange={setFullscreen}
          svg={svg}
          baseId={svgBaseId}
        />
      )}
    </div>
  );
}

export { OptionsBlock } from "../lib/chat/OptionsBlock";

function useChartInstance(
  canvasRef: React.RefObject<HTMLCanvasElement | null>,
  code: string,
  isDark: boolean,
  active: boolean,
  onError?: () => void,
) {
  useEffect(() => {
    if (!active) return;
    let alive = true;
    let chart: { destroy: () => void } | null = null;
    let config: Record<string, unknown>;
    try {
      config = JSON.parse(code);
    } catch {
      onError?.(); // 流式半截 / 非法 JSON → 回退源码,不动 chart.js
      return;
    }
    (async () => {
      try {
        const { Chart, registerables } = await import("chart.js");
        Chart.register(...registerables);
        if (!alive || !canvasRef.current) return;
        // 从 CSS 变量读 token(权威=styles.css),不手抄 hex 副本 —— token 改版不漂移。
        const text = readCssToken("--muted", isDark ? "hsl(40, 5%, 60%)" : "hsl(45, 5%, 35%)");
        const grid = readCssToken("--border", isDark ? "hsla(40, 18%, 94%, 0.09)" : "hsla(24, 10%, 10%, 0.09)");
        const opts = (config.options ??= {}) as Record<string, any>;
        ((opts.plugins ??= {}).legend ??= {}).labels ??= {};
        opts.plugins.legend.labels.color ??= text;
        opts.scales ??= {};
        for (const ax of ["x", "y"]) {
          const a = (opts.scales[ax] ??= {});
          (a.ticks ??= {}).color ??= text;
          (a.grid ??= {}).color ??= grid;
        }
        opts.responsive = true;
        opts.maintainAspectRatio = true;
        // biome-ignore lint/suspicious/noExplicitAny: chart.js config 是动态 JSON
        chart = new Chart(canvasRef.current, config as any);
      } catch {
        if (alive) onError?.();
      }
    })();
    return () => {
      alive = false;
      try {
        chart?.destroy();
      } catch {
        /* ignore */
      }
    };
  }, [canvasRef, code, isDark, active, onError]);
}

function FullscreenChartCanvas({ code, isDark }: { code: string; isDark: boolean }) {
  const fullCanvasRef = useRef<HTMLCanvasElement>(null);
  useChartInstance(fullCanvasRef, code, isDark, true);
  return <canvas ref={fullCanvasRef} className="max-h-[78dvh] w-full max-w-5xl" />;
}

function RichBlockErrorCard({ kind, code }: { kind: "流程图" | "图表"; code: string }) {
  const [sourceOpen, setSourceOpen] = useState(false);
  const [copied, setCopied] = useState(false);

  const handleCopy = async () => {
    try {
      await navigator.clipboard?.writeText(code);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      // Clipboard unavailable.
    }
  };

  return (
    <div
      role="status"
      data-testid="rich-block-error"
      className="oc-surface-card my-3 overflow-hidden rounded-xl border border-warning/35 not-prose"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2.5">
        <span className="text-meta font-medium text-fg">
          {kind}内容存在语法问题，暂无法渲染图形
        </span>
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => void handleCopy()}
            className="oc-btn-tactile inline-flex min-h-7 items-center gap-1 rounded-full border border-border bg-surface px-2.5 py-0.5 text-caption font-medium text-fg transition-colors hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11"
          >
            {copied ? "已复制源码" : "复制源码"}
          </button>
          <button
            type="button"
            aria-expanded={sourceOpen}
            onClick={() => setSourceOpen((v) => !v)}
            className="oc-btn-tactile inline-flex min-h-7 items-center gap-1 rounded-full border border-border bg-bg px-2.5 py-0.5 text-caption font-medium text-muted transition-colors hover:bg-hover hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11"
          >
            {sourceOpen ? "收起源码" : "查看源码"}
          </button>
        </div>
      </div>
      {sourceOpen && (
        <pre className="oc-code-shell overflow-auto border-t border-border/70 bg-code px-3.5 py-2.5 font-mono text-meta text-fg">
          {code}
        </pre>
      )}
    </div>
  );
}

/** ```chart 代码块(Chart.js config JSON）→ canvas 图表;无效/半截降级可读提示卡 + 折叠源码。 */
export function ChartBlock({ code }: { code: string }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [err, setErr] = useState(false);
  const [showSource, setShowSource] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);
  const isDark = useIsDark();

  useEffect(() => {
    setErr(false);
  }, [code, isDark]);

  const markError = useCallback(() => setErr(true), []);
  useChartInstance(canvasRef, code, isDark, !showSource, markError);

  if (err) {
    return <RichBlockErrorCard kind="图表" code={code} />;
  }
  return (
    <div className="group/rich relative my-3 not-prose">
      <RichBlockToolbar
        code={code}
        showSource={showSource}
        onToggleSource={() => setShowSource((v) => !v)}
        onExpand={() => setFullscreen(true)}
      />
      {showSource ? (
        <pre className="oc-code-shell overflow-auto rounded-xl bg-code px-3.5 py-3 pr-28 font-mono text-meta text-fg">
          {code}
        </pre>
      ) : (
        <div className="oc-surface-card rounded-xl p-4">
          <canvas ref={canvasRef} className="max-h-80 w-full" />
        </div>
      )}
      <RichFullscreenModal open={fullscreen} onOpenChange={setFullscreen} title="图表预览">
        {fullscreen && <FullscreenChartCanvas code={code} isDark={isDark} />}
      </RichFullscreenModal>
    </div>
  );
}

/** ```html / ```htmlpreview 代码块 → 无缝嵌入(见 ./HtmlEmbed)。保留原导出名,调用方不变。 */
export { HtmlPreview } from "./HtmlEmbed";
