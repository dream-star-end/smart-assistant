import { Bell, BellOff, Inbox, Layers, Search, X } from "lucide-react";
import type {
  KeyboardEvent as ReactKeyboardEvent,
  MutableRefObject,
  ReactNode,
  RefObject,
} from "react";
import { useDeveloperMode } from "../../lib/developerMode";
import type {
  InboxDateBucket,
  InboxFilterKind,
  InboxGroup,
} from "../../lib/inboxIntelligence";
import type {
  AuthSession,
  InboxCategory,
  InboxCategoryFilter,
  InboxMessage,
  InboxUnreadByCategory,
} from "../../lib/types";
import { cn } from "../../lib/utils";
import {
  Alert,
  Button,
  EmptyState,
  Skeleton,
  Spinner,
} from "../ui";
import { InboxRowCard } from "./InboxRowCard";

export function matchesInboxCategory(
  m: InboxMessage,
  cat: InboxCategory,
): boolean {
  return m.category ? m.category === cat : cat === "user";
}

export function normalizeMessageCategory(m: InboxMessage): InboxCategory {
  switch (m.category) {
    case "user":
    case "automation":
    case "billing":
    case "operations":
    case "marketing":
      return m.category;
    default:
      return "user";
  }
}

export function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return (
    tag === "INPUT" ||
    tag === "TEXTAREA" ||
    tag === "SELECT" ||
    target.isContentEditable ||
    target.getAttribute("role") === "combobox" ||
    target.hasAttribute("data-oc-select-trigger")
  );
}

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

export function InboxSearchInput({
  searchInputRef,
  searchQuery,
  mobileSearchOpen,
  onChange,
  onClear,
}: {
  searchInputRef: RefObject<HTMLInputElement | null>;
  searchQuery: string;
  mobileSearchOpen: boolean;
  onChange: (value: string) => void;
  onClear: () => void;
}) {
  const [developerMode] = useDeveloperMode();
  return (
    <div
      className={cn(
        "relative items-center",
        mobileSearchOpen
          ? "order-last mt-1 flex w-full basis-full lg:order-none lg:mt-0 lg:ml-2 lg:w-60 lg:basis-auto"
          : "hidden lg:ml-2 lg:flex lg:w-60",
      )}
    >
      <Search
        size={14}
        strokeWidth={2}
        aria-hidden
        className="pointer-events-none absolute left-2.5 text-faint"
      />
      <input
        ref={searchInputRef}
        type="search"
        value={searchQuery}
        onChange={(e) => onChange(e.target.value)}
        placeholder={developerMode ? "搜索标题、服务名或正文…" : "搜索标题或正文…"}
        aria-label="搜索站内信"
        className="oc-field-control h-8 w-full rounded-lg border border-border-control/30 pl-8 pr-8 text-base text-fg outline-none placeholder:text-fg/40 placeholder:text-sm focus:border-accent focus-visible:ring-2 focus-visible:ring-ring/20 md:text-meta"
      />
      {searchQuery ? (
        <button
          type="button"
          aria-label="清空搜索"
          onClick={onClear}
          className="absolute right-1.5 inline-flex size-5 items-center justify-center rounded text-faint hover:bg-hover hover:text-fg"
        >
          <X size={12} strokeWidth={2} aria-hidden />
        </button>
      ) : (
        <kbd
          aria-hidden
          className="oc-kbd pointer-events-none absolute right-2 hidden lg:inline-flex"
        >
          /
        </kbd>
      )}
    </div>
  );
}

