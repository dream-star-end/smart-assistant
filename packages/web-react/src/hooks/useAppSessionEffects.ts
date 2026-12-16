import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { isCodexEngineModel, type CursorContextTier } from "@openclaude/protocol/engineModels";
import { normalizeServiceTierForModel, type ServiceTier } from "@openclaude/protocol/serviceTiers";
import type { MessageReplyQuote } from "@openclaude/protocol/messageReplyTypes";
import type { ModelSwitchCostRequest } from "@openclaude/protocol/modelSwitchCost";
import type { OrgSection } from "../components/org/orgShared";
import {
  DEFAULT_AGENT,
  PENDING_AGENT_EVENT,
  PENDING_AGENT_STORAGE_KEY,
  type Agent,
} from "../lib/agents";
import { api } from "../lib/api";
import type { ChatMessage, ChatSession } from "../lib/chat/model";
import { deriveConnBanner } from "../lib/chat/pure";
import { isTopLevelCollabAgent, type CollabMode, type CollabUiState } from "../lib/collaborationConfig";
import type { GoalSaveResult, GoalSetInput } from "../lib/goalPresentation";
import { createGoalStarter } from "../lib/goalStart";
import { isDialogLayerOpen, resolveGlobalHotkey } from "../lib/hotkeys";
import {
  effectiveEffortModelId,
  sessionEffortsFor,
  type PreferenceEffort,
  type SessionEffort,
  type UltraContext,
  type PrefsView,
} from "../lib/modelPreferences";
import { pushPaletteRecent } from "../lib/paletteRecents";
import type { ResolvedIdentity } from "../lib/resolvedIdentity";
import {
  deriveSessionNeedsYou,
  deriveSessionNeedsYouFromPreview,
  getTicketApprovalPendingVersion,
  subscribeTicketApprovalPending,
} from "../lib/sessionStatus";
import { isTaskboardEnabled } from "../lib/taskboardFeature";
import type { AuthSession, ChatProject, LockedPublicModel, Message, PublicModel, Session } from "../lib/types";
import {
  activePanelOf,
  type BoardViewParam,
  type PluginsSkillsRouteTab,
  type ProjectRoute,
  type WorkspaceView,
  useAppRoute,
} from "./useAppRoute";
import type { QuickAskState, useCentersOverlayState } from "./useCentersOverlayState";
import type { UseChatSocket } from "./useChatSocket";
import { useDelayedConnBanner } from "./useDelayedConnBanner";
import { catalogOwnerIsCurrent } from "./useIdentityModelCatalog";
import type { useAppWorkspaceState } from "./useAppWorkspaceState";

const EMPTY_CATALOG_MODELS: PublicModel[] = [];
const EMPTY_LOCKED_CATALOG_MODELS: LockedPublicModel[] = [];

export function useModelCatalogState(input: {
  demo: boolean;
  activeIdRef: React.RefObject<string | null>;
  setMessages: React.Dispatch<React.SetStateAction<Message[]>>;
}) {
  const { demo, activeIdRef, setMessages } = input;
  const demoModRef = useRef<typeof import("../lib/demo") | null>(null);
  const [catalogModels, setModels] = useState<PublicModel[]>([]);
  const [catalogLockedModels, setLockedModels] = useState<LockedPublicModel[]>([]);
  const [modelId, setModelId] = useState<string | undefined>(undefined);
  const [modelPrefs, setModelPrefs] = useState<PrefsView>({});
  const [preferenceEffort, setPreferenceEffort] = useState<PreferenceEffort | undefined>();
  const [modelsLoading, setModelsLoading] = useState(false);
  const [catalogOwner, setCatalogOwner] = useState<ResolvedIdentity | null>(null);
  const [modelSwitchPreparing, setModelSwitchPreparing] = useState(false);

  const clearModelCatalog = useCallback(() => {
    setCatalogOwner(null);
    setModels([]);
    setLockedModels([]);
    setModelId(undefined);
    setModelPrefs({});
    setPreferenceEffort(undefined);
    setModelsLoading(false);
  }, []);

  useEffect(() => {
    if (!demo) return;
    let cancelled = false;
    void import("../lib/demo").then((m) => {
      if (cancelled) return;
      demoModRef.current = m;
      setModels((p) => (p.length ? p : m.DEMO_MODELS));
      setModelId((p) => p ?? m.DEMO_MODELS[0]?.id);
      const targetId = activeIdRef.current ?? m.DEMO_SESSIONS[0]?.id;
      setMessages((p) =>
        p.length ? p : targetId ? (m.DEMO_MESSAGES_BY_SESSION[targetId] ?? []) : [],
      );
    });
    return () => {
      cancelled = true;
    };
  }, [demo, activeIdRef, setMessages]);

  return {
    demoModRef,
    catalogModels, setModels,
    catalogLockedModels, setLockedModels,
    modelId, setModelId,
    modelPrefs, setModelPrefs,
    preferenceEffort, setPreferenceEffort,
    modelsLoading, setModelsLoading,
    catalogOwner, setCatalogOwner,
    modelSwitchPreparing, setModelSwitchPreparing,
    clearModelCatalog,
  };
}

