import {
  AlertCircle,
  BarChart3,
  Bell,
  Check,
  CheckCircle2,
  HardDrive,
  ImageIcon,
  MailOpen,
  Megaphone,
  SlidersHorizontal,
  Sparkles,
  TriangleAlert,
  type LucideIcon,
} from "lucide-react";
import { Fragment, useRef, useState, type TouchEvent } from "react";
import {
  fmtInboxAbsTime,
  fmtInboxRelativeTime,
  type InboxGroup,
  type InboxSeverityKind,
} from "../../lib/inboxIntelligence";
import { cn } from "../../lib/utils";
import { badgeVariants } from "../ui";

const SWIPE_MAX = 76;
const SWIPE_OPEN_THRESHOLD = 38;

const SEVERITY_BADGE_CLASS: Record<InboxSeverityKind, string> = {
  critical: "oc-icon-badge oc-icon-badge-danger",
  warning: "oc-icon-badge oc-icon-badge-warning",
  change: "oc-icon-badge oc-icon-badge-info",
  success: "oc-icon-badge oc-icon-badge-success",
  notice: "oc-icon-badge oc-icon-badge-info",
  promo: "oc-icon-badge oc-icon-badge-accent",
  info: "oc-icon-badge",
};

const SEVERITY_TAG_CLASS: Record<InboxSeverityKind, string> = {
  critical: badgeVariants({ tone: "danger", size: "sm" }),
  warning: "bg-warning-soft text-warning",
  change: "bg-info-soft text-info",
  success: "bg-success-soft text-success",
  notice: "bg-info-soft text-info",
  promo: "bg-accent-soft text-accent",
  info: "bg-hover text-muted",
};

function getSeverityIcon(group: InboxGroup): LucideIcon {
  if (group.severity === "warning" && group.parsed.metric?.kind === "disk_usage") {
    return HardDrive;
  }
  switch (group.severity) {
    case "critical":
      return AlertCircle;
    case "warning":
      return TriangleAlert;
    case "change":
      return SlidersHorizontal;
    case "success":
      return CheckCircle2;
    case "notice":
      return Megaphone;
    case "promo":
      return Sparkles;
    default:
      return Bell;
  }
}

export interface InboxRowCardProps {
  group: InboxGroup;
  selected: boolean;
  onSelect: (group: InboxGroup) => void;
  onToggleRead: (group: InboxGroup) => void;
  canMarkUnread?: boolean;
  now?: Date;
}

