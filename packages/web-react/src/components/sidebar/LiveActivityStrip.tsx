import { Check, CheckCheck, ChevronDown, ChevronRight } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import type { AuthSession } from "../../lib/types";
import { StatusPill } from "../ui";
import type { PendingDecisionBrowserHandoffOpenOpts } from "./PendingDecisionsDock";
import { formatCompactDuration, sessionDurationWindow } from "./compactDuration";
import {
  type CollectLiveActivityInput,
  LIVE_ACTIVITY_BUCKETS,
  LIVE_BUCKET_META,
  type LiveActivityBucket,
  type LiveActivityFilter,
  type LiveActivityItem,
  type LiveActivitySummary,
  collectLiveActivity,
  filterLiveActivityItems,
  formatRelativeDoneTime,
  liveActivityItemLabel,
  resolveEffectiveLiveFilter,
} from "./liveActivity";
import "./liveActivity.css";

export const DEFAULT_VISIBLE_LIMIT = 4;

export type LiveActivityStripProps = {
  summary: LiveActivitySummary;
  activeId?: string;
  onSelect: (sessionId: string) => void;
  onMarkRead?: (sessionId: string) => void;
  onClearAllUnread?: (sessionIds: string[]) => void;
  /** 仅用于测试或外部控制初始折叠态；默认展开直达列表。 */
  defaultCollapsed?: boolean;
  /** 可选外部时间戳（毫秒），便于测试确定性断言相对时间与实时耗时。 */
  nowMs?: number;
};

function formatLiveRunningDuration(durationMs: number): string {
  const sec = Math.max(1, Math.floor(durationMs / 1000));
  if (sec < 60) return `${sec}s`;
  if (sec < 3600) {
    const mins = Math.floor(sec / 60);
    const remSec = sec % 60;
    return remSec > 0 ? `${mins}m${String(remSec).padStart(2, "0")}s` : `${mins}m`;
  }
  return formatCompactDuration(durationMs);
}

function itemLeadIndicator(bucket: LiveActivityBucket) {
  if (bucket === "needs_you") {
    return <StatusPill status="needs_you" variant="dot" size="sm" mark="question" decorative />;
  }
  if (bucket === "running") {
    return <span className="oc-live-spin-ring" aria-hidden />;
  }
  return (
    <span className="inline-flex size-[15px] items-center justify-center rounded-full bg-success text-success-fg" aria-hidden>
      <Check size={10} strokeWidth={3} />
    </span>
  );
}

function formatHiddenBreakdown(hiddenItems: readonly LiveActivityItem[]): string {
  let needsYou = 0;
  let running = 0;
  let unreadDone = 0;
  for (const item of hiddenItems) {
    if (item.bucket === "needs_you") needsYou += 1;
    else if (item.bucket === "running") running += 1;
    else unreadDone += 1;
  }
  const parts: string[] = [];
  if (needsYou > 0) parts.push(`${needsYou} 待回复`);
  if (running > 0) parts.push(`${running} 运行`);
  if (unreadDone > 0) parts.push(`${unreadDone} 刚完成`);
  return parts.length > 1 ? `（${parts.join(" · ")}）` : "";
}

/**
 * 侧栏顶部动态停留舱（Live Activity Radar）：
 * - 仅在无任何活态项，或仅有 1 条正在当前主区查看的运行中会话时静默折叠（return null）；
 * - 只要存在「刚完成未查看」或其他运行中/待回复会话，持续停留不蒸发；
 * - 顶部支持「全部 / 运行 / 刚完成」胶囊筛选、一键「清已读 / 全部已读」与收起开关；
 * - 移动端/触屏下自动提升至 ≥44px 触控目标。
 */
