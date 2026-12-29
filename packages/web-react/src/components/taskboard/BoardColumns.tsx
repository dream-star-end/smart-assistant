import { ChevronRight, Plus, SearchX } from "lucide-react";
import { type DragEvent, type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { useHorizontalScrollFade } from "../../hooks/useHorizontalScrollFade";
import {
  type BoardAgent,
  type PipelineStage,
  type RunStatus,
  type Ticket,
  type TicketRun,
  assigneeLabel,
} from "../../lib/taskboard";
import { cn } from "../../lib/utils";
import { Badge, Button, EmptyState, StatusDot, StatusPill } from "../ui";
import { TicketCard } from "./TicketCard";
import type { RunningStopTarget } from "./useTaskboard";
import {
  FOUR_COLUMNS,
  type FourColumnId,
  canDropTicketToColumn,
  groupTicketsIntoFourColumns,
  mapTicketStatusToColumn,
} from "./fourColumnModel";

function ColumnHeaderDot({
  columnId,
  hasActiveRunning,
}: {
  columnId: FourColumnId;
  hasActiveRunning: boolean;
}) {
  if (columnId === "todo") {
    return <StatusDot tone="neutral" />;
  }
  if (columnId === "queued") {
    return <StatusDot tone="warning" />;
  }
  if (columnId === "running") {
    return hasActiveRunning ? (
      <span className="oc-alive-dot size-2 shrink-0" aria-hidden="true" />
    ) : (
      <StatusPill tone="running" decorative />
    );
  }
  return <StatusDot tone="success" />;
}

function resolveNearestColumn(el: HTMLElement): FourColumnId | null {
  const frames = Array.from(el.children).filter(
    (node): node is HTMLElement => node instanceof HTMLElement && Boolean(node.dataset.columnId),
  );
  if (frames.length === 0) return null;
  const hasOffsets = frames.some((frame) => frame.offsetLeft > 0) || el.scrollLeft > 0;
  if (hasOffsets) {
    let bestCol: FourColumnId | null = null;
    let bestDist = Number.POSITIVE_INFINITY;
    for (const frame of frames) {
      const colId = frame.dataset.columnId as FourColumnId;
      const anchor = Math.max(0, frame.offsetLeft - 16);
      const dist = Math.abs(anchor - el.scrollLeft);
      if (dist < bestDist) {
        bestDist = dist;
        bestCol = colId;
      }
    }
    return bestCol;
  }
  const containerLeft = el.getBoundingClientRect().left;
  const rects = frames.map((frame) => ({
    colId: frame.dataset.columnId as FourColumnId,
    left: frame.getBoundingClientRect().left,
  }));
  const distinct = rects.some((item) => Math.abs(item.left - rects[0].left) > 1);
  if (!distinct) return null;
  let bestCol: FourColumnId | null = null;
  let bestDist = Number.POSITIVE_INFINITY;
  for (const item of rects) {
    const dist = Math.abs(item.left - containerLeft);
    if (dist < bestDist) {
      bestDist = dist;
      bestCol = item.colId;
    }
  }
  return bestCol;
}

export function BoardColumns({
  tickets,
  searchQuery = "",
  onClearSearch,
  onOpenTicket,
  renderActions,
  onMoveColumn,
  onCreateTicket,
  latestRunByTicketId,
  latestRunStatusByTicketId,
  agents,
  stages,
  stoppingTargets,
}: {
  tickets: readonly Ticket[];
  searchQuery?: string;
  onClearSearch?: () => void;
  onOpenTicket?: (ticket: Ticket) => void;
  renderActions?: (ticket: Ticket) => ReactNode;
  onMoveColumn?: (ticket: Ticket, targetColumn: FourColumnId) => void;
  onCreateTicket?: () => void;
  latestRunByTicketId?: Readonly<Record<string, TicketRun | null | undefined>>;
  latestRunStatusByTicketId?: Readonly<Record<string, RunStatus | null | undefined>>;
  agents?: readonly BoardAgent[];
  stages?: readonly PipelineStage[];
  stoppingTargets?: Readonly<Record<string, RunningStopTarget>>;
}) {
  const [dragging, setDragging] = useState<Ticket | null>(null);
  const [hoverCol, setHoverCol] = useState<FourColumnId | null>(null);
  const [activeCol, setActiveCol] = useState<FourColumnId>("todo");
  const [canceledOpen, setCanceledOpen] = useState(false);
  const scrollerRef = useRef<HTMLElement | null>(null);
  const scrollLockRef = useRef<{
    targetId: FourColumnId;
    targetLeft: number;
    expiresAt: number;
  } | null>(null);
  const unlockTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const grouped = useMemo(() => groupTicketsIntoFourColumns(tickets), [tickets]);
  const totalVisible = grouped.activeCount + grouped.columns.done.length + grouped.canceled.length;
  const isEmptySearch = totalVisible === 0 && Boolean(searchQuery.trim());

  const allowedCols = useMemo(() => {
    if (!dragging) return null;
    const set = new Set<FourColumnId>();
    for (const col of FOUR_COLUMNS) {
      if (canDropTicketToColumn(dragging, col.id)) set.add(col.id);
    }
    return set;
  }, [dragging]);

  const originCol = dragging ? mapTicketStatusToColumn(dragging.status) : null;

  const beginDrag = (ticket: Ticket, e: DragEvent) => {
    const target = e.target as HTMLElement | null;
    if (target?.closest("select, button:not([data-drag-through]), a, input, textarea, label")) {
      e.preventDefault();
      return;
    }
    e.dataTransfer.effectAllowed = "move";
    e.dataTransfer.setData("text/plain", ticket.id);
    setDragging(ticket);
    setHoverCol(null);
  };

  const endDrag = () => {
    setDragging(null);
    setHoverCol(null);
  };

  const overColumn = (colId: FourColumnId, e: DragEvent) => {
    if (!dragging || !allowedCols) return;
    if (allowedCols.has(colId)) {
      e.preventDefault();
      e.dataTransfer.dropEffect = "move";
      if (hoverCol !== colId) setHoverCol(colId);
    } else {
      e.dataTransfer.dropEffect = "none";
      if (hoverCol !== null) setHoverCol(null);
    }
  };

  const leaveColumn = (colId: FourColumnId) => {
    setHoverCol((cur) => (cur === colId ? null : cur));
  };

  const dropOnColumn = (colId: FourColumnId, e: DragEvent) => {
    e.preventDefault();
    const ticket = dragging;
    endDrag();
    if (!ticket || !onMoveColumn) return;
    if (!canDropTicketToColumn(ticket, colId)) return;
    onMoveColumn(ticket, colId);
  };

  const jumpToColumn = (colId: FourColumnId) => {
    setActiveCol(colId);
    const el = scrollerRef.current;
    if (!el) return;
    const frame = Array.from(el.children).find(
      (node): node is HTMLElement => node instanceof HTMLElement && node.dataset.columnId === colId,
    );
    if (!frame) return;
    const left = Math.max(0, frame.offsetLeft - 16);
    if (unlockTimerRef.current) {
      clearTimeout(unlockTimerRef.current);
    }
    scrollLockRef.current = {
      targetId: colId,
      targetLeft: left,
      expiresAt: Date.now() + 700,
    };
    unlockTimerRef.current = setTimeout(() => {
      scrollLockRef.current = null;
      unlockTimerRef.current = null;
    }, 700);
    if (typeof el.scrollTo === "function") el.scrollTo({ left, behavior: "smooth" });
    else el.scrollLeft = left;
  };

  useEffect(() => {
    if (isEmptySearch) return;
    const el = scrollerRef.current;
    if (!el) return;

    const clearLock = () => {
      scrollLockRef.current = null;
      if (unlockTimerRef.current) {
        clearTimeout(unlockTimerRef.current);
        unlockTimerRef.current = null;
      }
    };

    const isLockedFor = (colId: FourColumnId): boolean => {
      const lock = scrollLockRef.current;
      if (!lock) return false;
      if (Date.now() >= lock.expiresAt) {
        clearLock();
        return false;
      }
      return lock.targetId !== colId;
    };

    const ratios = new Map<FourColumnId, number>();
    let observer: IntersectionObserver | null = null;
    if (typeof IntersectionObserver === "function") {
      observer = new IntersectionObserver(
        (entries) => {
          for (const entry of entries) {
            const colId = (entry.target as HTMLElement).dataset.columnId as FourColumnId | undefined;
            if (!colId) continue;
            ratios.set(colId, entry.isIntersecting ? entry.intersectionRatio : 0);
          }
          let bestCol: FourColumnId | null = null;
          let bestRatio = 0;
          let fullCount = 0;
          for (const [colId, ratio] of ratios.entries()) {
            if (ratio >= 0.99) fullCount += 1;
            if (ratio > bestRatio) {
              bestRatio = ratio;
              bestCol = colId;
            }
          }
          if (!bestCol || bestRatio < 0.35 || fullCount >= FOUR_COLUMNS.length) return;
          if (isLockedFor(bestCol)) return;
          setActiveCol((cur) => (cur === bestCol ? cur : bestCol));
        },
        { root: el, threshold: [0.25, 0.5, 0.75] },
      );
      for (const child of Array.from(el.children)) {
        if (child instanceof HTMLElement && child.dataset.columnId) {
          observer.observe(child);
        }
      }
    }

    let rafId: number | null = null;
    let settleTimer: ReturnType<typeof setTimeout> | null = null;

    const syncFromScroll = () => {
      const lock = scrollLockRef.current;
      if (lock) {
        const arrived = Math.abs(el.scrollLeft - lock.targetLeft) <= 2;
        if (arrived || Date.now() >= lock.expiresAt) {
          clearLock();
        } else {
          return;
        }
      }
      const nearest = resolveNearestColumn(el);
      if (nearest) {
        setActiveCol((cur) => (cur === nearest ? cur : nearest));
      }
    };

    const handleScroll = () => {
      if (rafId === null) {
        if (typeof requestAnimationFrame === "function") {
          rafId = requestAnimationFrame(() => {
            rafId = null;
            syncFromScroll();
          });
        } else {
          syncFromScroll();
        }
      }
      if (settleTimer) clearTimeout(settleTimer);
      settleTimer = setTimeout(() => {
        settleTimer = null;
        syncFromScroll();
      }, 120);
    };

    const handleScrollEnd = () => {
      clearLock();
      syncFromScroll();
    };

    el.addEventListener("scroll", handleScroll, { passive: true });
    el.addEventListener("scrollend", handleScrollEnd, { passive: true });

    return () => {
      observer?.disconnect();
      el.removeEventListener("scroll", handleScroll);
      el.removeEventListener("scrollend", handleScrollEnd);
      if (rafId !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(rafId);
      }
      if (settleTimer) clearTimeout(settleTimer);
      clearLock();
    };
  }, [isEmptySearch]);

  const mobileStageNavFade = useHorizontalScrollFade<HTMLElement>(
    FOUR_COLUMNS.map((c) => `${c.id}:${grouped.columns[c.id].length}`).join("|"),
  );

  if (isEmptySearch) {
    return (
      <div className="flex flex-1 items-center justify-center px-4 py-10">
        <EmptyState
          icon={SearchX}
          title="没有找到匹配的任务"
          hint={`没有名称或说明包含「${searchQuery.trim()}」的任务。`}
          action={
            onClearSearch ? (
              <Button type="button" size="sm" variant="secondary" onClick={onClearSearch}>
                清除搜索
              </Button>
            ) : undefined
          }
        />
      </div>
    );
  }

  const agentNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const a of agents ?? []) map.set(a.id, a.name || a.id);
    return map;
  }, [agents]);

  const stageById = useMemo(() => {
    const map = new Map<string, PipelineStage>();
    for (const s of stages ?? []) map.set(s.id, s);
    return map;
  }, [stages]);

  const renderCard = (ticket: Ticket) => {
    const canDrag =
      Boolean(onMoveColumn) && FOUR_COLUMNS.some((c) => canDropTicketToColumn(ticket, c.id));
    const latestRun = latestRunByTicketId?.[ticket.id] ?? null;
    const inlineRunStatus = (ticket as Ticket & { latestRunStatus?: RunStatus | null }).latestRunStatus;
    const latestRunStatus =
      latestRunStatusByTicketId?.[ticket.id] ?? latestRun?.status ?? inlineRunStatus ?? null;
    const stage = ticket.stageId ? stageById.get(ticket.stageId) : undefined;
    const rawAgentId =
      latestRun?.agentId ?? assigneeLabel(ticket.assignee) ?? stage?.agentId ?? null;
    const runningAgentName = rawAgentId ? (agentNameById.get(rawAgentId) ?? rawAgentId) : null;
    return (
      <TicketCard
        key={ticket.id}
        ticket={ticket}
        latestRunStatus={latestRunStatus}
        runningAgentName={runningAgentName}
        stageName={stage?.name ?? null}
        stoppingTarget={stoppingTargets?.[ticket.id] ?? null}
        compact
        hideStatus
        onOpen={onOpenTicket}
        actions={renderActions?.(ticket)}
        draggable={canDrag}
        dragging={dragging?.id === ticket.id}
        onDragStart={(e) => beginDrag(ticket, e)}
        onDragEnd={endDrag}
      />
    );
  };

  return (
    <div className="relative flex min-h-0 flex-1 flex-col" data-testid="board-columns-shell">
      {/* 移动端与平板顶部 4 列快捷切换胶囊 */}
      <nav
        ref={mobileStageNavFade.ref}
        aria-label="任务状态列导航"
        data-testid="board-mobile-stage-nav"
        data-scroll-fade={mobileStageNavFade.edge}
        onScroll={mobileStageNavFade.syncEdge}
        style={mobileStageNavFade.maskStyle}
        className="no-scrollbar flex shrink-0 gap-1.5 overflow-x-auto overscroll-x-contain px-4 pb-2.5 lg:hidden"
      >
        {FOUR_COLUMNS.map((col) => {
          const count = grouped.columns[col.id].length;
          const active = activeCol === col.id;
          return (
            <Button
              key={col.id}
              type="button"
              size="sm"
              shape="pill"
              variant={active ? "accent" : "secondary"}
              aria-current={active ? "page" : undefined}
              aria-label={`查看${col.title}，${count}个任务`}
              className="shrink-0 gap-1.5 px-3 text-caption [@media(hover:none)]:min-h-11"
              onClick={() => jumpToColumn(col.id)}
            >
              <span className="truncate">{col.title}</span>
              <span
                className={cn(
                  "rounded-full px-1.5 py-0.5 text-caption font-medium tabular-nums",
                  active ? "bg-surface/20 text-current" : "bg-hover text-faint",
                )}
              >
                {count}
              </span>
            </Button>
          );
        })}
      </nav>

      {/* 桌面 4 等宽列 (lg/xl:grid-cols-4)，平板/手机平滑横滚 */}
      <BoardColumnsGrid
        scrollerRef={scrollerRef}
        grouped={grouped}
        totalVisible={totalVisible}
        allowedCols={allowedCols}
        originCol={originCol}
        hoverCol={hoverCol}
        canceledOpen={canceledOpen}
        onToggleCanceled={() => setCanceledOpen((v) => !v)}
        onDragOver={overColumn}
        onDrop={dropOnColumn}
        onDragLeave={leaveColumn}
        onCreateTicket={onCreateTicket}
        renderCard={renderCard}
      />
    </div>
  );
}

