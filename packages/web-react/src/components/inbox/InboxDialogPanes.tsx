import { Bell, BellOff, Inbox, Layers, Search } from "lucide-react";
import type { KeyboardEvent as ReactKeyboardEvent, MutableRefObject } from "react";
import type {
  InboxDateBucket,
  InboxFilterKind,
  InboxGroup,
} from "../../lib/inboxIntelligence";
import { PRODUCT_CAPABILITIES } from "../../lib/productCapabilities";
import type {
  AuthSession,
  InboxCategoryFilter,
  InboxUnreadByCategory,
} from "../../lib/types";
import { cn } from "../../lib/utils";
import {
  Alert,
  Button,
  EmptyState,
  Skeleton,
  Spinner,
  StatusPill,
} from "../ui";
import { InboxRowCard } from "./InboxRowCard";

export const INBOX_FILTER_ORDER: readonly InboxFilterKind[] = [
  "all",
  "unread",
  "critical",
  "warning",
  "system",
];

export const INBOX_CATEGORY_TABS: readonly {
  key: InboxCategoryFilter;
  label: string;
}[] = [
  { key: "all", label: "全部" },
  { key: "user", label: "个人" },
  { key: "operations", label: "运维" },
  { key: "automation", label: "自动化" },
  { key: "billing", label: "账单" },
];

type BucketSegment =
  | { kind: "stacked"; group: InboxGroup }
  | { kind: "list"; groups: InboxGroup[] };

/** 把同一时间桶内的分组拆成「独立聚合叠卡」与「连续单条纸面卡片组」，对齐视觉稿层次。 */
function partitionBucketGroups(groups: InboxGroup[]): BucketSegment[] {
  const segments: BucketSegment[] = [];
  for (const g of groups) {
    if (Math.max(g.totalCount, g.lead.thread_count ?? 1) > 1) {
      segments.push({ kind: "stacked", group: g });
    } else {
      const prev = segments[segments.length - 1];
      if (prev && prev.kind === "list") {
        prev.groups.push(g);
      } else {
        segments.push({ kind: "list", groups: [g] });
      }
    }
  }
  return segments;
}