export function resolveVisibleCatalog(input: {
  demo: boolean;
  catalogOwner: ResolvedIdentity | null;
  resolvedIdentity: ResolvedIdentity | null;
  auth: AuthSession | null;
  userId: string | undefined;
  catalogModels: PublicModel[];
  catalogLockedModels: LockedPublicModel[];
}) {
  const visible =
    input.demo ||
    catalogOwnerIsCurrent(input.catalogOwner, input.resolvedIdentity, input.auth, input.userId);
  return {
    models: visible ? input.catalogModels : EMPTY_CATALOG_MODELS,
    lockedModels: visible ? input.catalogLockedModels : EMPTY_LOCKED_CATALOG_MODELS,
  };
}

interface PendingDraftAgentIntent {
  agentId: string;
  userId: string | null;
  nonce: string;
}

function readPendingDraftAgentIntent(): PendingDraftAgentIntent | null {
  try {
    const raw = sessionStorage.getItem(PENDING_AGENT_STORAGE_KEY);
    if (raw === null) return null;
    const trimmed = raw.trim();
    if (!trimmed) {
      sessionStorage.removeItem(PENDING_AGENT_STORAGE_KEY);
      return null;
    }
    const parsed = JSON.parse(trimmed) as {
      agentId?: unknown;
      userId?: unknown;
      nonce?: unknown;
    };
    const agentId = typeof parsed?.agentId === "string" ? parsed.agentId.trim() : "";
    const nonce = typeof parsed?.nonce === "string" && parsed.nonce.trim() ? parsed.nonce.trim() : "";
    const userId =
      typeof parsed?.userId === "string" && parsed.userId.trim()
        ? parsed.userId.trim()
        : typeof parsed?.userId === "number"
          ? String(parsed.userId)
          : null;
    if (!agentId || !nonce) {
      sessionStorage.removeItem(PENDING_AGENT_STORAGE_KEY);
      return null;
    }
    return { agentId, userId, nonce };
  } catch {
    try {
      sessionStorage.removeItem(PENDING_AGENT_STORAGE_KEY);
    } catch {
      // ignore storage errors
    }
    return null;
  }
}

function clearPendingDraftAgentIntent(): void {
  try {
    sessionStorage.removeItem(PENDING_AGENT_STORAGE_KEY);
  } catch {
    // ignore storage errors
  }
}