export function InboxRowCard({
  group,
  selected,
  onSelect,
  onToggleRead,
  canMarkUnread = true,
  now,
}: InboxRowCardProps) {
  const { parsed, severity } = group;
  const Icon = getSeverityIcon(group);
  const isUnread = !group.allRead;
  const isCritical = severity === "critical";
  const showQuickToggle = isUnread || canMarkUnread;
  const quickActionLabel = isUnread ? "标已读" : "标未读";

  // 移动端轻触左滑状态：用方向阈值区分水平滑与垂直滚动，避免干扰列表滚动。
  const [swipeX, setSwipeX] = useState(0);
  const touchRef = useRef<{
    startX: number;
    startY: number;
    startOffset: number;
    locked: "none" | "horizontal" | "vertical";
  } | null>(null);

  const handleTouchStart = (e: TouchEvent<HTMLLIElement>) => {
    if (!showQuickToggle || e.touches.length !== 1) return;
    const t = e.touches[0];
    touchRef.current = {
      startX: t.clientX,
      startY: t.clientY,
      startOffset: swipeX,
      locked: "none",
    };
  };

  const handleTouchMove = (e: TouchEvent<HTMLLIElement>) => {
    const state = touchRef.current;
    if (!state || e.touches.length !== 1) return;
    const t = e.touches[0];
    const dx = t.clientX - state.startX;
    const dy = t.clientY - state.startY;
    if (state.locked === "none") {
      if (Math.abs(dx) < 12 && Math.abs(dy) < 12) return;
      if (Math.abs(dx) > Math.abs(dy) * 1.3) {
        state.locked = "horizontal";
      } else {
        state.locked = "vertical";
        return;
      }
    }
    if (state.locked !== "horizontal") return;
    const next = Math.max(-SWIPE_MAX, Math.min(0, state.startOffset + dx));
    setSwipeX(next);
  };

  const handleTouchEnd = () => {
    const state = touchRef.current;
    touchRef.current = null;
    if (!state || state.locked !== "horizontal") return;
    setSwipeX((cur) => (cur <= -SWIPE_OPEN_THRESHOLD ? -SWIPE_MAX : 0));
  };

  const handleRowClick = () => {
    if (swipeX < -4) {
      setSwipeX(0);
      return;
    }
    onSelect(group);
  };

  const metricPercent =
    parsed.metric?.kind === "disk_usage"
      ? Math.max(0, Math.min(100, Math.round(parsed.metric.percent)))
      : null;

  const previewDiffLines = parsed.diffPreview?.lines.slice(0, 2) ?? [];
  const displayCount = Math.max(group.totalCount, group.lead.thread_count ?? 1);

  return (
    <li
      data-inbox-row={group.id}
      data-severity={severity}
      data-unread={isUnread ? "true" : "false"}
      data-stacked={displayCount > 1 ? "true" : undefined}
      onTouchStart={handleTouchStart}
      onTouchMove={handleTouchMove}
      onTouchEnd={handleTouchEnd}
      onTouchCancel={handleTouchEnd}
      className="group/row relative overflow-hidden"
    >
      {/* 移动端左滑显露的快捷已读/未读操作背板 */}
      {showQuickToggle && swipeX < 0 && (
        <div
          className={cn(
            "absolute inset-y-0 right-0 flex w-[76px] items-stretch lg:hidden",
            isUnread ? "bg-accent text-accent-fg" : "bg-elevated text-fg",
          )}
        >
          <button
            type="button"
            tabIndex={-1}
            aria-label={`滑动${quickActionLabel}`}
            onClick={(e) => {
              e.stopPropagation();
              setSwipeX(0);
              onToggleRead(group);
            }}
            className="flex w-full flex-col items-center justify-center gap-1 text-caption font-semibold"
          >
            {isUnread ? (
              <Check size={16} strokeWidth={2.2} aria-hidden />
            ) : (
              <MailOpen size={15} strokeWidth={2} aria-hidden />
            )}
            <span>{quickActionLabel}</span>
          </button>
        </div>
      )}

      {/* 主行内容（可左滑位移） */}
      <div
        style={swipeX !== 0 ? { transform: `translateX(${swipeX}px)` } : undefined}
        className={cn(
          "relative transition-[transform,background-color,opacity] duration-150 ease-standard",
          selected
            ? "bg-accent-soft before:pointer-events-none before:absolute before:inset-y-2 before:left-0 before:w-[3px] before:rounded-r before:bg-accent"
            : isUnread && isCritical
              ? "bg-danger-soft/50 hover:bg-danger-soft/75"
              : isUnread
                ? "bg-accent-soft/25 hover:bg-hover"
                : "bg-surface opacity-75 hover:bg-hover hover:opacity-100",
        )}
      >
        <button
          type="button"
          onClick={handleRowClick}
          aria-current={selected ? "true" : undefined}
          data-selected={selected ? "true" : undefined}
          className="flex w-full min-w-0 items-start gap-2.5 px-3.5 py-3 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        >
          {/* 30px 语义图标徽章 */}
          <span
            className={cn(
              "mt-0.5 size-[30px] rounded-lg",
              SEVERITY_BADGE_CLASS[severity],
            )}
            aria-hidden
          >
            <Icon size={15} strokeWidth={2} />
          </span>

          {/* 主体信息 */}
          <span className="flex min-w-0 flex-1 flex-col">
            {/* 标题行：未读点 + 标题 + 相对时间 */}
            <span className="flex min-w-0 items-start justify-between gap-2">
              <span className="flex min-w-0 flex-1 items-start gap-1.5">
                {isUnread && (
                  <span
                    aria-hidden
                    className={cn(
                      "mt-[6px] size-[6.5px] shrink-0 rounded-full",
                      isCritical
                        ? "bg-danger ring-[3px] ring-danger-soft"
                        : "bg-accent",
                    )}
                  />
                )}
                <span
                  className={cn(
                    "min-w-0 flex-1 line-clamp-2 break-words [overflow-wrap:anywhere] text-section leading-snug tracking-tight",
                    isUnread
                      ? "font-semibold text-fg"
                      : "font-medium text-muted",
                  )}
                >
                  {parsed.displayTitle}
                </span>
              </span>
              <span
                className="mt-0.5 shrink-0 whitespace-nowrap text-caption tabular-nums text-faint"
                title={fmtInboxAbsTime(group.latestAt)}
              >
                {fmtInboxRelativeTime(group.latestAt, now)}
              </span>
            </span>

            {/* 2 行语义摘要（节点/路径/服务名等宽高亮） */}
            {parsed.summarySegments.length > 0 ? (
              <span className="mt-1 min-w-0 line-clamp-2 break-words [overflow-wrap:anywhere] text-meta leading-relaxed text-muted">
                {(() => {
                  let pos = 0;
                  return parsed.summarySegments.map((seg) => {
                    const segKey = `${pos}:${seg.mono ? "m" : "t"}`;
                    pos += seg.text.length + 1;
                    return seg.mono ? (
                      <code
                        key={segKey}
                        className="mx-0.5 break-all rounded bg-code px-1 py-0.5 font-mono text-caption text-fg"
                      >
                        {seg.text}
                      </code>
                    ) : (
                      <Fragment key={segKey}>{seg.text}</Fragment>
                    );
                  });
                })()}
              </span>
            ) : parsed.summaryText ? (
              <span className="mt-1 min-w-0 line-clamp-2 break-words [overflow-wrap:anywhere] text-meta leading-relaxed text-muted">
                {parsed.summaryText}
              </span>
            ) : null}

            {/* 配置变更轻量 Diff 预览（最多 2 行） */}
            {previewDiffLines.length > 0 && (
              <span className="mt-1.5 flex min-w-0 max-w-full flex-col gap-0.5 overflow-hidden rounded-lg border border-border bg-code px-2 py-1 font-mono text-caption">
                {(() => {
                  let seq = 0;
                  return previewDiffLines.map((line) => {
                    seq += 1;
                    return (
                      <span
                        key={`${line.kind}:${line.text}:${seq}`}
                        className={cn(
                          "truncate",
                          line.kind === "del"
                            ? "text-danger"
                            : line.kind === "add"
                              ? "text-success"
                              : "text-muted",
                        )}
                      >
                        {line.kind === "del" && !line.text.startsWith("-") ? `- ${line.text}` : null}
                        {line.kind === "add" && !line.text.startsWith("+") ? `+ ${line.text}` : null}
                        {line.kind === "ctx" ||
                        (line.kind === "del" && line.text.startsWith("-")) ||
                        (line.kind === "add" && line.text.startsWith("+"))
                          ? line.text
                          : null}
                      </span>
                    );
                  });
                })()}
              </span>
            )}

            {/* 元信息行：叠卡标签 + 迷你磁盘进度条 + 语义标签 + 富媒体标记 */}
            <span className="mt-1.5 flex flex-wrap items-center gap-1.5">
              {displayCount > 1 && (
                <span className="inline-flex h-5 items-center rounded-md border border-border-strong bg-surface px-1.5 text-caption font-semibold tabular-nums text-fg">
                  ×{displayCount} 条同类合并
                </span>
              )}

              {metricPercent !== null && (
                <span
                  className={cn(
                    "inline-flex items-center gap-1.5 text-caption font-semibold tabular-nums",
                    metricPercent >= 90 ? "text-danger" : "text-warning",
                  )}
                >
                  <span
                    aria-hidden
                    className="inline-block h-1.5 w-12 overflow-hidden rounded-full bg-hover"
                  >
                    <span
                      className="block h-full rounded-full"
                      style={{
                        width: `${metricPercent}%`,
                        background:
                          "linear-gradient(90deg, var(--warning), var(--danger))",
                      }}
                    />
                  </span>
                  {metricPercent}%
                </span>
              )}

              <span
                className={cn(
                  "inline-flex h-5 items-center rounded-md px-1.5 text-caption font-semibold",
                  SEVERITY_TAG_CLASS[severity],
                )}
              >
                {parsed.categoryTag}
              </span>

              {parsed.secondaryTag && (
                <span className="inline-flex h-5 items-center rounded-md bg-hover px-1.5 text-caption font-medium text-muted">
                  {parsed.secondaryTag}
                </span>
              )}

              {parsed.hasImage && (
                <span className="inline-flex items-center gap-1 text-caption text-faint">
                  <ImageIcon size={12} strokeWidth={1.75} aria-hidden />
                  图片
                </span>
              )}

              {parsed.hasChart && (
                <span className="inline-flex items-center gap-1 text-caption text-faint">
                  <BarChart3 size={12} strokeWidth={1.75} aria-hidden />
                  图表
                </span>
              )}
            </span>
          </span>
        </button>

        {/* 桌面端悬浮/聚焦右下角快捷已读/未读胶囊 */}
        {showQuickToggle && (
          <div className="pointer-events-none absolute right-2.5 bottom-2 z-10 hidden items-center opacity-0 transition-opacity duration-150 group-hover/row:pointer-events-auto group-hover/row:opacity-100 group-focus-within/row:pointer-events-auto group-focus-within/row:opacity-100 lg:flex">
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onToggleRead(group);
              }}
              title={isUnread ? "标为已读 (E)" : "标为未读 (E)"}
              className="inline-flex h-6 items-center gap-1 rounded-md border border-border-strong bg-elevated px-2 text-caption font-semibold text-accent shadow-soft transition-colors hover:bg-accent-soft focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              {isUnread ? (
                <Check size={11} strokeWidth={2.4} aria-hidden />
              ) : (
                <MailOpen size={11} strokeWidth={2} aria-hidden />
              )}
              {quickActionLabel}
            </button>
          </div>
        )}
      </div>
    </li>
  );
}
