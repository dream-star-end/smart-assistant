import { isActiveEventSource } from "./eventPluginAccounts";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { BoardViewParam } from "../../hooks/useAppRoute";
import { useMdViewport } from "../../hooks/useMdViewport";
import { AuthEpochStaleError, api } from "../../lib/api";
import type { ProductFeatureId } from "../../lib/productCapabilities";
import {
  type Project,
  type Ticket,
  type TicketPriority,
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

export function useTaskboardWorkspace(props: TaskboardViewProps) {
  const { auth, view, ticketId, ticketType: ticketTypeFromUrl = null, onOpenTicket, onTicketTypeChange, onOpenProjectSettings } = props;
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
        const activeEventPlugins = (pluginMgmt?.accounts ?? []).filter(isActiveEventSource).length;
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

  return {
    setBootstrapProjects, bootstrapReady, bootstrapError, setBootstrapReloadTick, activeBoardProjectId,
    setActiveBoardProjectId, scheduledActiveCount, setScheduledActiveCount, eventsActiveCount,
    setEventsActiveCount, scheduledCreateNonce, setScheduledCreateNonce, eventsCreateNonce,
    setEventsCreateNonce, board, activeProjects, toast, confirm, confirmEl, promptText, promptEl,
    desktop, creating, setCreating, draftTitle, setDraftTitle, draftBody, setDraftBody, draftPriority,
    setDraftPriority, draftQueueImmediately, setDraftQueueImmediately, boardSearch, setBoardSearch,
    reviseOpen, setReviseOpen, lastTaskView, projectMode, setProjectMode, stageSettingsOpen,
    setStageSettingsOpen, boardSettingsOpen, setBoardSettingsOpen, templateLibraryOpen,
    setTemplateLibraryOpen, batchBusy, setBatchBusy, pendingAction, setPendingAction, setDetailTicket,
    filteredBoardTickets, activeBoardCount, webhookTickets, selected, actionTicket, openTicket,
    currentProject, boardStages,
  };
}