export function useActiveSessionAgentSync(input: {
  demo: boolean;
  userId?: string | number | null;
  activeId: string | undefined;
  activeSessAgentId: string | undefined;
  agent: Agent;
  myAgents: Agent[];
  chat: UseChatSocket;
  setAgent: React.Dispatch<React.SetStateAction<Agent>>;
}) {
  const { demo, userId, activeSessAgentId, activeId, agent, myAgents, chat, setAgent } = input;
  const [pendingSignal, setPendingSignal] = useState(0);
  const observedDraftNonceRef = useRef<string | null>(null);
  const nonDraftGraceRef = useRef<{ nonce: string; ticks: number } | null>(null);

  useEffect(() => {
    const onPending = () => setPendingSignal((n) => n + 1);
    window.addEventListener(PENDING_AGENT_EVENT, onPending);
    return () => window.removeEventListener(PENDING_AGENT_EVENT, onPending);
  }, []);

  // biome-ignore lint/correctness/useExhaustiveDependencies: pendingSignal wakes effect when deep-link writes oc_v5_pending_agent after myAgents already loaded
  useEffect(() => {
    const pending = readPendingDraftAgentIntent();
    if (pending) {
      const currentUid = userId != null ? String(userId) : null;
      // 1) 账号归属围栏：与发起时不属同一用户立即丢弃。
      if (pending.userId !== null && currentUid !== null && pending.userId !== currentUid) {
        clearPendingDraftAgentIntent();
        observedDraftNonceRef.current = null;
        nonDraftGraceRef.current = null;
      } else if (!demo) {
        // 2) 草稿绑定围栏：真实工作区下 handleNew() 始终进入空白草稿（activeId === undefined）。
        //    若管理员已进入草稿后又切往其它活动会话，或超过同批次状态刷新仍不在草稿态，立即作废，
        //    绝不调用 chat.switchAgent 篡改无关会话或打断其在途回合。
        if (activeId === undefined) {
          observedDraftNonceRef.current = pending.nonce;
          nonDraftGraceRef.current = null;
          if (myAgents.length > 1) {
            clearPendingDraftAgentIntent();
            observedDraftNonceRef.current = null;
            const matched = myAgents.find((a) => a.id === pending.agentId && a.ready !== false);
            if (matched) {
              setAgent(matched);
              return;
            }
          }
        } else if (observedDraftNonceRef.current === pending.nonce) {
          clearPendingDraftAgentIntent();
          observedDraftNonceRef.current = null;
          nonDraftGraceRef.current = null;
        } else {
          const prev = nonDraftGraceRef.current;
          const ticks = prev?.nonce === pending.nonce ? prev.ticks + 1 : 1;
          if (ticks >= 2) {
            clearPendingDraftAgentIntent();
            nonDraftGraceRef.current = null;
          } else {
            nonDraftGraceRef.current = { nonce: pending.nonce, ticks };
          }
        }
      }
    }

    if (!activeSessAgentId) return;
    if (activeSessAgentId !== DEFAULT_AGENT.id && myAgents.length <= 1) return;
    const resolved =
      activeSessAgentId === DEFAULT_AGENT.id
        ? DEFAULT_AGENT
        : (myAgents.find((a) => a.id === activeSessAgentId && a.ready !== false) ?? DEFAULT_AGENT);
    if (resolved.id === DEFAULT_AGENT.id && activeSessAgentId !== DEFAULT_AGENT.id && activeId) {
      chat.switchAgent(activeId, DEFAULT_AGENT.id);
    }
    if (
      resolved.id !== agent.id ||
      resolved.name !== agent.name ||
      resolved.avatarEmoji !== agent.avatarEmoji
    ) {
      setAgent(resolved);
    }
  }, [demo, userId, activeSessAgentId, activeId, agent.id, agent.name, agent.avatarEmoji, myAgents, chat, setAgent, pendingSignal]);
}

