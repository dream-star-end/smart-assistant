import { isActiveEventSource } from "./eventPluginAccounts";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { BoardViewParam } from "../../hooks/useAppRoute";
import { useMdViewport } from "../../hooks/useMdViewport";
import { AuthEpochStaleError, api } from "../../lib/api";
import type { ProductFeatureId } from "../../lib/productCapabilities";
import {
  type Project,
  type RunStatus,
  type Ticket,
  type TicketPriority,
  type TicketRun,
  type TicketType,
  readLastProjectId,
  taskboardApi,
  taskboardErrorMessage,
  writeLastProjectId,
} from "../../lib/taskboard";
import type { AuthSession } from "../../lib/types";
import { jobStatus } from "../../hooks/cron/cronPresentation";
import { useConfirm, usePrompt, useToast } from "../ui";
import { aggregateProjectTickets, filterFourColumnTickets, groupTicketsIntoFourColumns } from "./fourColumnModel";
import { useTaskboard } from "./useTaskboard";

type ProjectPanelMode = "create" | "edit" | null;

export interface TaskboardViewProps {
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
}

function useBootstrapProjects(auth: AuthSession) {
  const [bootstrapProjects, setBootstrapProjects] = useState<Project[] | null>(null);
  const [bootstrapReloadTick, setBootstrapReloadTick] = useState(0);
  const authEpoch = auth.snapshot().epoch;
  const [bootstrap, setBootstrap] = useState<{
    auth: AuthSession;
    epoch: number;
    tick: number;
    error: string | null;
  } | null>(null);
  const settled =
    bootstrap?.auth === auth && bootstrap.epoch === authEpoch && bootstrap.tick === bootstrapReloadTick;
  const bootstrapError = settled ? bootstrap.error : null;
  const enabled = settled && !bootstrapError;
  // 首次选项目和看板共用同一份列表；管理项目更新的回退数据不能变成下一次刷新用的缓存。
  const initialProjects = useRef<Project[] | null>(null);
  const takeInitialProjects = useCallback(() => {
    const list = initialProjects.current;
    initialProjects.current = null;
    return list;
  }, []);
  const [selectedProjectId, setActiveBoardProjectId] = useState<string | null>(null);
  const activeBoardProjectId = enabled ? selectedProjectId : null;

  useEffect(() => {
    let alive = true;
    setBootstrap(null);
    const current = () => alive && auth.snapshot().epoch === authEpoch;
    const owner = { auth, epoch: authEpoch, tick: bootstrapReloadTick };
    // 跳过 StrictMode 首次挂载后立即清理的 effect，不为同一屏发两次请求。
    queueMicrotask(async () => {
      if (!current()) return;
      try {
        const list = await taskboardApi.listProjects(auth);
        if (!current()) return;
        const active = list.filter((p) => !p.archivedAt);
        const saved = readLastProjectId();
        const picked =
          (saved && active.some((p) => p.id === saved) ? saved : null) ??
          active[0]?.id ??
          null;
        initialProjects.current = list;
        setBootstrapProjects(list);
        setActiveBoardProjectId(picked);
        setBootstrap({ ...owner, error: null });
      } catch (e) {
        if (!current() || e instanceof AuthEpochStaleError) return;
        setBootstrap({ ...owner, error: taskboardErrorMessage(e, "加载我的任务失败") });
      }
    });
    return () => {
      alive = false;
      initialProjects.current = null;
    };
  }, [auth, authEpoch, bootstrapReloadTick]);

  return {
    bootstrapProjects,
    setBootstrapProjects,
    setBootstrapReloadTick,
    settled,
    bootstrapError,
    enabled,
    takeInitialProjects,
    activeBoardProjectId,
    setActiveBoardProjectId,
  };
}

function useWorkspaceBackgroundCounts(auth: AuthSession) {
  const [scheduledActiveCount, setScheduledActiveCount] = useState<number>(0);
  const [eventsActiveCount, setEventsActiveCount] = useState<number>(0);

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
        const activeEventPlugins = (pluginMgmt?.accounts ?? []).filter(isActiveEventSource).length;
        setEventsActiveCount(activeWebhooks + activeEventPlugins);
      }
    });
    return () => {
      alive = false;
    };
  }, [auth]);

  return {
    scheduledActiveCount,
    setScheduledActiveCount,
    eventsActiveCount,
    setEventsActiveCount,
  };
}

