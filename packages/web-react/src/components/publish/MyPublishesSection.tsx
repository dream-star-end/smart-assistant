import {
  AlertCircle,
  ArrowDownToLine,
  ChevronRight,
  PencilLine,
  RefreshCw,
  RotateCcw,
  Upload,
} from "lucide-react";
import type { MarketplaceKind, MarketplaceMyPublish } from "../../lib/types";
import { cn } from "../../lib/utils";
import { Alert, Badge, Button, Spinner, formatDate } from "../ui";
import { PUBLISH_KIND_META, resolvePublishStatusMeta } from "./publishHelpers";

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
  variant?: "default" | "compact";
  className?: string;
}

function formatSubmittedDate(iso: string): string {
  const formatted = formatDate(iso, "date");
  if (formatted) return formatted;
  return iso.slice(0, 10);
}

/**
 * 内嵌式「我的社区发布」状态区块，供专家页 / 技能页 / 插件页直接复用。
 * 展示待审、已上架、已驳回（含审核意见）、已下架、已撤销与历史版本，并提供闭环操作按钮。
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
  variant = "default",
  className,
}: MyPublishesSectionProps) {
  const kindMeta = PUBLISH_KIND_META[kind];
  const compact = variant === "compact";
  const summaryOnly = compact && Boolean(onViewAll);
  const anyBusy = Boolean(busyVersionId || busySlug);

  let pendingCount = 0;
  let activeCount = 0;
  let rejectedCount = 0;
  for (const row of items) {
    const statusMeta = resolvePublishStatusMeta(row);
    if (row.status === "pending") pendingCount += 1;
    else if (row.status === "approved" && row.isCurrent && row.listingState === "active") {
      activeCount += 1;
    } else if (statusMeta.isRejected) {
      rejectedCount += 1;
    }
  }

  return (
    <section
      data-testid={`my-publishes-section-${kind}`}
      aria-label={`我的社区${kindMeta.noun}发布`}
      className={cn(
        "rounded-xl border border-border bg-surface",
        compact ? "p-3" : "p-4",
        className,
      )}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <h3 className={cn("font-semibold text-fg", compact ? "text-body" : "text-section")}>
            我的社区发布
          </h3>
          {items.length > 0 && (
            <Badge tone="neutral" size="sm">
              {items.length}
            </Badge>
          )}
          {pendingCount > 0 && (
            <Badge tone="warning" size="sm">
              审核中 {pendingCount}
            </Badge>
          )}
          {activeCount > 0 && (
            <Badge tone="success" size="sm">
              已上架 {activeCount}
            </Badge>
          )}
          {rejectedCount > 0 && (
            <Badge tone="danger" size="sm">
              已驳回 {rejectedCount}
            </Badge>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {!summaryOnly && onRefresh && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={loading}
              onClick={onRefresh}
              aria-label="刷新发布记录"
            >
              <RefreshCw
                size={13}
                aria-hidden="true"
                className={cn(loading && "animate-spin")}
              />
              <span>刷新</span>
            </Button>
          )}
          {onPublishNew && (
            <Button
              type="button"
              variant={summaryOnly ? "ghost" : "secondary"}
              size="sm"
              onClick={onPublishNew}
            >
              <Upload size={13} aria-hidden="true" />
              <span>{kindMeta.publishActionLabel}</span>
            </Button>
          )}
          {summaryOnly && onViewAll && (
            <Button
              type="button"
              variant="secondary"
              size="sm"
              data-testid={`my-publishes-view-all-${kind}`}
              onClick={onViewAll}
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

      {summaryOnly ? null : loading && items.length === 0 ? (
        <div className="mt-3 flex items-center gap-2 py-4 text-meta text-muted">
          <Spinner size={14} />
          <span>正在加载发布记录…</span>
        </div>
      ) : !error && items.length === 0 ? (
        <div
          className={cn(
            "mt-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-dashed border-border/80 bg-hover/35 text-meta text-muted",
            compact ? "px-3 py-2.5" : "px-3.5 py-3",
          )}
        >
          <span>{kindMeta.emptyText}，提交审核通过后即可分享给社区用户。</span>
          {onPublishNew && (
            <Button type="button" variant="ghost" size="sm" onClick={onPublishNew}>
              立即发布
            </Button>
          )}
        </div>
      ) : items.length > 0 ? (
        <ul
          className={cn(
            "mt-3 divide-y divide-border/70 rounded-lg border border-border/70",
            compact ? "bg-surface" : "bg-surface",
          )}
        >
          {items.map((row) => {
            const meta = resolvePublishStatusMeta(row);
            const note = (row.reviewNote ?? "").trim();
            const showNote = Boolean(note);
            const noteUrgent = meta.isRejected || row.listingState === "revoked";
            const withdrawing = busyVersionId === row.versionId;
            const unlisting = busySlug === row.slug;

            return (
              <li
                key={row.versionId}
                data-testid={`my-publish-row-${row.versionId}`}
                className={cn(
                  "flex flex-col gap-2",
                  compact ? "px-3 py-2.5" : "px-3.5 py-3",
                )}
              >
                <div
                  className={cn(
                    "flex flex-wrap items-start justify-between gap-2",
                    compact && "flex-col sm:flex-row sm:items-center",
                  )}
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="truncate text-body font-medium text-fg">{row.name}</span>
                      <Badge tone={meta.tone} size="sm">
                        {meta.label}
                      </Badge>
                      <span className="rounded bg-hover px-1.5 py-0.5 font-mono text-caption text-muted">
                        v{row.version}
                      </span>
                    </div>
                    <div className="mt-0.5 flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-caption text-muted">
                      <span className="font-mono">{row.slug}</span>
                      <span>提交于 {formatSubmittedDate(row.createdAt)}</span>
                    </div>
                  </div>

                  <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                    {meta.canWithdraw && onWithdraw && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        loading={withdrawing}
                        disabled={anyBusy}
                        onClick={() => onWithdraw(row)}
                      >
                        <RotateCcw size={13} aria-hidden="true" />
                        <span>撤回</span>
                      </Button>
                    )}

                    {meta.canPublishNewVersion && onEditAndResubmit && (
                      <Button
                        type="button"
                        variant="secondary"
                        size="sm"
                        disabled={anyBusy}
                        onClick={() => onEditAndResubmit(row)}
                      >
                        <Upload size={13} aria-hidden="true" />
                        <span>发布新版本</span>
                      </Button>
                    )}

                    {meta.canUnlist && onUnlist && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        loading={unlisting}
                        disabled={anyBusy}
                        onClick={() => onUnlist(row)}
                      >
                        <ArrowDownToLine size={13} aria-hidden="true" />
                        <span>下架</span>
                      </Button>
                    )}

                    {meta.canResubmit && onEditAndResubmit && (
                      <Button
                        type="button"
                        variant="secondary"
                        size="sm"
                        disabled={anyBusy}
                        onClick={() => onEditAndResubmit(row)}
                      >
                        <PencilLine size={13} aria-hidden="true" />
                        <span>修改重发</span>
                      </Button>
                    )}
                  </div>
                </div>

                {showNote && (
                  <div
                    className={cn(
                      "flex items-start gap-1.5 rounded-md px-2.5 py-1.5 text-caption leading-relaxed",
                      noteUrgent
                        ? "border border-danger/25 bg-danger-soft/60 text-danger"
                        : "border border-border/60 bg-hover/60 text-muted",
                    )}
                  >
                    <AlertCircle size={13} aria-hidden="true" className="mt-0.5 shrink-0" />
                    <span className="min-w-0 break-words">
                      <span className="font-medium">
                        {meta.isWithdrawn ? "撤销说明：" : "审核理由："}
                      </span>
                      {note}
                    </span>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      ) : null}
    </section>
  );
}