export function LiveActivityStrip({
  summary,
  activeId,
  onSelect,
  onMarkRead,
  onClearAllUnread,
  defaultCollapsed = false,
  nowMs,
}: LiveActivityStripProps) {
  const [requestedFilter, setRequestedFilter] = useState<LiveActivityFilter>("all");
  const [collapsed, setCollapsed] = useState<boolean>(defaultCollapsed);
  const [showAll, setShowAll] = useState(false);
  const [clockMs, setClockMs] = useState<number>(() => nowMs ?? Date.now());

  const hasTickingItems = summary.counts.running > 0 || summary.counts.unread_done > 0;
  useEffect(() => {
    if (nowMs !== undefined || !hasTickingItems) return;
    setClockMs(Date.now());
    const timer = window.setInterval(() => setClockMs(Date.now()), 15_000);
    return () => window.clearInterval(timer);
  }, [nowMs, hasTickingItems]);

  const effectiveNowMs = nowMs ?? clockMs;

  // 仅有 1 条运行中会话且正好是当前正在查看的会话时直接隐藏空壳标题栏，避免与主区重复。
  // 只要存在任何刚完成未查看（unread_done）、待回复（needs_you）或其他运行中会话，绝不隐藏。
  const onlyActiveRunning =
    summary.total === 1 &&
    summary.items[0]?.bucket === "running" &&
    Boolean(activeId) &&
    summary.items[0]?.session.id === activeId;

  if (summary.total === 0 || onlyActiveRunning) return null;

  const activeFilter = resolveEffectiveLiveFilter(summary, requestedFilter);
  const items = filterLiveActivityItems(summary, activeFilter);
  const visibleItems = showAll ? items : items.slice(0, DEFAULT_VISIBLE_LIMIT);
  const hiddenItems = showAll ? [] : items.slice(DEFAULT_VISIBLE_LIMIT);
  const hiddenCount = hiddenItems.length;
  const nonEmptyBuckets = LIVE_ACTIVITY_BUCKETS.filter((b) => summary.counts[b] > 0);
  const canClearUnread = summary.counts.unread_done > 0 && Boolean(onClearAllUnread || onMarkRead);

  const selectAll = () => {
    setRequestedFilter("all");
    setCollapsed(false);
    setShowAll(false);
  };

  const toggleBucket = (bucket: LiveActivityBucket) => {
    setRequestedFilter((cur) => {
      const effective = resolveEffectiveLiveFilter(summary, cur);
      return effective === bucket ? "all" : bucket;
    });
    setCollapsed(false);
    setShowAll(false);
  };

  const handleClearAllUnread = () => {
    const ids = summary.byBucket.unread_done.map((item) => item.session.id);
    if (ids.length === 0) return;
    if (onClearAllUnread) {
      onClearAllUnread(ids);
      return;
    }
    if (onMarkRead) {
      for (const id of ids) onMarkRead(id);
    }
  };

  return (
    <section
      aria-label="动态停留舱"
      data-testid="sidebar-live-strip"
      data-has-attention={summary.counts.needs_you > 0 ? "true" : undefined}
      data-has-unread={summary.counts.unread_done > 0 ? "true" : undefined}
      className="oc-live-strip shrink-0 border-b border-border px-2.5 pb-2 pt-[9px]"
    >
      <div className="flex items-center justify-between gap-1 px-0.5">
        <div
          role="group"
          aria-label="动态状态筛选"
          className="oc-live-strip-pills flex min-w-0 flex-1 items-center gap-1 overflow-x-auto"
        >
          <button
            type="button"
            data-bucket="all"
            data-testid="live-strip-filter-all"
            aria-pressed={activeFilter === "all"}
            aria-label={`显示全部动态（${summary.counts.all}）`}
            title="显示全部动态"
            onClick={selectAll}
            className="oc-live-strip-pill inline-flex h-[22px] shrink-0 cursor-pointer items-center gap-1 whitespace-nowrap rounded-full border border-transparent px-1.5 text-[10.5px] font-semibold leading-none text-muted outline-none transition-colors hover:bg-hover hover:text-fg focus-visible:ring-2 focus-visible:ring-ring max-sm:min-h-[26px] max-sm:px-[5.5px] [@media(hover:none)]:min-h-[26px]"
          >
            <span>全部</span>
            <span className="font-mono text-[10.5px] font-bold tabular-nums opacity-90">{summary.counts.all}</span>
          </button>
          {nonEmptyBuckets.map((bucket) => {
            const meta = LIVE_BUCKET_META[bucket];
            const pressed = activeFilter === bucket;
            return (
              <button
                key={bucket}
                type="button"
                data-bucket={bucket}
                data-testid={`live-strip-filter-${bucket}`}
                aria-pressed={pressed}
                aria-label={`${meta.filterAriaLabel}（${summary.counts[bucket]}）`}
                title={pressed ? "再次点击显示全部动态" : meta.label}
                onClick={() => toggleBucket(bucket)}
                className="oc-live-strip-pill inline-flex h-[22px] shrink-0 cursor-pointer items-center gap-1 whitespace-nowrap rounded-full border border-transparent px-1.5 text-[10.5px] font-semibold leading-none text-muted outline-none transition-colors hover:bg-hover hover:text-fg focus-visible:ring-2 focus-visible:ring-ring max-sm:min-h-[26px] max-sm:px-[5.5px] [@media(hover:none)]:min-h-[26px]"
              >
                <span className="oc-live-strip-pill-dot size-1.5 shrink-0 rounded-full" data-bucket={bucket} aria-hidden />
                <span>{meta.shortLabel}</span>
                <span className="font-mono text-[10.5px] font-bold tabular-nums opacity-90">{summary.counts[bucket]}</span>
              </button>
            );
          })}
        </div>
        <div className="flex shrink-0 items-center gap-0.5">
          {canClearUnread && (
            <button
              type="button"
              data-testid="live-strip-clear-read"
              data-emphasize={activeFilter === "unread_done" ? "true" : undefined}
              aria-label={`将 ${summary.counts.unread_done} 条刚完成会话标为已读`}
              title="全部标为已读"
              onClick={handleClearAllUnread}
              className={`inline-flex h-[22px] shrink-0 cursor-pointer items-center gap-0.5 whitespace-nowrap rounded-sm px-1 text-[10.5px] leading-none outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring max-sm:min-h-[26px] [@media(hover:none)]:min-h-[26px] ${
                activeFilter === "unread_done"
                  ? "font-semibold text-success hover:bg-success-soft"
                  : "font-medium text-faint hover:bg-hover hover:text-fg"
              }`}
            >
              <CheckCheck size={11} strokeWidth={2.1} aria-hidden />
              <span>{activeFilter === "unread_done" ? "全部已读" : "清已读"}</span>
            </button>
          )}
          <button
            type="button"
            data-testid="live-strip-collapse-toggle"
            aria-expanded={!collapsed}
            aria-label={collapsed ? `展开动态列表（${summary.total}）` : "收起动态列表"}
            title={collapsed ? "展开动态列表" : "收起动态列表"}
            onClick={() => setCollapsed((v) => !v)}
            className="inline-flex h-[22px] w-5 shrink-0 cursor-pointer items-center justify-center rounded-sm text-faint outline-none transition-colors hover:bg-hover hover:text-fg focus-visible:ring-2 focus-visible:ring-ring max-sm:min-h-[26px] max-sm:w-[22px] [@media(hover:none)]:min-h-[26px]"
          >
            {collapsed ? (
              <ChevronRight size={14} strokeWidth={1.75} aria-hidden />
            ) : (
              <ChevronDown size={14} strokeWidth={1.75} aria-hidden />
            )}
          </button>
        </div>
      </div>

      {!collapsed && (
        <div className="mt-[7px] flex flex-col gap-1" data-testid="live-strip-list">
          {visibleItems.map((item) => {
            const title = item.session.title || "新对话";
            const statusLabel = liveActivityItemLabel(item);
            const isActive = item.session.id === activeId;
            const projectLabel = item.projectName ?? "未分类";

            let rightTag = statusLabel;
            let subMeta = statusLabel;
            if (item.bucket === "running") {
              const duration = sessionDurationWindow(item.session, true, effectiveNowMs);
              rightTag = item.isSwarm
                ? "协作中"
                : duration
                  ? formatLiveRunningDuration(duration.endAt - duration.startAt)
                  : statusLabel;
              subMeta = item.isSwarm ? "协作中" : "运行中";
            } else if (item.bucket === "unread_done") {
              const relTime = formatRelativeDoneTime(item.session.updatedAt, effectiveNowMs);
              if (activeFilter === "unread_done") {
                rightTag = relTime || "刚完成";
                subMeta = "未查看";
              } else {
                rightTag = relTime && relTime !== "刚刚" ? relTime : "刚完成";
                subMeta = relTime === "刚刚" ? "刚刚 · 未查看" : "未查看";
              }
            } else {
              rightTag = statusLabel;
              subMeta = item.needsYouKind === "approval" ? "待确认" : "待回复";
            }

            return (
              <button
                key={item.session.id}
                type="button"
                data-live-session-id={item.session.id}
                data-live-bucket={item.bucket}
                data-active={isActive ? "true" : undefined}
                aria-label={`${statusLabel} · ${title}`}
                onClick={() => {
                  if (item.bucket === "unread_done") onMarkRead?.(item.session.id);
                  onSelect(item.session.id);
                }}
                className="oc-live-strip-item flex w-full min-w-0 cursor-pointer items-start gap-2 rounded-[9px] border border-transparent px-2 py-[7px] text-left text-muted outline-none transition-colors hover:bg-hover/90 hover:text-fg focus-visible:ring-2 focus-visible:ring-ring max-sm:min-h-11 [@media(hover:none)]:min-h-11"
              >
                <span className="mt-px inline-flex size-4 shrink-0 items-center justify-center" aria-hidden>
                  {itemLeadIndicator(item.bucket)}
                </span>
                <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                  <span className="flex min-w-0 items-center justify-between gap-1.5">
                    <span className="min-w-0 flex-1 truncate text-[12.5px] font-semibold leading-snug text-fg">{title}</span>
                    <span data-bucket={item.bucket} className="oc-live-strip-item-tag shrink-0 whitespace-nowrap font-mono text-[10.5px] font-semibold tabular-nums leading-tight text-faint">
                      {rightTag}
                    </span>
                  </span>
                  <span className="flex min-w-0 items-center gap-1.5">
                    <span data-testid="live-strip-item-project" className="max-w-[120px] truncate rounded bg-fg/[0.06] px-[5.5px] py-px text-micro font-medium leading-tight text-faint">
                      {projectLabel}
                    </span>
                    {subMeta && subMeta !== rightTag && (
                      <span className="truncate text-micro leading-tight text-faint">{subMeta}</span>
                    )}
                  </span>
                </span>
              </button>
            );
          })}
          {hiddenCount > 0 && (
            <button
              type="button"
              data-testid="live-strip-show-more"
              onClick={() => setShowAll(true)}
              className="flex h-[26px] w-full cursor-pointer items-center justify-between rounded-sm px-2 text-caption font-medium text-faint outline-none transition-colors hover:bg-hover hover:text-fg focus-visible:ring-2 focus-visible:ring-ring max-sm:min-h-11 [@media(hover:none)]:min-h-11"
            >
              <span>
                展开其余 {hiddenCount} 条动态{formatHiddenBreakdown(hiddenItems)}
              </span>
              <ChevronDown size={12} strokeWidth={2} aria-hidden />
            </button>
          )}
          {showAll && items.length > DEFAULT_VISIBLE_LIMIT && (
            <button
              type="button"
              data-testid="live-strip-show-less"
              onClick={() => setShowAll(false)}
              className="flex h-[26px] w-full cursor-pointer items-center justify-between rounded-sm px-2 text-caption font-medium text-faint outline-none transition-colors hover:bg-hover hover:text-fg focus-visible:ring-2 focus-visible:ring-ring max-sm:min-h-11 [@media(hover:none)]:min-h-11"
            >
              <span>收起部分动态</span>
              <ChevronRight size={12} strokeWidth={2} aria-hidden />
            </button>
          )}
        </div>
      )}
    </section>
  );
}

