import { ArrowDown, ArrowUp, ArrowUpDown, Inbox } from "lucide-react";
import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { EmptyState, Skeleton } from "../../components/ui";
import { cn } from "../../lib/utils";

// 配套的 <Pagination/> 已提升为全站原语(components/ui/Pagination.tsx)——
// 翻页是"分页语义"不是"表格语义",用户侧的卡片列表同样要用。
// DataTable 本身留在 admin:用户侧是卡片列表,不需要表格。

export type DataTableSort = {
  key: string;
  dir: "asc" | "desc";
};

export type Column<T> = {
  /** 列 key；无 render 时用作 `row[key]` 取值，也用作表头 React key。 */
  key: string;
  title: ReactNode;
  /** 固定列宽（数字=px 或 CSS 宽度串）。 */
  width?: string | number;
  align?: "left" | "right" | "center";
  /** 是否支持点击表头排序（需配合 DataTable 的 `onSortChange`）。 */
  sortable?: boolean;
  /** 自定义单元渲染；缺省取 `String(row[key])`。 */
  render?: (row: T, index: number) => ReactNode;
  /** 表头附加类。 */
  headClassName?: string;
  /** 单元附加类（如数字列 tabular-nums）。 */
  cellClassName?: string;
};

const alignClass = { left: "text-left", right: "text-right", center: "text-center" } as const;
const alignFlexClass = { left: "justify-start", right: "justify-end", center: "justify-center" } as const;
const SKELETON_WIDTHS = ["max-w-36", "max-w-28", "max-w-32", "max-w-20"] as const;
const INTERACTIVE_ROW_TARGET =
  'button, a, input, select, textarea, label, [role="button"], [role="switch"], [data-row-click-ignore]';

/**
 * Stripe / Linear 级紧凑密度数据表：精雕卡片外框（或 embedded 无外框变体）、吸顶表头、
 * 可选排序原语、横向溢出右侧渐隐线索、细腻行悬停高亮、骨架行、精致空态与防误触行点击/键盘激活。
 */
