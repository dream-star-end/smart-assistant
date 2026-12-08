import {
  Bot,
  Check,
  ListFilter,
  ListPlus,
  Plus,
  Search,
  SlidersHorizontal,
  X,
  XCircle,
} from "lucide-react";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { useMdViewport, useViewportClass } from "../../hooks/useMdViewport";
import {
  ACTIVE_LIST_STATUSES,
  type BoardAgent,
  TICKET_PRIORITIES,
  TICKET_PRIORITY_TONE,
  TICKET_STATUSES,
  TICKET_TYPES,
  TICKET_TYPE_LABEL,
  type Ticket,
  type TicketListQuery,
  type TicketStatus,
  assigneeLabel,
} from "../../lib/taskboard";
import { cn } from "../../lib/utils";
import { Badge, Button, EmptyState, Input, Select, TimeAgo } from "../ui";
import { TicketCard, ticketTypeIcon } from "./TicketCard";
import { humanizePriority, humanizeTicketStatus } from "./fourColumnModel";

export type TicketBatchAction = "queue" | "done" | "cancel";

function ticketStatusTone(
  status: TicketStatus,
): "danger" | "success" | "warning" | "info" | "accent" | "neutral" {
  if (status === "blocked") return "danger";
  if (status === "done") return "success";
  if (status === "waiting_human") return "warning";
  if (status === "running") return "info";
  if (status === "ready") return "accent";
  return "neutral";
}

/** 搜索 / 标签输入到真正发请求的等待时间(毫秒)。 */
export const LIST_QUERY_DEBOUNCE_MS = 300;

/** 状态筛选的默认值 = 只看进行中;它不算「用户加的筛选」。 */
export function isDefaultStatusFilter(status: string | undefined): boolean {
  return status === ACTIVE_LIST_STATUSES;
}

/** 默认视图之外、用户主动加的筛选项个数(供「筛选 N」与「清除筛选」使用)。 */
export function countActiveFilters(query: TicketListQuery): number {
  return [
    query.type,
    query.priority,
    isDefaultStatusFilter(query.status) ? undefined : "status",
    query.assignee,
    query.label,
  ].filter(Boolean).length;
}

/**
 * 任务列表:桌面表格 / 移动卡片 + 筛选 + 批量操作。
 *
 * - 状态下拉有显式的「进行中（默认）」与「全部状态（含已完成 / 已取消）」两项。默认值不计入
 *   「筛选 N」,「清除筛选」恢复到默认进行中而不是删掉 status 让终态任务突然涌进来。
 * - 个人版默认隐藏面向研发的「类型（问题单/需求单/调研单/杂务单）」列。
 * - 搜索 / 标签输入本地即时回显,停顿 300ms 才发一次请求;中文输入法组合期间不发。
 * - 空态区分「项目还没有任务」「没有进行中的任务」「筛选没命中」三种情况,各给下一步。
 */