export function InboxFilterBars({
  category,
  filter,
  localUnreadByCategory,
  unreadTabLabel,
  criticalCount,
  warningCount,
  smartMerge,
  mergedCount,
  markAllErr,
  categoryTabRefs,
  tabRefs,
  onSelectCategory,
  onSelectFilter,
  onCategoryKeyDown,
  onTabKeyDown,
}: {
  category: InboxCategoryFilter;
  filter: InboxFilterKind;
  localUnreadByCategory: InboxUnreadByCategory | undefined;
  unreadTabLabel: string;
  criticalCount: number;
  warningCount: number;
  smartMerge: boolean;
  mergedCount: number;
  markAllErr: string | null;
  categoryTabRefs: MutableRefObject<Array<HTMLButtonElement | null>>;
  tabRefs: MutableRefObject<Array<HTMLButtonElement | null>>;
  onSelectCategory: (cat: InboxCategoryFilter) => void;
  onSelectFilter: (next: InboxFilterKind) => void;
  onCategoryKeyDown: (e: ReactKeyboardEvent<HTMLButtonElement>, idx: number) => void;
  onTabKeyDown: (e: ReactKeyboardEvent<HTMLButtonElement>, idx: number) => void;
}) {
  return (
    <>
      {/* 分类栏 */}
      <div className="border-b border-border bg-surface px-4 lg:px-4.5">
        <div
          role="tablist"
          aria-label="站内信分类"
          aria-orientation="horizontal"
          data-inbox-categories="tabs"
          className="no-scrollbar flex min-w-0 items-center gap-1 overflow-x-auto"
        >
          {INBOX_CATEGORY_TABS.map((item, idx) => {
            const active = category === item.key;
            const catUnread =
              item.key === "all"
                ? 0
                : (localUnreadByCategory?.[item.key] ?? 0);
            return (
              <button
                key={item.key}
                ref={(el) => {
                  categoryTabRefs.current[idx] = el;
                }}
                type="button"
                role="tab"
                aria-selected={active}
                data-active={active ? "true" : undefined}
                data-category={item.key}
                tabIndex={active ? 0 : -1}
                onClick={() => onSelectCategory(item.key)}
                onKeyDown={(e) => onCategoryKeyDown(e, idx)}
                className={cn(
                  "relative inline-flex h-9 shrink-0 items-center gap-1.5 whitespace-nowrap px-2.5 text-meta outline-none transition-colors focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                  active
                    ? "font-semibold text-fg after:pointer-events-none after:absolute after:inset-x-2 after:bottom-0 after:h-[2px] after:rounded-full after:bg-fg"
                    : "font-medium text-muted hover:text-fg",
                )}
              >
                <span>{item.label}</span>
                {catUnread > 0 && (
                  <span className="inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-hover px-1 text-caption font-medium tabular-nums text-muted">
                    {catUnread > 99 ? "99+" : catUnread}
                  </span>
                )}
              </button>
            );
          })}
        </div>
      </div>

      {/* 筛选副栏 */}
      <div className="flex items-center justify-between gap-2 border-b border-border bg-bg/60 px-4 py-2 lg:px-4.5">
        <div
          role="tablist"
          aria-label="站内信筛选"
          aria-orientation="horizontal"
          data-inbox-filters="pills"
          className="no-scrollbar flex min-w-0 items-center gap-1.5 overflow-x-auto"
        >
          {INBOX_FILTER_ORDER.map((key, idx) => {
            const active = filter === key;
            return (
              <button
                key={key}
                ref={(el) => {
                  tabRefs.current[idx] = el;
                }}
                type="button"
                role="tab"
                aria-selected={active}
                data-active={active ? "true" : undefined}
                data-filter={key}
                data-product-feature={PRODUCT_CAPABILITIES.inbox.id}
                tabIndex={active ? 0 : -1}
                onClick={() => onSelectFilter(key)}
                onKeyDown={(e) => onTabKeyDown(e, idx)}
                className={cn(
                  "inline-flex h-7 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full px-3 text-meta font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring",
                  active
                    ? "bg-primary font-semibold text-primary-fg"
                    : "bg-hover text-muted hover:bg-active hover:text-fg",
                )}
              >
                {key === "all" && "全部"}
                {key === "unread" && unreadTabLabel}
                {key === "critical" && (
                  <>
                    <StatusPill tone="failed" decorative />
                    <span>严重</span>
                    {criticalCount > 0 && (
                      <span className="text-caption tabular-nums opacity-75">
                        {criticalCount}
                      </span>
                    )}
                  </>
                )}
                {key === "warning" && (
                  <>
                    <StatusPill tone="attention" decorative />
                    <span>提醒</span>
                    {warningCount > 0 && (
                      <span className="text-caption tabular-nums opacity-75">
                        {warningCount}
                      </span>
                    )}
                  </>
                )}
                {key === "system" && "系统"}
              </button>
            );
          })}
        </div>

        {smartMerge && mergedCount > 0 && (
          <span className="hidden shrink-0 text-caption tabular-nums text-faint lg:inline">
            已自动折叠 {mergedCount} 条重复告警
          </span>
        )}
      </div>

      {markAllErr && (
        <div className="px-4 pt-3">
          <Alert tone="danger" className="text-meta">
            {markAllErr}
          </Alert>
        </div>
      )}
    </>
  );
}