export function useTaskboardWorkspace(props: TaskboardViewProps) {
  const { auth, view, ticketId, ticketType: ticketTypeFromUrl = null, onOpenTicket, onTicketTypeChange, onOpenProjectSettings } = props;
  void onOpenProjectSettings;
  void onTicketTypeChange;

  const {
    bootstrapProjects,
    setBootstrapProjects,
    setBootstrapReloadTick,
    settled,
    bootstrapError,
    enabled,
    takeInitialProjects,
    activeBoardProjectId,
    setActiveBoardProjectId,
  } = useBootstrapProjects(auth);

  // 顶层 3 分区的轻计数（后台静默拉取，不影响主看板渲染或测试）
  const {
    scheduledActiveCount,
    setScheduledActiveCount,
    eventsActiveCount,
    setEventsActiveCount,
  } = useWorkspaceBackgroundCounts(auth);
  const [scheduledCreateNonce, setScheduledCreateNonce] = useState(0);
  const [eventsCreateNonce, setEventsCreateNonce] = useState(0);

  const board = useTaskboard(
    auth,
    enabled,
    ticketTypeFromUrl,
    activeBoardProjectId,
    takeInitialProjects,
  );
  // 首个项目到达与看板接收列表之间仍显示骨架，避免闪出「还没有工作项目」。
  const bootstrapReady = settled && (bootstrapError !== null || board.projects !== null || board.error !== null);
  const allProjects = enabled ? board.projects ?? bootstrapProjects ?? [] : [];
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
  const [draftType, setDraftType] = useState<TicketType>("feature");
  const [draftQueueImmediately, setDraftQueueImmediately] = useState(false);
  const [drawerRunsByTicketId, setDrawerRunsByTicketId] = useState<Record<string, TicketRun>>({});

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

  const handleExecutionObserved = useCallback((id: string, run: TicketRun | null) => {
    if (!run) return;
    setDrawerRunsByTicketId((cur) => {
      const prev = cur[id];
      if (prev && prev.id === run.id && prev.status === run.status && prev.finishedAt === run.finishedAt) {
        return cur;
      }
      if (prev && prev.createdAt > run.createdAt) return cur;
      return { ...cur, [id]: run };
    });
  }, []);

  const latestRunByTicketId = useMemo(() => {
    const merged: Record<string, TicketRun> = { ...drawerRunsByTicketId };
    for (const [id, run] of Object.entries(board.latestRuns)) {
      const existing = merged[id];
      if (!existing || run.createdAt >= existing.createdAt) {
        merged[id] = run;
      }
    }
    return merged;
  }, [board.latestRuns, drawerRunsByTicketId]);

  const latestRunStatusByTicketId = useMemo(() => {
    const map: Record<string, RunStatus> = {};
    for (const [id, run] of Object.entries(latestRunByTicketId)) {
      map[id] = run.status;
    }
    return map;
  }, [latestRunByTicketId]);

  const currentProject = enabled ? board.projects?.find((p) => p.id === board.projectId) ?? null : null;
  const boardStages = useMemo(
    () => (board.board?.columns ?? []).map((c) => c.stage).filter(Boolean),
    [board.board],
  );

  return {
    setBootstrapProjects, bootstrapReady, bootstrapError, setBootstrapReloadTick, activeBoardProjectId,
    setActiveBoardProjectId, scheduledActiveCount, setScheduledActiveCount, eventsActiveCount,
    setEventsActiveCount, scheduledCreateNonce, setScheduledCreateNonce, eventsCreateNonce,
    setEventsCreateNonce, board, activeProjects, toast, confirm, confirmEl, promptText, promptEl,
    desktop, creating, setCreating, draftTitle, setDraftTitle, draftBody, setDraftBody, draftPriority,
    setDraftPriority, draftType, setDraftType, draftQueueImmediately, setDraftQueueImmediately,
    boardSearch, setBoardSearch, reviseOpen, setReviseOpen, lastTaskView, projectMode, setProjectMode,
    stageSettingsOpen, setStageSettingsOpen, boardSettingsOpen, setBoardSettingsOpen,
    templateLibraryOpen, setTemplateLibraryOpen, batchBusy, setBatchBusy, pendingAction,
    setPendingAction, setDetailTicket, filteredBoardTickets, activeBoardCount, webhookTickets,
    selected, actionTicket, openTicket, currentProject, boardStages, latestRunByTicketId,
    latestRunStatusByTicketId, handleExecutionObserved,
  };
}
