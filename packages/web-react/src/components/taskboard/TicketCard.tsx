import { Bot, Bug, CheckCircle2, Clock, FlaskConical, PauseCircle, Sparkles, UserCheck, Wrench } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import type { DragEvent, ReactNode } from "react";
import { useDeveloperMode } from "../../lib/developerMode";
import {
  type RunStatus,
  TICKET_PRIORITY_TONE,
  TICKET_STATUS_LABEL,
  TICKET_TYPE_LABEL,
  TICKET_TYPE_TONE,
  type Ticket,
  type TicketPriority,
  type TicketType,
  assigneeLabel,
  latestRunHint,
} from "../../lib/taskboard";
import type { RunningStopTarget } from "./useTaskboard";
import { blockedReasonText } from "./runNotices";
import { cn } from "../../lib/utils";
import { Badge, Card, StatusDot, StatusPill, TimeAgo } from "../ui";
import { AtelierIcon } from "../ui/AtelierIcons";
import {
  humanizePriority,
  humanizeTicketStatus,
  isHighPriority,
  isPausedInQueue,
  isWaitingConfirmation,
  stripMarkdownPreview,
} from "./fourColumnModel";

const TYPE_ICON: Record<TicketType, LucideIcon> = {
  bug: Bug,
  feature: Sparkles,
  spike: FlaskConical,
  chore: Wrench,
};

const TYPE_ICON_CLASS: Record<TicketType, string> = {
  bug: "text-danger",
  feature: "text-info",
  spike: "text-accent",
  chore: "text-faint",
};

const TYPE_BADGE_CLASS: Record<TicketType, string> = {
  bug: "oc-icon-badge oc-icon-badge-danger",
  feature: "oc-icon-badge oc-icon-badge-info",
  spike: "oc-icon-badge oc-icon-badge-accent",
  chore: "oc-icon-badge",
};

export function ticketTypeIcon(type: TicketType): LucideIcon {
  return TYPE_ICON[type];
}

export function ticketTypeIconClass(type: TicketType): string {
  return TYPE_ICON_CLASS[type];
}

export function ticketTypeBadgeClass(type: TicketType): string {
  return TYPE_BADGE_CLASS[type];
}

export function ticketPriorityTone(priority: TicketPriority) {
  return TICKET_PRIORITY_TONE[priority];
}

/**
 * 任务卡片：
 * - `compact`（4 列看板卡片）：Clarvy Atelier 哑光工艺卡 + 悬停微抬；聚焦任务标题、2 行摘要、
 *   仅高优（P0/P1）显示克制标签、运行态呼吸点、相对时间与直观单步快捷动作；
 *   彻底去除工单类型缩写、stageId、巡检循环次数等工程噪声。
 *   - `waiting_human` 顶部呈现暖色「等你确认」关注条，不另起第 5 列；
 *   - `blocked` 呈现柔和「暂缓中」提示，保留一键恢复空间。
 * - 非紧凑态（移动列表卡片）：保留完整语义与更新时间。
 */
function stoppingTargetLabel(target: RunningStopTarget): string {
  switch (target.kind) {
    case "done":
      return "停止收尾中 · 完成后自动标记完成";
    case "ready":
      return "停止收尾中 · 完成后自动移回排队";
    case "cancel":
      return "停止收尾中 · 完成后自动取消";
    case "block":
      return "停止收尾中 · 完成后自动暂缓";
    case "stop_only":
      return "停止收尾中…";
  }
}

function TicketCardTitle({
  ticket,
  onOpen,
  titleClass,
  touchClassName,
}: {
  ticket: Ticket;
  onOpen?: (ticket: Ticket) => void;
  titleClass: string;
  touchClassName: string;
}) {
  if (!onOpen) {
    return (
      <span title={ticket.title} className={cn("line-clamp-2", titleClass)}>
        {ticket.title}
      </span>
    );
  }
  return (
    <button
      type="button"
      data-testid="ticket-open"
      data-drag-through="true"
      title={ticket.title}
      className={cn(
        "flex w-full items-center text-left outline-none transition-colors hover:text-accent focus-visible:rounded-sm focus-visible:ring-2 focus-visible:ring-ring",
        touchClassName,
        titleClass,
      )}
      onClick={(e) => {
        e.stopPropagation();
        onOpen(ticket);
      }}
    >
      <span className="line-clamp-2">{ticket.title}</span>
    </button>
  );
}