export function InboxListPane({
  auth,
  loading,
  err,
  unreadOnly,
  messageCount,
  smartMerge,
  mergedCount,
  hasQuery,
  visibleGroupCount,
  dateBuckets,
  selectedGroupId,
  canMarkUnread,
  moreErr,
  hasMore,
  loadingMore,
  showDetailOnMobile,
  onRetry,
  onToggleSmartMerge,
  onClearSearch,
  onResetFilters,
  onSelectGroup,
  onToggleGroupRead,
  onLoadMore,
}: {
  auth: AuthSession | null;
  loading: boolean;
  err: string | null;
  unreadOnly: boolean;
  messageCount: number;
  smartMerge: boolean;
  mergedCount: number;
  hasQuery: boolean;
  visibleGroupCount: number;
  dateBuckets: readonly InboxDateBucket[];
  selectedGroupId: string | null;
  canMarkUnread: boolean;
  moreErr: boolean;
  hasMore: boolean;
  loadingMore: boolean;
  showDetailOnMobile: boolean;
  onRetry: () => void;
  onToggleSmartMerge: () => void;
  onClearSearch: () => void;
  onResetFilters: () => void;
  onSelectGroup: (group: InboxGroup) => void;
  onToggleGroupRead: (group: InboxGroup) => void;
  onLoadMore: () => void;
}) {
  return (
    <div
      aria-busy={loading || undefined}
      className={cn(
        "min-h-0 min-w-0 flex-col overflow-x-hidden overflow-y-auto bg-bg px-3 py-3 lg:w-[375px] lg:shrink-0 lg:border-r lg:border-border",
        showDetailOnMobile ? "hidden lg:flex" : "flex flex-1 lg:flex-none",
      )}
    >
      {!auth ? (
        <EmptyState
          icon={Bell}
          title="请先登录"
          hint="登录后可查看你的站内信。"
        />
      ) : loading ? (
        <>
          <p className="sr-only" aria-live="polite">
            正在加载站内信…
          </p>
          <SkeletonRows />
        </>
      ) : err ? (
        <div
          role="alert"
          className="flex flex-col items-center gap-3 px-5 py-14 text-center"
        >
          <p className="text-body text-danger">{err}</p>
          <Button variant="secondary" size="sm" onClick={onRetry}>
            继续
          </Button>
        </div>
      ) : messageCount === 0 ? (
        <div aria-live="polite">
          {unreadOnly ? (
            <EmptyState
              icon={BellOff}
              title="没有未读消息"
              hint="你已读完所有消息。"
            />
          ) : (
            <EmptyState
              icon={Inbox}
              title="暂无消息"
              hint="有新的通知、公告或活动会显示在这里。"
            />
          )}
        </div>
      ) : (
        <div className="flex flex-col gap-3">
          {/* 智能合并状态提示条：有合并重复项或关闭合并时展示，支持一键开关 */}
          {(mergedCount > 0 || !smartMerge) && (
            <div className="flex items-center justify-between gap-2 rounded-xl border border-border bg-surface px-3 py-2 text-caption text-muted">
              <span className="flex min-w-0 items-center gap-1.5">
                <Layers
                  size={13}
                  strokeWidth={2}
                  aria-hidden
                  className="shrink-0 text-accent"
                />
                <span className="truncate">
                  {smartMerge ? (
                    <>
                      已合并{" "}
                      <strong className="font-semibold text-fg">
                        {mergedCount} 条重复告警
                      </strong>
                    </>
                  ) : (
                    "已展开全部重复告警"
                  )}
                </span>
              </span>
              <button
                type="button"
                role="switch"
                aria-checked={smartMerge}
                aria-label="智能合并重复告警"
                onClick={onToggleSmartMerge}
                className={cn(
                  "relative inline-flex h-4 w-7 shrink-0 items-center rounded-full transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                  smartMerge ? "bg-accent" : "bg-border-strong",
                )}
              >
                <span
                  className={cn(
                    "inline-block size-3 rounded-full bg-surface shadow-soft transition-transform",
                    smartMerge ? "translate-x-3.5" : "translate-x-0.5",
                  )}
                />
              </button>
            </div>
          )}

          {/* 搜索结果提示 */}
          {hasQuery && (
            <div className="flex items-center justify-between px-1.5 text-caption font-medium text-faint">
              <span>匹配结果 · {visibleGroupCount} 组</span>
              <button
                type="button"
                onClick={onClearSearch}
                className="text-accent hover:underline"
              >
                清除搜索
              </button>
            </div>
          )}

          {visibleGroupCount === 0 ? (
            <div aria-live="polite">
              <EmptyState
                icon={Search}
                title="没有匹配的消息"
                hint="尝试切换筛选条件或清空搜索关键词。"
                action={
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={onResetFilters}
                  >
                    查看全部消息
                  </Button>
                }
              />
            </div>
          ) : (
            dateBuckets.map((bucket) => {
              const segments = partitionBucketGroups(bucket.groups);
              return (
                <section
                  key={bucket.key}
                  aria-label={bucket.label}
                  className="flex flex-col gap-2"
                >
                  <div className="flex items-center justify-between px-1.5 text-caption font-semibold text-faint">
                    <span>{bucket.label}</span>
                    <span className="tabular-nums">
                      {bucket.unreadGroupCount > 0
                        ? `${bucket.unreadGroupCount} 组未读`
                        : "已读"}
                    </span>
                  </div>

                  {segments.map((seg, segIdx) =>
                    seg.kind === "stacked" ? (
                      <div key={seg.group.id} className="relative mb-1.5">
                        <div
                          aria-hidden
                          className="pointer-events-none absolute inset-x-3 -bottom-1.5 h-2.5 rounded-b-xl border border-t-0 border-border bg-surface/80"
                        />
                        <ul className="relative z-[1] overflow-hidden rounded-2xl border border-border bg-surface shadow-soft">
                          <InboxRowCard
                            group={seg.group}
                            selected={selectedGroupId === seg.group.id}
                            onSelect={onSelectGroup}
                            onToggleRead={onToggleGroupRead}
                            canMarkUnread={canMarkUnread}
                          />
                        </ul>
                      </div>
                    ) : (
                      <ul
                        key={`${bucket.key}-list-${segIdx}`}
                        className="divide-y divide-border overflow-hidden rounded-2xl border border-border bg-surface shadow-soft"
                      >
                        {seg.groups.map((group) => (
                          <InboxRowCard
                            key={group.id}
                            group={group}
                            selected={selectedGroupId === group.id}
                            onSelect={onSelectGroup}
                            onToggleRead={onToggleGroupRead}
                            canMarkUnread={canMarkUnread}
                          />
                        ))}
                      </ul>
                    ),
                  )}
                </section>
              );
            })
          )}

          {/* 翻页加载更多 / 失败重试 */}
          {moreErr ? (
            <div className="px-2 py-2 text-center">
              <Button
                variant="ghost"
                size="sm"
                onClick={onLoadMore}
                className="text-danger"
              >
                加载失败，点击继续
              </Button>
            </div>
          ) : hasMore ? (
            <div className="px-2 py-2 text-center">
              <Button
                variant="ghost"
                size="sm"
                onClick={onLoadMore}
                disabled={loadingMore}
                className="gap-1.5 text-muted"
              >
                {loadingMore ? (
                  <>
                    <Spinner size={14} /> 加载中…
                  </>
                ) : (
                  "加载更多"
                )}
              </Button>
            </div>
          ) : null}
        </div>
      )}
    </div>
  );
}