export function DataTable<T>({
  columns,
  rows,
  rowKey,
  loading,
  skeletonRows = 6,
  empty,
  emptyTitle = "暂无数据",
  emptyHint,
  onRowClick,
  footer,
  variant = "card",
  maxHeight,
  sort,
  onSortChange,
  className,
}: {
  columns: Column<T>[];
  rows: T[];
  rowKey: (row: T, index: number) => string;
  loading?: boolean;
  skeletonRows?: number;
  /** 完整自定义空态节点；给了它则忽略 emptyTitle/emptyHint。 */
  empty?: ReactNode;
  emptyTitle?: string;
  emptyHint?: string;
  onRowClick?: (row: T, index: number) => void;
  /** 可选表格底栏（如分页器/汇总统计），贴合表框底部呈现。 */
  footer?: ReactNode;
  /** `card` 带外框与圆角（默认）；`embedded` 去外框，适合内嵌于 `SectionCard` 防双层套盒。 */
  variant?: "card" | "embedded";
  /** 可选滚动容器最大高度（如 `"60vh"` 或 `"520px"`），开启后表头 `sticky top-0` 真正吸顶。 */
  maxHeight?: string;
  /** 当前受控排序状态。 */
  sort?: DataTableSort | null;
  /** 点击可排序列头时的回调。 */
  onSortChange?: (next: DataTableSort) => void;
  className?: string;
}) {
  const showEmpty = !loading && rows.length === 0;
  const scrollerRef = useRef<HTMLDivElement>(null);
  const [canScrollRight, setCanScrollRight] = useState(false);

  const updateScrollCue = useCallback(() => {
    const el = scrollerRef.current;
    if (!el) return;
    const next = el.scrollLeft + el.clientWidth < el.scrollWidth - 2;
    setCanScrollRight((prev) => (prev === next ? prev : next));
  }, []);

  useEffect(() => {
    const el = scrollerRef.current;
    if (!el) return;
    updateScrollCue();
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(updateScrollCue) : null;
    ro?.observe(el);
    window.addEventListener("resize", updateScrollCue);
    return () => {
      ro?.disconnect();
      window.removeEventListener("resize", updateScrollCue);
    };
  }, [columns.length, rows.length, updateScrollCue]);

  const toggleSort = (key: string) => {
    if (!onSortChange) return;
    const nextDir: "asc" | "desc" = sort?.key === key && sort.dir === "asc" ? "desc" : "asc";
    onSortChange({ key, dir: nextDir });
  };

  return (
    <div
      className={cn(
        variant === "card" ? "oc-surface-card overflow-hidden rounded-xl" : "overflow-hidden",
        className,
      )}
    >
      <div className="relative">
        <div
          ref={scrollerRef}
          onScroll={updateScrollCue}
          style={maxHeight ? { maxHeight } : undefined}
          className={cn("overflow-x-auto", maxHeight && "overflow-y-auto")}
        >
          <table className="w-full border-collapse text-body">
            <thead className="sticky top-0 z-[var(--z-sticky)] bg-sidebar dark:bg-elevated">
              <tr className="border-b border-border">
                {columns.map((c) => {
                  const align = c.align ?? "left";
                  const canSort = Boolean(c.sortable && onSortChange);
                  const isSorted = canSort && sort?.key === c.key;
                  const ariaSort = canSort
                    ? isSorted
                      ? sort?.dir === "asc"
                        ? "ascending"
                        : "descending"
                      : "none"
                    : undefined;
                  return (
                    <th
                      key={c.key}
                      aria-sort={ariaSort}
                      style={c.width ? { width: c.width } : undefined}
                      className={cn(
                        "whitespace-nowrap px-3.5 py-2.5 text-caption font-semibold uppercase tracking-wide text-faint",
                        alignClass[align],
                        c.headClassName,
                      )}
                    >
                      {canSort ? (
                        <button
                          type="button"
                          onClick={() => toggleSort(c.key)}
                          className={cn(
                            "inline-flex w-full items-center gap-1 rounded outline-none transition-colors hover:text-fg focus-visible:ring-2 focus-visible:ring-ring",
                            alignFlexClass[align],
                            isSorted && "text-fg",
                          )}
                        >
                          <span>{c.title}</span>
                          {isSorted ? (
                            sort?.dir === "asc" ? (
                              <ArrowUp size={12.5} aria-hidden="true" className="shrink-0 text-accent" />
                            ) : (
                              <ArrowDown size={12.5} aria-hidden="true" className="shrink-0 text-accent" />
                            )
                          ) : (
                            <ArrowUpDown size={12} aria-hidden="true" className="shrink-0 opacity-55" />
                          )}
                        </button>
                      ) : (
                        c.title
                      )}
                    </th>
                  );
                })}
              </tr>
            </thead>
            <tbody className="divide-y divide-border/60">
              {loading &&
                Array.from({ length: skeletonRows }).map((_, r) => (
                  <tr key={`sk-${r}`}>
                    {columns.map((c, ci) => (
                      <td key={c.key} className="px-3.5 py-3">
                        <Skeleton
                          className={cn(
                            "h-4 w-full",
                            SKELETON_WIDTHS[(r + ci) % SKELETON_WIDTHS.length],
                            c.align === "right" && "ml-auto",
                            c.align === "center" && "mx-auto",
                          )}
                        />
                      </td>
                    ))}
                  </tr>
                ))}

              {!loading &&
                rows.map((row, i) => (
                  <tr
                    key={rowKey(row, i)}
                    onClick={
                      onRowClick
                        ? (event) => {
                            const target = event.target as HTMLElement | null;
                            const interactive = target?.closest?.(INTERACTIVE_ROW_TARGET);
                            if (interactive && interactive !== event.currentTarget) return;
                            onRowClick(row, i);
                          }
                        : undefined
                    }
                    tabIndex={onRowClick ? 0 : undefined}
                    onKeyDown={
                      onRowClick
                        ? (event) => {
                            if (event.currentTarget !== event.target) return;
                            if (event.key !== "Enter" && event.key !== " ") return;
                            event.preventDefault();
                            onRowClick(row, i);
                          }
                        : undefined
                    }
                    className={cn(
                      "transition-colors duration-150",
                      onRowClick
                        ? "cursor-pointer outline-none hover:bg-accent-soft/60 focus-visible:bg-accent-soft/60 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring [@media(hover:none)]:h-11"
                        : "hover:bg-hover/65",
                    )}
                  >
                    {columns.map((c) => (
                      <td
                        key={c.key}
                        className={cn(
                          "px-3.5 py-2.5 text-body text-fg",
                          alignClass[c.align ?? "left"],
                          c.cellClassName,
                        )}
                      >
                        {c.render
                          ? c.render(row, i)
                          : ((row as Record<string, unknown>)[c.key] as ReactNode)}
                      </td>
                    ))}
                  </tr>
                ))}
            </tbody>
          </table>
        </div>
        <div
          aria-hidden="true"
          className={cn(
            "pointer-events-none absolute inset-y-0 right-0 z-[var(--z-sticky)] w-7 bg-gradient-to-l from-surface to-transparent transition-opacity duration-150",
            canScrollRight ? "opacity-100" : "opacity-0",
          )}
        />
      </div>

      {showEmpty &&
        (empty ?? <EmptyState icon={Inbox} title={emptyTitle} hint={emptyHint} />)}

      {footer && (
        <div className="border-t border-border/80 bg-sidebar/40 px-4 py-2.5 dark:bg-elevated/40">
          {footer}
        </div>
      )}
    </div>
  );
}