function InboxCategoryTabs({
  tabs,
  category,
  localUnreadByCategory,
  categoryTabRefs,
  onSelectCategory,
  onCategoryKeyDown,
}: {
  tabs: readonly { key: InboxCategoryFilter; label: string }[];
  category: InboxCategoryFilter;
  localUnreadByCategory: InboxUnreadByCategory | undefined;
  categoryTabRefs: MutableRefObject<Array<HTMLButtonElement | null>>;
  onSelectCategory: (cat: InboxCategoryFilter) => void;
  onCategoryKeyDown: (e: ReactKeyboardEvent<HTMLButtonElement>, idx: number) => void;
}) {
  return (
    <div className="border-b border-border bg-surface px-4 lg:px-4.5">
      <div
        role="tablist"
        aria-label="站内信分类"
        aria-orientation="horizontal"
        data-inbox-categories="tabs"
        className="no-scrollbar flex min-w-0 items-center gap-1 overflow-x-auto"
      >
        {tabs.map((item, idx) => {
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
  );
}

export function InboxFilterBars({
  category,
  localUnreadByCategory,
  smartMerge,
  mergedCount,
  markAllErr,
  categoryTabRefs,
  onSelectCategory,
  onCategoryKeyDown,
  filterPills,
  showOperations = false,
}: {
  category: InboxCategoryFilter;
  localUnreadByCategory: InboxUnreadByCategory | undefined;
  smartMerge: boolean;
  mergedCount: number;
  markAllErr: string | null;
  categoryTabRefs: MutableRefObject<Array<HTMLButtonElement | null>>;
  onSelectCategory: (cat: InboxCategoryFilter) => void;
  onCategoryKeyDown: (e: ReactKeyboardEvent<HTMLButtonElement>, idx: number) => void;
  filterPills: ReactNode;
  showOperations?: boolean;
}) {
  const [developerMode] = useDeveloperMode();
  const includeOperations =
    developerMode ||
    showOperations ||
    category === "operations" ||
    (localUnreadByCategory?.operations ?? 0) > 0;
  const visibleCategoryTabs = includeOperations
    ? INBOX_CATEGORY_TABS
    : INBOX_CATEGORY_TABS.filter((item) => item.key !== "operations");
  return (
    <>
      {/* 分类栏 */}
      <InboxCategoryTabs
        tabs={visibleCategoryTabs}
        category={category}
        localUnreadByCategory={localUnreadByCategory}
        categoryTabRefs={categoryTabRefs}
        onSelectCategory={onSelectCategory}
        onCategoryKeyDown={onCategoryKeyDown}
      />

      {/* 筛选副栏 */}
      <div className="flex items-center justify-between gap-2 border-b border-border bg-bg/60 px-4 py-2 lg:px-4.5">
        {filterPills}

        {smartMerge && mergedCount > 0 && (
          <span className="hidden shrink-0 text-caption tabular-nums text-faint lg:inline">
            已自动折叠 {mergedCount} 条{developerMode ? "重复告警" : "相似通知"}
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

function InboxSmartMergeBanner({
  smartMerge,
  mergedCount,
  developerMode,
  onToggleSmartMerge,
}: {
  smartMerge: boolean;
  mergedCount: number;
  developerMode: boolean;
  onToggleSmartMerge: () => void;
}) {
  return (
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
                {mergedCount} 条{developerMode ? "重复告警" : "相似通知"}
              </strong>
            </>
          ) : developerMode ? (
            "已展开全部重复告警"
          ) : (
            "已展开全部相似通知"
          )}
        </span>
      </span>
      <button
        type="button"
        role="switch"
        aria-checked={smartMerge}
        aria-label={developerMode ? "智能合并重复告警" : "智能合并相似通知"}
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
  );
}

function InboxDateBucketSection({
  bucket,
  selectedGroupId,
  canMarkUnread,
  onSelectGroup,
  onToggleGroupRead,
}: {
  bucket: InboxDateBucket;
  selectedGroupId: string | null;
  canMarkUnread: boolean;
  onSelectGroup: (group: InboxGroup) => void;
  onToggleGroupRead: (group: InboxGroup) => void;
}) {
  const segments = partitionBucketGroups(bucket.groups);
  return (
    <section aria-label={bucket.label} className="flex flex-col gap-2">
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
  const [developerMode] = useDeveloperMode();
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
            重试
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
            <InboxSmartMergeBanner
              smartMerge={smartMerge}
              mergedCount={mergedCount}
              developerMode={developerMode}
              onToggleSmartMerge={onToggleSmartMerge}
            />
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
            dateBuckets.map((bucket) => (
              <InboxDateBucketSection
                key={bucket.key}
                bucket={bucket}
                selectedGroupId={selectedGroupId}
                canMarkUnread={canMarkUnread}
                onSelectGroup={onSelectGroup}
                onToggleGroupRead={onToggleGroupRead}
              />
            ))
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
                加载失败，点击重试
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
