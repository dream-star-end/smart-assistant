import { Check, MoreHorizontal, Play, RotateCcw, Square } from "lucide-react";
import { type Ticket, taskboardErrorMessage } from "../../lib/taskboard";
import { cn } from "../../lib/utils";
import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  IconButton,
} from "../ui";
import type { TicketBatchAction } from "./TicketListView";
import { type ConfirmSkipStageInfo, formatConfirmSkipMessage } from "./ticketMove";
import { type FourColumnId, planFourColumnTransition, resolveWaitingApprovePosition } from "./fourColumnModel";

import type { useTaskboardWorkspace } from "./useTaskboardWorkspace";

type RunningStopActionTarget =
  | { kind: "stop_only" }
  | { kind: "ready" }
  | { kind: "done" }
  | { kind: "cancel" }
  | { kind: "block"; reason: string };

function runningStopConfirmCopy(ticketTitle: string, target: RunningStopActionTarget) {
  switch (target.kind) {
    case "stop_only":
      return {
        title: `停止执行「${ticketTitle}」？`,
        body: "停止后会保留当前已有输出并收尾，任务将转为暂缓中，随时可以恢复或重新运行。",
        confirmText: "确认停止",
        cancelText: "先不动",
      };
    case "ready":
      return {
        title: "任务正在运行中",
        body: `需要先停止当前执行，才能将「${ticketTitle}」移回排队中。确认停止本次执行？`,
        confirmText: "停止并移回排队中",
        cancelText: "先不动",
      };
    case "done":
      return {
        title: "任务正在运行中",
        body: `需要先停止当前执行，才能将「${ticketTitle}」标记为已完成。确认停止本次执行？`,
        confirmText: "停止并标记完成",
        cancelText: "先不动",
      };
    case "cancel":
      return {
        title: `取消任务「${ticketTitle}」？`,
        body: "任务正在运行中，需要先停止当前执行再取消任务，取消后会归入「已完成」底部的已取消区。",
        confirmText: "确认取消",
        cancelText: "返回",
      };
    case "block":
      return {
        title: "任务正在运行中",
        body: `需要先停止当前执行，才能暂缓「${ticketTitle}」。确认停止本次执行？`,
        confirmText: "停止并暂缓",
        cancelText: "先不动",
      };
  }
}

