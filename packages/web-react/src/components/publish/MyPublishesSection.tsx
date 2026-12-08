import {
  AlertCircle,
  ArrowDownToLine,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Globe,
  History,
  PencilLine,
  Plug,
  RotateCcw,
  Upload,
} from "lucide-react";
import { type CSSProperties, type ReactNode, useMemo, useState } from "react";
import { useHorizontalScrollFade } from "../../hooks/useHorizontalScrollFade";
import type { MarketplaceKind, MarketplaceMyPublish } from "../../lib/types";
import { cn } from "../../lib/utils";
import { SkillAppIcon } from "../manage/skillDetail/SkillIcons";
import { Alert, Button, EmptyState, Spinner, formatDate } from "../ui";
import { ExpertAvatar } from "../ui/ExpertAvatar";
import {
  PUBLISH_KIND_META,
  groupPublishesBySlug,
  resolvePublishStatusMeta,
  type PublishSlugGroup,
  type PublishStatusMeta,
  type PublishStatusTone,
} from "./publishHelpers";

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

/** 按作品 slug 建立发布分组索引，供「我的技能 / 我的专家 / 我的插件」卡片展示轻量社区发布状态徽章。 */
export function buildPublishGroupMap(
  items: readonly MarketplaceMyPublish[],
): Map<string, PublishSlugGroup> {
  const map = new Map<string, PublishSlugGroup>();
  for (const group of groupPublishesBySlug(items)) {
    map.set(group.slug, group);
  }
  return map;
}

type StatusFilterId = "all" | "active" | "pending" | "rejected" | "other";

const STATUS_PILL_STYLES: Record<PublishStatusTone, { pill: string; dot: string }> = {
  success: { pill: "bg-success-soft text-success", dot: "bg-success" },
  warning: { pill: "bg-warning-soft text-warning", dot: "bg-warning" },
  danger: { pill: "bg-danger-soft text-danger", dot: "bg-danger" },
  info: { pill: "bg-info-soft text-info", dot: "bg-info" },
  neutral: { pill: "bg-hover text-muted", dot: "bg-muted/60" },
};

function formatSubmittedDate(iso: string): string {
  const formatted = formatDate(iso, "date");
  if (formatted) return formatted;
  return iso.slice(0, 10);
}

function isUrgentReviewNote(row: MarketplaceMyPublish, meta: PublishStatusMeta): boolean {
  return meta.isRejected || row.listingState === "revoked";
}

function StatusPill({
  tone,
  label,
  size = "xs",
  testId,
}: {
  tone: PublishStatusTone;
  label: string;
  size?: "sm" | "xs";
  testId?: string;
}) {
  const style = STATUS_PILL_STYLES[tone];
  return (
    <span
      data-testid={testId}
      className={cn(
        "inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-full font-medium tabular-nums",
        size === "xs" ? "px-2 py-0.5 text-micro" : "px-2.5 py-0.5 text-caption",
        style.pill,
      )}
    >
      <span aria-hidden="true" className={cn("size-1.5 shrink-0 rounded-full", style.dot)} />
      <span>{label}</span>
    </span>
  );
}

/**
 * 轻量社区发布状态徽章：嵌入「我的技能 / 我的专家 / 我的插件」普通卡片标签行，
 * 替代旧版「全部」Tab 顶部的厚重卡套卡大面板。纯 span 渲染，确保零嵌套 button。
 */
export function PublishStatusBadge({
  group,
  slug,
}: {
  group: PublishSlugGroup;
  slug?: string;
}) {
  const primary = group.primary;
  const meta = resolvePublishStatusMeta(primary);
  const label =
    meta.canUnlist && primary.version ? `${meta.label} v${primary.version}` : meta.label;
  return (
    <StatusPill
      tone={meta.tone}
      label={label}
      size="xs"
      testId={slug ? `my-publish-status-badge-${slug}` : undefined}
    />
  );
}