/**
 * 供 Sidebar 按需懒加载使用的封装：将 `collectLiveActivity` 聚合逻辑连同 UI 与 CSS
 * 全部留在懒块内，不进入首屏 `modulepreload` 闭包。
 * 侧栏不再渲染独立「待拍板」横栏；保留历史可选 props 签名以保证向后兼容。
 */
export function SidebarLiveActivityStrip({
  sessions,
  projects,
  isSending,
  liveTerminal,
  sessionNeedsYou,
  unreadIds,
  swarmSessionIds,
  includeUnread = true,
  maxUnreadAgeMs,
  nowMs,
  socketVersion,
  activeId,
  auth: _auth,
  onSelect,
  onMarkRead,
  onClearAllUnread,
  onOpenBoard: _onOpenBoard,
  onOpenLiveBrowser: _onOpenLiveBrowser,
}: CollectLiveActivityInput & {
  socketVersion?: number;
  activeId?: string;
  auth?: AuthSession | null;
  onSelect: (sessionId: string) => void;
  onMarkRead?: (sessionId: string) => void;
  onClearAllUnread?: (sessionIds: string[]) => void;
  onOpenBoard?: (ticketRef?: string) => void;
  onOpenLiveBrowser?: (opts?: PendingDecisionBrowserHandoffOpenOpts) => void;
}) {
  void _auth;
  void _onOpenBoard;
  void _onOpenLiveBrowser;

  const summary = useMemo(() => {
    void socketVersion;
    return collectLiveActivity({
      sessions,
      projects,
      isSending,
      liveTerminal,
      sessionNeedsYou,
      unreadIds,
      swarmSessionIds,
      includeUnread,
      maxUnreadAgeMs,
      nowMs,
    });
  }, [
    sessions,
    projects,
    isSending,
    liveTerminal,
    sessionNeedsYou,
    unreadIds,
    swarmSessionIds,
    includeUnread,
    maxUnreadAgeMs,
    nowMs,
    socketVersion,
  ]);

  return (
    <LiveActivityStrip
      summary={summary}
      activeId={activeId}
      onSelect={onSelect}
      onMarkRead={onMarkRead}
      onClearAllUnread={onClearAllUnread}
      nowMs={nowMs}
    />
  );
}
