import type {
  BoardSnapshot,
  Ticket,
  TicketPriority,
  TicketStatus,
} from "../../lib/taskboard";

export type FourColumnId = "todo" | "queued" | "running" | "done";

export interface FourColumnMeta {
  id: FourColumnId;
  title: string;
  emptyHint: string;
}

export const FOUR_COLUMNS: ReadonlyArray<FourColumnMeta> = [
  {
    id: "todo",
    title: "待开始",
    emptyHint: "记在这里的任务等你安排，随时加入排队。",
  },
  {
    id: "queued",
    title: "排队中",
    emptyHint: "加入排队的任务会按顺序交由智能体接手。",
  },
  {
    id: "running",
    title: "运行中",
    emptyHint: "智能体正在推进或等你确认的任务会出现在这里。",
  },
  {
    id: "done",
    title: "已完成",
    emptyHint: "已完成的任务会安静归档在这里。",
  },
];

const PRIORITY_RANK: Record<TicketPriority, number> = {
  P0: 0,
  P1: 1,
  P2: 2,
  P3: 3,
};

/**
 * 将后端 7 种单据状态无损映射到用户可见的 4 列（已取消单独收纳，不新增第 5 列）。
 */
export function mapTicketStatusToColumn(status: TicketStatus): FourColumnId | "canceled" {
  switch (status) {
    case "backlog":
      return "todo";
    case "ready":
    case "blocked":
      return "queued";
    case "running":
    case "waiting_human":
      return "running";
    case "done":
      return "done";
    case "canceled":
      return "canceled";
  }
}

export function isWaitingConfirmation(ticket: Pick<Ticket, "status">): boolean {
  return ticket.status === "waiting_human";
}

export function isPausedInQueue(ticket: Pick<Ticket, "status">): boolean {
  return ticket.status === "blocked";
}

export function fourColumnStepIndex(status: TicketStatus): number {
  const col = mapTicketStatusToColumn(status);
  if (col === "todo") return 0;
  if (col === "queued") return 1;
  if (col === "running") return 2;
  if (col === "done") return 3;
  return -1;
}

export function humanizeTicketStatus(status: TicketStatus): string {
  switch (status) {
    case "backlog":
      return "待开始";
    case "ready":
      return "排队中";
    case "blocked":
      return "暂缓中";
    case "running":
      return "运行中";
    case "waiting_human":
      return "等你确认";
    case "done":
      return "已完成";
    case "canceled":
      return "已取消";
  }
}

export function humanizePriority(priority: TicketPriority): string {
  switch (priority) {
    case "P0":
      return "紧急";
    case "P1":
      return "高优";
    case "P2":
      return "普通";
    case "P3":
      return "较低";
  }
}

export function isHighPriority(priority: TicketPriority): boolean {
  return priority === "P0" || priority === "P1";
}

/**
 * 将多来源任务（全项目列表、积压、终态、看板快照）按 id 去重聚合，
 * 保留更高版本，同时合并 board 快照附带的 `allowedMoves` 以便前端内部消化流转。
 */
export function aggregateProjectTickets(input: {
  tickets?: readonly Ticket[] | null;
  backlogTickets?: readonly Ticket[] | null;
  terminalTickets?: readonly Ticket[] | null;
  board?: BoardSnapshot | null;
  projectId?: string | null;
}): Ticket[] {
  const byId = new Map<string, Ticket>();

  const mergeOne = (candidate: Ticket | null | undefined) => {
    if (!candidate?.id) return;
    if (input.projectId && candidate.projectId !== input.projectId) return;
    const prev = byId.get(candidate.id);
    if (!prev) {
      byId.set(candidate.id, candidate);
      return;
    }
    const candidateNewer =
      candidate.version > prev.version ||
      (candidate.version === prev.version && candidate.updatedAt >= prev.updatedAt);
    const primary = candidateNewer ? candidate : prev;
    const secondary = candidateNewer ? prev : candidate;
    byId.set(candidate.id, {
      ...primary,
      allowedMoves: primary.allowedMoves ?? secondary.allowedMoves,
    });
  };

  for (const t of input.tickets ?? []) mergeOne(t);
  for (const t of input.backlogTickets ?? []) mergeOne(t);
  for (const t of input.terminalTickets ?? []) mergeOne(t);
  if (input.board) {
    for (const t of input.board.backlog?.tickets ?? []) mergeOne(t);
    for (const t of input.board.inbox ?? []) mergeOne(t);
    for (const col of input.board.columns ?? []) {
      for (const t of col?.tickets ?? []) mergeOne(t);
    }
  }

  return Array.from(byId.values());
}