function PublishItemIcon({
  kind,
  row,
  compact,
  renderItemIcon,
}: {
  kind: MarketplaceKind;
  row: MarketplaceMyPublish;
  compact: boolean;
  renderItemIcon?: (row: MarketplaceMyPublish, size: "sm" | "md") => ReactNode;
}) {
  const size = compact ? "sm" : "md";
  if (renderItemIcon) {
    return <>{renderItemIcon(row, size)}</>;
  }
  if (kind === "agent") {
    return <ExpertAvatar slug={row.slug} name={row.name} size={compact ? 36 : 44} shape="circle" />;
  }
  if (kind === "skill") {
    return <SkillAppIcon skill={{ name: row.slug, description: row.name }} size={size} />;
  }
  return (
    <span
      aria-hidden="true"
      data-publish-connector-icon={size}
      style={{ "--skill-hue": "var(--accent)" } as CSSProperties}
      className={cn(
        "oc-skill-badge inline-flex shrink-0 select-none items-center justify-center",
        compact ? "size-9 rounded-lg" : "size-11 rounded-xl",
      )}
    >
      <Plug size={compact ? 16 : 19} strokeWidth={1.8} />
    </span>
  );
}

interface RowActionsProps {
  row: MarketplaceMyPublish;
  meta: PublishStatusMeta;
  anyBusy: boolean;
  busyVersionId: string | null;
  busySlug: string | null;
  onWithdraw?: (row: MarketplaceMyPublish) => void;
  onEditAndResubmit?: (row: MarketplaceMyPublish) => void;
  onUnlist?: (row: MarketplaceMyPublish) => void;
  compact?: boolean;
}

function PublishRowActions({
  row,
  meta,
  anyBusy,
  busyVersionId,
  busySlug,
  onWithdraw,
  onEditAndResubmit,
  onUnlist,
  compact = false,
}: RowActionsProps) {
  const withdrawing = busyVersionId === row.versionId;
  const unlisting = busySlug === row.slug;
  const hasAny =
    (meta.canWithdraw && Boolean(onWithdraw)) ||
    (meta.canPublishNewVersion && Boolean(onEditAndResubmit)) ||
    (meta.canUnlist && Boolean(onUnlist)) ||
    (meta.canResubmit && Boolean(onEditAndResubmit));

  if (!hasAny) return null;

  return (
    <div className="flex shrink-0 flex-wrap items-center gap-1.5">
      {meta.canWithdraw && onWithdraw && (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          shape="pill"
          loading={withdrawing}
          disabled={anyBusy}
          onClick={() => onWithdraw(row)}
          className={cn(
            "text-caption font-medium text-muted hover:text-fg",
            compact ? "h-7 px-2" : "h-7 px-2.5",
          )}
        >
          <RotateCcw size={12} aria-hidden="true" />
          <span>撤回</span>
        </Button>
      )}

      {meta.canPublishNewVersion && onEditAndResubmit && (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          shape="pill"
          disabled={anyBusy}
          onClick={() => onEditAndResubmit(row)}
          className={cn(
            "bg-hover/85 text-caption font-medium text-fg hover:bg-active",
            compact ? "h-7 px-2.5" : "h-7 px-3",
          )}
        >
          <Upload size={12} aria-hidden="true" />
          <span>发布新版本</span>
        </Button>
      )}

      {meta.canUnlist && onUnlist && (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          shape="pill"
          loading={unlisting}
          disabled={anyBusy}
          onClick={() => onUnlist(row)}
          className={cn(
            "text-caption font-medium text-muted hover:bg-danger-soft/60 hover:text-danger",
            compact ? "h-7 px-2" : "h-7 px-2.5",
          )}
        >
          <ArrowDownToLine size={12} aria-hidden="true" />
          <span>下架</span>
        </Button>
      )}

      {meta.canResubmit && onEditAndResubmit && (
        <Button
          type="button"
          variant={meta.isRejected ? "primary" : "ghost"}
          size="sm"
          shape="pill"
          disabled={anyBusy}
          onClick={() => onEditAndResubmit(row)}
          className={cn(
            "text-caption font-medium",
            !meta.isRejected && "bg-hover/85 text-fg hover:bg-active",
            compact ? "h-7 px-2.5" : "h-7 px-3",
          )}
        >
          <PencilLine size={12} aria-hidden="true" />
          <span>修改重发</span>
        </Button>
      )}
    </div>
  );
}

