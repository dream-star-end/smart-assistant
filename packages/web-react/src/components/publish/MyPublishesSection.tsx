import { ChevronRight, Globe, Upload } from "lucide-react";
import { type ReactNode, useMemo, useState } from "react";
import { useHorizontalScrollFade } from "../../hooks/useHorizontalScrollFade";
import type { MarketplaceKind, MarketplaceMyPublish } from "../../lib/types";
import { cn } from "../../lib/utils";
import { Alert, Button, EmptyState, Spinner } from "../ui";
import { PUBLISH_KIND_META, groupPublishesBySlug, resolvePublishStatusMeta, type PublishSlugGroup } from "./publishHelpers";

import { StatusPill, PublishGroupCard } from "./PublishGroupCard";
export { PublishStatusBadge } from "./PublishGroupCard";
export { buildPublishGroupMap } from "../../lib/publishHelpers";

export interface MyPublishesSectionProps {
  kind: MarketplaceKind;
  items: readonly MarketplaceMyPublish[];
  loading?: boolean;
  error?: string | null;
  busyVersionId?: string | null;
  busySlug?: string | null;
  onRefresh?: () => void;
  onPublishNew?: () => void;
  onEditAndResubmit?: (row: MarketplaceMyPublish) => void;
  onWithdraw?: (row: MarketplaceMyPublish) => void;
  onUnlist?: (row: MarketplaceMyPublish) => void;
  onViewAll?: () => void;
  /** 可选自定义图标渲染器（如插件域传入 PluginBrandIcon，严守 F4 模块边界）。 */
  renderItemIcon?: (row: MarketplaceMyPublish, size: "sm" | "md") => ReactNode;
  variant?: "default" | "compact";
  className?: string;
}

type StatusFilterId = "all" | "active" | "pending" | "rejected" | "other";

function groupMatchesFilter(group: PublishSlugGroup, filter: StatusFilterId): boolean {
  if (filter === "all") return true;
  const visibleRows = [group.primary, ...group.inFlight];
  if (filter === "pending") {
    return visibleRows.some((r) => r.status === "pending");
  }
  if (filter === "rejected") {
    return visibleRows.some((r) => resolvePublishStatusMeta(r).isRejected);
  }
  if (filter === "active") {
    return (
      group.primary.status === "approved" &&
      group.primary.isCurrent &&
      group.primary.listingState === "active"
    );
  }
  return !visibleRows.some((r) => {
    const m = resolvePublishStatusMeta(r);
    return (
      r.status === "pending" ||
      m.isRejected ||
      (r.status === "approved" && r.isCurrent && r.listingState === "active")
    );
  });
}

/**
 * 统一「我的社区发布」区块，供专家页 / 技能页 / 插件页复用。
 * 按作品（slug）聚合展示独立圆角卡片，历史版本与常规通过备注按需折叠，驳回/待审态首屏高亮直达操作。
 */