function BoardColumnsGrid({
  scrollerRef,
  grouped,
  totalVisible,
  allowedCols,
  originCol,
  hoverCol,
  canceledOpen,
  onToggleCanceled,
  onDragOver,
  onDrop,
  onDragLeave,
  onCreateTicket,
  renderCard,
}: {
  scrollerRef: React.RefObject<HTMLElement | null>;
  grouped: { columns: Record<FourColumnId, Ticket[]>; waitingCount: number; canceled: Ticket[] };
  totalVisible: number;
  allowedCols: Set<FourColumnId> | null;
  originCol: FourColumnId | "canceled" | null;
  hoverCol: FourColumnId | null;
  canceledOpen: boolean;
  onToggleCanceled: () => void;
  onDragOver: (col: FourColumnId, e: DragEvent) => void;
  onDrop: (col: FourColumnId, e: DragEvent) => void;
  onDragLeave: (col: FourColumnId) => void;
  onCreateTicket?: () => void;
  renderCard: (ticket: Ticket) => ReactNode;
}) {
  return (
    <section
      ref={scrollerRef}
      data-testid="board-columns-scroller"
      aria-label="任务看板四列"
      className="flex min-h-0 min-w-0 flex-1 snap-x snap-mandatory gap-3 overflow-x-auto overscroll-x-contain px-4 pb-4 sm:px-6 lg:grid lg:snap-none lg:grid-cols-4 lg:overflow-x-visible"
    >
      {FOUR_COLUMNS.map((col) => {
        const colTickets = grouped.columns[col.id];
        const isRunningCol = col.id === "running";
        const isDoneCol = col.id === "done";
        const hasLiveRunning = isRunningCol && colTickets.some((t) => t.status === "running");

        return (
          <FourColumnFrame
            key={col.id}
            columnId={col.id}
            title={col.title}
            count={colTickets.length}
            waitingCount={isRunningCol ? grouped.waitingCount : 0}
            hasLiveRunning={hasLiveRunning}
            allowed={allowedCols}
            originCol={originCol}
            hoverCol={hoverCol}
            onDragOver={onDragOver}
            onDrop={onDrop}
            onDragLeave={onDragLeave}
          >
            {colTickets.length === 0 && hoverCol !== col.id ? (
              <ColumnEmpty
                hint={col.emptyHint}
                action={
                  col.id === "todo" && totalVisible === 0 && onCreateTicket ? (
                    <Button
                      type="button"
                      size="sm"
                      variant="secondary"
                      data-testid="board-empty-create"
                      onClick={onCreateTicket}
                    >
                      <Plus size={14} aria-hidden="true" />
                      新建任务
                    </Button>
                  ) : undefined
                }
              />
            ) : (
              colTickets.map(renderCard)
            )}

            {isDoneCol && grouped.canceled.length > 0 && (
              <BoardCanceledGroup
                canceled={grouped.canceled}
                open={canceledOpen}
                onToggle={onToggleCanceled}
                renderCard={renderCard}
              />
            )}
          </FourColumnFrame>
        );
      })}
    </section>
  );
}

