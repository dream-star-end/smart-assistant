import {
  Bell,
  CheckCheck,
  Layers,
  Search,
  X,
} from "lucide-react";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import { useAuthAccessGeneration } from "../hooks/useAuthAccessGeneration";
import { api, apiErrorMessage } from "../lib/api";
import {
  bucketInboxGroupsByDate,
  groupInboxMessages,
  matchesInboxFilter,
  type InboxFilterKind,
  type InboxGroup,
} from "../lib/inboxIntelligence";
import { PRODUCT_CAPABILITIES } from "../lib/productCapabilities";
import type {
  AuthSession,
  InboxCategory,
  InboxCategoryFilter,
  InboxMessage,
  InboxUnreadByCategory,
} from "../lib/types";
import { cn } from "../lib/utils";
import { InboxDetailPane } from "./inbox/InboxDetailPane";
import {
  INBOX_CATEGORY_TABS,
  INBOX_FILTER_ORDER,
  InboxFilterBars,
  InboxListPane,
  InboxSearchInput,
  InboxShortcutFooter,
  isEditableTarget,
  matchesInboxCategory,
  normalizeMessageCategory,
} from "./inbox/InboxDialogPanes";
import {
  Button,
  IconButton,
  Sheet,
  StatusPill,
} from "./ui";

export { stripHtmlComments, stripMarkdownSummary } from "../lib/inboxIntelligence";

/** 每页拉取条数。列表滚到底靠「加载更多」翻页（返回条数 == LIMIT 视为可能还有）。 */
const LIMIT = 30;

const FILTER_ORDER = INBOX_FILTER_ORDER;
const CATEGORY_TABS = INBOX_CATEGORY_TABS;

export interface InboxDialogProps {
  open: boolean;
  refreshRevision?: number;
  auth: AuthSession | null;
  onClose: () => void;
  /** 标记已读/未读后通知父层回拉未读真值，刷新顶栏铃铛红点。 */
  onUnreadChange: () => void;
  /** 可选：按分类未读计数，用于在分类标签上展示细微未读角标。 */
  unreadByCategory?: InboxUnreadByCategory;
  /** 点击「带入对话让助手排查」时的回调，传入生成好的排查提示词。 */
  onAskAssistant?: (prompt: string) => void;
}

/**
 * 站内信通知抽屉（OCV5-1046 全面重构）：
 * - 移动端：全屏抽屉，列表视图 ↔ 专注阅读详情视图切换，支持搜索与左滑速标已读/未读。
 * - 桌面端（lg+）：宽屏悬浮双栏（左列表 375px + 右专注阅读）+ 键盘流（J/K/E//）。
 * - 核心不变量：打开绝不自动标已读；「未读」Tab 内点开变已读的条目留在当前列表；
 *   loadMore 在 unread 下按本地仍未读条数算 offset；保留完整的竞态保护。
 */