function TicketCardMoreMenu({
  ticket, layout, busy, isTerminal, triggerAction, onMoveColumn, onRejectWaiting, onBlock, onCancel,
}: {
  ticket: Ticket; layout: "board" | "list" | "drawer"; busy: boolean; isTerminal: boolean;
  triggerAction: (testId: string, fn: () => unknown) => void;
  onMoveColumn: (ticket: Ticket, col: FourColumnId) => Promise<void>;
  onRejectWaiting: (ticket: Ticket) => Promise<void>;
  onBlock: (ticket: Ticket) => Promise<void>;
  onCancel: (ticket: Ticket) => Promise<void>;
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <IconButton
          type="button"
          size="sm"
          shape="square"
          variant="ghost"
          aria-label={layout === "drawer" ? "更多任务操作" : "更多操作"}
          data-testid="ticket-more-actions"
          aria-busy={busy || undefined}
          disabled={busy}
          className="size-7 text-faint hover:text-fg [@media(hover:none)]:min-h-11 [@media(hover:none)]:min-w-11"
        >
          <MoreHorizontal size={14} />
        </IconButton>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" onClick={(e) => e.stopPropagation()}>
        <DropdownMenuLabel className="text-caption text-faint">移动状态</DropdownMenuLabel>
        {ticket.status === "backlog" && (
          <DropdownMenuItem
            data-testid="ticket-menu-start"
            disabled={busy}
            onSelect={() => triggerAction("ticket-menu-start", () => onMoveColumn(ticket, "running"))}
          >
            立即开始
          </DropdownMenuItem>
        )}
        {ticket.status === "waiting_human" && layout !== "drawer" && (
          <DropdownMenuItem
            data-testid="inbox-reject"
            disabled={busy}
            onSelect={() => triggerAction("inbox-reject", () => onRejectWaiting(ticket))}
          >
            打回并补充意见
          </DropdownMenuItem>
        )}
        {!isTerminal && ticket.status !== "backlog" && (
          <DropdownMenuItem
            data-testid="ticket-menu-todo"
            disabled={busy}
            onSelect={() => triggerAction("ticket-menu-todo", () => onMoveColumn(ticket, "todo"))}
          >
            移回待开始
          </DropdownMenuItem>
        )}
        {!isTerminal && (
          <DropdownMenuItem
            data-testid="ticket-done"
            disabled={busy}
            onSelect={() => triggerAction("ticket-done", () => onMoveColumn(ticket, "done"))}
          >
            标记完成
          </DropdownMenuItem>
        )}
        {!isTerminal && ticket.status !== "blocked" && (
          <DropdownMenuItem
            data-testid="ticket-block"
            disabled={busy}
            onSelect={() => triggerAction("ticket-block", () => onBlock(ticket))}
          >
            暂缓执行
          </DropdownMenuItem>
        )}
        {isTerminal && (
          <DropdownMenuItem
            data-testid="ticket-reopen"
            disabled={busy}
            onSelect={() => triggerAction("ticket-reopen", () => onMoveColumn(ticket, "queued"))}
          >
            重新打开
          </DropdownMenuItem>
        )}
        {!isTerminal && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              data-testid="ticket-cancel"
              destructive
              disabled={busy}
              onSelect={() => triggerAction("ticket-cancel", () => onCancel(ticket))}
            >
              取消任务
            </DropdownMenuItem>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export function taskboardActions(
  workspace: ReturnType<typeof useTaskboardWorkspace>,
  ticketId: string | null,
  developerMode = false,
) {
  const {
    board, toast, confirm, promptText, setCreating, draftTitle, setDraftTitle, draftBody, setDraftBody,
    draftPriority, setDraftPriority, draftType, setDraftType, draftQueueImmediately,
    setDraftQueueImmediately, setProjectMode, batchBusy, setBatchBusy, pendingAction,
    setPendingAction, boardStages,
  } = workspace;
  const askReason = async (title: string, confirmText: string, body?: string) => {
    return promptText({
      title,
      body,
      confirmText,
      placeholder: "请填写说明或理由",
      maxLength: 500,
    });
  };

  const runMoveInternal = async (
    ticket: Ticket,
    toStageId: string | null,
    extras: { reason?: string; confirmSkippedStages?: boolean; cancelRunningRun?: boolean } = {},
  ): Promise<"ok" | "cancelled" | "failed"> => {
    const outcome = await board.moveTicket(ticket, { toStageId, ...extras });
    if (outcome.ok) {
      toast(toStageId === null ? "已移回待开始" : "已更新任务状态", "success");
      return "ok";
    }
    const code = outcome.code;
    if (code === "confirm_required") {
      const detail = (outcome.detail ?? {}) as {
        skippedStages?: ConfirmSkipStageInfo[];
        humanReviewSkippedStages?: ConfirmSkipStageInfo[];
        abandonedStage?: ConfirmSkipStageInfo | null;
      };
      const promptCopy = formatConfirmSkipMessage(detail);
      const ok = await confirm({
        title: promptCopy.title,
        body: promptCopy.body,
        confirmText: promptCopy.hasHumanReview ? "确认跳过并继续" : "确认继续",
        cancelText: "先不跳过",
        danger: promptCopy.hasHumanReview,
      });
      if (ok) {
        return runMoveInternal(ticket, toStageId, { ...extras, confirmSkippedStages: true });
      }
      return "cancelled";
    }
    if (code === "reason_required") {
      const reason = await askReason(
        `调整「${ticket.title}」的状态？`,
        "确认调整",
        "这条说明将作为补充意见交给专家。",
      );
      if (reason) return runMoveInternal(ticket, toStageId, { ...extras, reason });
      return "cancelled";
    }
    if (code === "running_run_active") {
      const ok = await confirm({
        title: "任务正在运行中",
        body: "需要先停止当前运行，再调整任务位置。确认停止并移动？",
        confirmText: "停止并移动",
        cancelText: "先不动",
        danger: true,
      });
      if (ok) return runMoveInternal(ticket, toStageId, { ...extras, cancelRunningRun: true });
      return "cancelled";
    }
    if (code === "stop_pending") {
      toast("已请求停止，收尾完成后请再移动任务。", "success");
      void board.refresh();
      return "failed";
    }
    if (code === "version_conflict") {
      toast(taskboardErrorMessage(outcome.error, "任务已被更新，已刷新最新内容"), "error");
      return "failed";
    }
    if (code === "forbidden") {
      toast("当前账号无权执行此操作", "error");
      return "failed";
    }
    toast(taskboardErrorMessage(outcome.error, "调整任务状态失败，请稍后再试"), "error");
    return "failed";
  };

  const handleRunningTargetAction = async (ticket: Ticket, target: RunningStopActionTarget) => {
    const copy = runningStopConfirmCopy(ticket.title, target);
    const ok = await confirm({
      title: copy.title,
      body: copy.body,
      confirmText: copy.confirmText,
      cancelText: copy.cancelText,
      danger: true,
    });
    if (!ok) return;
    await board.stopAndTransition(ticket, target);
  };

  /**
   * 4 列内部消化流转入口：拖拽与快捷按钮统一走此函数，对用户彻底隐藏后端复杂状态机。
   */
  const handleMoveColumn = async (ticket: Ticket, targetColumn: FourColumnId) => {
    const plan = planFourColumnTransition(ticket, targetColumn);
    switch (plan.kind) {
      case "noop":
        return;
      case "move_to_backlog":
        await runMoveInternal(ticket, null);
        return;
      case "approve_to_queue":
        await board.runAction(ticket, { kind: "approve" });
        return;
      case "resume_to_queue":
        await board.runAction(ticket, { kind: "ready" });
        return;
      case "stop_to_queue":
        await handleRunningTargetAction(ticket, { kind: "ready" });
        return;
      case "reopen_to_queue": {
        if (plan.toStageId !== null) {
          const moved = await runMoveInternal(ticket, plan.toStageId);
          if (moved === "ok" || moved === "cancelled") return;
        }
        await board.runAction(ticket, { kind: "ready" });
        return;
      }
      case "start_now":
        await board.startNow(ticket);
        return;
      case "approve_and_start":
        await board.startNow(ticket, "approve");
        return;
      case "resume_and_start":
        await board.startNow(ticket, "ready");
        return;
      case "mark_done":
        if (ticket.status === "running") {
          await handleRunningTargetAction(ticket, { kind: "done" });
          return;
        }
        await board.runAction(ticket, { kind: "done" });
        return;
      case "stop_needed":
      case "unsupported":
        toast(plan.message, "error");
        return;
    }
  };

  const handleRejectWaiting = async (ticket: Ticket) => {
    const reason = await askReason(
      `补充意见给「${ticket.title}」`,
      "发送并打回",
      "告诉专家需要修改或补充什么，确认后会重新推进。",
    );
    if (reason) {
      await board.runAction(ticket, { kind: "reject", reason });
    }
  };

  const handleCancelTicket = async (ticket: Ticket) => {
    if (ticket.status === "running") {
      await handleRunningTargetAction(ticket, { kind: "cancel" });
      return;
    }
    const ok = await confirm({
      title: `取消任务「${ticket.title}」？`,
      body: "取消后任务会归入「已完成」底部的已取消区，不再自动执行。",
      confirmText: "确认取消",
      cancelText: "返回",
      danger: true,
    });
    if (ok) {
      await board.runAction(ticket, { kind: "cancel" });
    }
  };

  const handleBlockTicket = async (ticket: Ticket) => {
    if (ticket.status === "running") {
      await handleRunningTargetAction(ticket, { kind: "block", reason: "用户手动暂缓" });
      return;
    }
    const reason = await askReason(`暂缓任务「${ticket.title}」`, "确认暂缓");
    if (reason) {
      await board.runAction(ticket, { kind: "block", reason });
    }
  };

  const handleBatchListAction = async (
    action: TicketBatchAction,
    selectedList: Ticket[],
  ): Promise<boolean> => {
    if (selectedList.length === 0 || batchBusy) return false;
    const actionLabel =
      action === "queue" ? "加入排队" : action === "done" ? "标记完成" : "取消任务";

    const runningTickets = selectedList.filter((t) => t.status === "running");
    const nonRunning = selectedList.filter((t) => t.status !== "running");

    const eligible = nonRunning.filter((t) => {
      if (action === "queue") return t.status !== "ready";
      if (action === "done") return t.status !== "done" && t.status !== "canceled";
      return t.status !== "canceled" && t.status !== "done";
    });
    const nonRunningSkipped = nonRunning.length - eligible.length;

    if (eligible.length === 0) {
      toast(
        runningTickets.length > 0
          ? `所选 ${runningTickets.length} 条任务正在运行中，请先单独停止后再操作`
          : `所选任务均无需${actionLabel}`,
        "error",
      );
      return false;
    }

    if (runningTickets.length > 0) {
      const ok = await confirm({
        title: `批量${actionLabel}（将跳过 ${runningTickets.length} 条运行中任务）`,
        body: `所选任务中有 ${runningTickets.length} 条正在运行中，批量操作将自动跳过以避免中断执行。确认对其余 ${eligible.length} 条任务执行「${actionLabel}」？`,
        confirmText: `继续${actionLabel}`,
        cancelText: "取消",
        danger: action === "cancel",
      });
      if (!ok) return false;
    } else if (action === "cancel") {
      const ok = await confirm({
        title: `批量取消 ${eligible.length} 条任务？`,
        body: "取消后这些任务将不再自动执行，并归入已取消列表。",
        confirmText: "确认取消",
        cancelText: "返回",
        danger: true,
      });
      if (!ok) return false;
    }

    setBatchBusy(true);
    let succeeded = 0;
    let failed = 0;
    try {
      for (const item of eligible) {
        let ok = false;
        if (action === "queue") {
          const plan = planFourColumnTransition(item, "queued");
          if (plan.kind === "approve_to_queue") {
            ok = await board.runAction(item, { kind: "approve" }, { silent: true, skipReconcile: true });
          } else if (plan.kind === "resume_to_queue") {
            ok = await board.runAction(item, { kind: "ready" }, { silent: true, skipReconcile: true });
          } else if (plan.kind === "reopen_to_queue") {
            if (plan.toStageId !== null) {
              const moved = await board.moveTicket(item, { toStageId: plan.toStageId });
              ok = moved.ok;
            }
            if (!ok) {
              ok = await board.runAction(item, { kind: "ready" }, { silent: true, skipReconcile: true });
            }
          }
        } else if (action === "done") {
          ok = await board.runAction(item, { kind: "done" }, { silent: true, skipReconcile: true });
        } else {
          ok = await board.runAction(item, { kind: "cancel" }, { silent: true, skipReconcile: true });
        }
        if (ok) succeeded += 1;
        else failed += 1;
      }
      const totalSkipped = runningTickets.length + nonRunningSkipped;
      const parts = [`已批量${actionLabel} ${succeeded} 条任务`];
      if (totalSkipped > 0) {
        parts.push(
          runningTickets.length > 0
            ? `跳过 ${totalSkipped} 条（含 ${runningTickets.length} 条运行中）`
            : `跳过 ${totalSkipped} 条`,
        );
      }
      if (failed > 0) parts.push(`失败 ${failed} 条`);
      toast(parts.join("，"), failed > 0 && succeeded === 0 ? "error" : "success");
      void board.reconcile();
      return true;
    } finally {
      setBatchBusy(false);
    }
  };

  const renderCardActions = (ticket: Ticket, layout: "board" | "list" | "drawer" = "board") => {
    const busy = board.isPending(ticket.id);
    const isPendingOne = (testId: string) =>
      busy && pendingAction?.ticketId === ticket.id && pendingAction.testId === testId;

    const triggerAction = (testId: string, fn: () => unknown) => {
      setPendingAction({ ticketId: ticket.id, testId });
      void fn();
    };

    const primaryBtn = (() => {
      if (ticket.status === "backlog") {
        return (
          <Button
            type="button"
            size="sm"
            variant="secondary"
            data-testid="ticket-approve"
            loading={isPendingOne("ticket-approve")}
            disabled={busy && !isPendingOne("ticket-approve")}
            onClick={() => triggerAction("ticket-approve", () => handleMoveColumn(ticket, "queued"))}
            className={cn(
              layout !== "drawer" && "h-7 px-2 text-caption [@media(hover:none)]:min-h-11",
            )}
          >
            加入排队
          </Button>
        );
      }
      if (ticket.status === "blocked") {
        return (
          <Button
            type="button"
            size="sm"
            variant="secondary"
            data-testid="ticket-resume"
            loading={isPendingOne("ticket-resume")}
            disabled={busy && !isPendingOne("ticket-resume")}
            onClick={() => triggerAction("ticket-resume", () => handleMoveColumn(ticket, "queued"))}
            className={cn(
              layout !== "drawer" && "h-7 px-2 text-caption [@media(hover:none)]:min-h-11",
            )}
          >
            <RotateCcw size={12} aria-hidden="true" />
            恢复执行
          </Button>
        );
      }
      if (ticket.status === "ready") {
        return (
          <Button
            type="button"
            size="sm"
            variant={layout === "drawer" ? "primary" : "ghost"}
            data-testid="ticket-start-now"
            loading={isPendingOne("ticket-start-now")}
            disabled={busy && !isPendingOne("ticket-start-now")}
            onClick={() =>
              triggerAction("ticket-start-now", () => handleMoveColumn(ticket, "running"))
            }
            className={cn(
              layout === "board" &&
                "h-7 px-2 text-caption text-muted transition-colors hover:bg-accent-soft/60 hover:text-accent [@media(hover:none)]:min-h-11",
              layout === "list" &&
                "h-7 px-2 text-caption text-muted opacity-85 transition-opacity hover:text-accent group-hover:opacity-100 focus-visible:opacity-100 [@media(hover:none)]:min-h-11 [@media(hover:none)]:opacity-100",
            )}
          >
            <Play size={11} aria-hidden="true" />
            立即开始
          </Button>
        );
      }
      if (ticket.status === "waiting_human") {
        const approvePos = resolveWaitingApprovePosition(ticket, boardStages);
        const isLastStage = approvePos === "last";
        return (
          <Button
            type="button"
            size="sm"
            variant="primary"
            data-testid="inbox-approve"
            loading={isPendingOne("inbox-approve")}
            disabled={busy && !isPendingOne("inbox-approve")}
            onClick={() =>
              triggerAction("inbox-approve", () =>
                board.runAction(ticket, {
                  kind: "approve",
                  close: approvePos !== "middle",
                  optimistic: approvePos !== "unknown",
                }),
              )
            }
            className={cn(
              layout !== "drawer" && "h-7 px-2.5 text-caption [@media(hover:none)]:min-h-11",
            )}
          >
            <Check size={12} aria-hidden="true" />
            {isLastStage ? "确认并完成" : "确认通过"}
          </Button>
        );
      }
      if (ticket.status === "running") {
        if (layout === "drawer") return null;
        return (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            data-testid="ticket-stop-run"
            loading={isPendingOne("ticket-stop-run")}
            disabled={busy && !isPendingOne("ticket-stop-run")}
            onClick={() =>
              triggerAction("ticket-stop-run", () =>
                handleRunningTargetAction(ticket, { kind: "stop_only" }),
              )
            }
            className={cn(
              layout === "board" &&
                "h-7 px-2 text-caption text-danger/85 transition-colors hover:bg-danger-soft hover:text-danger [@media(hover:none)]:min-h-11",
              layout === "list" &&
                "h-7 px-2 text-caption text-danger/85 opacity-85 transition-opacity hover:bg-danger-soft hover:text-danger group-hover:opacity-100 focus-visible:opacity-100 [@media(hover:none)]:min-h-11 [@media(hover:none)]:opacity-100",
            )}
          >
            <Square size={11} aria-hidden="true" />
            停止执行
          </Button>
        );
      }
      return null;
    })();

    const isTerminal = ticket.status === "done" || ticket.status === "canceled";

    return (
      <div className="flex shrink-0 items-center gap-1">
        {primaryBtn}
        {layout === "drawer" && ticket.status === "waiting_human" && (
          <Button
            type="button"
            size="sm"
            variant="danger"
            data-testid="inbox-reject"
            loading={isPendingOne("inbox-reject")}
            disabled={busy && !isPendingOne("inbox-reject")}
            onClick={() => triggerAction("inbox-reject", () => handleRejectWaiting(ticket))}
          >
            打回修改
          </Button>
        )}
        <TicketCardMoreMenu
          ticket={ticket}
          layout={layout}
          busy={busy}
          isTerminal={isTerminal}
          triggerAction={triggerAction}
          onMoveColumn={handleMoveColumn}
          onRejectWaiting={handleRejectWaiting}
          onBlock={handleBlockTicket}
          onCancel={handleCancelTicket}
        />
      </div>
    );
  };

  const submitCreate = async () => {
    if (board.createBusy) return;
    const title = draftTitle.trim();
    if (!title) {
      toast("请填写任务名称", "error");
      return;
    }
    if (!board.projectId) {
      toast("请先创建一个工作项目", "error");
      return;
    }
    const created = await board.createTicket({
      projectId: board.projectId,
      type: developerMode ? draftType : "feature",
      title,
      body: draftBody.trim() || undefined,
      priority: draftPriority,
      source: "manual",
      ...(draftQueueImmediately ? { status: "ready" as const } : {}),
    });
    if (created) {
      setDraftTitle("");
      setDraftBody("");
      setDraftPriority("P2");
      setDraftType("feature");
      setDraftQueueImmediately(false);
      setCreating(false);
    }
  };

  const openCreate = () => {
    if (!board.projectId) {
      setProjectMode("create");
      return;
    }
    setCreating(true);
  };

  return {
    handleMoveColumn, handleBatchListAction, renderCardActions, submitCreate, openCreate,
  };
}