function BoardCanceledGroup({
  canceled,
  open,
  onToggle,
  renderCard,
}: {
  canceled: Ticket[];
  open: boolean;
  onToggle: () => void;
  renderCard: (ticket: Ticket) => ReactNode;
}) {
  return (
    <div className="mt-2 border-t border-border/60 pt-2" data-testid="board-canceled-group">
      <button
        type="button"
        aria-expanded={open}
        data-testid="board-canceled-toggle"
        onClick={onToggle}
        className="flex min-h-9 w-full items-center gap-1.5 rounded-lg px-2 py-1 text-caption font-medium text-faint transition-colors hover:bg-hover/70 hover:text-muted [@media(hover:none)]:min-h-11"
      >
        <ChevronRight
          size={13}
          strokeWidth={1.75}
          aria-hidden="true"
          className={cn(
            "shrink-0 transition-transform duration-150 motion-reduce:transition-none",
            open && "rotate-90",
          )}
        />
        <span>已取消</span>
        <span className="tabular-nums">({canceled.length})</span>
      </button>
      {open && <div className="mt-2 flex flex-col gap-2">{canceled.map(renderCard)}</div>}
    </div>
  );
}

function ColumnEmpty({ hint, action }: { hint: string; action?: ReactNode }) {
  return (
    <div
      data-testid="column-empty"
      className="flex min-h-[10rem] flex-1 flex-col items-center justify-center gap-3 rounded-xl border border-dashed border-border/75 bg-surface/40 px-4 py-6 text-center"
    >
      <p className="max-w-[22ch] text-meta leading-relaxed text-faint">{hint}</p>
      {action}
    </div>
  );
}