export function filterFourColumnTickets(tickets: readonly Ticket[], query: string): Ticket[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [...tickets];
  return tickets.filter((t) => {
    const hay = `${t.title} ${t.identifier} ${t.body}`.toLowerCase();
    return hay.includes(needle);
  });
}

function compareByPriorityAndUpdated(a: Ticket, b: Ticket): number {
  const pDiff = (PRIORITY_RANK[a.priority] ?? 2) - (PRIORITY_RANK[b.priority] ?? 2);
  if (pDiff !== 0) return pDiff;
  return b.updatedAt - a.updatedAt;
}

export interface FourColumnBuckets {
  columns: Record<FourColumnId, Ticket[]>;
  canceled: Ticket[];
  activeCount: number;
  waitingCount: number;
}

export function groupTicketsIntoFourColumns(tickets: readonly Ticket[]): FourColumnBuckets {
  const columns: Record<FourColumnId, Ticket[]> = {
    todo: [],
    queued: [],
    running: [],
    done: [],
  };
  const canceled: Ticket[] = [];

  for (const ticket of tickets) {
    const bucket = mapTicketStatusToColumn(ticket.status);
    if (bucket === "canceled") {
      canceled.push(ticket);
    } else {
      columns[bucket].push(ticket);
    }
  }

  columns.todo.sort(compareByPriorityAndUpdated);
  columns.queued.sort((a, b) => {
    const aBlocked = a.status === "blocked" ? 1 : 0;
    const bBlocked = b.status === "blocked" ? 1 : 0;
    if (aBlocked !== bBlocked) return aBlocked - bBlocked;
    return compareByPriorityAndUpdated(a, b);
  });
  columns.running.sort((a, b) => {
    // 等你确认的任务排在「运行中」最顶部，第一时间映入眼帘
    const aWaiting = a.status === "waiting_human" ? 0 : 1;
    const bWaiting = b.status === "waiting_human" ? 0 : 1;
    if (aWaiting !== bWaiting) return aWaiting - bWaiting;
    return compareByPriorityAndUpdated(a, b);
  });
  columns.done.sort((a, b) => (b.closedAt ?? b.updatedAt) - (a.closedAt ?? a.updatedAt));
  canceled.sort((a, b) => (b.closedAt ?? b.updatedAt) - (a.closedAt ?? a.updatedAt));

  return {
    columns,
    canceled,
    activeCount: columns.todo.length + columns.queued.length + columns.running.length,
    waitingCount: columns.running.filter((t) => t.status === "waiting_human").length,
  };
}

export type FourColumnTransitionPlan =
  | { kind: "noop" }
  | { kind: "move_to_backlog" }
  | { kind: "approve_to_queue" }
  | { kind: "resume_to_queue" }
  | { kind: "stop_to_queue" }
  | { kind: "reopen_to_queue"; toStageId: string | null }
  | { kind: "start_now" }
  | { kind: "approve_and_start" }
  | { kind: "resume_and_start" }
  | { kind: "mark_done" }
  | { kind: "stop_needed"; message: string }
  | { kind: "unsupported"; message: string };

/**
 * 内部消化后端状态机：给定任务当前状态与用户拖放/点击的目标列，
 * 计算应当透明执行的 API 组合计划。
 */