function UrgentReviewCallout({
  row,
  meta,
  note,
}: {
  row: MarketplaceMyPublish;
  meta: PublishStatusMeta;
  note: string;
}) {
  return (
    <div
      data-testid={`my-publish-urgent-note-${row.versionId}`}
      className="mt-3 flex items-start gap-2 rounded-xl border border-danger/20 bg-danger-soft/45 px-3.5 py-2.5 text-caption leading-relaxed text-danger"
    >
      <AlertCircle size={14} aria-hidden="true" className="mt-0.5 shrink-0" />
      <span className="min-w-0 break-words">
        <span className="font-semibold">
          {meta.isWithdrawn ? "撤销说明：" : "驳回原因："}
        </span>
        {note}
      </span>
    </div>
  );
}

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

interface PublishGroupCardProps {
  kind: MarketplaceKind;
  group: PublishSlugGroup;
  compact: boolean;
  anyBusy: boolean;
  busyVersionId: string | null;
  busySlug: string | null;
  onWithdraw?: (row: MarketplaceMyPublish) => void;
  onEditAndResubmit?: (row: MarketplaceMyPublish) => void;
  onUnlist?: (row: MarketplaceMyPublish) => void;
  renderItemIcon?: (row: MarketplaceMyPublish, size: "sm" | "md") => ReactNode;
}