export function TicketListView({
  tickets,
  scopeKey,
  query,
  agents,
  onQueryChange,
  onOpenTicket,
  renderActions,
  hideFilters = false,
  showTypeColumn = false,
  total,
  loadedCount,
  onLoadMore,
  loadingMore = false,
  onCreateTicket,
  onBatchAction,
  batchBusy = false,
}: {
  tickets: Ticket[];
  scopeKey?: string | null;
  query: TicketListQuery;
  agents?: BoardAgent[];
  onQueryChange: (next: TicketListQuery) => void;
  onOpenTicket?: (ticket: Ticket) => void;
  renderActions?: (ticket: Ticket) => ReactNode;
  hideFilters?: boolean;
  /** 默认隐藏面向研发的「类型」列，仅在显式开启时展示。 */
  showTypeColumn?: boolean;
  total?: number;
  /** Number loaded before client-side filtering; pagination is not based on visible rows. */
  loadedCount?: number;
  onLoadMore?: () => void;
  loadingMore?: boolean;
  /** 空态里「新建任务」的入口。 */
  onCreateTicket?: () => void;
  /** 列表视图批量操作回调（返回 false 表示用户取消操作，保持选中态）。 */
  onBatchAction?: (action: TicketBatchAction, selected: Ticket[]) => Promise<boolean | undefined> | boolean | undefined;
  batchBusy?: boolean;
}) {
  const filterKey = JSON.stringify([scopeKey, query.projectId, query.stageId, query.q, query.type, query.status, query.priority, query.assignee, query.label]);
  const [pageState, setPageState] = useState({ key: "", index: 0 });
  const listScrollRef = useRef<HTMLDivElement>(null);
  const pageSize = 50;
  const pageCount = Math.max(1, Math.ceil(tickets.length / pageSize));
  const page = Math.min(pageState.key === filterKey ? pageState.index : 0, pageCount - 1);
  useEffect(() => {
    setPageState((state) =>
      state.key !== filterKey || state.index >= pageCount
        ? { key: filterKey, index: state.key === filterKey ? pageCount - 1 : 0 }
        : state,
    );
  }, [filterKey, pageCount]);
  const pageStart = page * pageSize;
  const pageTickets = useMemo(
    () => tickets.slice(pageStart, pageStart + pageSize),
    [pageStart, tickets],
  );
  const goToPage = (index: number) => {
    setPageState({ key: filterKey, index });
    if (listScrollRef.current) listScrollRef.current.scrollTop = 0;
  };
  const desktop = useMdViewport();
  const viewportClass = useViewportClass();
  // 折叠屏展开态（768–1023px medium）改用卡片列表，避免 8~9 列宽表横向挤压，≥1024px 才切入桌面表格。
  const showTable = desktop && (viewportClass === "expanded" || viewportClass === "wide");
  const [filtersOpen, setFiltersOpen] = useState(false);

  // ── 批量多选状态 ──────────────────────────────────────────────────────────
  const batchEnabled = Boolean(onBatchAction);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const prevScopeRef = useRef(scopeKey);
  useEffect(() => {
    if (prevScopeRef.current !== scopeKey) {
      prevScopeRef.current = scopeKey;
      setSelectedIds([]);
      return;
    }
    setSelectedIds((cur) => {
      if (cur.length === 0) return cur;
      const alive = new Set(tickets.map((t) => t.id));
      const next = cur.filter((id) => alive.has(id));
      return next.length === cur.length ? cur : next;
    });
  }, [scopeKey, tickets]);

  const selectedIdSet = useMemo(() => new Set(selectedIds), [selectedIds]);
  const selectedTickets = useMemo(
    () => tickets.filter((t) => selectedIdSet.has(t.id)),
    [selectedIdSet, tickets],
  );
  const pageSelectedCount = useMemo(
    () => pageTickets.filter((t) => selectedIdSet.has(t.id)).length,
    [pageTickets, selectedIdSet],
  );
  const allPageSelected = pageTickets.length > 0 && pageSelectedCount === pageTickets.length;
  const somePageSelected = pageSelectedCount > 0 && !allPageSelected;
  const selectAllRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (selectAllRef.current) {
      selectAllRef.current.indeterminate = somePageSelected;
    }
  }, [somePageSelected]);

  const toggleSelectOne = (id: string) => {
    setSelectedIds((cur) => (cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id]));
  };

  const toggleSelectAllPage = () => {
    const pageIds = pageTickets.map((t) => t.id);
    setSelectedIds((cur) => {
      if (allPageSelected) {
        const drop = new Set(pageIds);
        return cur.filter((id) => !drop.has(id));
      }
      const next = new Set(cur);
      for (const id of pageIds) next.add(id);
      return Array.from(next);
    });
  };

  const runBatch = async (action: TicketBatchAction) => {
    if (!onBatchAction || selectedTickets.length === 0 || batchBusy) return;
    const completed = await onBatchAction(action, selectedTickets);
    if (completed !== false) {
      setSelectedIds([]);
    }
  };

  const agentOptions = [
    { value: "", label: "全部执行助手" },
    ...(agents ?? []).map((a) => ({ value: `agent:${a.id}`, label: a.name || a.id })),
  ];
  const activeFilters = countActiveFilters(query);
  const clearFilters = () => {
    onQueryChange({ ...(query.q ? { q: query.q } : {}), status: ACTIVE_LIST_STATUSES });
    setFiltersOpen(false);
  };

  // ── 搜索 / 标签:本地草稿 + debounce ──────────────────────────────────────
  const [qDraft, setQDraft] = useState(query.q ?? '')
  const [labelDraft, setLabelDraft] = useState(query.label ?? '')
  const queryRef = useRef(query)
  queryRef.current = query
  const timerRef = useRef<number | null>(null)
  const pendingRef = useRef<Partial<TicketListQuery>>({})
  const composingRef = useRef(false)
  useEffect(() => {
    setQDraft(query.q ?? '')
  }, [query.q])
  useEffect(() => {
    setLabelDraft(query.label ?? '')
  }, [query.label])
  useEffect(
    () => () => {
      if (timerRef.current != null) window.clearTimeout(timerRef.current)
    },
    [],
  )
  const flushPending = () => {
    timerRef.current = null
    const patch = pendingRef.current
    pendingRef.current = {}
    if (Object.keys(patch).length === 0) return
    onQueryChange({ ...queryRef.current, ...patch })
  }
  const scheduleQuery = (patch: Partial<TicketListQuery>) => {
    pendingRef.current = { ...pendingRef.current, ...patch }
    if (composingRef.current) return
    if (timerRef.current != null) window.clearTimeout(timerRef.current)
    timerRef.current = window.setTimeout(flushPending, LIST_QUERY_DEBOUNCE_MS)
  }
  const compositionHandlers = {
    onCompositionStart: () => {
      composingRef.current = true
    },
    onCompositionEnd: () => {
      composingRef.current = false
      if (timerRef.current != null) window.clearTimeout(timerRef.current)
      timerRef.current = window.setTimeout(flushPending, LIST_QUERY_DEBOUNCE_MS)
    },
  }

  const statusValue = query.status ?? "";
  const statusOptions = [
    { value: ACTIVE_LIST_STATUSES, label: "进行中（默认）" },
    ...TICKET_STATUSES.map((s) => ({ value: s, label: humanizeTicketStatus(s) })),
    { value: "", label: "全部状态（含已完成 / 已取消）" },
  ];

  const advancedFilters = (
    <div
      id="ticket-list-advanced-filters"
      data-testid="ticket-list-advanced-filters"
      className="grid grid-cols-2 gap-2 md:flex md:flex-wrap md:items-center"
    >
      {showTypeColumn && (
        <Select
          aria-label="按类型筛选"
          className="w-full md:w-28"
          inputSize="sm"
          value={query.type ?? ""}
          onValueChange={(type) => onQueryChange({ ...query, type: type || undefined })}
          options={[
            { value: "", label: "全部类型" },
            ...TICKET_TYPES.map((t) => ({ value: t, label: TICKET_TYPE_LABEL[t] })),
          ]}
        />
      )}
      <Select
        aria-label="按优先级筛选"
        className="w-full md:w-32"
        inputSize="sm"
        value={query.priority ?? ""}
        onValueChange={(priority) => onQueryChange({ ...query, priority: priority || undefined })}
        options={[
          { value: "", label: "全部优先级" },
          ...TICKET_PRIORITIES.map((p) => ({ value: p, label: humanizePriority(p) })),
        ]}
      />
      <Select
        aria-label="按状态筛选"
        className="w-full md:w-40"
        inputSize="sm"
        value={statusValue}
        onValueChange={(status) => onQueryChange({ ...query, status: status || undefined })}
        options={statusOptions}
      />
      <Select
        aria-label="按执行助手筛选"
        className="w-full md:w-36"
        inputSize="sm"
        value={query.assignee ?? ""}
        onValueChange={(assignee) => onQueryChange({ ...query, assignee: assignee || undefined })}
        options={agentOptions}
      />
      <Input
        aria-label="按标签筛选"
        inputSize="sm"
        className="col-span-2 w-full md:w-32"
        placeholder="输入标签"
        value={labelDraft}
        onChange={(e) => {
          setLabelDraft(e.target.value);
          scheduleQuery({ label: e.target.value || undefined });
        }}
        {...compositionHandlers}
      />
      {activeFilters > 0 && (
        <Button
          type="button"
          size="sm"
          variant="ghost"
          className="col-span-2 justify-center md:col-span-1"
          onClick={clearFilters}
        >
          <X size={14} />
          清除筛选
        </Button>
      )}
    </div>
  );

  const renderEmpty = () => {
    const searching = !!query.q;
    if (activeFilters === 0 && !searching) {
      return (
        <EmptyState
          icon={ListFilter}
          title={isDefaultStatusFilter(query.status) ? "没有进行中的任务" : "这个项目还没有任务"}
          hint={
            isDefaultStatusFilter(query.status)
              ? "已完成 / 已取消的任务在状态筛选里选「全部状态」可以看到；也可以直接新建一条。"
              : "新建第一条任务后，它会出现在这里。"
          }
          action={
            onCreateTicket ? (
              <Button type="button" data-testid="list-empty-create" onClick={onCreateTicket}>
                <Plus size={14} />
                {isDefaultStatusFilter(query.status) ? "新建一条任务" : "新建第一条任务"}
              </Button>
            ) : undefined
          }
        />
      );
    }
    return (
      <EmptyState
        icon={ListFilter}
        title="没有符合筛选的任务"
        hint="换一个优先级、状态或执行助手再看；也可以一键清除筛选回到进行中视图。"
        action={
          <Button type="button" variant="secondary" onClick={clearFilters}>
            <X size={14} />
            清除筛选
          </Button>
        }
      />
    );
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3 px-4 pb-4 sm:px-6">
      {hideFilters ? null : (
        <div
          data-testid="ticket-list-toolbar"
          className="flex flex-col gap-2 md:flex-row md:flex-wrap md:items-center"
        >
          <div className="flex min-w-0 items-center gap-2 md:w-60 md:shrink-0">
            <div className="relative min-w-0 flex-1">
              <Search
                size={14}
                strokeWidth={1.75}
                aria-hidden="true"
                className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-faint"
              />
              <Input
                aria-label="搜索任务"
                inputSize="sm"
                className="w-full pl-8"
                placeholder="搜索标题 / 编号"
                value={qDraft}
                onChange={(e) => {
                  setQDraft(e.target.value);
                  scheduleQuery({ q: e.target.value || undefined });
                }}
                {...compositionHandlers}
              />
            </div>
            {!desktop && (
              <Button
                type="button"
                size="sm"
                variant={filtersOpen || activeFilters > 0 ? "secondary" : "ghost"}
                aria-expanded={filtersOpen}
                // 面板收起时不落 aria-controls:指向不存在的节点在读屏上是静默失败(审计 T-17)。
                aria-controls={filtersOpen ? "ticket-list-advanced-filters" : undefined}
                onClick={() => setFiltersOpen((open) => !open)}
              >
                <SlidersHorizontal size={14} />
                筛选{activeFilters > 0 ? ` ${activeFilters}` : ""}
              </Button>
            )}
          </div>
          {(desktop || filtersOpen) && advancedFilters}
        </div>
      )}
      {tickets.length === 0 ? (
        renderEmpty()
      ) : (
        <div ref={listScrollRef} className="min-h-0 flex-1 overflow-y-auto">
          {showTable ? (
            <div className="oc-surface-card overflow-hidden rounded-xl">
              <div className="overflow-x-auto">
                <table aria-rowcount={tickets.length + 1} className="w-full border-collapse text-left text-body">
                <thead className="sticky top-0 z-10 border-b border-border/80 bg-hover/80 text-caption font-medium text-faint backdrop-blur-sm">
                  <tr>
                    {batchEnabled && (
                      <th className="w-10 px-3 py-2.5 font-medium">
                        <input
                          ref={selectAllRef}
                          type="checkbox"
                          className="oc-checkbox-box accent-accent"
                          data-testid="ticket-list-select-all"
                          aria-label="全选当前页任务"
                          checked={allPageSelected}
                          onChange={toggleSelectAllPage}
                        />
                      </th>
                    )}
                    <th className="px-3 py-2.5 font-medium">编号</th>
                    <th className="px-3 py-2.5 font-medium">任务名称</th>
                    {showTypeColumn && <th className="px-3 py-2.5 font-medium">类型</th>}
                    <th className="px-3 py-2.5 font-medium">优先级</th>
                    <th className="px-3 py-2.5 font-medium">状态</th>
                    <th className="px-3 py-2.5 font-medium">执行助手</th>
                    <th className="px-3 py-2.5 font-medium">更新</th>
                    <th className="px-3 py-2.5 text-right font-medium">
                      <span className="sr-only">操作</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {pageTickets.map((ticket, index) => {
                    const Icon = ticketTypeIcon(ticket.type);
                    const agent = assigneeLabel(ticket.assignee);
                    const isSelected = selectedIdSet.has(ticket.id);
                    return (
                      <tr
                        key={ticket.id}
                        data-testid="ticket-card"
                        aria-rowindex={pageStart + index + 2}
                        className={cn(
                          "group border-t border-border/65 transition-colors duration-150",
                          (ticket.status === "canceled" || ticket.status === "done") && "opacity-70",
                          isSelected && "bg-accent-soft/35",
                          onOpenTicket && "hover:bg-hover/70",
                        )}
                      >
                        {batchEnabled && (
                          <td className="w-10 px-3 py-2.5 whitespace-nowrap">
                            <input
                              type="checkbox"
                              className="oc-checkbox-box accent-accent"
                              data-testid={`ticket-list-select-${ticket.id}`}
                              aria-label={`选择任务 ${ticket.title}`}
                              checked={isSelected}
                              onChange={() => toggleSelectOne(ticket.id)}
                            />
                          </td>
                        )}
                        <td className="px-3 py-2.5 whitespace-nowrap">
                          <span className="inline-flex items-center rounded-md bg-hover px-1.5 py-0.5 font-mono text-caption font-medium tracking-tight text-muted tabular-nums">
                            {ticket.identifier}
                          </span>
                        </td>
                        <td className="max-w-[18rem] truncate px-3 py-2.5 font-medium text-fg">
                          {onOpenTicket ? (
                            <button
                              type="button"
                              className={cn(
                                "max-w-full truncate text-left outline-none transition-colors hover:text-accent focus-visible:rounded-sm focus-visible:ring-2 focus-visible:ring-ring",
                                ticket.status === "canceled" && "line-through",
                              )}
                              onClick={() => onOpenTicket(ticket)}
                            >
                              {ticket.title}
                            </button>
                          ) : (
                            <span className={ticket.status === "canceled" ? "line-through" : undefined}>
                              {ticket.title}
                            </span>
                          )}
                        </td>
                        {showTypeColumn && (
                          <td className="px-3 py-2.5 whitespace-nowrap">
                            <span className="inline-flex items-center gap-1.5 text-meta text-muted">
                              <Icon size={14} strokeWidth={1.75} className="shrink-0 text-faint" aria-hidden />
                              {TICKET_TYPE_LABEL[ticket.type]}
                            </span>
                          </td>
                        )}
                        <td className="px-3 py-2.5 whitespace-nowrap">
                          <Badge tone={TICKET_PRIORITY_TONE[ticket.priority]} size="sm">
                            {humanizePriority(ticket.priority)}
                          </Badge>
                        </td>
                        <td className="px-3 py-2.5 whitespace-nowrap">
                          <Badge tone={ticketStatusTone(ticket.status)} size="sm">
                            {humanizeTicketStatus(ticket.status)}
                          </Badge>
                        </td>
                        <td className="max-w-[10rem] truncate px-3 py-2.5 text-muted">
                          {agent ? (
                            <span className="inline-flex min-w-0 items-center gap-1.5">
                              <Bot size={13} strokeWidth={1.75} className="shrink-0 text-faint" aria-hidden />
                              <span className="truncate">{agent}</span>
                            </span>
                          ) : (
                            <span className="text-faint">—</span>
                          )}
                        </td>
                        <td className="px-3 py-2.5 whitespace-nowrap text-caption tabular-nums text-muted">
                          <TimeAgo value={ticket.updatedAt} format="short" />
                        </td>
                        <td className="px-3 py-2.5 text-right whitespace-nowrap">{renderActions?.(ticket)}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
              </div>
            </div>
          ) : (
            <div className="flex flex-col gap-2.5" data-testid="ticket-list-cards">
              {batchEnabled && pageTickets.length > 0 && (
                <div className="flex items-center justify-between px-1 text-caption text-muted">
                  <label className="inline-flex cursor-pointer items-center gap-2 select-none">
                    <input
                      ref={selectAllRef}
                      type="checkbox"
                      className="oc-checkbox-box accent-accent"
                      data-testid="ticket-list-select-all"
                      aria-label="全选当前页任务"
                      checked={allPageSelected}
                      onChange={toggleSelectAllPage}
                    />
                    <span>全选当前页（{pageTickets.length}）</span>
                  </label>
                  {selectedTickets.length > 0 && (
                    <span className="tabular-nums text-accent">已选 {selectedTickets.length} 项</span>
                  )}
                </div>
              )}
              {pageTickets.map((ticket) => {
                const isSelected = selectedIdSet.has(ticket.id);
                return (
                  <div key={ticket.id} className="flex items-start gap-2">
                    {batchEnabled && (
                      <label className="mt-3 flex shrink-0 cursor-pointer items-center justify-center [@media(hover:none)]:min-h-11 [@media(hover:none)]:min-w-8">
                        <input
                          type="checkbox"
                          className="oc-checkbox-box accent-accent"
                          data-testid={`ticket-list-select-${ticket.id}`}
                          aria-label={`选择任务 ${ticket.title}`}
                          checked={isSelected}
                          onChange={() => toggleSelectOne(ticket.id)}
                        />
                      </label>
                    )}
                    <div className="min-w-0 flex-1">
                      <TicketCard
                        ticket={ticket}
                        showUpdatedAt
                        onOpen={onOpenTicket}
                        actions={renderActions?.(ticket)}
                      />
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}
      {batchEnabled && selectedTickets.length > 0 && (
        <section
          data-testid="ticket-list-batch-bar"
          aria-label="批量操作栏"
          className="oc-surface-card sticky bottom-0 z-20 flex flex-wrap items-center justify-between gap-2 rounded-xl border-accent/35 bg-surface/95 px-3.5 py-2.5 shadow-md backdrop-blur-md"
        >
          <div className="flex items-center gap-2 text-body">
            <span className="font-medium tabular-nums text-fg">
              已选 {selectedTickets.length} 条任务
            </span>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={batchBusy}
              data-testid="ticket-batch-clear"
              onClick={() => setSelectedIds([])}
              className="h-7 px-2 text-caption text-muted hover:text-fg"
            >
              取消选择
            </Button>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <Button
              type="button"
              size="sm"
              variant="secondary"
              loading={batchBusy}
              disabled={batchBusy}
              data-testid="ticket-batch-queue"
              onClick={() => void runBatch("queue")}
              className="gap-1 [@media(hover:none)]:min-h-11"
            >
              <ListPlus size={13} aria-hidden="true" />
              批量加入排队
            </Button>
            <Button
              type="button"
              size="sm"
              variant="secondary"
              loading={batchBusy}
              disabled={batchBusy}
              data-testid="ticket-batch-done"
              onClick={() => void runBatch("done")}
              className="gap-1 [@media(hover:none)]:min-h-11"
            >
              <Check size={13} aria-hidden="true" />
              批量标记完成
            </Button>
            <Button
              type="button"
              size="sm"
              variant="danger"
              loading={batchBusy}
              disabled={batchBusy}
              data-testid="ticket-batch-cancel"
              onClick={() => void runBatch("cancel")}
              className="gap-1 [@media(hover:none)]:min-h-11"
            >
              <XCircle size={13} aria-hidden="true" />
              批量取消
            </Button>
          </div>
        </section>
      )}
      {tickets.length > pageSize && (
        <nav
          aria-label="任务列表分页"
          className="oc-surface-recessed flex shrink-0 flex-wrap items-center justify-between gap-2 rounded-xl px-3.5 py-2"
        >
          <output className="text-caption tabular-nums text-muted" aria-live="polite" data-testid="ticket-list-page-range">
            第 {pageStart + 1}–{Math.min(pageStart + pageSize, tickets.length)} 条 · 已加载 {tickets.length} 条
          </output>
          <div className="flex gap-2">
            <Button type="button" size="sm" variant="secondary" data-testid="ticket-list-page-previous" disabled={page === 0} onClick={() => goToPage(page - 1)}>上一页</Button>
            <Button type="button" size="sm" variant="secondary" data-testid="ticket-list-page-next" disabled={page >= pageCount - 1} onClick={() => goToPage(page + 1)}>下一页</Button>
          </div>
        </nav>
      )}
      {typeof total === "number" && total > (loadedCount ?? tickets.length) && (
        <div
          data-testid="ticket-list-truncated"
          className="oc-surface-recessed mt-1 flex flex-wrap items-center justify-between gap-2 rounded-xl px-3.5 py-2 text-caption tabular-nums text-muted"
        >
          <p>
            {loadedCount == null && tickets.length <= pageSize ? "已显示" : "已加载"} {loadedCount ?? tickets.length} / {total} 条
          </p>
          {onLoadMore ? (
            <Button
              type="button"
              size="sm"
              variant="secondary"
              data-testid="ticket-list-load-more"
              loading={loadingMore}
              disabled={loadingMore}
              onClick={onLoadMore}
            >
              继续加载
            </Button>
          ) : (
            <p>列表超过一页，请继续加载查看后续任务。</p>
          )}
        </div>
      )}
    </div>
  );
}