function CompactTicketStatusHints({
  ticketStatus,
  stoppingTarget,
  runningAgentName,
  stageName,
  paused,
  reason,
}: {
  ticketStatus: Ticket["status"];
  stoppingTarget?: RunningStopTarget | null;
  runningAgentName?: string | null;
  stageName?: string | null;
  paused: boolean;
  reason?: string | null;
}) {
  return (
    <>
      {stoppingTarget && (
        <div
          data-testid="ticket-stopping-hint"
          className="oc-callout oc-callout-warning flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-caption text-warning"
        >
          <StatusDot tone="warning" />
          <span className="min-w-0 truncate">{stoppingTargetLabel(stoppingTarget)}</span>
        </div>
      )}

      {!stoppingTarget && ticketStatus === "running" && (runningAgentName || stageName) && (
        <div
          data-testid="ticket-running-meta"
          className="oc-surface-recessed flex flex-wrap items-center gap-x-2 gap-y-1 rounded-lg px-2.5 py-1.5 text-caption text-muted"
        >
          {runningAgentName && (
            <span className="inline-flex min-w-0 items-center gap-1 font-medium text-fg">
              <Bot size={12} strokeWidth={1.75} className="shrink-0 text-accent" aria-hidden="true" />
              <span className="truncate">{runningAgentName}</span>
            </span>
          )}
          {stageName && <span className="truncate text-faint">· {stageName}</span>}
        </div>
      )}

      {paused && !stoppingTarget && (
        <div
          data-testid="ticket-paused-hint"
          title={reason || "任务当前暂缓执行"}
          className="oc-callout oc-callout-warning flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-caption text-warning"
        >
          <PauseCircle size={13} strokeWidth={1.75} className="shrink-0" aria-hidden="true" />
          <span className="min-w-0 truncate">{reason ? `暂缓中 · ${reason}` : "暂缓中"}</span>
        </div>
      )}
    </>
  );
}

function TicketCardPeople({ agent, approver }: { agent: string | null; approver: string | null }) {
  if (!agent && !approver) return null;
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1 text-caption text-muted">
      {agent && (
        <span data-testid="ticket-assignee" className="inline-flex min-w-0 items-center gap-1">
          <AtelierIcon name="agent" size={12} className="shrink-0 text-faint" />
          <span className="sr-only">{"执行者 "}</span>
          <span className="truncate" title={agent}>
            {agent}
          </span>
        </span>
      )}
      {approver && (
        <span data-testid="ticket-approver" className="inline-flex min-w-0 items-center gap-1">
          <UserCheck size={12} strokeWidth={1.75} className="shrink-0 text-faint" aria-hidden />
          <span className="sr-only">{"批准人 "}</span>
          <span className="truncate" title={approver}>
            {approver}
          </span>
        </span>
      )}
    </div>
  );
}

function ticketStatusBadgeTone(status: Ticket["status"]): "danger" | "warning" | "success" | "neutral" {
  if (status === "blocked") return "danger";
  if (status === "waiting_human") return "warning";
  if (status === "done") return "success";
  return "neutral";
}

