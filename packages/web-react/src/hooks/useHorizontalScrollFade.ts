import { type CSSProperties, useCallback, useEffect, useRef, useState } from "react";

export type HorizontalScrollEdge = "none" | "left" | "right" | "both";

const EDGE_FADE_PX = 28;

/**
 * 动态水平边缘渐隐遮罩：在隐藏滚动条（no-scrollbar）的横向分类/筛选胶囊条上，
 * 按真实溢出与滚动位置动态呈现左/右侧柔化渐隐，提示“左右可滑动查看更多”，
 * 同时附带 `-webkit-mask-image` 兼容 iOS Safari 与 Chromium 108 系内核。
 */
export const HORIZONTAL_SCROLL_EDGE_MASK: Record<HorizontalScrollEdge, string | undefined> = {
  none: undefined,
  right: `linear-gradient(to right, black calc(100% - ${EDGE_FADE_PX}px), transparent)`,
  left: `linear-gradient(to left, black calc(100% - ${EDGE_FADE_PX}px), transparent)`,
  both: `linear-gradient(to right, transparent, black ${EDGE_FADE_PX}px, black calc(100% - ${EDGE_FADE_PX}px), transparent)`,
};

export function useHorizontalScrollFade<T extends HTMLElement>(contentKey: string) {
  const ref = useRef<T | null>(null);
  const [edge, setEdge] = useState<HorizontalScrollEdge>("none");

  const syncEdge = useCallback(() => {
    const el = ref.current;
    if (!el) return;
    const max = el.scrollWidth - el.clientWidth;
    const next: HorizontalScrollEdge =
      max <= 1
        ? "none"
        : el.scrollLeft <= 1
          ? "right"
          : el.scrollLeft >= max - 1
            ? "left"
            : "both";
    setEdge((cur) => (cur === next ? cur : next));
  }, []);

  // contentKey 作为外部项变化（如异步加载分类后）的重新测量触发器
  // biome-ignore lint/correctness/useExhaustiveDependencies: contentKey triggers re-measurement when items change
  useEffect(() => {
    syncEdge();
    const el = ref.current;
    if (!el) return;
    if (typeof ResizeObserver !== "undefined") {
      const ro = new ResizeObserver(syncEdge);
      ro.observe(el);
      for (const child of Array.from(el.children)) {
        ro.observe(child);
      }
      return () => ro.disconnect();
    }
    window.addEventListener("resize", syncEdge);
    return () => window.removeEventListener("resize", syncEdge);
  }, [syncEdge, contentKey]);

  const mask = HORIZONTAL_SCROLL_EDGE_MASK[edge];
  const maskStyle: CSSProperties | undefined = mask
    ? { maskImage: mask, WebkitMaskImage: mask }
    : undefined;

  return { ref, edge, syncEdge, maskStyle };
}