export function InboxShortcutFooter({
  loading,
  visibleGroupCount,
}: {
  loading: boolean;
  visibleGroupCount: number;
}) {
  return (
    <div className="hidden shrink-0 items-center justify-between border-t border-border bg-bg px-4.5 py-2 text-caption text-faint lg:flex">
      <div className="flex items-center gap-3.5">
        <span className="inline-flex items-center gap-1">
          <kbd className="oc-kbd">J</kbd>
          <kbd className="oc-kbd">K</kbd>
          <span>切换消息</span>
        </span>
        <span className="inline-flex items-center gap-1">
          <kbd className="oc-kbd">E</kbd>
          <span>标为已读/未读</span>
        </span>
        <span className="inline-flex items-center gap-1">
          <kbd className="oc-kbd">/</kbd>
          <span>搜索</span>
        </span>
        <span className="inline-flex items-center gap-1">
          <kbd className="oc-kbd">Esc</kbd>
          <span>关闭</span>
        </span>
      </div>
      {!loading && visibleGroupCount > 0 && (
        <span className="tabular-nums">共 {visibleGroupCount} 组消息</span>
      )}
    </div>
  );
}

/** 首屏加载骨架：纸面分组卡片形态，对齐真实列表。 */
function SkeletonRows() {
  return (
    <ul
      className="divide-y divide-border overflow-hidden rounded-2xl border border-border bg-surface shadow-soft"
      aria-hidden
    >
      {[0, 1, 2, 3].map((i) => (
        <li key={i} className="flex gap-3 px-3.5 py-3.5">
          <Skeleton className="size-[30px] shrink-0 rounded-lg" />
          <div className="min-w-0 flex-1">
            <Skeleton className="h-3.5 w-1/2" />
            <Skeleton className="mt-2 h-3 w-full" />
            <Skeleton className="mt-1.5 h-3 w-3/4" />
            <Skeleton className="mt-2 h-4 w-16 rounded-md" />
          </div>
        </li>
      ))}
    </ul>
  );
}
