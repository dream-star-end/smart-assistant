import { ArrowLeft, BarChart3, CalendarRange, Check, CircleHelp, Clock, FolderCog, FolderKanban, FolderPlus, Kanban, Library, List, MoreHorizontal, Play, Plus, RotateCcw, Search, ShieldAlert, Square, Workflow, X, Zap, } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { BoardViewParam } from "../../hooks/useAppRoute";
import { useMdViewport } from "../../hooks/useMdViewport";
import { AuthEpochStaleError, api } from "../../lib/api";
import { PRODUCT_CAPABILITIES, type ProductFeatureId } from "../../lib/productCapabilities";
import {
  type Project, TICKET_PRIORITIES, type Ticket, type TicketPriority, type TicketType, readLastProjectId, taskboardApi, taskboardErrorMessage, writeLastProjectId, } from "../../lib/taskboard";
import type { AuthSession } from "../../lib/types";
import { cn } from "../../lib/utils";
import { jobStatus } from "../manage/CronPanel";
import {
  Button, DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger, EmptyState, Field, IconButton, Input, ListSkeleton, Modal, Switch, Tabs, Tooltip, useConfirm, usePrompt, useToast } from "../ui";
import { Select } from "../ui/Select";
import { WorkspaceShellHeader } from "../ui/WorkspaceShellHeader";
import { BoardColumns } from "./BoardColumns";
import { BoardSettingsPanel } from "./BoardSettingsPanel";
import { CostStatsView } from "./CostStatsView";
import { EventTasksTab } from "./EventTasksTab";
import { ProjectSettings } from "./ProjectSettings";
import { ScheduledTasksTab } from "./ScheduledTasksTab";
import { StageSettings } from "./StageSettings";
import { TemplateLibrary } from "./TemplateLibrary";
import { TicketDrawer } from "./TicketDrawer";
import { type TicketBatchAction, TicketListView } from "./TicketListView";
import { type ConfirmSkipStageInfo, formatConfirmSkipMessage } from "./ticketMove";
import { WeeklyReportView } from "./WeeklyReportView";
import {
  type FourColumnId,
  aggregateProjectTickets,
  filterFourColumnTickets,
  groupTicketsIntoFourColumns,
  humanizePriority,
  planFourColumnTransition,
  resolveWaitingApprovePosition,
} from "./fourColumnModel";
import { useTaskboard } from "./useTaskboard";

type ProjectPanelMode = "create" | "edit" | null;
type TopSection = "tasks" | "scheduled" | "events";