export function InboxDialog({
  open,
  auth,
  onClose,
  onUnreadChange,
  unreadByCategory,
  refreshRevision = 0,
  onAskAssistant,
}: InboxDialogProps) {
  const [category, setCategory] = useState<InboxCategoryFilter>("all");
  const [filter, setFilter] = useState<InboxFilterKind>("all");
  const [searchQuery, setSearchQuery] = useState("");
  const [mobileSearchOpen, setMobileSearchOpen] = useState(false);
  const [smartMerge, setSmartMerge] = useState(true);
  const [messages, setMessages] = useState<InboxMessage[]>([]);
  const [unreadCount, setUnreadCount] = useState(0);
  const [localUnreadByCategory, setLocalUnreadByCategory] = useState<
    InboxUnreadByCategory | undefined
  >(unreadByCategory);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [hasMore, setHasMore] = useState(false);
  const [moreErr, setMoreErr] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [markingAll, setMarkingAll] = useState(false);
  const [markAllErr, setMarkAllErr] = useState<string | null>(null);
  const [selectedGroupId, setSelectedGroupId] = useState<string | null>(null);
  // 重试计数：递增以强制首屏拉取 effect 重跑。
  const [reloadTick, setReloadTick] = useState(0);

  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const tabRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const categoryTabRefs = useRef<(HTMLButtonElement | null)[]>([]);

  useEffect(() => {
    setLocalUnreadByCategory(unreadByCategory);
  }, [unreadByCategory]);

  const unreadOnly = filter === "unread";
  const accessGeneration = useAuthAccessGeneration(auth);
  const listIdentity = useMemo(
    () => ({
      open,
      auth,
      unreadOnly,
      category,
      reloadTick,
      refreshRevision,
      accessGeneration,
    }),
    [open, auth, unreadOnly, category, reloadTick, refreshRevision, accessGeneration],
  );
  const latestList = useRef(listIdentity);
  latestList.current = listIdentity;
  const isCurrentList = useCallback(
    () =>
      latestList.current === listIdentity &&
      (auth?.getAccessGeneration?.() ?? -1) === listIdentity.accessGeneration,
    [auth, listIdentity],
  );

  // 关闭时复位到初始分类 / 筛选 / 搜索 / 未选中态，下次打开是干净状态。
  useEffect(() => {
    if (!open) {
      setCategory("all");
      setFilter("all");
      setSearchQuery("");
      setMobileSearchOpen(false);
      setSelectedGroupId(null);
    }
  }, [open]);

  // 首屏 / 切分类 / 切入或切出未读 Tab / 重试 / refreshRevision 变化：拉第一页。
  useEffect(() => {
    if (!open || !auth || !auth.snapshot().token) return;
    let alive = true;
    setLoadingMore(false);
    setMarkingAll(false);
    setLoading(true);
    setErr(null);
    setMarkAllErr(null);
    setMoreErr(false);
    setSelectedGroupId(null);
    const reqOpts =
      category !== "all"
        ? { limit: LIMIT, unreadOnly, category }
        : { limit: LIMIT, unreadOnly };
    api
      .listInboxMessages(auth, reqOpts)
      .then((r) => {
        if (!alive || !isCurrentList()) return;
        setMessages(r.messages);
        setUnreadCount(r.unread_count);
        setHasMore(r.messages.length === LIMIT);
      })
      .catch((e) => {
        if (alive && isCurrentList()) {
          setErr(apiErrorMessage(e, "加载站内信失败"));
        }
      })
      .finally(() => {
        if (alive && isCurrentList()) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [open, auth, unreadOnly, category, isCurrentList]);

  const loadMore = useCallback(async () => {
    if (!open || !auth?.snapshot().token || loading || loadingMore) return;
    setLoadingMore(true);
    setMoreErr(false);
    try {
      // 未读 Tab 的 offset 用「已加载且仍未读」条数：本地点开转已读的条目已不在
      // 服务端未读列表里，按 messages.length 翻页会跳过等量的未读消息。
      const offset = unreadOnly
        ? messages.filter((m) => !m.read).length
        : messages.length;
      const reqOpts =
        category !== "all"
          ? { limit: LIMIT, offset, unreadOnly, category }
          : { limit: LIMIT, offset, unreadOnly };
      const r = await api.listInboxMessages(auth, reqOpts);
      if (!isCurrentList()) return;
      setMessages((cur) => [...cur, ...r.messages]);
      setUnreadCount(r.unread_count);
      setHasMore(r.messages.length === LIMIT);
    } catch {
      if (isCurrentList()) setMoreErr(true);
    } finally {
      if (isCurrentList()) setLoadingMore(false);
    }
  }, [open, auth, loading, loadingMore, messages, unreadOnly, category, isCurrentList]);

  // 聚合与筛选：在 unread Tab 下保留本地刚点开变已读的条目（避免阅读中瞬间消失）。
  const { groups: allGroups, mergedCount } = useMemo(
    () => groupInboxMessages(messages, smartMerge),
    [messages, smartMerge],
  );

  const criticalCount = useMemo(
    () => allGroups.filter((g) => g.severity === "critical").length,
    [allGroups],
  );

  const warningCount = useMemo(
    () => allGroups.filter((g) => g.severity === "warning").length,
    [allGroups],
  );

  const visibleGroups = useMemo(() => {
    const effectiveFilter: InboxFilterKind = unreadOnly ? "all" : filter;
    return allGroups.filter((g) =>
      matchesInboxFilter(g, effectiveFilter, searchQuery),
    );
  }, [allGroups, unreadOnly, filter, searchQuery]);

  const dateBuckets = useMemo(
    () => bucketInboxGroupsByDate(visibleGroups),
    [visibleGroups],
  );

  const selectedGroup = useMemo(() => {
    if (!selectedGroupId) return null;
    return (
      allGroups.find(
        (g) =>
          g.id === selectedGroupId ||
          g.items.some((item) => item.id === selectedGroupId),
      ) ?? null
    );
  }, [allGroups, selectedGroupId]);

  const canMarkUnread = typeof api.markInboxUnread === "function";

  const markIdsRead = useCallback(
    (ids: string[]) => {
      if (!auth || ids.length === 0) return;
      const idSet = new Set(ids);
      const affected = messages.filter((x) => !x.read && idSet.has(x.id));
      setMessages((cur) =>
        cur.map((x) => (idSet.has(x.id) ? { ...x, read: true } : x)),
      );
      setUnreadCount((c) => Math.max(0, c - idSet.size));
      if (affected.length > 0) {
        setLocalUnreadByCategory((cur) => {
          if (!cur) return cur;
          const next = { ...cur };
          for (const msg of affected) {
            const cat = normalizeMessageCategory(msg);
            next[cat] = Math.max(0, (next[cat] ?? 0) - 1);
          }
          return next;
        });
      }
      void Promise.allSettled(
        ids.map((id) => api.markInboxRead(auth, id)),
      ).then((results) => {
        const anySucceeded = results.some((r) => r.status === "fulfilled");
        if (anySucceeded && isCurrentList()) {
          onUnreadChange();
        }
      });
    },
    [auth, messages, isCurrentList, onUnreadChange],
  );

  const markGroupRead = useCallback(
    (group: InboxGroup) => {
      if (group.unreadIds.length === 0) return;
      markIdsRead(group.unreadIds);
    },
    [markIdsRead],
  );

  const markGroupUnread = useCallback(
    (group: InboxGroup) => {
      const markUnreadFn = api.markInboxUnread;
      if (!auth || typeof markUnreadFn !== "function") return;
      const readItems = group.items.filter((m) => m.read);
      const readIds = readItems.map((m) => m.id);
      if (readIds.length === 0) return;
      const idSet = new Set(readIds);
      setMessages((cur) =>
        cur.map((x) => (idSet.has(x.id) ? { ...x, read: false } : x)),
      );
      setUnreadCount((c) => c + idSet.size);
      setLocalUnreadByCategory((cur) => {
        if (!cur) return cur;
        const next = { ...cur };
        for (const msg of readItems) {
          const cat = normalizeMessageCategory(msg);
          next[cat] = (next[cat] ?? 0) + 1;
        }
        return next;
      });
      void Promise.allSettled(
        readIds.map((id) => markUnreadFn(auth, id)),
      ).then((results) => {
        const anySucceeded = results.some((r) => r.status === "fulfilled");
        if (anySucceeded && isCurrentList()) {
          onUnreadChange();
        }
      });
    },
    [auth, isCurrentList, onUnreadChange],
  );

  const toggleGroupRead = useCallback(
    (group: InboxGroup) => {
      if (group.unreadIds.length > 0) {
        markIdsRead(group.unreadIds);
      } else {
        markGroupUnread(group);
      }
    },
    [markIdsRead, markGroupUnread],
  );

  const selectGroup = useCallback(
    (group: InboxGroup) => {
      setSelectedGroupId(group.id);
      if (group.unreadIds.length > 0) {
        markIdsRead(group.unreadIds);
      }
    },
    [markIdsRead],
  );

  const categoryLocalUnread = useMemo(
    () =>
      category === "all"
        ? messages.filter((m) => !m.read).length
        : messages.filter((m) => !m.read && matchesInboxCategory(m, category))
            .length,
    [messages, category],
  );

  const currentScopeUnread =
    category === "all"
      ? unreadCount
      : Math.max(localUnreadByCategory?.[category] ?? 0, categoryLocalUnread);

  const markAll = useCallback(async () => {
    if (!auth || markingAll || currentScopeUnread === 0) return;
    setMarkingAll(true);
    setMarkAllErr(null);
    try {
      if (category !== "all") {
        const res = await api.markAllInboxRead(auth, { category });
        if (!isCurrentList()) return;
        const markedLocal = messages.filter(
          (m) => !m.read && matchesInboxCategory(m, category),
        ).length;
        setMessages((cur) =>
          cur.map((m) =>
            !m.read && matchesInboxCategory(m, category)
              ? { ...m, read: true }
              : m,
          ),
        );
        const serverInserted =
          typeof res?.inserted === "number" ? res.inserted : 0;
        const delta = markedLocal > 0 ? markedLocal : serverInserted;
        setUnreadCount((c) => Math.max(0, c - delta));
        setLocalUnreadByCategory((cur) =>
          cur ? { ...cur, [category]: 0 } : cur,
        );
      } else {
        await api.markAllInboxRead(auth);
        if (!isCurrentList()) return;
        setMessages((cur) => cur.map((m) => (m.read ? m : { ...m, read: true })));
        setUnreadCount(0);
        setLocalUnreadByCategory((cur) => (cur ? {} : cur));
      }
      onUnreadChange();
    } catch (e) {
      if (isCurrentList()) {
        setMarkAllErr(
          apiErrorMessage(
            e,
            category !== "all" ? "本类已读失败，请重试" : "全部已读失败，请重试",
          ),
        );
      }
    } finally {
      if (isCurrentList()) setMarkingAll(false);
    }
  }, [
    auth,
    markingAll,
    currentScopeUnread,
    category,
    messages,
    onUnreadChange,
    isCurrentList,
  ]);

  const retry = useCallback(() => setReloadTick((n) => n + 1), []);

  const shortcutStateRef = useRef({
    visibleGroups,
    selectedGroup,
    selectGroup,
    toggleGroupRead,
  });
  shortcutStateRef.current = {
    visibleGroups,
    selectedGroup,
    selectGroup,
    toggleGroupRead,
  };

  // 键盘流：J/K（或 ↑/↓）切换消息、E 切换已读/未读、/ 聚焦搜索框。
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (isEditableTarget(e.target)) return;

      if (e.key === "/") {
        e.preventDefault();
        setMobileSearchOpen(true);
        window.requestAnimationFrame(() => {
          searchInputRef.current?.focus();
        });
        return;
      }

      const {
        visibleGroups: groups,
        selectedGroup: current,
        selectGroup: onSelect,
        toggleGroupRead: onToggle,
      } = shortcutStateRef.current;

      if (e.key === "j" || e.key === "J" || e.key === "ArrowDown") {
        if (groups.length === 0) return;
        e.preventDefault();
        const curIdx = current
          ? groups.findIndex((g) => g.id === current.id)
          : -1;
        const nextIdx =
          curIdx < 0 ? 0 : Math.min(groups.length - 1, curIdx + 1);
        onSelect(groups[nextIdx]);
        return;
      }

      if (e.key === "k" || e.key === "K" || e.key === "ArrowUp") {
        if (groups.length === 0) return;
        e.preventDefault();
        const curIdx = current
          ? groups.findIndex((g) => g.id === current.id)
          : -1;
        const nextIdx = curIdx <= 0 ? 0 : curIdx - 1;
        onSelect(groups[nextIdx]);
        return;
      }

      if (e.key === "e" || e.key === "E") {
        if (!current) return;
        e.preventDefault();
        onToggle(current);
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open]);

  const onCategoryKeyDown = (
    e: ReactKeyboardEvent<HTMLButtonElement>,
    idx: number,
  ) => {
    const last = CATEGORY_TABS.length - 1;
    let next = -1;
    if (e.key === "ArrowRight") next = idx === last ? 0 : idx + 1;
    else if (e.key === "ArrowLeft") next = idx === 0 ? last : idx - 1;
    else if (e.key === "Home") next = 0;
    else if (e.key === "End") next = last;
    if (next === -1) return;
    e.preventDefault();
    setCategory(CATEGORY_TABS[next].key);
    categoryTabRefs.current[next]?.focus();
  };

  const onTabKeyDown = (e: ReactKeyboardEvent<HTMLButtonElement>, idx: number) => {
    const last = FILTER_ORDER.length - 1;
    let next = -1;
    if (e.key === "ArrowRight") next = idx === last ? 0 : idx + 1;
    else if (e.key === "ArrowLeft") next = idx === 0 ? last : idx - 1;
    else if (e.key === "Home") next = 0;
    else if (e.key === "End") next = last;
    if (next === -1) return;
    e.preventDefault();
    setFilter(FILTER_ORDER[next]);
    tabRefs.current[next]?.focus();
  };

  const unreadTabLabel =
    unreadCount > 0
      ? `未读 (${unreadCount > 99 ? "99+" : unreadCount})`
      : "未读";

  const hasQuery = searchQuery.trim().length > 0;
  const showDetailOnMobile = selectedGroup !== null;

  return (
    <Sheet
      open={open}
      onOpenChange={(o) => !o && onClose()}
      side="right"
      srTitle="站内信"
      className="inset-0 w-full max-w-none overflow-hidden border-0 bg-surface px-0 lg:inset-y-3 lg:left-auto lg:right-3 lg:w-[min(940px,92vw)] lg:max-w-[940px] lg:rounded-2xl lg:border lg:border-border-strong lg:p-0 lg:shadow-float"
    >
      {/* 顶栏 + 筛选栏（移动端进入详情时隐藏，桌面端常驻） */}
      <div
        className={cn(
          "min-w-0 shrink-0 bg-surface",
          showDetailOnMobile && "hidden lg:block",
        )}
      >
        {/* 顶栏 */}
        <div className="flex flex-wrap items-center gap-2 border-b border-border px-3.5 py-2.5 lg:flex-nowrap lg:gap-3 lg:px-4.5">
          <div className="flex min-w-0 items-center gap-2 lg:gap-2.5">
            <span
              className="oc-icon-badge oc-icon-badge-accent hidden size-[30px] rounded-lg sm:inline-flex"
              aria-hidden
            >
              <Bell size={15} strokeWidth={2} />
            </span>
            <span className="shrink-0 text-title font-bold tracking-tight text-fg">
              站内信
            </span>
            {unreadCount > 0 && (
              <span className="inline-flex shrink-0 items-center whitespace-nowrap rounded-full bg-accent-soft px-2 py-0.5 text-caption font-semibold tabular-nums text-accent">
                {unreadCount} 未读
              </span>
            )}
          </div>

          {/* 唯一搜索输入框：桌面端常驻内联，移动端点击搜索图标后折行展开 */}
          <InboxSearchInput
            searchInputRef={searchInputRef}
            searchQuery={searchQuery}
            mobileSearchOpen={mobileSearchOpen}
            onChange={setSearchQuery}
            onClear={() => {
              setSearchQuery("");
              searchInputRef.current?.focus();
            }}
          />

          {/* 右侧工具按钮 */}
          <div className="ml-auto flex shrink-0 items-center gap-1 lg:gap-1.5">
            <IconButton
              variant="ghost"
              size="sm"
              shape="square"
              aria-label="切换搜索框"
              aria-expanded={mobileSearchOpen}
              onClick={() => {
                setMobileSearchOpen((v) => {
                  const next = !v;
                  if (next) {
                    window.requestAnimationFrame(() =>
                      searchInputRef.current?.focus(),
                    );
                  }
                  return next;
                });
              }}
              className={cn(
                "lg:hidden",
                (mobileSearchOpen || hasQuery) && "bg-accent-soft text-accent",
              )}
            >
              <Search size={15} strokeWidth={2} />
            </IconButton>

            <button
              type="button"
              aria-pressed={smartMerge}
              onClick={() => setSmartMerge((v) => !v)}
              className={cn(
                "hidden h-8 items-center gap-1.5 rounded-lg border px-2.5 text-meta font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring lg:inline-flex",
                smartMerge
                  ? "border-accent/30 bg-accent-soft text-accent"
                  : "border-border bg-bg text-muted hover:border-border-strong hover:text-fg",
              )}
            >
              <Layers size={13} strokeWidth={2} aria-hidden />
              智能合并重复
            </button>

            <Button
              variant="subtle"
              size="sm"
              onClick={markAll}
              disabled={markingAll || currentScopeUnread === 0}
              className="h-8 gap-1.5 px-2.5 text-meta"
            >
              <CheckCheck size={14} strokeWidth={2} aria-hidden />
              {category === "all" ? "全部已读" : "本类已读"}
            </Button>

            <IconButton
              variant="muted"
              size="sm"
              shape="square"
              aria-label="关闭"
              onClick={onClose}
            >
              <X size={17} strokeWidth={2} />
            </IconButton>
          </div>
        </div>

        <InboxFilterBars
          category={category}
          localUnreadByCategory={localUnreadByCategory}
          smartMerge={smartMerge}
          mergedCount={mergedCount}
          markAllErr={markAllErr}
          categoryTabRefs={categoryTabRefs}
          onSelectCategory={setCategory}
          onCategoryKeyDown={onCategoryKeyDown}
          filterPills={
            <div
              role="tablist"
              aria-label="站内信筛选"
              aria-orientation="horizontal"
              data-inbox-filters="pills"
              className="no-scrollbar flex min-w-0 items-center gap-1.5 overflow-x-auto"
            >
              {FILTER_ORDER.map((key, idx) => {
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
                    onClick={() => setFilter(key)}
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
          }
        />
      </div>

      {/* 主体：桌面双栏（左列表 + 右专注阅读）/ 移动端单栏切换 */}
      <div
        data-product-feature={PRODUCT_CAPABILITIES.inbox.id}
        className="flex min-h-0 min-w-0 flex-1 overflow-hidden"
      >
        <InboxListPane
          auth={auth}
          loading={loading}
          err={err}
          unreadOnly={unreadOnly}
          messageCount={messages.length}
          smartMerge={smartMerge}
          mergedCount={mergedCount}
          hasQuery={hasQuery}
          visibleGroupCount={visibleGroups.length}
          dateBuckets={dateBuckets}
          selectedGroupId={selectedGroup?.id ?? null}
          canMarkUnread={canMarkUnread}
          moreErr={moreErr}
          hasMore={hasMore}
          loadingMore={loadingMore}
          showDetailOnMobile={showDetailOnMobile}
          onRetry={retry}
          onToggleSmartMerge={() => setSmartMerge((v) => !v)}
          onClearSearch={() => setSearchQuery("")}
          onResetFilters={() => {
            setSearchQuery("");
            if (filter !== "all") setFilter("all");
            if (category !== "all") setCategory("all");
          }}
          onSelectGroup={selectGroup}
          onToggleGroupRead={toggleGroupRead}
          onLoadMore={loadMore}
        />

        {/* 右侧专注阅读栏 */}
        <div
          data-inbox-detail-pane="true"
          className={cn(
            "min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-surface",
            showDetailOnMobile ? "flex" : "hidden lg:flex",
          )}
        >
          <InboxDetailPane
            group={selectedGroup}
            auth={auth}
            unreadCount={unreadCount}
            canMarkUnread={canMarkUnread}
            onBack={() => setSelectedGroupId(null)}
            onMarkGroupRead={markGroupRead}
            onToggleGroupRead={toggleGroupRead}
            onAskAssistant={onAskAssistant}
          />
        </div>
      </div>

      <InboxShortcutFooter
        loading={loading}
        visibleGroupCount={visibleGroups.length}
      />
    </Sheet>
  );
}
