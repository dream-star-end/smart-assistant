import type { LucideIcon } from "lucide-react";
import type { ReactNode } from "react";
import { cn } from "../../lib/utils";
import { EmptyState } from "./Panel";
import { Spinner } from "./Spinner";

export interface WorkspaceCatalogEmptyConfig {
  icon: LucideIcon;
  title: string;
  hint?: string;
  action?: ReactNode;
  wrapperClassName?: string;
  testId?: string;
}

export interface WorkspaceCatalogGridProps<T> {
  items: readonly T[];
  getKey: (item: T) => string;
  renderItem: (item: T) => ReactNode;
  /** Responsive column presets matching the three workspaces. */
  columns?: "two" | "four";
  /** Container tag for semantic HTML parity ("ul" or "section"). */
  as?: "ul" | "section";
  ariaLabel?: string;
  gridTestId?: string;
  gridClassName?: string;
  loading?: boolean;
  loadingFallback?: ReactNode;
  loadingTestId?: string;
  loadingText?: string;
  loadingWrapperClassName?: string;
  error?: ReactNode;
  empty?: WorkspaceCatalogEmptyConfig;
  footer?: ReactNode;
  className?: string;
}

const GRID_COLUMNS_CLASS: Record<"two" | "four", string> = {
  two: "grid grid-cols-1 gap-3 md:grid-cols-2 md:gap-3.5",
  four: "grid grid-cols-1 gap-2.5 sm:grid-cols-2 sm:gap-3.5 lg:grid-cols-3 xl:grid-cols-4",
};

/**
 * 三大工作区统一的卡片栅格与状态机容器（error / loading / empty / grid + footer）。
 */
export function WorkspaceCatalogGrid<T>({
  items,
  getKey,
  renderItem,
  columns = "two",
  as = "ul",
  ariaLabel,
  gridTestId,
  gridClassName,
  loading = false,
  loadingFallback,
  loadingTestId,
  loadingText = "正在加载…",
  loadingWrapperClassName,
  error,
  empty,
  footer,
  className,
}: WorkspaceCatalogGridProps<T>) {
  const renderedItems = items.map((item) => (
    <GridItemKey key={getKey(item)}>{renderItem(item)}</GridItemKey>
  ));

  const body = loading ? (
    loadingFallback ?? (
      <div
        data-testid={loadingTestId}
        className={cn(
          "oc-skill-store-card flex items-center justify-center gap-2 py-8 text-body text-muted",
          loadingWrapperClassName,
        )}
      >
        <Spinner size={16} />
        <span>{loadingText}</span>
      </div>
    )
  ) : items.length === 0 && empty ? (
    <div
      data-testid={empty.testId}
      className={empty.wrapperClassName ?? "rounded-[18px] border border-border bg-surface py-10"}
    >
      <EmptyState icon={empty.icon} title={empty.title} hint={empty.hint} action={empty.action} />
    </div>
  ) : items.length > 0 ? (
    as === "section" ? (
      <section
        aria-label={ariaLabel}
        data-testid={gridTestId}
        className={cn(GRID_COLUMNS_CLASS[columns], gridClassName)}
      >
        {renderedItems}
      </section>
    ) : (
      <ul
        aria-label={ariaLabel}
        data-testid={gridTestId}
        className={cn(GRID_COLUMNS_CLASS[columns], gridClassName)}
      >
        {renderedItems}
      </ul>
    )
  ) : null;

  if (!error && !footer && !className) {
    return <>{body}</>;
  }

  return (
    <div className={cn("flex flex-col gap-4", className)}>
      {error}
      {body}
      {!loading && items.length > 0 && footer}
    </div>
  );
}

function GridItemKey({ children }: { children: ReactNode }) {
  return <>{children}</>;
}