export function useGlobalAppHotkeys(input: {
  inWorkspace: boolean;
  demo: boolean;
  gateAccess: boolean;
  wsMessageCount: number;
  paneToggleRef: React.RefObject<(() => void) | null>;
  handleNew: () => void;
  setBoardOpen: (open: boolean) => void;
  setPaletteOpen: React.Dispatch<React.SetStateAction<boolean>>;
  setFindOpen: React.Dispatch<React.SetStateAction<boolean>>;
  setQuickAsk: React.Dispatch<React.SetStateAction<QuickAskState>>;
  hotkeyOverrides?: Record<string, string>;
  onToggleSidebar?: () => void;
  onCopyLink?: () => void;
  onOpenSettings?: () => void;
}) {
  const {
    inWorkspace,
    demo,
    gateAccess,
    wsMessageCount,
    paneToggleRef,
    handleNew,
    setBoardOpen,
    setPaletteOpen,
    setFindOpen,
    setQuickAsk,
    hotkeyOverrides,
    onToggleSidebar,
    onCopyLink,
    onOpenSettings,
  } = input;

  const [liveHotkeys, setLiveHotkeys] = useState<Record<string, string> | undefined>(hotkeyOverrides);
  useEffect(() => {
    setLiveHotkeys(hotkeyOverrides);
  }, [hotkeyOverrides]);
  useEffect(() => {
    const onHotkeysChanged = (ev: Event) => {
      const detail = (ev as CustomEvent<Record<string, string> | undefined>).detail;
      if (detail && typeof detail === "object") {
        setLiveHotkeys(detail);
      }
    };
    window.addEventListener("oc:hotkeys-changed", onHotkeysChanged);
    return () => window.removeEventListener("oc:hotkeys-changed", onHotkeysChanged);
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const action = resolveGlobalHotkey(e, liveHotkeys);
      if (action === "search") {
        if (!inWorkspace) return;
        e.preventDefault();
        const otherLayer = isDialogLayerOpen();
        setPaletteOpen((o) => (o ? false : !otherLayer));
        return;
      }
      if (!action || !inWorkspace || isDialogLayerOpen()) return;
      if (action === "new") {
        e.preventDefault();
        setBoardOpen(false);
        handleNew();
      }
      if (action === "find") {
        if (demo || wsMessageCount <= 0) return;
        e.preventDefault();
        setFindOpen(true);
      }
      if (action === "pane") {
        if (!paneToggleRef.current) return;
        e.preventDefault();
        paneToggleRef.current();
      }
      if (action === "quickAsk") {
        if (!demo && !gateAccess) return;
        e.preventDefault();
        setQuickAsk((s) => ({ ...s, open: !s.open, mounted: true }));
      }
      if (action === "toggleSidebar") {
        e.preventDefault();
        onToggleSidebar?.();
      }
      if (action === "copyLink") {
        e.preventDefault();
        onCopyLink?.();
      }
      if (action === "openSettings") {
        e.preventDefault();
        onOpenSettings?.();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [
    handleNew,
    inWorkspace,
    demo,
    gateAccess,
    wsMessageCount,
    setBoardOpen,
    paneToggleRef,
    setPaletteOpen,
    setFindOpen,
    setQuickAsk,
    liveHotkeys,
    onToggleSidebar,
    onCopyLink,
    onOpenSettings,
  ]);
}

function useSyncSessionGoalFetch(input: {
  demo: boolean;
  activeId: string | undefined;
  goalUserId: string | undefined;
  authRef: React.RefObject<AuthSession>;
  sockRef: React.RefObject<UseChatSocket | null>;
}) {
  const { demo, activeId, goalUserId, authRef, sockRef } = input;
  useEffect(() => {
    if (demo) return;
    sockRef.current?.setActiveSession(activeId);
  }, [demo, activeId, sockRef]);

  useEffect(() => {
    if (demo || !activeId || !goalUserId) return;
    let cancelled = false;
    void api
      .getSessionGoal(authRef.current, activeId)
      .then((goal) => {
        if (!cancelled) sockRef.current?.setGoalState(activeId, goal);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [demo, activeId, goalUserId, authRef, sockRef]);
}

export function useSessionGoalController(input: {
  demo: boolean;
  activeId: string | undefined;
  activeSessTitle: string | undefined;
  agentId: string;
  goalUserId: string | undefined;
  authRef: React.RefObject<AuthSession>;
  draftProjectRef: React.RefObject<string | null>;
  sockRef: React.RefObject<UseChatSocket | null>;
  sessions: Session[];
  ensureActiveSession: () => string | undefined;
  send: (
    text: string,
    media?: undefined,
    imageEdit?: undefined,
    displayText?: undefined,
    replyTo?: undefined,
    target?: { sessionId: string; projectId?: string | null },
  ) => Promise<unknown>;
}) {
  const {
    demo,
    activeId,
    activeSessTitle,
    agentId,
    goalUserId,
    authRef,
    draftProjectRef,
    sockRef,
    sessions,
    ensureActiveSession,
    send,
  } = input;

  useSyncSessionGoalFetch({ demo, activeId, goalUserId, authRef, sockRef });

  const goalStarterRef = useRef(createGoalStarter());
  const setSessionGoal = useCallback(
    async (
      goalInput: GoalSetInput,
      options?: { autoStart?: boolean },
    ): Promise<GoalSaveResult> => {
      const auth = authRef.current;
      if (!auth) throw new Error("请先登录后再设置目标");
      const projectId = draftProjectRef.current;
      const sessionId = activeId ?? ensureActiveSession();
      if (!sessionId) throw new Error("会话尚未就绪，请稍后重试");
      const sessionTitle =
        activeSessTitle ?? sessions.find((s) => s.id === sessionId)?.title ?? "新对话";
      const savedGoal = await goalStarterRef.current(sessionId, {
        isBusy: () => !!sockRef.current?.isSending(sessionId),
        save: async () => {
          const ensured = await sockRef.current?.ensureServerSession(sessionId, agentId, sessionTitle);
          if (!ensured) throw new Error("会话尚未创建成功，请检查网络后重试");
          return api.setSessionGoal(auth, sessionId, goalInput);
        },
        apply: (goal) => sockRef.current?.setGoalState(sessionId, goal),
        autoStart: options?.autoStart ?? false,
        start: (goal) => {
          if (authRef.current !== auth || !sockRef.current?.getSession(sessionId)) {
            throw new Error("登录状态已变化或原会话已关闭");
          }
          return send(goal.objective, undefined, undefined, undefined, undefined, { sessionId, projectId });
        },
      });
      return { goal: savedGoal, sessionId, projectId };
    },
    [activeId, activeSessTitle, agentId, authRef, draftProjectRef, ensureActiveSession, sessions, send, sockRef],
  );

  const transitionSessionGoal = useCallback(
    async (action: "pause" | "resume" | "complete" | "clear") => {
      const auth = authRef.current;
      if (!auth || !activeId) return;
      const revision = sockRef.current?.getSession(activeId)?.goalState?.stateRevision;
      if (typeof revision !== "number" || !Number.isSafeInteger(revision)) {
        throw new Error("目标状态尚未加载，请稍后重试");
      }
      const goal = await api.transitionSessionGoal(auth, activeId, action, revision);
      sockRef.current?.setGoalState(activeId, goal);
    },
    [activeId, authRef, sockRef],
  );

  return { setSessionGoal, transitionSessionGoal };
}

export function usePaletteRecentsAndSearch(input: {
  demo: boolean;
  auth: AuthSession | null;
  authRef: React.RefObject<AuthSession>;
  userId: string | undefined;
  homeProjectId: string | null;
  chatViewActiveId: string | undefined;
  searchSessionMessages: (
    q: string,
    signal: AbortSignal,
    projectId?: string,
    includeArchived?: boolean,
  ) => Promise<import("../lib/types").SessionSearchHit[]>;
}) {
  const { demo, auth, authRef, userId, homeProjectId, chatViewActiveId, searchSessionMessages } = input;
  const paletteUserId = userId ?? (demo ? "demo" : null);
  useEffect(() => {
    if (homeProjectId) pushPaletteRecent(paletteUserId, { kind: "project", id: homeProjectId });
  }, [paletteUserId, homeProjectId]);
  useEffect(() => {
    if (chatViewActiveId) pushPaletteRecent(paletteUserId, { kind: "session", id: chatViewActiveId });
  }, [paletteUserId, chatViewActiveId]);

  const searchRef = useRef(searchSessionMessages);
  searchRef.current = searchSessionMessages;
  const paletteSearchMessages = useMemo(
    () =>
      demo || !auth
        ? undefined
        : (q: string, signal: AbortSignal) => searchRef.current(q, signal, undefined, true),
    [demo, auth],
  );
  const paletteSearchAssets = useMemo(
    () =>
      demo || !auth
        ? undefined
        : (q: string, signal: AbortSignal, limit: number) =>
            api.searchProjectAssets(authRef.current, q, { signal, limit }),
    [demo, auth, authRef],
  );

  return { paletteUserId, paletteSearchMessages, paletteSearchAssets };
}

export function useAppDerivedChatState(input: {
  demo: boolean;
  activeId: string | undefined;
  activeSess: ChatSession | undefined;
  chat: UseChatSocket;
  gated: boolean;
  wsMessages: ChatMessage[];
  findOpen: boolean;
  setFindOpen: React.Dispatch<React.SetStateAction<boolean>>;
  messageReplyTarget: { sessionId: string; quote: MessageReplyQuote } | null;
  messages: Message[];
  busy: boolean;
  wsSending: boolean;
}) {
  const {
    demo,
    activeId,
    chat,
    gated,
    wsMessages,
    findOpen,
    setFindOpen,
    messageReplyTarget,
    messages,
    busy,
    wsSending,
  } = input;

  const transientNotice = !demo && activeId ? chat.getTransientNotice(activeId) : null;
  const environmentPrepVisible = !demo && !gated && chat.provisioning;
  const rawConnBanner =
    demo || (environmentPrepVisible && chat.browserOnline)
      ? null
      : deriveConnBanner({
          cls: chat.status.cls,
          label: chat.status.label,
          browserOnline: chat.browserOnline,
          provisioning: chat.provisioning,
          activeSessionId: activeId,
          restoreBannerSessionIds: chat.restoreBannerSessionIds,
          transportPendingSessionIds: chat.transportPendingSessionIds,
        });
  const connBanner = useDelayedConnBanner(rawConnBanner);
  const canRetryConnect =
    connBanner?.tone === "warning" &&
    chat.browserOnline &&
    (typeof navigator === "undefined" || navigator.onLine !== false);

  const composerReplyTo =
    messageReplyTarget && messageReplyTarget.sessionId === activeId
      ? messageReplyTarget.quote
      : null;

  const msgCount = wsMessages.length;
  const metaVersion = chat.metaVersion;
  const timelineMessages = useMemo(() => {
    void msgCount;
    void metaVersion;
    return wsMessages.filter((m) => m.role !== "user" || m.status !== "queued");
  }, [wsMessages, msgCount, metaVersion]);

  const queuedOutgoing = useMemo(() => {
    void msgCount;
    void metaVersion;
    return wsMessages.filter((m) => m.role === "user" && m.status === "queued");
  }, [wsMessages, msgCount, metaVersion]);

  const hasToolTimelineMessage = useMemo(
    () => timelineMessages.some((m) => m.role === "tool"),
    [timelineMessages],
  );
  const messageListFind = useMemo(
    () => (findOpen ? { onClose: () => setFindOpen(false) } : undefined),
    [findOpen, setFindOpen],
  );
  const showEmpty = demo
    ? messages.length === 0 && !busy
    : wsMessages.length === 0 && !wsSending;

  return {
    transientNotice,
    connBanner,
    canRetryConnect,
    composerReplyTo,
    timelineMessages,
    queuedOutgoing,
    hasToolTimelineMessage,
    messageListFind,
    showEmpty,
  };
}

export function buildModelSwitchOptions(input: {
  agentId: string;
  teamMode: boolean;
  collabUi: CollabUiState;
  contextTier: CursorContextTier;
  serviceTier: ServiceTier | null;
}): Partial<Pick<ModelSwitchCostRequest, "teamMode" | "collabMode" | "advisorModel" | "contextTier" | "serviceTier">> {
  const collabEligible = isTopLevelCollabAgent(input.agentId);
  return {
    teamMode: collabEligible && input.teamMode,
    ...(collabEligible
      ? {
          collabMode: input.collabUi.mode,
          ...(input.collabUi.mode === "advisor" && input.collabUi.advisorModel
            ? { advisorModel: input.collabUi.advisorModel }
            : {}),
        }
      : {}),
    contextTier: input.contextTier,
    ...(input.serviceTier ? { serviceTier: input.serviceTier } : {}),
  };
}

export function isDraftPreparationEnabled(input: {
  demo: boolean;
  laneReady: boolean;
  view: "home" | "app";
  serverListSettled: boolean;
  activeId: string | undefined;
  draftProjectId: string | null;
  projectHome: ProjectRoute | null;
  boardOpen: boolean;
  sitesOpen: boolean;
  libraryOpen?: boolean;
  expertsOpen?: boolean;
  pluginsSkillsOpen?: boolean;
  automationsOpen?: boolean;
  memoryOpen?: boolean;
  orgOpen?: boolean;
  collabMode: CollabMode;
  modelId: string | undefined;
  serviceTier: ServiceTier | null;
  models: PublicModel[];
}): boolean {
  if (input.demo || !input.laneReady || input.view !== "app" || !input.serverListSettled) return false;
  if (
    input.activeId ||
    input.draftProjectId ||
    input.projectHome ||
    input.boardOpen ||
    input.sitesOpen ||
    input.libraryOpen ||
    input.expertsOpen ||
    input.pluginsSkillsOpen ||
    input.automationsOpen ||
    input.memoryOpen ||
    input.orgOpen
  )
    return false;
  if (input.collabMode !== "solo" || !input.modelId) return false;
  if (normalizeServiceTierForModel(input.modelId, input.serviceTier) !== null) return false;
  return isCodexEngineModel(input.modelId) && input.models.some((m) => m.id === input.modelId);
}

export function resolveEffortState(input: {
  models: PublicModel[];
  modelId: string | undefined;
  teamLeaderActive: boolean;
  teamLeaderModelId: string | undefined;
  sessionEffort: SessionEffort | null | undefined;
  ultra?: UltraContext;
  preferenceEffort: PreferenceEffort | undefined;
}) {
  const effortModel = input.models.find(
    (m) => m.id === effectiveEffortModelId(input.modelId, input.teamLeaderActive, input.teamLeaderModelId),
  );
  const effortSupported = sessionEffortsFor(effortModel, input.ultra);
  const candidate = input.sessionEffort !== undefined ? input.sessionEffort : input.preferenceEffort;
  const effortActive = candidate != null && effortSupported.includes(candidate) ? candidate : null;
  return { effortSupported, effortActive };
}

export function useSessionNeedsYou(input: { demo: boolean; chat: UseChatSocket; sessions: Session[] }) {
  const { demo, chat, sessions } = input;
  const ticketApprovalVersion = useSyncExternalStore(
    subscribeTicketApprovalPending,
    getTicketApprovalPendingVersion,
    getTicketApprovalPendingVersion,
  );
  return useCallback(
    (id: string) => {
      void (chat.metaVersion ?? chat.version);
      void ticketApprovalVersion;
      if (demo) return null;
      const liveSess = chat.getSession(id);
      const fromLive = deriveSessionNeedsYou(liveSess);
      if (fromLive) return fromLive;
      if (!liveSess || liveSess.messages.length === 0) {
        return deriveSessionNeedsYouFromPreview(sessions.find((s) => s.id === id));
      }
      return null;
    },
    [demo, chat, sessions, ticketApprovalVersion],
  );
}

export function useAppRouteSync(input: {
  routingEnabled: boolean;
  inWorkspace: boolean;
  activeId: string | undefined;
  sessions: Session[];
  serverListSettled: boolean;
  pendingRouteSession: string | null;
  setPendingRouteSession: React.Dispatch<React.SetStateAction<string | null>>;
  selectSession: (id: string) => void;
  onPopToRoot: () => void;
  overlays: ReturnType<typeof useCentersOverlayState>;
  boardOpen: boolean;
  setBoardOpenState: React.Dispatch<React.SetStateAction<boolean>>;
  sitesOpen: boolean;
  setSitesOpenState: React.Dispatch<React.SetStateAction<boolean>>;
  activeSiteSlug: string | null;
  setActiveSiteSlug: React.Dispatch<React.SetStateAction<string | null>>;
  openSites: (slug?: string | null) => void;
  libraryOpen?: boolean;
  setLibraryOpenState?: React.Dispatch<React.SetStateAction<boolean>>;
  expertsOpen?: boolean;
  setExpertsOpenState?: React.Dispatch<React.SetStateAction<boolean>>;
  pluginsSkillsOpen?: boolean;
  setPluginsSkillsOpenState?: React.Dispatch<React.SetStateAction<boolean>>;
  pluginsSkillsTab?: PluginsSkillsRouteTab;
  openPluginsSkills?: (tab?: PluginsSkillsRouteTab) => void;
  automationsOpen?: boolean;
  setAutomationsOpenState?: React.Dispatch<React.SetStateAction<boolean>>;
  memoryOpen?: boolean;
  setMemoryOpenState?: React.Dispatch<React.SetStateAction<boolean>>;
  orgOpen?: boolean;
  setOrgOpenState?: React.Dispatch<React.SetStateAction<boolean>>;
  orgSection?: OrgSection;
  openOrg?: (section?: OrgSection) => void;
  projectHome: ProjectRoute | null;
  setProjectHome: React.Dispatch<React.SetStateAction<ProjectRoute | null>>;
  pendingRouteProject: ProjectRoute | null;
  setPendingRouteProject: React.Dispatch<React.SetStateAction<ProjectRoute | null>>;
  boardView: BoardViewParam;
  setBoardView: React.Dispatch<React.SetStateAction<BoardViewParam>>;
  boardTicketId: string | null;
  setBoardTicketId: React.Dispatch<React.SetStateAction<string | null>>;
  boardTicketType: ReturnType<typeof useAppWorkspaceState>["boardTicketType"];
  setBoardTicketType: ReturnType<typeof useAppWorkspaceState>["setBoardTicketType"];
  projects: ChatProject[];
  projectsLoaded: boolean;
}) {
  const { overlays, projects } = input;
  const activePanel = activePanelOf({
    help: overlays.tutorialOpen,
    settings: overlays.settingsOpen,
    market: false,
    manage: false,
    org: overlays.orgOpen,
  });
  const routeProjectIds = useMemo(() => projects.map((p) => p.id), [projects]);
  const taskboardEnabled = isTaskboardEnabled();
  const workspace: WorkspaceView =
    taskboardEnabled && input.boardOpen
      ? "board"
      : input.sitesOpen
        ? "sites"
        : input.libraryOpen
          ? "library"
          : input.expertsOpen
            ? "experts"
            : input.pluginsSkillsOpen
              ? "plugins"
              : input.automationsOpen
                ? "automations"
                : input.memoryOpen
                  ? "memory"
                  : input.orgOpen
                    ? "org"
                    : input.projectHome
                      ? "project"
                      : "chat";

  useAppRoute({
    enabled: input.routingEnabled,
    inWorkspace: input.inWorkspace,
    activeId: input.activeId,
    sessions: input.sessions,
    serverListSettled: input.serverListSettled,
    pendingSessionId: input.pendingRouteSession,
    clearPendingSession: () => input.setPendingRouteSession(null),
    selectSession: input.selectSession,
    onPopToRoot: input.onPopToRoot,
    activePanel,
    activeSettingsSection: overlays.settingsOpen ? overlays.settingsSection : null,
    activeTopic: overlays.tutorialOpen ? overlays.tutorialTopic : null,
    activeCase: overlays.tutorialOpen ? overlays.tutorialCase : null,
    activeCommunity: overlays.tutorialOpen ? overlays.tutorialCommunity : null,
    activeTutorialTab: overlays.tutorialOpen ? overlays.tutorialTab : null,
    activeTutorialWork: overlays.tutorialOpen ? overlays.tutorialWork : null,
    activeTutorialStep: overlays.tutorialOpen ? overlays.tutorialStep : null,
    onPopPanel: overlays.applyPopPanel,
    workspace,
    boardView: input.boardView,
    boardTicket: input.boardTicketId,
    boardTicketType: input.boardTicketType,
    projectRoute: input.projectHome,
    pendingProject: input.pendingRouteProject,
    clearPendingProject: () => input.setPendingRouteProject(null),
    projectIds: routeProjectIds,
    projectListSettled: input.projectsLoaded,
    onOpenProject: (route) => {
      input.setBoardOpenState(false);
      input.setSitesOpenState(false);
      input.setActiveSiteSlug(null);
      input.setLibraryOpenState?.(false);
      input.setExpertsOpenState?.(false);
      input.setPluginsSkillsOpenState?.(false);
      input.setAutomationsOpenState?.(false);
      input.setMemoryOpenState?.(false);
      input.setOrgOpenState?.(false);
      input.setProjectHome(route);
    },
    siteSlug: input.activeSiteSlug,
    onOpenSites: (slug) => input.openSites(slug),
    pluginsTab: input.pluginsSkillsTab,
    onOpenPluginsSkills: (tab) => input.openPluginsSkills?.(tab),
    orgSection: input.orgSection,
    onOpenOrg: (section) => input.openOrg?.(section),
    onPopWorkspace: (ws) => {
      if (ws === "memory") {
        input.setBoardOpenState(false);
        input.setSitesOpenState(false);
        input.setActiveSiteSlug(null);
        input.setLibraryOpenState?.(false);
        input.setExpertsOpenState?.(false);
        input.setPluginsSkillsOpenState?.(false);
        input.setAutomationsOpenState?.(false);
        input.setMemoryOpenState?.(false);
        input.setOrgOpenState?.(false);
        input.setProjectHome(null);
        overlays.setSubscribeOpenSignal(0);
        overlays.setSettingsMobileLanding("detail");
        overlays.setSettingsSection("memory");
        overlays.setSettingsOpen(true);
        return;
      }
      if (ws === "automations" && isTaskboardEnabled()) {
        input.setBoardOpenState(true);
        input.setBoardView("scheduled");
        input.setSitesOpenState(false);
        input.setActiveSiteSlug(null);
        input.setLibraryOpenState?.(false);
        input.setExpertsOpenState?.(false);
        input.setPluginsSkillsOpenState?.(false);
        input.setAutomationsOpenState?.(false);
        input.setMemoryOpenState?.(false);
        input.setOrgOpenState?.(false);
        input.setProjectHome(null);
        return;
      }
      input.setBoardOpenState(isTaskboardEnabled() && ws === "board");
      if (ws !== "sites") {
        input.setSitesOpenState(false);
        input.setActiveSiteSlug(null);
      }
      input.setLibraryOpenState?.(ws === "library");
      input.setExpertsOpenState?.(ws === "experts");
      input.setPluginsSkillsOpenState?.(ws === "plugins");
      input.setAutomationsOpenState?.(ws === "automations");
      input.setMemoryOpenState?.(false);
      input.setOrgOpenState?.(ws === "org");
      if (ws !== "project") input.setProjectHome(null);
    },
    onPopBoardParams: (nextView, ticket, ticketType) => {
      input.setBoardView(nextView);
      input.setBoardTicketId(ticket);
      input.setBoardTicketType(ticketType);
    },
  });
}
