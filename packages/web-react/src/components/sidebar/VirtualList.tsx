import { type ReactNode, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { PRODUCT_CAPABILITIES } from "../../lib/productCapabilities";
import { VIRTUALIZE_THRESHOLD } from "./constants";
import { type FlatItem, findIndexAtOffset, itemOffsets } from "./flattenItems";

const OVERSCAN = 6;

export function VirtualList({
  items,
  renderItem,
  onEndReached,
  threshold = VIRTUALIZE_THRESHOLD,
  className,
}: {
  items: FlatItem[];
  renderItem: (item: FlatItem) => ReactNode;
  onEndReached?: () => void;
  threshold?: number;
  className?: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportH, setViewportH] = useState(0);
  const endOnceRef = useRef(false);

  useEffect(() => {
    endOnceRef.current = false;
  }, [items.length]);

  // Only a windowed list consumes viewport metrics. Reading layout on every
  // drawer mount and publishing scroll state otherwise repaints every row.
  const virtualize = items.length > threshold;
  useLayoutEffect(() => {
    if (!virtualize) return;
    const el = ref.current;
    if (!el) return;
    const sync = () => {
      setViewportH(el.clientHeight);
      setScrollTop(el.scrollTop);
    };
    sync();
    const ro = new ResizeObserver(sync);
    ro.observe(el);
    return () => ro.disconnect();
  }, [virtualize]);

  const offsets = useMemo(() => itemOffsets(items), [items]);
  const total = offsets[items.length] ?? 0;
  // A CSS-hidden desktop sidebar has height zero on phones. Keep its DOM
  // bounded while hidden; ResizeObserver restores the measured window on reveal.
  const windowH = viewportH > 0 ? viewportH : 600;
  const windowTop = Math.min(scrollTop, Math.max(0, total - windowH));

  let start = 0;
  let end = items.length;
  if (virtualize) {
    start = Math.max(0, findIndexAtOffset(offsets, windowTop) - OVERSCAN);
    end = Math.min(
      items.length,
      findIndexAtOffset(offsets, windowTop + windowH) + 1 + OVERSCAN,
    );
  }
  const paddingTop = virtualize ? offsets[start] ?? 0 : 0;
  const paddingBottom = virtualize ? total - (offsets[end] ?? total) : 0;
  // Pixel scrolls within the same window keep the row elements. A new
  // renderItem (including new active/unread state) must refresh them.
  const rows = useMemo(() => {
    const visible = virtualize ? items.slice(start, end) : items;
    return visible.map((item) => (
      <div
        key={item.key}
        data-flat-kind={item.kind}
        className="w-full min-w-0"
        style={{ height: item.height }}
      >
        {renderItem(item)}
      </div>
    ));
  }, [virtualize, items, start, end, renderItem]);

  const maybeLoadMore = (top: number, h: number) => {
    if (!onEndReached || items.length === 0) return;
    if (top + h >= total - 80) {
      if (!endOnceRef.current) {
        endOnceRef.current = true;
        onEndReached();
      }
    } else {
      endOnceRef.current = false;
    }
  };

  return (
    <div
      ref={ref}
      data-sidebar-list
      data-product-feature={PRODUCT_CAPABILITIES.sessions.id}
      data-virtualized={virtualize ? "true" : "false"}
      className={className}
      onScroll={(e) => {
        const el = e.currentTarget;
        if (virtualize) setScrollTop(el.scrollTop);
        if (onEndReached) maybeLoadMore(el.scrollTop, el.clientHeight);
      }}
    >
      <div className="w-full min-w-0" style={{ paddingTop, paddingBottom }}>
        {rows}
      </div>
    </div>
  );
}