function PublishGroupCard({
  kind,
  group,
  compact,
  anyBusy,
  busyVersionId,
  busySlug,
  onWithdraw,
  onEditAndResubmit,
  onUnlist,
  renderItemIcon,
}: PublishGroupCardProps) {
  const [historyOpen, setHistoryOpen] = useState(false);
  const [noteOpen, setNoteOpen] = useState(false);

  const primary = group.primary;
  const primaryMeta = resolvePublishStatusMeta(primary);
  const primaryNote = (primary.reviewNote ?? "").trim();
  const primaryNoteUrgent = Boolean(primaryNote) && isUrgentReviewNote(primary, primaryMeta);
  const hasQuietPrimaryNote = Boolean(primaryNote) && !primaryNoteUrgent;
  const hasFooter = group.history.length > 0 || hasQuietPrimaryNote;
  const dateVerb = primaryMeta.canUnlist ? "更新于" : "提交于";
  const showSlug = Boolean(
    primary.slug && primary.slug.trim().toLowerCase() !== primary.name.trim().toLowerCase(),
  );
  const hasPrimaryActions =
    (primaryMeta.canWithdraw && Boolean(onWithdraw)) ||
    (primaryMeta.canPublishNewVersion && Boolean(onEditAndResubmit)) ||
    (primaryMeta.canUnlist && Boolean(onUnlist)) ||
    (primaryMeta.canResubmit && Boolean(onEditAndResubmit));

  return (
    <article
      data-testid={`my-publish-group-${group.slug}`}
      className={cn(
        kind === "connector"
          ? "oc-plugin-card overflow-hidden rounded-[18px]"
          : "oc-skill-store-card overflow-hidden",
      )}
    >
      {/* 主版本行：与普通技能 / 专家 / 插件卡片保持统一单层浮卡与图标语言 */}
      <div
        data-testid={`my-publish-row-${primary.versionId}`}
        className={cn(compact ? "px-3.5 py-3" : "px-4 py-3.5")}
      >
        <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center sm:justify-between sm:gap-3.5">
          <div className="flex min-w-0 flex-1 items-center gap-3.5">
            <PublishItemIcon
              kind={kind}
              row={primary}
              compact={compact}
              renderItemIcon={renderItemIcon}
            />

            <div className="flex min-w-0 flex-1 flex-col gap-0.5">
              <div className="flex flex-wrap items-center gap-1.5">
                <span
                  className={cn(
                    "truncate font-semibold leading-snug tracking-tight text-fg",
                    compact ? "text-body" : "text-title",
                  )}
                >
                  {primary.name}
                </span>
                <StatusPill tone={primaryMeta.tone} label={primaryMeta.label} size="xs" />
                <span className="inline-flex shrink-0 items-center rounded-md bg-hover px-1.5 py-0.5 font-mono text-micro font-medium text-muted">
                  v{primary.version}
                </span>
              </div>

              <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-meta leading-relaxed text-muted">
                {showSlug && (
                  <>
                    <span className="font-mono text-caption text-muted/85">{primary.slug}</span>
                    <span aria-hidden="true" className="text-border-strong">
                      ·
                    </span>
                  </>
                )}
                <span>
                  {dateVerb} {formatSubmittedDate(primary.createdAt)}
                </span>
                {group.history.length > 0 && (
                  <>
                    <span aria-hidden="true" className="text-border-strong">
                      ·
                    </span>
                    <span className="tabular-nums">共 {group.totalVersions} 个版本</span>
                  </>
                )}
              </div>
            </div>
          </div>

          {hasPrimaryActions && (
            <div className="border-t border-border/40 pt-2 sm:border-t-0 sm:pt-0">
              <PublishRowActions
                row={primary}
                meta={primaryMeta}
                anyBusy={anyBusy}
                busyVersionId={busyVersionId}
                busySlug={busySlug}
                onWithdraw={onWithdraw}
                onEditAndResubmit={onEditAndResubmit}
                onUnlist={onUnlist}
                compact={compact}
              />
            </div>
          )}
        </div>

        {primaryNoteUrgent && (
          <UrgentReviewCallout row={primary} meta={primaryMeta} note={primaryNote} />
        )}
      </div>

      {/* 同作品在途子版本（如已上架作品同时提交了待审/驳回的新版本） */}
      {group.inFlight.length > 0 && (
        <div className="divide-y divide-border/50 border-t border-border/50 bg-hover/25">
          {group.inFlight.map((row) => {
            const meta = resolvePublishStatusMeta(row);
            const note = (row.reviewNote ?? "").trim();
            const noteUrgent = Boolean(note) && isUrgentReviewNote(row, meta);

            return (
              <div
                key={row.versionId}
                data-testid={`my-publish-row-${row.versionId}`}
                className={cn(compact ? "px-3.5 py-2.5" : "px-4 py-3 sm:px-5")}
              >
                <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                  <div className="flex min-w-0 flex-wrap items-center gap-2 text-caption">
                    <span className="font-medium text-fg/85">新版本提交</span>
                    <span className="rounded-md bg-surface px-1.5 py-0.5 font-mono text-micro font-medium text-muted ring-1 ring-inset ring-border/60">
                      v{row.version}
                    </span>
                    <StatusPill tone={meta.tone} label={meta.label} size="xs" />
                    <span className="text-muted">
                      提交于 {formatSubmittedDate(row.createdAt)}
                    </span>
                  </div>

                  <PublishRowActions
                    row={row}
                    meta={meta}
                    anyBusy={anyBusy}
                    busyVersionId={busyVersionId}
                    busySlug={busySlug}
                    onWithdraw={onWithdraw}
                    onEditAndResubmit={onEditAndResubmit}
                    onUnlist={onUnlist}
                    compact
                  />
                </div>

                {noteUrgent && <UrgentReviewCallout row={row} meta={meta} note={note} />}
              </div>
            );
          })}
        </div>
      )}

      {/* 底部低干扰折叠栏：历史版本 & 常规审核记录 */}
      {hasFooter && (
        <div
          className={cn(
            "border-t border-border/45 bg-hover/20",
            compact ? "px-3.5 py-2" : "px-4 py-2 sm:px-5",
          )}
        >
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
            {group.history.length > 0 && (
              <button
                type="button"
                aria-expanded={historyOpen}
                data-testid={`my-publish-history-toggle-${group.slug}`}
                onClick={() => setHistoryOpen((prev) => !prev)}
                className="inline-flex items-center gap-1.5 rounded-md py-0.5 text-caption font-medium text-muted transition-colors hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <History size={12.5} aria-hidden="true" />
                <span className="tabular-nums">历史版本 ({group.history.length})</span>
                <ChevronDown
                  size={12.5}
                  aria-hidden="true"
                  className={cn("transition-transform duration-150", historyOpen && "rotate-180")}
                />
              </button>
            )}

            {hasQuietPrimaryNote && (
              <button
                type="button"
                aria-expanded={noteOpen}
                data-testid={`my-publish-note-toggle-${primary.versionId}`}
                onClick={() => setNoteOpen((prev) => !prev)}
                className="inline-flex items-center gap-1.5 rounded-md py-0.5 text-caption font-medium text-muted transition-colors hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <CheckCircle2 size={12.5} aria-hidden="true" className="text-success/80" />
                <span>审核记录</span>
                <ChevronDown
                  size={12.5}
                  aria-hidden="true"
                  className={cn("transition-transform duration-150", noteOpen && "rotate-180")}
                />
              </button>
            )}
          </div>

          {noteOpen && hasQuietPrimaryNote && (
            <div
              data-testid={`my-publish-quiet-note-${primary.versionId}`}
              className="mt-2 rounded-xl bg-surface/95 px-3.5 py-2.5 text-caption leading-relaxed text-muted ring-1 ring-inset ring-border/55"
            >
              <span className="font-medium text-fg/80">
                v{primary.version} {primaryMeta.isWithdrawn ? "撤销说明：" : "审核记录："}
              </span>
              <span className="break-words">{primaryNote}</span>
            </div>
          )}

          {historyOpen && group.history.length > 0 && (
            <ul
              data-testid={`my-publish-history-list-${group.slug}`}
              className="mt-2 divide-y divide-border/45 rounded-xl bg-surface/95 ring-1 ring-inset ring-border/55"
            >
              {group.history.map((hRow) => {
                const hMeta = resolvePublishStatusMeta(hRow);
                const hNote = (hRow.reviewNote ?? "").trim();

                return (
                  <li
                    key={hRow.versionId}
                    data-testid={`my-publish-row-${hRow.versionId}`}
                    className="flex flex-col gap-1.5 px-3.5 py-2.5"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-2 text-caption">
                        <span className="rounded bg-hover px-1.5 py-0.5 font-mono text-micro font-medium text-fg/80">
                          v{hRow.version}
                        </span>
                        <StatusPill tone={hMeta.tone} label={hMeta.label} size="xs" />
                        <span className="text-muted">
                          {formatSubmittedDate(hRow.createdAt)}
                        </span>
                      </div>

                      <PublishRowActions
                        row={hRow}
                        meta={hMeta}
                        anyBusy={anyBusy}
                        busyVersionId={busyVersionId}
                        busySlug={busySlug}
                        onWithdraw={onWithdraw}
                        onEditAndResubmit={onEditAndResubmit}
                        onUnlist={onUnlist}
                        compact
                      />
                    </div>

                    {hNote && (
                      <p className="break-words text-caption leading-relaxed text-muted/90">
                        {hNote}
                      </p>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      )}
    </article>
  );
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
              (kind === "connector" ? "oc-plugin-card rounded-[18px]" : "oc-skill-store-card"),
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
              kind === "connector" ? "oc-plugin-card rounded-[18px]" : "oc-skill-store-card",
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