export function TaskboardView({
  auth,
  view,
  ticketId,
  ticketType: ticketTypeFromUrl = null,
  onViewChange,
  onOpenTicket,
  onTicketTypeChange,
  onOpenMobileNav,
  onOpenSession,
  sessionIds = [],
  sidebarCollapsed,
  onExpandSidebar,
  onOpenProjectSettings,
  sessionUnreadCount,
  updateAvailable,
  onReloadForUpdate,
  onAskInChat,
  onOpenHelp,
  onOpenPlugins,
}: {
  auth: AuthSession;
  view: BoardViewParam;
  ticketId: string | null;
  ticketType?: TicketType | null;
  onViewChange: (view: BoardViewParam) => void;
  onOpenTicket: (identifier: string | null) => void;
  onTicketTypeChange?: (type: TicketType | null) => void;
  onOpenMobileNav: () => void;
  onOpenSession?: (sessionId: string) => void;
  sessionIds?: readonly string[];
  sidebarCollapsed?: boolean;
  onExpandSidebar?: () => void;
  /** @deprecated 保留可选类型兼容旧调用方。 */
  onOpenProjectSettings?: (projectId: string) => void;
  sessionUnreadCount?: number;
  updateAvailable?: boolean;
  onReloadForUpdate?: () => void;
  onAskInChat?: (text: string) => void;
  onOpenHelp?: (featureId: ProductFeatureId) => void;
  onOpenPlugins?: () => void;
}) {
  void onOpenProjectSettings;
  void onTicketTypeChange;

  const [bootstrapProjects, setBootstrapProjects] = useState<Project[] | null>(null);
  const [bootstrapReady, setBootstrapReady] = useState(false);
  const [bootstrapError, setBootstrapError] = useState<string | null>(null);
  const [bootstrapReloadTick, setBootstrapReloadTick] = useState(0);
  const [activeBoardProjectId, setActiveBoardProjectId] = useState<string | null>(null);

  // 顶层 3 分区的轻计数（后台静默拉取，不影响主看板渲染或测试）
  const [scheduledActiveCount, setScheduledActiveCount] = useState<number>(0);
  const [eventsActiveCount, setEventsActiveCount] = useState<number>(0);
  const [scheduledCreateNonce, setScheduledCreateNonce] = useState(0);
  const [eventsCreateNonce, setEventsCreateNonce] = useState(0);

  useEffect(() => {
    void bootstrapReloadTick;
    let alive = true;
    setBootstrapReady(false);
    setBootstrapError(null);
    taskboardApi
      .listProjects(auth)
      .then((list) => {
        if (!alive) return;
        const active = list.filter((p) => !p.archivedAt);
        const saved = readLastProjectId();
        const picked =
          (saved && active.some((p) => p.id === saved) ? saved : null) ??
          active[0]?.id ??
          null;
        setBootstrapProjects(list);
        setActiveBoardProjectId(picked);
        setBootstrapReady(true);
      })
      .catch((e) => {
        if (!alive || e instanceof AuthEpochStaleError) return;
        setBootstrapError(taskboardErrorMessage(e, "加载我的任务失败"));
        setBootstrapReady(true);
      });
    return () => {
      alive = false;
    };
  }, [auth, bootstrapReloadTick]);

  // 静默拉取定时任务与事件触发计数，让 3 个分区 Tab 首屏就能看到真实活跃数且不重复计数
  useEffect(() => {
    let alive = true;
    Promise.all([
      api.listCron(auth).catch(() => null),
      api.listWebhooks(auth).catch(() => null),
      api.getPluginManagement(auth).catch(() => null),
    ]).then(([jobs, webhooks, pluginMgmt]) => {
      if (!alive) return;
      if (Array.isArray(jobs)) {
        const activeCron = jobs.filter((j) => jobStatus(j) === "active").length;
        setScheduledActiveCount(activeCron);
      }
      if (Array.isArray(webhooks) || pluginMgmt) {
        const activeWebhooks = Array.isArray(webhooks)
          ? webhooks.filter((w) => w.enabled !== false).length
          : 0;
        const activeEventPlugins = (pluginMgmt?.accounts ?? []).filter(
          (acc) => acc.provider === "knowledge_planet" && acc.status === "active",
        ).length;
        setEventsActiveCount(activeWebhooks + activeEventPlugins);
      }
    });
    return () => {
      alive = false;
    };
  }, [auth]);

  const board = useTaskboard(
    auth,
    bootstrapReady && !bootstrapError,
    ticketTypeFromUrl,
    activeBoardProjectId,
  );
  const allProjects = board.projects ?? bootstrapProjects ?? [];
  const activeProjects = useMemo(
    () => allProjects.filter((p) => !p.archivedAt),
    [allProjects],
  );

  useEffect(() => {
    if (!bootstrapReady || bootstrapError) return;
    if (activeBoardProjectId && activeProjects.some((p) => p.id === activeBoardProjectId)) return;
    const nextId = activeProjects[0]?.id ?? null;
    if (nextId !== activeBoardProjectId) {
      setActiveBoardProjectId(nextId);
      if (nextId) writeLastProjectId(nextId);
    }
  }, [activeBoardProjectId, activeProjects, bootstrapError, bootstrapReady]);

  const toast = useToast();
  const [confirm, confirmEl] = useConfirm();
  const [promptText, promptEl] = usePrompt();
  const desktop = useMdViewport();

  // 极简新建任务弹窗状态
  const [creating, setCreating] = useState(false);
  const [draftTitle, setDraftTitle] = useState("");
  const [draftBody, setDraftBody] = useState("");
  const [draftPriority, setDraftPriority] = useState<TicketPriority>("P2");
  const [draftQueueImmediately, setDraftQueueImmediately] = useState(false);

  const [boardSearch, setBoardSearch] = useState("");
  const prevBoardProjectRef = useRef<string | null>(activeBoardProjectId);
  useEffect(() => {
    if (prevBoardProjectRef.current !== activeBoardProjectId) {
      prevBoardProjectRef.current = activeBoardProjectId;
      setBoardSearch("");
    }
  }, [activeBoardProjectId]);
  const [reviseOpen, setReviseOpen] = useState(false);
  const [lastTaskView, setLastTaskView] = useState<"board" | "list">(
    view === "list" ? "list" : "board",
  );
  const [projectMode, setProjectMode] = useState<ProjectPanelMode>(null);
  const [stageSettingsOpen, setStageSettingsOpen] = useState(false);
  const [boardSettingsOpen, setBoardSettingsOpen] = useState(false);
  const [templateLibraryOpen, setTemplateLibraryOpen] = useState(false);
  const [batchBusy, setBatchBusy] = useState(false);
  const [pendingAction, setPendingAction] = useState<{ ticketId: string; testId: string } | null>(
    null,
  );
  const [detailTicket, setDetailTicket] = useState<Ticket | null>(null);

  useEffect(() => {
    if (view === "board" || view === "list") setLastTaskView(view);
  }, [view]);

  useEffect(() => {
    if (pendingAction && !board.pending.includes(pendingAction.ticketId)) {
      setPendingAction(null);
    }
  }, [board.pending, pendingAction]);

  // 全项目任务聚合（打破 bug/feature/spike/chore 类型割裂）
  const aggregatedTickets = useMemo(
    () =>
      aggregateProjectTickets({
        tickets: board.tickets,
        backlogTickets: board.backlogTickets,
        terminalTickets: board.terminalTickets,
        board: board.board,
        projectId: board.projectId,
      }),
    [board.backlogTickets, board.board, board.projectId, board.terminalTickets, board.tickets],
  );

  const filteredBoardTickets = useMemo(
    () => filterFourColumnTickets(aggregatedTickets, boardSearch),
    [aggregatedTickets, boardSearch],
  );

  const activeBoardCount = useMemo(
    () => groupTicketsIntoFourColumns(aggregatedTickets).activeCount,
    [aggregatedTickets],
  );

  const webhookTickets = useMemo(
    () => aggregatedTickets.filter((t) => t.source === "webhook"),
    [aggregatedTickets],
  );

  const selected = useMemo(() => {
    if (!ticketId) return null;
    const match = (t: Ticket) => t.identifier === ticketId || t.id === ticketId;
    return aggregatedTickets.find(match) ?? null;
  }, [aggregatedTickets, ticketId]);

  const ownedDetail =
    detailTicket && ticketId && (detailTicket.identifier === ticketId || detailTicket.id === ticketId)
      ? detailTicket
      : null;
  const actionTicket =
    ownedDetail && (!selected || ownedDetail.version > selected.version) ? ownedDetail : selected;

  // 深链直达具体任务时，自动对齐该任务所属项目
  const autoScopedTicketRef = useRef<string | null>(null);
  useEffect(() => {
    if (!ticketId) {
      autoScopedTicketRef.current = null;
      return;
    }
    if (!ownedDetail?.projectId || autoScopedTicketRef.current === ticketId) return;
    if (activeBoardProjectId === ownedDetail.projectId) {
      autoScopedTicketRef.current = ticketId;
      return;
    }
    if (activeProjects.some((p) => p.id === ownedDetail.projectId)) {
      autoScopedTicketRef.current = ticketId;
      setActiveBoardProjectId(ownedDetail.projectId);
      writeLastProjectId(ownedDetail.projectId);
    }
  }, [ticketId, ownedDetail?.projectId, activeBoardProjectId, activeProjects]);

  const openTicket = useCallback(
    (ticket: Ticket) => onOpenTicket(ticket.identifier),
    [onOpenTicket],
  );

  const currentProject = board.projects?.find((p) => p.id === board.projectId) ?? null;
  const boardStages = useMemo(
    () => (board.board?.columns ?? []).map((c) => c.stage).filter(Boolean),
    [board.board],
  );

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

  const handleRunningTargetAction = async (
    ticket: Ticket,
    target:
      | { kind: "stop_only" }
      | { kind: "ready" }
      | { kind: "done" }
      | { kind: "cancel" }
      | { kind: "block"; reason: string },
  ) => {
    const copy =
      target.kind === "stop_only"
        ? {
            title: `停止执行「${ticket.title}」？`,
            body: "停止后会保留当前已有输出并收尾，任务将转为暂缓中，随时可以恢复或重新运行。",
            confirmText: "确认停止",
          }
        : target.kind === "ready"
          ? {
              title: "任务正在运行中",
              body: `需要先停止当前执行，才能将「${ticket.title}」移回排队中。确认停止本次执行？`,
              confirmText: "停止并移回排队中",
            }
          : target.kind === "done"
            ? {
                title: "任务正在运行中",
                body: `需要先停止当前执行，才能将「${ticket.title}」标记为已完成。确认停止本次执行？`,
                confirmText: "停止并标记完成",
              }
            : target.kind === "cancel"
              ? {
                  title: `取消任务「${ticket.title}」？`,
                  body: "任务正在运行中，需要先停止当前执行再取消任务，取消后会归入「已完成」底部的已取消区。",
                  confirmText: "确认取消",
                  cancelText: "返回",
                }
              : {
                  title: "任务正在运行中",
                  body: `需要先停止当前执行，才能暂缓「${ticket.title}」。确认停止本次执行？`,
                  confirmText: "停止并暂缓",
                };
    const ok = await confirm({
      title: copy.title,
      body: copy.body,
      confirmText: copy.confirmText,
      cancelText: "cancelText" in copy && copy.cancelText ? copy.cancelText : "先不动",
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
                "h-7 px-2 text-caption text-muted opacity-100 transition-opacity hover:text-accent sm:opacity-0 sm:group-hover:opacity-100 sm:focus-visible:opacity-100 [@media(hover:none)]:min-h-11 [@media(hover:none)]:opacity-100",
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
            {ticket.status === "backlog" && (
              <DropdownMenuItem
                data-testid="ticket-menu-start"
                disabled={busy}
                onSelect={() =>
                  triggerAction("ticket-menu-start", () => handleMoveColumn(ticket, "running"))
                }
              >
                立即开始
              </DropdownMenuItem>
            )}
            {ticket.status === "waiting_human" && layout !== "drawer" && (
              <DropdownMenuItem
                data-testid="inbox-reject"
                disabled={busy}
                onSelect={() => triggerAction("inbox-reject", () => handleRejectWaiting(ticket))}
              >
                打回并补充意见
              </DropdownMenuItem>
            )}
            {!isTerminal && ticket.status !== "backlog" && (
              <DropdownMenuItem
                data-testid="ticket-menu-todo"
                disabled={busy}
                onSelect={() =>
                  triggerAction("ticket-menu-todo", () => handleMoveColumn(ticket, "todo"))
                }
              >
                移回待开始
              </DropdownMenuItem>
            )}
            {!isTerminal && (
              <DropdownMenuItem
                data-testid="ticket-done"
                disabled={busy}
                onSelect={() => triggerAction("ticket-done", () => handleMoveColumn(ticket, "done"))}
              >
                标记完成
              </DropdownMenuItem>
            )}
            {!isTerminal && ticket.status !== "blocked" && (
              <DropdownMenuItem
                data-testid="ticket-block"
                disabled={busy}
                onSelect={() => triggerAction("ticket-block", () => handleBlockTicket(ticket))}
              >
                暂缓执行
              </DropdownMenuItem>
            )}
            {isTerminal && (
              <DropdownMenuItem
                data-testid="ticket-reopen"
                disabled={busy}
                onSelect={() =>
                  triggerAction("ticket-reopen", () => handleMoveColumn(ticket, "queued"))
                }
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
                  onSelect={() => triggerAction("ticket-cancel", () => handleCancelTicket(ticket))}
                >
                  取消任务
                </DropdownMenuItem>
              </>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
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
      type: "feature",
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

  // 分区路由：scheduled → 定时任务，events → 事件触发任务，cost/weekly → 深链兼容视图，其余 → 任务看板
  const isLegacyReportView = view === "cost" || view === "weekly";
  const topSection: TopSection =
    view === "scheduled" ? "scheduled" : view === "events" ? "events" : "tasks";
  const effectiveTaskView: "board" | "list" = view === "list" ? "list" : "board";

  const switchTopSection = (next: string) => {
    if (next === "scheduled") {
      onViewChange("scheduled");
    } else if (next === "events") {
      onViewChange("events");
    } else {
      onViewChange(lastTaskView);
    }
  };

  const toggleTaskLayout = () => {
    onViewChange(effectiveTaskView === "board" ? "list" : "board");
  };

  const moreMenu = (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger asChild>
        <IconButton
          type="button"
          size="sm"
          shape="square"
          data-testid="taskboard-config-menu"
          aria-label="更多选项"
          title="更多"
          className="size-8 shrink-0 rounded-lg text-muted hover:bg-hover hover:text-fg [@media(hover:none)]:min-h-11 [@media(hover:none)]:min-w-11"
        >
          <MoreHorizontal size={16} strokeWidth={1.75} aria-hidden="true" />
        </IconButton>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-[12.5rem]">
        <DropdownMenuItem
          data-testid="taskboard-layout-toggle"
          onSelect={toggleTaskLayout}
        >
          {effectiveTaskView === "board" ? (
            <>
              <List size={14} strokeWidth={1.75} aria-hidden="true" />
              <span>切换为列表视图</span>
            </>
          ) : (
            <>
              <Kanban size={14} strokeWidth={1.75} aria-hidden="true" />
              <span>切换为看板视图</span>
            </>
          )}
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        {currentProject ? (
          <DropdownMenuItem
            data-testid="project-edit-open"
            onSelect={() => setProjectMode("edit")}
          >
            <FolderCog size={14} strokeWidth={1.75} aria-hidden="true" />
            <span>项目管理</span>
          </DropdownMenuItem>
        ) : null}
        <DropdownMenuItem
          data-testid="project-create-open"
          onSelect={() => setProjectMode("create")}
        >
          <FolderPlus size={14} strokeWidth={1.75} aria-hidden="true" />
          <span>新建项目</span>
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuLabel>高级设置</DropdownMenuLabel>
        <DropdownMenuItem
          data-testid="taskboard-stage-settings-open"
          disabled={!board.projectId}
          onSelect={() => setStageSettingsOpen(true)}
        >
          <Workflow size={14} strokeWidth={1.75} aria-hidden="true" />
          <span>执行阶段</span>
        </DropdownMenuItem>
        <DropdownMenuItem
          data-testid="taskboard-board-settings-open"
          onSelect={() => setBoardSettingsOpen(true)}
        >
          <ShieldAlert size={14} strokeWidth={1.75} aria-hidden="true" />
          <span>护栏与限额</span>
        </DropdownMenuItem>
        <DropdownMenuItem
          data-testid="taskboard-template-library-open"
          disabled={!board.projectId}
          onSelect={() => setTemplateLibraryOpen(true)}
        >
          <Library size={14} strokeWidth={1.75} aria-hidden="true" />
          <span>模板库</span>
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuLabel>统计与周报</DropdownMenuLabel>
        <DropdownMenuItem
          data-testid="taskboard-cost-stats-open"
          onSelect={() => onViewChange("cost")}
        >
          <BarChart3 size={14} strokeWidth={1.75} aria-hidden="true" />
          <span>费用统计</span>
        </DropdownMenuItem>
        <DropdownMenuItem
          data-testid="taskboard-weekly-report-open"
          onSelect={() => onViewChange("weekly")}
        >
          <CalendarRange size={14} strokeWidth={1.75} aria-hidden="true" />
          <span>每周汇总</span>
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );

  const renderTaskBoardContent = () => {
    if (!bootstrapReady || (board.loading && !board.tickets)) {
      return (
        <div className="px-4 sm:px-6">
          <ListSkeleton rows={6} variant={effectiveTaskView === "board" ? "card" : "row"} />
        </div>
      );
    }
    if (bootstrapError) {
      return (
        <EmptyState
          icon={Kanban}
          title="我的任务加载失败"
          hint={bootstrapError}
          action={
            <Button
              type="button"
              variant="secondary"
              onClick={() => setBootstrapReloadTick((n) => n + 1)}
            >
              重试
            </Button>
          }
        />
      );
    }
    if (board.error) {
      return (
        <EmptyState
          icon={Kanban}
          title="我的任务加载失败"
          hint={board.error}
          action={
            <Button type="button" variant="secondary" onClick={() => void board.refresh()}>
              重试
            </Button>
          }
        />
      );
    }
    if (activeBoardProjectId && !board.projectId && board.loading) {
      return (
        <div className="px-4 sm:px-6">
          <ListSkeleton rows={6} variant={effectiveTaskView === "board" ? "card" : "row"} />
        </div>
      );
    }
    if (!activeBoardProjectId || !board.projectId) {
      return (
        <EmptyState
          icon={Kanban}
          title="还没有工作项目"
          hint="创建一个工作项目后，就可以把待办任务交给专家排队处理。"
          action={
            <Button
              type="button"
              variant="primary"
              data-testid="board-empty-create-project"
              onClick={() => setProjectMode("create")}
            >
              <FolderPlus size={14} aria-hidden="true" />
              新建项目
            </Button>
          }
        />
      );
    }
    if (effectiveTaskView === "board") {
      return (
        <BoardColumns
          tickets={filteredBoardTickets}
          searchQuery={boardSearch}
          onClearSearch={() => setBoardSearch("")}
          onOpenTicket={openTicket}
          renderActions={(ticket) => renderCardActions(ticket, "board")}
          onMoveColumn={(ticket, col) => void handleMoveColumn(ticket, col)}
          onCreateTicket={openCreate}
        />
      );
    }
    return (
      <TicketListView
        tickets={board.tickets ?? []}
        scopeKey={board.projectId}
        query={board.listQuery}
        agents={board.agents}
        onQueryChange={(q) => void board.applyListQuery(q)}
        onOpenTicket={openTicket}
        renderActions={(ticket) => renderCardActions(ticket, "list")}
        total={board.listTotal}
        onLoadMore={() => void board.loadMoreTickets()}
        loadingMore={board.listLoadingMore}
        onCreateTicket={openCreate}
        onBatchAction={handleBatchListAction}
        batchBusy={batchBusy}
      />
    );
  };

  const createButtonDisabled =
    !bootstrapReady ||
    Boolean(bootstrapError) ||
    (Boolean(activeBoardProjectId) && !board.projectId);

  const handleSelectProject = useCallback((nextId: string) => {
    setBoardSearch("");
    setActiveBoardProjectId(nextId || null);
    if (nextId) writeLastProjectId(nextId);
  }, []);

  const panelId = `taskboard-section-panel-${topSection}`;

  return (
    <div data-testid="taskboard-root" className="flex h-full min-h-0 flex-col bg-bg">
      <WorkspaceShellHeader
        onOpenMobileNav={onOpenMobileNav}
        sidebarCollapsed={sidebarCollapsed}
        onExpandSidebar={onExpandSidebar}
        sessionUnreadCount={sessionUnreadCount}
        updateAvailable={updateAvailable}
        onReloadForUpdate={onReloadForUpdate}
        contentClassName="gap-x-3"
      >
        <div className="flex min-w-0 items-center gap-2">
          <h1 className="truncate text-title font-semibold tracking-tight text-fg">我的任务</h1>
        </div>

        <div
          data-testid="taskboard-responsive-toolbar"
          className="ml-auto flex min-w-0 items-center gap-1.5 sm:gap-2"
        >
          {topSection === "tasks" && activeProjects.length >= 2 && (
            <span className="oc-inline-select flex min-w-0 max-w-[9.5rem] items-center gap-1 sm:max-w-[14rem] md:max-w-[16rem]">
              <FolderKanban
                size={14}
                strokeWidth={1.75}
                aria-hidden="true"
                className="shrink-0 text-faint"
              />
              <Select
                id="taskboard-project-select"
                data-testid="taskboard-project-select"
                aria-label="切换项目"
                title={
                  currentProject?.name
                    ? `${currentProject.name} (${currentProject.key})`
                    : currentProject?.key
                }
                variant="ghost"
                inputSize="sm"
                value={activeBoardProjectId ?? ""}
                onValueChange={handleSelectProject}
                options={activeProjects.map((p) => {
                  const baseLabel = p.name || p.key;
                  const duplicated =
                    Boolean(p.name) &&
                    activeProjects.some((other) => other.id !== p.id && other.name === p.name);
                  return {
                    value: p.id,
                    label: duplicated ? `${baseLabel} (${p.key})` : baseLabel,
                  };
                })}
                className="w-auto min-w-0 max-w-full"
              />
            </span>
          )}

          {topSection === "tasks" && !isLegacyReportView && (
            <>
              {effectiveTaskView === "board" && board.projectId && (
                <div className="relative hidden w-44 md:block xl:w-52">
                  <Search
                    size={14}
                    strokeWidth={1.75}
                    aria-hidden="true"
                    className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-faint"
                  />
                  <input
                    type="search"
                    value={boardSearch}
                    onChange={(e) => setBoardSearch(e.target.value)}
                    placeholder="搜索任务"
                    aria-label="搜索任务"
                    data-testid="taskboard-search-input"
                    className="oc-field-control h-8 w-full rounded-lg border border-border-control/30 pl-8 pr-7 text-body text-fg outline-none placeholder:text-fg/40 focus:border-accent focus-visible:ring-2 focus-visible:ring-ring/20"
                  />
                  {boardSearch && (
                    <button
                      type="button"
                      aria-label="清空搜索"
                      onClick={() => setBoardSearch("")}
                      className="absolute right-1.5 top-1/2 flex size-5 -translate-y-1/2 items-center justify-center rounded text-faint hover:bg-hover hover:text-fg"
                    >
                      <X size={12} aria-hidden="true" />
                    </button>
                  )}
                </div>
              )}

              <Button
                type="button"
                size="sm"
                variant="accent"
                className="shrink-0 [@media(hover:none)]:min-h-11"
                data-testid="ticket-create-toggle"
                disabled={createButtonDisabled}
                title={
                  !board.projectId && !createButtonDisabled
                    ? "当前还没有工作项目，点击将先创建工作项目"
                    : undefined
                }
                aria-expanded={creating}
                onClick={openCreate}
              >
                <Plus size={14} strokeWidth={2} aria-hidden="true" />
                <span>新建任务</span>
              </Button>

              {moreMenu}
            </>
          )}

          {topSection === "scheduled" && (
            <Button
              type="button"
              size="sm"
              variant="accent"
              className="shrink-0 [@media(hover:none)]:min-h-11"
              data-testid="scheduled-create-toggle"
              onClick={() => setScheduledCreateNonce((n) => n + 1)}
            >
              <Plus size={14} strokeWidth={2} aria-hidden="true" />
              <span>新建定时任务</span>
            </Button>
          )}

          {topSection === "events" && (
            <Button
              type="button"
              size="sm"
              variant="accent"
              className="shrink-0 [@media(hover:none)]:min-h-11"
              data-testid="events-create-toggle"
              onClick={() => setEventsCreateNonce((n) => n + 1)}
            >
              <Plus size={14} strokeWidth={2} aria-hidden="true" />
              <span>新建触发任务</span>
            </Button>
          )}

          {onOpenHelp && (
            <Tooltip content="怎么用" side="bottom">
              <IconButton
                size="sm"
                shape="square"
                aria-label="怎么用"
                onClick={() =>
                  onOpenHelp(
                    view === "scheduled" || view === "events"
                      ? PRODUCT_CAPABILITIES.schedules.id
                      : PRODUCT_CAPABILITIES.taskboard.id,
                  )
                }
                className="size-8 shrink-0 rounded-lg text-muted hover:bg-hover hover:text-fg [@media(hover:none)]:size-11"
              >
                <CircleHelp size={16} strokeWidth={1.65} aria-hidden="true" />
              </IconButton>
            </Tooltip>
          )}
        </div>
      </WorkspaceShellHeader>

      {/* 顶层 3 分区导航：任务看板 / 定时任务 / 事件触发任务 */}
      {isLegacyReportView ? (
        <div className="flex items-center gap-2 border-b border-border/75 px-4 py-2 sm:px-6">
          <Button
            type="button"
            size="sm"
            variant="ghost"
            data-testid="taskboard-report-back"
            onClick={() => onViewChange(lastTaskView)}
            className="gap-1.5 text-muted hover:text-fg"
          >
            <ArrowLeft size={14} aria-hidden="true" />
            返回我的任务
          </Button>
          <span className="text-section font-semibold text-fg">
            {view === "cost" ? "费用统计" : "每周汇总"}
          </span>
        </div>
      ) : (
        <div className="flex flex-wrap items-end justify-between gap-x-4 gap-y-2 border-b border-border/75 px-4 pt-2 sm:px-6">
          <Tabs
            variant="underline"
            size="md"
            bordered={false}
            value={topSection}
            onValueChange={switchTopSection}
            layout="scroll"
            idBase="taskboard-section"
            mountedPanels={[topSection]}
            aria-label="我的任务分区"
            items={[
              {
                value: "tasks",
                label: (
                  <span className="inline-flex items-center gap-1.5">
                    <Kanban size={14} strokeWidth={1.75} aria-hidden="true" />
                    <span>任务看板</span>
                    {activeBoardCount > 0 && (
                      <span className="rounded-full bg-hover px-1.5 py-0.5 text-caption font-medium tabular-nums text-muted">
                        {activeBoardCount}
                      </span>
                    )}
                  </span>
                ),
              },
              {
                value: "scheduled",
                label: (
                  <span className="inline-flex items-center gap-1.5">
                    <Clock size={14} strokeWidth={1.75} aria-hidden="true" />
                    <span>定时任务</span>
                    {scheduledActiveCount > 0 && (
                      <span className="rounded-full bg-hover px-1.5 py-0.5 text-caption font-medium tabular-nums text-muted">
                        {scheduledActiveCount}
                      </span>
                    )}
                  </span>
                ),
              },
              {
                value: "events",
                label: (
                  <span className="inline-flex items-center gap-1.5">
                    <Zap size={14} strokeWidth={1.75} aria-hidden="true" />
                    <span>事件触发任务</span>
                    {eventsActiveCount > 0 && (
                      <span className="rounded-full bg-hover px-1.5 py-0.5 text-caption font-medium tabular-nums text-muted">
                        {eventsActiveCount}
                      </span>
                    )}
                  </span>
                ),
              },
            ]}
          />
        </div>
      )}

      {/* 移动端看板搜索栏（<md 展示） */}
      {topSection === "tasks" && !isLegacyReportView && effectiveTaskView === "board" && board.projectId && (
        <div className="px-4 pt-2.5 md:hidden">
          <div className="relative w-full">
            <Search
              size={14}
              strokeWidth={1.75}
              aria-hidden="true"
              className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-faint"
            />
            <input
              type="search"
              value={boardSearch}
              onChange={(e) => setBoardSearch(e.target.value)}
              placeholder="搜索任务名称或说明"
              aria-label="移动端搜索任务"
              className="oc-field-control h-11 w-full rounded-xl border border-border-control/30 pl-9 pr-9 text-base text-fg outline-none placeholder:text-fg/40 placeholder:text-sm focus:border-accent focus-visible:ring-2 focus-visible:ring-ring/20"
            />
            {boardSearch && (
              <button
                type="button"
                aria-label="清空移动端搜索"
                onClick={() => setBoardSearch("")}
                className="absolute right-2 top-1/2 flex size-8 -translate-y-1/2 items-center justify-center rounded-lg text-faint hover:bg-hover hover:text-fg"
              >
                <X size={14} aria-hidden="true" />
              </button>
            )}
          </div>
        </div>
      )}

      {/* 主内容面板 */}
      <div
        id={panelId}
        role="tabpanel"
        aria-labelledby={isLegacyReportView ? undefined : `taskboard-section-tab-${topSection}`}
        className={
          topSection === "tasks" && !isLegacyReportView
            ? "flex min-h-0 flex-1 flex-col pt-3"
            : "flex min-h-0 flex-1 flex-col"
        }
      >
        {view === "cost" ? (
          <CostStatsView
            auth={auth}
            projectId={activeBoardProjectId}
            projects={activeProjects}
            onProjectChange={handleSelectProject}
          />
        ) : view === "weekly" ? (
          <WeeklyReportView
            auth={auth}
            projectId={activeBoardProjectId}
            projects={activeProjects}
            onProjectChange={handleSelectProject}
          />
        ) : view === "scheduled" ? (
          <ScheduledTasksTab
            auth={auth}
            projects={activeProjects}
            defaultBoardProjectId={activeBoardProjectId}
            createNonce={scheduledCreateNonce}
            onAskInChat={onAskInChat}
            onActiveCountChange={setScheduledActiveCount}
          />
        ) : view === "events" ? (
          <EventTasksTab
            auth={auth}
            webhookTickets={webhookTickets}
            createNonce={eventsCreateNonce}
            onOpenTicket={openTicket}
            onOpenSession={onOpenSession}
            onAskInChat={onAskInChat}
            onOpenPlugins={onOpenPlugins}
            onActiveCountChange={setEventsActiveCount}
          />
        ) : (
          renderTaskBoardContent()
        )}
      </div>

      {/* 极简新建任务弹窗：名称 + 补充说明 + 优先级 + 创建后立即加入排队开关 */}
      {creating && (
        <Modal
          open={creating}
          onOpenChange={(next) => {
            if (!next) setCreating(false);
          }}
          title="新建任务"
          description="写下你想交给专家处理的事项，默认先放入「待开始」。"
          size="md"
        >
          <div data-testid="ticket-create-form" className="flex flex-col gap-4">
            <Field label="任务名称" required>
              <Input
                aria-label="任务名称"
                placeholder="例如：整理本周竞品更新并输出要点摘要"
                value={draftTitle}
                onChange={(e) => setDraftTitle(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !board.createBusy) void submitCreate();
                }}
              />
            </Field>

            <Field label="补充说明（选填）" hint="支持 Markdown：背景资料、具体要求或期望格式">
              <textarea
                aria-label="补充说明"
                data-testid="ticket-create-body"
                placeholder="补充上下文、具体目标或验收标准…"
                className="oc-field-control min-h-24 w-full rounded-lg border border-border-control/30 px-3.5 py-2.5 text-base leading-relaxed text-fg outline-none placeholder:text-fg/40 placeholder:text-sm focus:border-accent focus-visible:ring-2 focus-visible:ring-ring/20 md:text-sm"
                value={draftBody}
                onChange={(e) => setDraftBody(e.target.value)}
              />
            </Field>

            <div className="flex flex-col gap-1.5">
              <span className="text-caption font-medium text-muted">优先级</span>
              <div className="grid grid-cols-4 gap-1.5" role="radiogroup" aria-label="任务优先级">
                {TICKET_PRIORITIES.map((p) => {
                  const selectedP = draftPriority === p;
                  return (
                    <button
                      key={p}
                      type="button"
                      // biome-ignore lint/a11y/useSemanticElements: tactile card radio button group
                      role="radio"
                      aria-checked={selectedP}
                      data-testid={`ticket-create-priority-${p}`}
                      onClick={() => setDraftPriority(p)}
                      className={cn(
                        "rounded-lg border px-2.5 py-1.5 text-caption font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11",
                        selectedP
                          ? "border-accent/40 bg-accent-soft text-accent"
                          : "border-border bg-surface text-muted hover:border-border-strong hover:text-fg",
                      )}
                    >
                      {humanizePriority(p)}
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="oc-surface-recessed flex items-center justify-between gap-3 rounded-xl px-3.5 py-3">
              <div className="min-w-0">
                <div className="text-body font-medium text-fg">创建后立即加入排队执行</div>
                <p className="mt-0.5 text-caption text-muted">
                  {draftQueueImmediately
                    ? "将直接进入「排队中」，等待专家自动开始处理。"
                    : "默认落在「待开始」，等你准备好再加入排队。"}
                </p>
              </div>
              <Switch
                checked={draftQueueImmediately}
                onCheckedChange={setDraftQueueImmediately}
                aria-label="创建后立即加入排队执行"
              />
            </div>

            <div className="flex items-center justify-end gap-2 border-t border-border/60 pt-3">
              <Button
                type="button"
                size="sm"
                variant="ghost"
                onClick={() => setCreating(false)}
              >
                取消
              </Button>
              <Button
                type="button"
                size="sm"
                variant="accent"
                aria-label="创建任务"
                data-testid="ticket-create-submit"
                loading={board.createBusy}
                disabled={board.createBusy}
                onClick={() => void submitCreate()}
              >
                {board.createBusy ? "创建中…" : "创建任务"}
              </Button>
            </div>
          </div>
        </Modal>
      )}

      {/* 项目管理弹窗（仅从 ··· 菜单进入） */}
      <ProjectSettings
        auth={auth}
        agents={board.agents}
        current={currentProject}
        mode={projectMode}
        onModeChange={setProjectMode}
        hideTrigger
        onCreate={async (input) => {
          const created = await board.createProject(input);
          if (created) {
            setBootstrapProjects((prev) => {
              const list = prev ?? [];
              return list.some((p) => p.id === created.id) ? list : [...list, created];
            });
            setActiveBoardProjectId(created.id);
            writeLastProjectId(created.id);
          }
          return created;
        }}
        onPatch={async (id, input) => {
          const updated = await board.patchProject(id, input);
          if (updated) {
            setBootstrapProjects((prev) =>
              prev ? prev.map((p) => (p.id === updated.id ? updated : p)) : prev,
            );
          }
          return updated;
        }}
        onArchive={async (id) => {
          const archived = await board.archiveProject(id);
          if (archived) {
            setBootstrapProjects((prev) =>
              prev ? prev.map((p) => (p.id === id ? { ...p, archivedAt: Date.now() } : p)) : prev,
            );
            if (activeBoardProjectId === id) {
              const next = activeProjects.find((p) => p.id !== id);
              setActiveBoardProjectId(next?.id ?? null);
              if (next) writeLastProjectId(next.id);
            }
          }
          return archived;
        }}
        onUnarchive={async (id) => {
          const restored = await board.unarchiveProject(id);
          if (restored) {
            setBootstrapProjects((prev) => {
              const list = prev ?? [];
              const exists = list.some((p) => p.id === restored.id);
              return exists
                ? list.map((p) => (p.id === restored.id ? restored : p))
                : [...list, restored];
            });
          }
          return Boolean(restored);
        }}
      />

      {/* 高级设置抽屉（仅从 ··· 菜单或任务详情抽屉引导进入） */}
      <StageSettings
        auth={auth}
        projectId={board.projectId}
        open={stageSettingsOpen}
        onOpenChange={setStageSettingsOpen}
        hideTrigger
        onChanged={() => void board.reconcile()}
      />
      <BoardSettingsPanel
        auth={auth}
        open={boardSettingsOpen}
        onOpenChange={setBoardSettingsOpen}
        hideTrigger
      />
      <TemplateLibrary
        auth={auth}
        agents={board.agents}
        projectId={board.projectId}
        open={templateLibraryOpen}
        onOpenChange={setTemplateLibraryOpen}
        hideTrigger
        onChanged={() => void board.reconcile()}
      />

      <TicketDrawer
        auth={auth}
        ticket={selected}
        ticketRef={ticketId}
        open={!!ticketId}
        desktop={desktop}
        agents={board.agents}
        stages={(board.board?.columns ?? []).map((c) => c.stage).filter(Boolean)}
        sessionIds={sessionIds}
        startEditing={reviseOpen}
        actions={actionTicket ? renderCardActions(actionTicket, "drawer") : null}
        onClose={() => {
          setReviseOpen(false);
          onOpenTicket(null);
        }}
        onReconcile={() => void board.reconcile()}
        onTicketUpdated={board.replaceTicket}
        onDetailLoaded={setDetailTicket}
        onOpenSession={onOpenSession}
        onConfigureStage={() => {
          setReviseOpen(false);
          onOpenTicket(null);
          setStageSettingsOpen(true);
        }}
        onMoveColumn={(ticket, col) => void handleMoveColumn(ticket, col)}
      />

      {confirmEl}
      {promptEl}
    </div>
  );
}
