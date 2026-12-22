import { ChevronRight } from "lucide-react";
import { useMemo } from "react";
import type { AuthSession } from "../../lib/types";
import { StatusPill } from "../ui";
import type { PendingDecisionBrowserHandoffOpenOpts } from "./PendingDecisionsDock";
import {
  type CollectLiveActivityInput,
  type LiveActivitySummary,
  collectLiveActivity,
  liveActivityItemLabel,
} from "./liveActivity";
import "./liveActivity.css";

export const DEFAULT_VISIBLE_LIMIT = 4;

export type LiveActivityStripProps = {
  summary: LiveActivitySummary;
  activeId?: string;
  onSelect: (sessionId: string) => void;
  onMarkRead?: (sessionId: string) => void;
  onClearAllUnread?: (sessionIds: string[]) => void;
  /** @deprecated 保留可选参数兼容旧调用方。 */
  defaultCollapsed?: boolean;
  /** @deprecated 保留可选参数兼容旧调用方。 */
  nowMs?: number;
};

/**
 * 侧栏置顶待确认提醒条：
 * - 运行中与刚完成未读会话已直接在下方会话列表中置顶并带状态点，不再重复铺列表；
 * - 仅当存在「待你确认 (`needs_you`)」会话时展示 1 行紧凑醒目的置顶提醒条，点击直达。
 */
export function LiveActivityStrip({
  summary,
  activeId,
  onSelect,
  onMarkRead,
  onClearAllUnread,
  defaultCollapsed,
  nowMs,
}: LiveActivityStripProps) {
  void onMarkRead;
  void onClearAllUnread;
  void defaultCollapsed;
  void nowMs;

  const needsYouItems = summary.byBucket.needs_you;
  if (needsYouItems.length === 0) return null;

  // 优先跳转非当前正在查看的待确认会话；若全部仅当前会话，仍指向首条。
  const target = needsYouItems.find((item) => item.session.id !== activeId) ?? needsYouItems[0];
  const title = target.session.title || "新对话";
  const statusLabel = liveActivityItemLabel(target);
  const count = needsYouItems.length;
  const headline =
    count > 1 ? `${count} 条会话待你确认 · ${title}` : `${statusLabel} · ${title}`;

  return (
    <section
      aria-label="待你确认提醒"
      data-testid="sidebar-live-strip"
      data-has-attention="true"
      className="oc-live-strip shrink-0 border-b border-border/70 px-2.5 py-1.5"
    >
      <button
        type="button"
        data-testid="live-strip-attention-banner"
        data-live-session-id={target.session.id}
        data-live-bucket="needs_you"
        data-active={target.session.id === activeId ? "true" : undefined}
        aria-label={headline}
        onClick={() => onSelect(target.session.id)}
        className="oc-btn-tactile flex w-full min-w-0 cursor-pointer items-center gap-2 rounded-lg border border-warning/35 bg-warning-soft/75 px-2.5 py-1.5 text-left text-fg outline-none transition-colors hover:bg-warning-soft focus-visible:ring-2 focus-visible:ring-ring max-sm:min-h-11 [@media(hover:none)]:min-h-11"
      >
        <StatusPill status="needs_you" variant="dot" size="sm" mark="question" decorative />
        <span className="min-w-0 flex-1 truncate text-caption font-semibold leading-tight text-fg">
          {headline}
        </span>
        <ChevronRight size={13} strokeWidth={2} aria-hidden className="shrink-0 text-muted" />
      </button>
    </section>
  );
}

/**
 * 供 Sidebar 按需懒加载使用的封装：将 `collectLiveActivity` 聚合逻辑连同 UI 与 CSS
 * 全部留在懒块内，不进入首屏 `modulepreload` 闭包。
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