function DropPlaceholder() {
  return (
    <div
      data-testid="drop-placeholder"
      data-drop-placeholder="true"
      aria-hidden="true"
      className="pointer-events-none h-11 shrink-0 rounded-xl border-2 border-dashed border-accent bg-accent-soft/70"
    />
  );
}

function FourColumnFrame({
  columnId,
  title,
  count,
  waitingCount,
  hasLiveRunning,
  allowed,
  originCol,
  hoverCol,
  onDragOver,
  onDrop,
  onDragLeave,
  children,
}: {
  columnId: FourColumnId;
  title: string;
  count: number;
  waitingCount: number;
  hasLiveRunning: boolean;
  allowed: Set<FourColumnId> | null;
  originCol: FourColumnId | "canceled" | null;
  hoverCol: FourColumnId | null;
  onDragOver: (colId: FourColumnId, e: DragEvent) => void;
  onDrop: (colId: FourColumnId, e: DragEvent) => void;
  onDragLeave: (colId: FourColumnId) => void;
  children: ReactNode;
}) {
  const dragDepth = useRef(0);
  const dragging = allowed !== null;
  const isOrigin = originCol === columnId;
  const canDrop = !isOrigin && (allowed?.has(columnId) ?? false);
  const forbidden = dragging && !isOrigin && !canDrop;
  const hover = dragging && canDrop && hoverCol === columnId;

  useEffect(() => {
    if (!dragging) dragDepth.current = 0;
  }, [dragging]);

  const handleDragEnter = (e: DragEvent<HTMLElement>) => {
    dragDepth.current += 1;
    onDragOver(columnId, e);
  };

  const handleDragLeave = (e: DragEvent<HTMLElement>) => {
    dragDepth.current -= 1;
    if (dragDepth.current > 0) return;
    dragDepth.current = 0;
    const related = e.relatedTarget;
    if (related instanceof Node && e.currentTarget.contains(related)) {
      dragDepth.current = 1;
      return;
    }
    onDragLeave(columnId);
  };

  const handleDrop = (e: DragEvent<HTMLElement>) => {
    dragDepth.current = 0;
    onDrop(columnId, e);
  };

  return (
    <section
      data-testid={`taskboard-col-${columnId}`}
      data-column-id={columnId}
      data-drop-allowed={dragging && canDrop ? "true" : undefined}
      data-drop-source={isOrigin ? "true" : undefined}
      data-drop-disabled={forbidden ? "true" : undefined}
      data-drop-hover={hover ? "true" : undefined}
      aria-disabled={forbidden || undefined}
      aria-label={`${title}列`}
      onDragEnter={handleDragEnter}
      onDragOver={(e) => onDragOver(columnId, e)}
      onDrop={handleDrop}
      onDragLeave={handleDragLeave}
      className={cn(
        "oc-surface-recessed flex min-h-[16rem] w-[84vw] max-w-[21rem] shrink-0 snap-start flex-col rounded-2xl p-2.5 transition-[border-color,background-color,box-shadow,opacity] duration-150 lg:w-auto lg:min-w-0 lg:max-w-none lg:shrink lg:snap-none",
        dragging && canDrop && "border-accent/65 bg-accent-soft/45",
        hover && "border-accent ring-2 ring-accent/40",
        forbidden && "opacity-45",
      )}
    >
      <header className="sticky top-0 z-10 flex items-center gap-2 px-1.5 pt-0.5 pb-2.5">
        <ColumnHeaderDot columnId={columnId} hasActiveRunning={hasLiveRunning} />
        <h3 className="truncate text-section font-semibold tracking-tight text-fg">{title}</h3>
        {waitingCount > 0 && (
          <Badge tone="warning" size="sm" className="shrink-0 tabular-nums">
            {waitingCount} 待确认
          </Badge>
        )}
        <Badge
          tone="neutral"
          size="sm"
          data-testid="column-count"
          className="ml-auto shrink-0 tabular-nums"
        >
          {count}
        </Badge>
      </header>
      <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-2 overflow-y-auto px-0.5 pb-0.5">
        {hover && <DropPlaceholder />}
        {children}
      </div>
    </section>
  );
}