export function planFourColumnTransition(
  ticket: Ticket,
  target: FourColumnId,
): FourColumnTransitionPlan {
  const currentCol = mapTicketStatusToColumn(ticket.status);
  if (currentCol === target) {
    return { kind: "noop" };
  }

  if (target === "done") {
    if (ticket.status === "canceled") {
      return { kind: "unsupported", message: "已取消的任务无法直接标记为已完成，可先重新打开。" };
    }
    return { kind: "mark_done" };
  }

  if (target === "todo") {
    return { kind: "move_to_backlog" };
  }

  if (target === "queued") {
    if (ticket.status === "backlog") return { kind: "approve_to_queue" };
    if (ticket.status === "blocked") return { kind: "resume_to_queue" };
    if (ticket.status === "waiting_human") return { kind: "resume_to_queue" };
    if (ticket.status === "running") {
      return { kind: "stop_to_queue" };
    }
    // done / canceled → 尝试通过 allowedMoves 中的 reopen 恢复
    const reopen = ticket.allowedMoves?.find((m) => m.action === "reopen" && m.toStageId !== null);
    if (reopen) {
      return { kind: "reopen_to_queue", toStageId: reopen.toStageId };
    }
    if (ticket.stageId) {
      return { kind: "reopen_to_queue", toStageId: ticket.stageId };
    }
    return { kind: "reopen_to_queue", toStageId: null };
  }

  // target === "running"
  if (ticket.status === "ready") return { kind: "start_now" };
  if (ticket.status === "backlog") return { kind: "approve_and_start" };
  if (ticket.status === "blocked") return { kind: "resume_and_start" };
  return {
    kind: "unsupported",
    message: "请先将任务重新打开加入排队，再开始运行。",
  };
}

export function canDropTicketToColumn(ticket: Ticket, target: FourColumnId): boolean {
  const plan = planFourColumnTransition(ticket, target);
  return plan.kind !== "noop" && plan.kind !== "unsupported" && plan.kind !== "stop_needed";
}

export function getColumnTransitionDisabledReason(
  ticket: Ticket,
  target: FourColumnId,
): string | null {
  const plan = planFourColumnTransition(ticket, target);
  if (plan.kind === "unsupported" || plan.kind === "stop_needed") {
    return plan.message;
  }
  return null;
}

export type WaitingApprovePosition = "last" | "middle" | "unknown";

/**
 * 判断处于「等你确认（waiting_human）」的任务当前是否位于流水线最终阶段：
 * - 优先依据后端计算的 `allowedMoves`（有 `ack_advance` 必为中间阶段，无则为最终阶段）；
 * - 其次比对当前看板已加载阶段序列；
 * - 若跨流水线且未携带 `allowedMoves`，返回 `"unknown"` 交由后端按真实末站规则裁决。
 */
export function resolveWaitingApprovePosition(
  ticket: Pick<Ticket, "pipelineId" | "stageId" | "allowedMoves">,
  boardStages: ReadonlyArray<{ id: string; ordinal?: number }>,
): WaitingApprovePosition {
  if (Array.isArray(ticket.allowedMoves)) {
    const hasAckAdvance = ticket.allowedMoves.some((m) => m.action === "ack_advance");
    return hasAckAdvance ? "middle" : "last";
  }
  if (!ticket.pipelineId || !ticket.stageId) {
    return "last";
  }
  if (boardStages.length > 0) {
    const sorted = [...boardStages].sort((a, b) => (a.ordinal ?? 0) - (b.ordinal ?? 0));
    const idx = sorted.findIndex((s) => s.id === ticket.stageId);
    if (idx >= 0) {
      return idx === sorted.length - 1 ? "last" : "middle";
    }
  }
  return "unknown";
}

/**
 * 将 Markdown 任务正文清理为简洁的 2 行纯文本预览。
 */
export function stripMarkdownPreview(body: string | null | undefined, maxLen = 120): string {
  if (!body) return "";
  const cleaned = body
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/^\s*[-*+]\s+/gm, "")
    .replace(/^\s*\d+\.\s+/gm, "")
    .replace(/[*_~>]+/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (cleaned.length <= maxLen) return cleaned;
  return `${cleaned.slice(0, maxLen).trimEnd()}…`;
}

/**
 * 将底层审计 / 巡检 / 状态日志文案翻译为面向普通用户的自然中文进展动态。
 */
export function humanizeActivityText(raw: string): string {
  return raw
    .replace(/创建了单据/g, "创建了任务")
    .replace(/批准了开工/g, "将任务加入排队")
    .replace(/推进了阶段/g, "推进了任务进展")
    .replace(/记录了关单审计/g, "标记了任务完成")
    .replace(/记录了受阻审计/g, "暂缓了任务")
    .replace(/记录了取消审计/g, "取消了任务")
    .replace(/定时巡检/g, "自动调度")
    .replace(/手动巡检/g, "立即开始")
    .replace(/积压/g, "待开始")
    .replace(/待执行/g, "排队中")
    .replace(/执行中/g, "运行中")
    .replace(/待确认/g, "等你确认")
    .replace(/受阻/g, "暂缓中")
    .replace(/单据/g, "任务");
}