export function TicketCard({
  ticket,
  latestRunStatus,
  runningAgentName,
  stageName,
  stoppingTarget,
  onOpen,
  actions,
  compact,
  hideStatus = false,
  showUpdatedAt = false,
  draggable,
  dragging,
  onDragStart,
  onDragEnd,
}: {
  ticket: Ticket;
  latestRunStatus?: RunStatus | null;
  runningAgentName?: string | null;
  stageName?: string | null;
  stoppingTarget?: RunningStopTarget | null;
  onOpen?: (ticket: Ticket) => void;
  actions?: ReactNode;
  compact?: boolean;
  hideStatus?: boolean;
  showUpdatedAt?: boolean;
  draggable?: boolean;
  dragging?: boolean;
  onDragStart?: (e: DragEvent<HTMLDivElement>) => void;
  onDragEnd?: (e: DragEvent<HTMLDivElement>) => void;
}) {
  const [developerMode] = useDeveloperMode();
  const waiting = isWaitingConfirmation(ticket);
  const paused = isPausedInQueue(ticket);
  const reason = ticket.blockedReason && blockedReasonText(ticket.blockedReason);
  const runHint = latestRunHint(ticket.status, latestRunStatus);
  const summary = stripMarkdownPreview(ticket.body, 110);
  const showPriority = compact ? isHighPriority(ticket.priority) : true;
  const isTerminal = ticket.status === "done" || ticket.status === "canceled";

  const titleClass = cn(
    ticket.status === "canceled" && "line-through text-muted",
    ticket.status === "done" && "text-muted",
  );

  const actionSlot = actions ? (
    <div
      className="flex shrink-0 items-center gap-1"
      onClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => e.stopPropagation()}
    >
      {actions}
    </div>
  ) : null;

  if (compact) {
    return (
      <Card
        data-testid="ticket-card"
        data-ticket-id={ticket.id}
        data-ticket-status={ticket.status}
        padding="none"
        interactive={!!onOpen}
        className={cn(
          "oc-surface-card oc-surface-card-hover group relative flex shrink-0 flex-col overflow-hidden rounded-xl shadow-none",
          waiting && "border-warning/40",
          isTerminal && "opacity-75 hover:opacity-100",
          draggable && "cursor-grab active:cursor-grabbing [@media(hover:none)]:cursor-default",
          dragging && "opacity-45",
        )}
        draggable={draggable}
        onDragStart={onDragStart}
        onDragEnd={onDragEnd}
        onClick={onOpen ? () => onOpen(ticket) : undefined}
      >
        {waiting && (
          <div
            data-testid="ticket-waiting-banner"
            className="flex items-center justify-between gap-2 border-b border-warning/20 bg-warning-soft/65 px-3 py-1.5 text-caption font-medium text-warning"
          >
            <span className="inline-flex items-center gap-1.5">
              <StatusDot tone="warning" />
              <span>等你确认</span>
            </span>
            <span className="text-caption font-normal opacity-80">需你拍板</span>
          </div>
        )}

        <div className="flex flex-col gap-2 p-3">
          <div className="flex items-start gap-2">
            {ticket.status === "running" && (
              <span
                className="oc-alive-dot mt-1.5 size-2 shrink-0"
                aria-hidden="true"
                title="运行中"
              />
            )}
            {ticket.status === "done" && (
              <CheckCircle2
                size={14}
                strokeWidth={1.85}
                className="mt-0.5 shrink-0 text-success"
                aria-hidden="true"
              />
            )}
            <p className="min-w-0 flex-1 break-words text-body font-medium leading-snug text-fg">
              <TicketCardTitle
                ticket={ticket}
                onOpen={onOpen}
                titleClass={titleClass}
                touchClassName="[@media(hover:none)]:-mb-2 [@media(hover:none)]:-mt-2.5 [@media(hover:none)]:min-h-11 [@media(hover:none)]:py-2"
              />
            </p>
          </div>

          {summary && (
            <p className="line-clamp-2 break-words text-meta leading-relaxed text-muted">
              {summary}
            </p>
          )}

          <CompactTicketStatusHints
            ticketStatus={ticket.status}
            stoppingTarget={stoppingTarget}
            runningAgentName={runningAgentName}
            stageName={stageName}
            paused={paused}
            reason={reason}
          />

          <div className="flex min-w-0 items-center justify-between gap-2 border-t border-border/55 pt-2">
            <div className="flex min-w-0 flex-wrap items-center gap-1.5">
              {showPriority && (
                <Badge tone={TICKET_PRIORITY_TONE[ticket.priority]} size="sm" className="shrink-0">
                  {humanizePriority(ticket.priority)}
                </Badge>
              )}
              {runHint === "failed" && !paused && (
                <StatusPill status="failed" variant="pill" size="sm" label="上次执行异常" />
              )}
              <span className="inline-flex items-center gap-1 text-caption tabular-nums text-faint">
                <Clock size={11} strokeWidth={1.75} aria-hidden="true" />
                <TimeAgo value={ticket.updatedAt} format="short" />
              </span>
            </div>
            {actionSlot}
          </div>
        </div>
      </Card>
    );
  }

  // 非紧凑列表卡态（移动端列表视图与兼容调用）
  const Icon = TYPE_ICON[ticket.type] ?? Bug;
  const agent = assigneeLabel(ticket.assignee);
  const approver =
    ticket.approvedBy && ticket.status !== "backlog"
      ? (assigneeLabel(ticket.approvedBy) ?? ticket.approvedBy)
      : null;
  const showStatus = !hideStatus || ticket.status === "blocked";
  const blockedTitle =
    ticket.status === "blocked" ? reason || TICKET_STATUS_LABEL.blocked : undefined;

  return (
    <Card
      data-testid="ticket-card"
      data-ticket-id={ticket.id}
      padding="sm"
      interactive={!!onOpen}
      className={cn(
        "oc-surface-card oc-surface-card-hover relative flex shrink-0 flex-col gap-2.5 overflow-hidden rounded-xl p-3.5 shadow-none",
        isTerminal && "opacity-75",
        draggable && "cursor-grab active:cursor-grabbing [@media(hover:none)]:cursor-default",
        dragging && "opacity-50",
      )}
      draggable={draggable}
      onDragStart={onDragStart}
      onDragEnd={onDragEnd}
      onClick={onOpen ? () => onOpen(ticket) : undefined}
    >
      <div className="flex items-start gap-2">
        {developerMode && (
          <span
            className="mt-0.5 inline-flex shrink-0 items-center justify-center text-faint"
            title={TICKET_TYPE_LABEL[ticket.type]}
            aria-hidden
          >
            <Icon size={14} strokeWidth={1.75} />
          </span>
        )}
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            <span className="inline-flex items-center rounded-md bg-hover px-1.5 py-0.5 font-mono text-caption font-medium tracking-tight text-muted tabular-nums">
              {ticket.identifier}
            </span>
            {runHint === "running" && (
              <StatusPill status="running" variant="dot" size="sm" label="运行中" />
            )}
            {runHint === "failed" && (
              <StatusPill status="failed" variant="dot" size="sm" label="上次执行异常" />
            )}
          </div>
          <p className="mt-1 break-words text-body font-medium leading-snug text-fg">
            <TicketCardTitle
              ticket={ticket}
              onOpen={onOpen}
              titleClass={titleClass}
              touchClassName="[@media(hover:none)]:-my-1.5 [@media(hover:none)]:min-h-11 [@media(hover:none)]:py-1.5"
            />
          </p>
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-1.5">
        {developerMode && (
          <Badge tone={TICKET_TYPE_TONE[ticket.type]} size="sm">
            {TICKET_TYPE_LABEL[ticket.type]}
          </Badge>
        )}
        <Badge tone={TICKET_PRIORITY_TONE[ticket.priority]} size="sm">
          {developerMode ? `${humanizePriority(ticket.priority)} (${ticket.priority})` : humanizePriority(ticket.priority)}
        </Badge>
        {showStatus && (
          <Badge tone={ticketStatusBadgeTone(ticket.status)} size="sm" title={blockedTitle}>
            {humanizeTicketStatus(ticket.status)}
          </Badge>
        )}
      </div>

      <TicketCardPeople agent={agent} approver={approver} />

      {(showUpdatedAt || actionSlot) && (
        <div className="flex min-w-0 items-center justify-between gap-1.5 border-t border-border/60 pt-2">
          {showUpdatedAt ? (
            <TimeAgo
              value={ticket.updatedAt}
              format="short"
              className="shrink-0 text-caption tabular-nums text-faint"
            />
          ) : (
            <span />
          )}
          {actionSlot}
        </div>
      )}
    </Card>
  );
}
