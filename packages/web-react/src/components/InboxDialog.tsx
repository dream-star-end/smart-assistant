import {
  Bell,
  BellOff,
  CheckCheck,
  Inbox,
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
import { InboxRowCard } from "./inbox/InboxRowCard";
import {
  Alert,
  Button,
  EmptyState,
  IconButton,
  Sheet,
  Skeleton,
  Spinner,
} from "./ui";

export { stripHtmlComments, stripMarkdownSummary } from "../lib/inboxIntelligence";

/** 每页拉取条数。列表滚到底靠「加载更多」翻页（返回条数 == LIMIT 视为可能还有）。 */
const LIMIT = 30;

const FILTER_ORDER: readonly InboxFilterKind[] = [
  "all",
  "unread",
  "critical",
  "warning",
  "system",
];

const CATEGORY_TABS: readonly { key: InboxCategoryFilter; label: string }[] = [
  { key: "all", label: "全部" },
  { key: "user", label: "个人" },
  { key: "operations", label: "运维" },
  { key: "automation", label: "自动化" },
  { key: "billing", label: "账单" },
];

function matchesInboxCategory(m: InboxMessage, cat: InboxCategory): boolean {
  return m.category ? m.category === cat : cat === "user";
}

function normalizeMessageCategory(m: InboxMessage): InboxCategory {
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

function isEditableTarget(target: EventTarget | null): boolean {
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
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="搜索标题、服务名或正文…"
              aria-label="搜索站内信"
              className="oc-field-control h-8 w-full rounded-lg border border-border-control/30 pl-8 pr-8 text-base text-fg outline-none placeholder:text-fg/40 placeholder:text-sm focus:border-accent focus-visible:ring-2 focus-visible:ring-ring/20 md:text-meta"
            />
            {searchQuery ? (
              <button
                type="button"
                aria-label="清空搜索"
                onClick={() => {
                  setSearchQuery("");
                  searchInputRef.current?.focus();
                }}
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

        {/* 分类栏 */}
        <div className="border-b border-border bg-surface px-4 lg:px-4.5">
          <div
            role="tablist"
            aria-label="站内信分类"
            aria-orientation="horizontal"
            data-inbox-categories="tabs"
            className="no-scrollbar flex min-w-0 items-center gap-1 overflow-x-auto"
          >
            {CATEGORY_TABS.map((item, idx) => {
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
                  onClick={() => setCategory(item.key)}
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
                    <span className="inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-hover px-1 text-[11px] font-medium tabular-nums text-muted">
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
                      <span
                        aria-hidden
                        className="size-1.5 rounded-full bg-danger"
                      />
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
                      <span
                        aria-hidden
                        className="size-1.5 rounded-full bg-warning"
                      />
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
      </div>

      {/* 主体：桌面双栏（左列表 + 右专注阅读）/ 移动端单栏切换 */}
      <div
        data-product-feature={PRODUCT_CAPABILITIES.inbox.id}
        className="flex min-h-0 min-w-0 flex-1 overflow-hidden"
      >
        {/* 左侧列表栏 */}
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
              <Button variant="secondary" size="sm" onClick={retry}>
                继续
              </Button>
            </div>
          ) : messages.length === 0 ? (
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
                    onClick={() => setSmartMerge((v) => !v)}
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
                  <span>匹配结果 · {visibleGroups.length} 组</span>
                  <button
                    type="button"
                    onClick={() => setSearchQuery("")}
                    className="text-accent hover:underline"
                  >
                    清除搜索
                  </button>
                </div>
              )}

              {visibleGroups.length === 0 ? (
                <div aria-live="polite">
                  <EmptyState
                    icon={Search}
                    title="没有匹配的消息"
                    hint="尝试切换筛选条件或清空搜索关键词。"
                    action={
                      <Button
                        variant="secondary"
                        size="sm"
                        onClick={() => {
                          setSearchQuery("");
                          if (filter !== "all") setFilter("all");
                          if (category !== "all") setCategory("all");
                        }}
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
                          <div
                            key={seg.group.id}
                            className="relative mb-1.5"
                          >
                            <div
                              aria-hidden
                              className="pointer-events-none absolute inset-x-3 -bottom-1.5 h-2.5 rounded-b-xl border border-t-0 border-border bg-surface/80"
                            />
                            <ul className="relative z-[1] overflow-hidden rounded-2xl border border-border bg-surface shadow-soft">
                              <InboxRowCard
                                group={seg.group}
                                selected={selectedGroup?.id === seg.group.id}
                                onSelect={selectGroup}
                                onToggleRead={toggleGroupRead}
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
                                selected={selectedGroup?.id === group.id}
                                onSelect={selectGroup}
                                onToggleRead={toggleGroupRead}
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
                    onClick={loadMore}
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
                    onClick={loadMore}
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

      {/* 桌面端底部快捷键提示条 */}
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
        {!loading && visibleGroups.length > 0 && (
          <span className="tabular-nums">共 {visibleGroups.length} 组消息</span>
        )}
      </div>
    </Sheet>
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