export function MyPublishesSection({
  kind,
  items,
  loading = false,
  error = null,
  busyVersionId = null,
  busySlug = null,
  onRefresh,
  onPublishNew,
  onEditAndResubmit,
  onWithdraw,
  onUnlist,
  onViewAll,
  renderItemIcon,
  variant = "default",
  className,
}: MyPublishesSectionProps) {
  const kindMeta = PUBLISH_KIND_META[kind];
  const compact = variant === "compact";
  const summaryOnly = compact && Boolean(onViewAll);
  const anyBusy = Boolean(busyVersionId || busySlug);
  const [statusFilter, setStatusFilter] = useState<StatusFilterId>("all");

  const groups = useMemo(() => groupPublishesBySlug(items), [items]);

  const { pendingCount, activeCount, rejectedCount, otherCount } = useMemo(() => {
    let pending = 0;
    let active = 0;
    let rejected = 0;
    for (const row of items) {
      const statusMeta = resolvePublishStatusMeta(row);
      if (row.status === "pending") pending += 1;
      else if (row.status === "approved" && row.isCurrent && row.listingState === "active") {
        active += 1;
      } else if (statusMeta.isRejected) {
        rejected += 1;
      }
    }
    const other = groups.filter((g) => groupMatchesFilter(g, "other")).length;
    return {
      pendingCount: pending,
      activeCount: active,
      rejectedCount: rejected,
      otherCount: other,
    };
  }, [groups, items]);

  const statusFilterPills = useMemo(() => {
    const activeGroupCount = groups.filter((g) => groupMatchesFilter(g, "active")).length;
    const pendingGroupCount = groups.filter((g) => groupMatchesFilter(g, "pending")).length;
    const rejectedGroupCount = groups.filter((g) => groupMatchesFilter(g, "rejected")).length;
    const buckets: Array<{ id: StatusFilterId; label: string; count: number }> = [];
    if (activeGroupCount > 0) buckets.push({ id: "active", label: "已上架", count: activeGroupCount });
    if (pendingGroupCount > 0) buckets.push({ id: "pending", label: "审核中", count: pendingGroupCount });
    if (rejectedGroupCount > 0) buckets.push({ id: "rejected", label: "已驳回", count: rejectedGroupCount });
    if (otherCount > 0) buckets.push({ id: "other", label: "已下架/其他", count: otherCount });
    if (buckets.length < 2) return [];
    return [{ id: "all" as const, label: "全部", count: groups.length }, ...buckets];
  }, [groups, otherCount]);

  const effectiveFilter: StatusFilterId = statusFilterPills.some((p) => p.id === statusFilter)
    ? statusFilter
    : "all";

  const visibleGroups = useMemo(
    () =>
      effectiveFilter === "all"
        ? groups
        : groups.filter((group) => groupMatchesFilter(group, effectiveFilter)),
    [effectiveFilter, groups],
  );

  const statusFilterFade = useHorizontalScrollFade<HTMLFieldSetElement>(
    statusFilterPills.map((p) => `${p.id}:${p.count}`).join("|"),
  );

  // 单行概览模式（用于「我的专家 → 全部」顶部收口）
  if (summaryOnly) {
    return (
      <section
        data-testid={`my-publishes-section-${kind}`}
        aria-label={`我的社区${kindMeta.noun}发布`}
        className={cn("oc-skill-store-card px-4 py-3", className)}
      >
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex min-w-0 flex-wrap items-center gap-2.5">
            <span
              aria-hidden="true"
              className="oc-skill-mine-icon-box inline-flex size-8 shrink-0 items-center justify-center rounded-xl"
            >
              <Globe size={15} strokeWidth={1.85} />
            </span>

            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <h3 className="text-body font-semibold tracking-tight text-fg">我的社区发布</h3>
              {activeCount > 0 && <StatusPill tone="success" label={`已上架 ${activeCount}`} />}
              {pendingCount > 0 && <StatusPill tone="warning" label={`审核中 ${pendingCount}`} />}
              {rejectedCount > 0 && <StatusPill tone="danger" label={`已驳回 ${rejectedCount}`} />}
              {groups.length > 0 &&
                activeCount === 0 &&
                pendingCount === 0 &&
                rejectedCount === 0 && (
                  <StatusPill tone="neutral" label={`${groups.length} 个作品`} />
                )}
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            {onPublishNew && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                shape="pill"
                onClick={onPublishNew}
                className="h-8 px-3 text-caption text-muted hover:text-fg"
              >
                <Upload size={12.5} aria-hidden="true" />
                <span>{kindMeta.publishActionLabel}</span>
              </Button>
            )}
            {onViewAll && (
              <Button
                type="button"
                variant="secondary"
                size="sm"
                shape="pill"
                data-testid={`my-publishes-view-all-${kind}`}
                onClick={onViewAll}
                className="h-8 px-3 text-caption"
              >
                <span>查看全部</span>
                <ChevronRight size={13} aria-hidden="true" />
              </Button>
            )}
          </div>
        </div>

        {error && (
          <Alert
            tone="danger"
            density="compact"
            className="mt-3"
            action={
              onRefresh ? (
                <Button type="button" variant="ghost" size="sm" onClick={onRefresh}>
                  重试
                </Button>
              ) : undefined
            }
          >
            {error}
          </Alert>
        )}
      </section>
    );
  }

  const isEmptyState = !loading && !error && items.length === 0;
  const showToolbar = compact || groups.length > 0 || Boolean(error) || loading;

  return (
    <section
      data-testid={`my-publishes-section-${kind}`}
      aria-label={`我的社区${kindMeta.noun}发布`}
      className={cn(compact ? "flex flex-col gap-3" : "flex flex-col gap-3.5", className)}
    >
      {/* 轻量顶栏：去掉外层大卡套卡与显眼刷新按钮，聚焦状态计数与轻胶囊发布入口 */}
      {showToolbar && (
        <div className="flex flex-wrap items-center justify-between gap-2 px-0.5">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            {compact && (
              <h3 className="text-body font-semibold tracking-tight text-fg">我的社区发布</h3>
            )}
            {groups.length > 0 && (
              <span className="text-caption font-medium tabular-nums text-muted">
                共 {groups.length} 个作品
              </span>
            )}
            {pendingCount > 0 && (
              <StatusPill tone="warning" label={`审核中 ${pendingCount}`} size="xs" />
            )}
            {activeCount > 0 && (
              <StatusPill tone="success" label={`已上架 ${activeCount}`} size="xs" />
            )}
            {rejectedCount > 0 && (
              <StatusPill tone="danger" label={`已驳回 ${rejectedCount}`} size="xs" />
            )}
          </div>

          {onPublishNew && (
            <Button
              type="button"
              variant="secondary"
              size="sm"
              shape="pill"
              onClick={onPublishNew}
              className="h-7 gap-1.5 px-3 text-caption font-medium shadow-none"
            >
              <Upload size={12} aria-hidden="true" />
              <span>{kindMeta.publishActionLabel}</span>
            </Button>
          )}
        </div>
      )}

      {/* 多状态时按需提供轻量化状态筛选胶囊 */}
      {!compact && statusFilterPills.length > 0 && (
        <fieldset
          ref={statusFilterFade.ref}
          aria-label="按发布状态筛选"
          data-testid={`my-publishes-status-filters-${kind}`}
          data-scroll-fade={statusFilterFade.edge}
          onScroll={statusFilterFade.syncEdge}
          style={statusFilterFade.maskStyle}
          className="no-scrollbar m-0 flex items-center gap-1.5 overflow-x-auto overscroll-x-contain border-0 p-0 pb-0.5"
        >
          {statusFilterPills.map((pill) => {
            const active = effectiveFilter === pill.id;
            return (
              <button
                key={pill.id}
                type="button"
                aria-pressed={active}
                onClick={() => setStatusFilter(pill.id)}
                className={cn(
                  "inline-flex shrink-0 items-center gap-1.5 rounded-full px-3 py-1 text-caption font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring",
                  active
                    ? "bg-primary text-primary-fg"
                    : "bg-surface text-muted ring-1 ring-inset ring-border/70 hover:bg-hover hover:text-fg",
                )}
              >
                <span>{pill.label}</span>
                <span
                  className={cn(
                    "tabular-nums",
                    active ? "text-primary-fg/80" : "text-muted/80",
                  )}
                >
                  {pill.count}
                </span>
              </button>
            );
          })}
        </fieldset>
      )}

      {error && (
        <Alert
          tone="danger"
          density="compact"
          action={
            onRefresh ? (
              <Button type="button" variant="ghost" size="sm" onClick={onRefresh}>
                重试
              </Button>
            ) : undefined
          }
        >
          {error}
        </Alert>
      )}

      {loading && items.length === 0 ? (
        <div
          className={cn(
            "flex items-center justify-center gap-2 py-8 text-meta text-muted",
            !compact &&
              (kind === "connector" ? "oc-plugin-card rounded-xl" : "oc-skill-store-card"),
          )}
        >
          <Spinner size={14} />
          <span>正在加载发布记录…</span>
        </div>
      ) : isEmptyState ? (
        compact ? (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-dashed border-border/80 bg-hover/30 px-3.5 py-3 text-meta text-muted">
            <span>{kindMeta.emptyText}，提交审核通过后即可分享给社区用户。</span>
            {onPublishNew && (
              <Button type="button" variant="ghost" size="sm" shape="pill" onClick={onPublishNew}>
                立即发布
              </Button>
            )}
          </div>
        ) : (
          <div
            className={cn(
              "py-10",
              kind === "connector" ? "oc-plugin-card rounded-xl" : "oc-skill-store-card",
            )}
          >
            <EmptyState
              icon={Globe}
              title={kindMeta.emptyText}
              hint="将你的作品发布到社区，审核通过后就能分享给更多用户使用与复用。"
              action={
                onPublishNew ? (
                  <Button type="button" variant="primary" size="sm" shape="pill" onClick={onPublishNew}>
                    <Upload size={13} aria-hidden="true" />
                    <span>立即发布</span>
                  </Button>
                ) : undefined
              }
            />
          </div>
        )
      ) : visibleGroups.length > 0 ? (
        <div className={cn("flex flex-col", compact ? "gap-2.5" : "gap-3")}>
          {visibleGroups.map((group) => (
            <PublishGroupCard
              key={group.slug}
              kind={kind}
              group={group}
              compact={compact}
              anyBusy={anyBusy}
              busyVersionId={busyVersionId}
              busySlug={busySlug}
              onWithdraw={onWithdraw}
              onEditAndResubmit={onEditAndResubmit}
              onUnlist={onUnlist}
              renderItemIcon={renderItemIcon}
            />
          ))}
        </div>
      ) : null}
    </section>
  );
}
