import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { isAssistantPrimarySessionId, type MessageReplyQuote, type RoundtableHandoffPayload } from "@openclaude/protocol/browser";
import type { MediaRef } from "../lib/chat/frames";
import type { ComposerLibraryFileRef, ComposerRecentSession } from "../components/ComposerPlusMenu";
import type { ImageAnnotationSource } from "../components/ImageAnnotationEditor";
import type { OrgSection } from "../components/org/orgShared";
import type { SettingsSection } from "../components/SettingsCenter";
import type { FeedbackContext } from "../components/chat/cards";
import {
  type PaneRequest,
  type PaneTab,
  type WorkbenchProjection,
  computeDynamicPaneMaxWidth,
  getSessionWorkbenchContentState,
  measureDesktopSidebarWidth,
  publishSessionWorkbenchEmpty,
  publishSessionWorkbenchProjection,
  subscribeSessionWorkbenchContent,
  subscribeWorkbenchProjection,
} from "../lib/chat/inspectorState";
import type { SaveToProjectRequest } from "../components/project/SaveToProjectDialog";
import type { ToolLike } from "../components/tool/format";
import type { BlogViewRequest } from "../components/tutorials/blog/CommunityBlog";
import type { ProductFeatureId } from "../lib/productCapabilities";
import { readAssistantMode, subscribeAssistantMode, writeAssistantMode } from "../lib/assistantMode";
import { readCollapsed, writeCollapsed } from "../lib/sidebarCollapsed";
import type { TutorialCaseId } from "../lib/tutorialCaseCatalog";
import type { AuthSession, ChatProject } from "../lib/types";
import { type OverlayStore, createOverlaySetters, createOverlayStore } from "./overlayStore";
import {
  type PanelParam,
  type ProjectRoute,
  type TutorialTab,
  type TutorialWorkId,
  parsePanelParam,
  parseSessionPath,
  parseTutorialCase,
  parseTutorialCommunity,
  parseTutorialStep,
  parseTutorialTab,
  parseTutorialTopic,
  parseTutorialWork,
} from "./useAppRoute";
import type { BlogOpenTarget } from "./useChatCardActions";
import type { ViewportClass } from "./useMdViewport";
import {
  type ResizableWidth,
  type ResizableWidthOptions,
  getLiveResizableWidth,
  subscribeResizableWidth,
  useResizableWidth,
} from "./useResizableWidth";
import { SIDEBAR_WIDTH_STORAGE_KEY, shouldAutoYieldSidebar } from "./useSidebarWidth";

export type AppUrlRouteInit = {
  panel: PanelParam | null;
  settingsSection?: SettingsSection | null;
  tutorialTopic: ProductFeatureId | null;
  tutorialCase: TutorialCaseId | null;
  tutorialCommunity: string | null;
  tutorialTab: TutorialTab | null;
  tutorialWork: TutorialWorkId | null;
  tutorialStep: number | null;
};

export type QuickAskState = {
  open: boolean;
  mounted: boolean;
  sending: boolean;
  seed: { text: string; nonce: number } | null;
};

export type ComposerEditingInfo = {
  messageId: string;
};

export type ComposerPrefillState = {
  text: string;
  nonce: number;
  mode?: "replace" | "append";
  selectPlaceholder?: boolean;
  appMode?: boolean;
  websiteMode?: boolean;
  libraryFiles?: ComposerLibraryFileRef[];
  mountedTasks?: ComposerRecentSession[];
  media?: MediaRef[];
  editingInfo?: ComposerEditingInfo;
  roundtableHandoff?: RoundtableHandoffPayload;
};

export type CentersOverlayState = {
  collapsed: boolean;
  mobileNavOpen: boolean;
  subscribeOpenSignal: number;
  bannersExpanded: boolean;
  imageAnnotationSource: ImageAnnotationSource | null;
  containerPreviewUrl: string | null;
  settingsOpen: boolean;
  settingsSection: SettingsSection;
  settingsMobileLanding: "home" | "detail";
  messageFeedback: FeedbackContext | null;
  messageFeedbackMounted: boolean;
  inboxOpen: boolean;
  inboxMounted: boolean;
  findOpen: boolean;
  shareOpen: boolean;
  paletteOpen: boolean;
  paletteMounted: boolean;
  mediaTasksOpen: boolean;
  changelogOpen: boolean;
  repoModalOpen: boolean;
  repoModalMounted: boolean;
  manageAutoAuthorizePluginSlug: string | null;
  orgOpen: boolean;
  orgSection: OrgSection;
  tutorialOpen: boolean;
  tutorialTopic: ProductFeatureId | null;
  featureHelpTopic: ProductFeatureId | null;
  tutorialCase: TutorialCaseId | null;
  tutorialCommunity: string | null;
  tutorialTab: TutorialTab | null;
  blogRequest: BlogViewRequest | null;
  tutorialWork: TutorialWorkId | null;
  tutorialStep: number | null;
  composerPrefill: ComposerPrefillState | null;
  quickAsk: QuickAskState;
  modelPickerOpen: boolean;
  goalIntentNonce: number;
  messageReplyTarget: { sessionId: string; quote: MessageReplyQuote } | null;
};

export type ProjectOverlayState = {
  projectSettings: ChatProject | null;
  ungroupedAssetsOpen: boolean;
  projectSettingsMounted: boolean;
  createProjectFrom: { sessionId?: string; title?: string } | null;
  createProjectMounted: boolean;
  projectArchiveOpen: boolean;
  projectArchiveMounted: boolean;
  saveToProject: SaveToProjectRequest | null;
  saveToProjectMounted: boolean;
};

const EMPTY_QUICK_ASK: QuickAskState = { open: false, mounted: false, sending: false, seed: null };

function createInitialCentersState(
  urlRoute: AppUrlRouteInit,
  initialSettingsMemory: boolean,
): CentersOverlayState {
  const initialSection: SettingsSection = initialSettingsMemory
    ? "memory"
    : (urlRoute.settingsSection ?? "account");
  const initialSectionExplicit =
    initialSettingsMemory || (urlRoute.panel === "settings" && urlRoute.settingsSection != null);
  return {
    collapsed: readCollapsed(),
    mobileNavOpen: false,
    subscribeOpenSignal: 0,
    bannersExpanded: false,
    imageAnnotationSource: null,
    containerPreviewUrl: null,
    settingsOpen: urlRoute.panel === "settings" || initialSettingsMemory,
    settingsSection: initialSection,
    settingsMobileLanding: initialSectionExplicit ? "detail" : "home",
    messageFeedback: null,
    messageFeedbackMounted: false,
    inboxOpen: false,
    inboxMounted: false,
    findOpen: false,
    shareOpen: false,
    paletteOpen: false,
    paletteMounted: false,
    mediaTasksOpen: false,
    changelogOpen: false,
    repoModalOpen: false,
    repoModalMounted: false,
    manageAutoAuthorizePluginSlug: null,
    // OCV5-1176: ?panel=org 已自动重定向至一级独立工作区 /org，不再自动弹出旧 OrgCenter 弹窗。
    orgOpen: false,
    orgSection: "overview",
    tutorialOpen: urlRoute.panel === "help",
    tutorialTopic: urlRoute.tutorialTopic,
    featureHelpTopic: null,
    tutorialCase: urlRoute.tutorialCase,
    tutorialCommunity: urlRoute.tutorialCommunity,
    tutorialTab: urlRoute.tutorialTab,
    blogRequest: null,
    tutorialWork: urlRoute.tutorialWork,
    tutorialStep: urlRoute.tutorialStep,
    composerPrefill: null,
    quickAsk: EMPTY_QUICK_ASK,
    modelPickerOpen: false,
    goalIntentNonce: 0,
    messageReplyTarget: null,
  };
}

const BASE_RESET_PATCH: Partial<CentersOverlayState> = {
  goalIntentNonce: 0,
  containerPreviewUrl: null,
  settingsOpen: false,
  subscribeOpenSignal: 0,
  mediaTasksOpen: false,
  manageAutoAuthorizePluginSlug: null,
  orgOpen: false,
  featureHelpTopic: null,
  blogRequest: null,
};

function buildClearAuthPatch(routingEnabled: boolean): Partial<CentersOverlayState> {
  const publicQuery = new URLSearchParams(location.search);
  const keepPublic = routingEnabled && parsePanelParam(publicQuery) === "help";
  return {
    ...BASE_RESET_PATCH,
    quickAsk: EMPTY_QUICK_ASK,
    tutorialOpen: keepPublic,
    tutorialCase: keepPublic ? parseTutorialCase(publicQuery) : null,
    tutorialTopic: keepPublic ? parseTutorialTopic(publicQuery) : null,
    tutorialCommunity: keepPublic ? parseTutorialCommunity(publicQuery) : null,
    tutorialTab: keepPublic ? parseTutorialTab(publicQuery) : null,
    tutorialWork: keepPublic ? parseTutorialWork(publicQuery) : null,
    tutorialStep: keepPublic ? parseTutorialStep(publicQuery) : null,
  };
}

function buildPopPanelPatch(
  panel: PanelParam | null,
  topic: ProductFeatureId | null,
  caseId: TutorialCaseId | null,
  communityId: string | null,
  extras: {
    tab: TutorialTab | null;
    work: TutorialWorkId | null;
    step: number | null;
    settingsSection?: SettingsSection | null;
  },
): Partial<CentersOverlayState> {
  const isHelp = panel === "help";
  return {
    subscribeOpenSignal: 0,
    ...(panel === "settings"
      ? {
          settingsSection: extras.settingsSection ?? "account",
          settingsMobileLanding: extras.settingsSection ? "detail" : "home",
        }
      : {}),
    settingsOpen: panel === "settings",
    orgOpen: false,
    tutorialOpen: isHelp,
    tutorialTopic: isHelp ? topic : null,
    tutorialCase: isHelp ? caseId : null,
    tutorialCommunity: isHelp ? communityId : null,
    tutorialTab: isHelp ? extras.tab : null,
    tutorialWork: isHelp ? extras.work : null,
    tutorialStep: isHelp ? extras.step : null,
    ...(isHelp ? {} : { blogRequest: null }),
  };
}

function createCentersOverlayActions(store: OverlayStore<CentersOverlayState>) {
  const setters = createOverlaySetters(store, {
    messageFeedback: (v) => (v !== null ? { messageFeedbackMounted: true } : undefined),
    inboxOpen: (open) => (open ? { inboxMounted: true } : undefined),
    paletteOpen: (open) => (open ? { paletteMounted: true } : undefined),
    repoModalOpen: (open) => (open ? { repoModalMounted: true } : undefined),
    tutorialOpen: (open) => (!open ? { blogRequest: null } : undefined),
  });

  return {
    ...setters,
    appendToComposer: (text: string) =>
      store.set("composerPrefill", { text, nonce: Date.now(), mode: "append" }),
    closeQuickAsk: () => store.set("quickAsk", (s) => (s.open ? { ...s, open: false } : s)),
    onQuickAskSending: (sending: boolean) =>
      store.set("quickAsk", (s) => (s.sending === sending ? s : { ...s, sending })),
    requestGoalIntent: () => store.set("goalIntentNonce", (n) => n + 1),
    consumeGoalIntent: () => store.set("goalIntentNonce", 0),
    resetForClearAuth: (routingEnabled: boolean, clearLiveMediaJobs: () => void) => {
      store.patch(buildClearAuthPatch(routingEnabled));
      clearLiveMediaJobs();
    },
    resetForAccountSwitch: (clearLiveMediaJobs: () => void) => {
      store.patch({ ...BASE_RESET_PATCH, changelogOpen: false, tutorialOpen: false });
      clearLiveMediaJobs();
    },
    applyPopPanel: (
      panel: PanelParam | null,
      topic: ProductFeatureId | null,
      caseId: TutorialCaseId | null,
      communityId: string | null,
      extras: {
        tab: TutorialTab | null;
        work: TutorialWorkId | null;
        step: number | null;
        settingsSection?: SettingsSection | null;
      },
    ) => store.patch(buildPopPanelPatch(panel, topic, caseId, communityId, extras)),
    openBlogTarget: (target: BlogOpenTarget, openTutorial: () => void) => {
      openTutorial();
      store.patch({
        tutorialTab: "blog",
        ...(target.kind === "post" ? { tutorialCommunity: target.id } : {}),
        blogRequest: target.kind === "post" ? null : { ...target, nonce: Date.now() },
      });
    },
  };
}

export type CentersOverlayActions = ReturnType<typeof createCentersOverlayActions>;

export type CentersOverlayController = {
  store: OverlayStore<CentersOverlayState>;
  actions: CentersOverlayActions;
  messageFeedbackTriggerRef: React.RefObject<HTMLElement | null>;
  quickAskSeedRef: React.RefObject<number>;
};

export function createCentersOverlayController(
  urlRoute: AppUrlRouteInit,
  initialSettingsMemory = false,
): CentersOverlayController {
  const store = createOverlayStore(createInitialCentersState(urlRoute, initialSettingsMemory));
  return {
    store,
    actions: createCentersOverlayActions(store),
    messageFeedbackTriggerRef: { current: null },
    quickAskSeedRef: { current: 0 },
  };
}

export function createProjectOverlayController() {
  const store = createOverlayStore<ProjectOverlayState>({
    projectSettings: null,
    ungroupedAssetsOpen: false,
    projectSettingsMounted: false,
    createProjectFrom: null,
    createProjectMounted: false,
    projectArchiveOpen: false,
    projectArchiveMounted: false,
    saveToProject: null,
    saveToProjectMounted: false,
  });
  const actions = createOverlaySetters(store, {
    projectSettings: (v) => (v !== null ? { projectSettingsMounted: true } : undefined),
    ungroupedAssetsOpen: (v) => (v ? { projectSettingsMounted: true } : undefined),
    createProjectFrom: (v) => (v !== null ? { createProjectMounted: true } : undefined),
    projectArchiveOpen: (v) => (v ? { projectArchiveMounted: true } : undefined),
    saveToProject: (v) => (v !== null ? { saveToProjectMounted: true } : undefined),
  });
  return { store, actions };
}

export type ProjectOverlayController = ReturnType<typeof createProjectOverlayController>;

// 轻量侧栏折叠态订阅：让同页的 useDetailPaneState 在不改动 App.tsx 接线的前提下，
// 实时感知桌面侧栏展开/折叠切换并同步收敛右侧工作台最大宽度。
let liveDesktopSidebarCollapsed: boolean | undefined;
const sidebarCollapsedListeners = new Set<() => void>();

function publishDesktopSidebarCollapsed(next: boolean | undefined): void {
  if (liveDesktopSidebarCollapsed === next) return;
  liveDesktopSidebarCollapsed = next;
  for (const listener of sidebarCollapsedListeners) {
    listener();
  }
}

function subscribeDesktopSidebarCollapsed(listener: () => void): () => void {
  sidebarCollapsedListeners.add(listener);
  return () => {
    sidebarCollapsedListeners.delete(listener);
  };
}

export function useCentersOverlayState(
  urlRoute: AppUrlRouteInit,
  isMdViewport: boolean,
  initialSettingsMemory = false,
) {
  const [assistantMode, setMode] = useState(() => {
    const pathSessionId =
      typeof window !== "undefined" ? parseSessionPath(window.location.pathname) : null;
    if (pathSessionId) return isAssistantPrimarySessionId(pathSessionId);
    return readAssistantMode();
  });
  useEffect(() => subscribeAssistantMode(setMode), []);
  const setAssistantMode = useCallback((enabled: boolean) => {
    setMode(enabled);
    writeAssistantMode(enabled);
  }, []);
  const controllerRef = useRef<CentersOverlayController | null>(null);
  if (!controllerRef.current) {
    controllerRef.current = createCentersOverlayController(urlRoute, initialSettingsMemory);
  }
  const controller = controllerRef.current;
  const state = useSyncExternalStore(
    controller.store.subscribe,
    controller.store.getSnapshot,
    controller.store.getSnapshot,
  );

  useEffect(() => {
    writeCollapsed(state.collapsed);
  }, [state.collapsed]);
  useEffect(() => {
    publishDesktopSidebarCollapsed(state.collapsed);
  }, [state.collapsed]);
  useEffect(
    () => () => {
      publishDesktopSidebarCollapsed(undefined);
    },
    [],
  );
  useEffect(() => {
    if (isMdViewport) controller.store.set("mobileNavOpen", false);
  }, [isMdViewport, controller]);

  return {
    controller, assistantMode, setAssistantMode,
    store: controller.store,
    actions: controller.actions,
    messageFeedbackTriggerRef: controller.messageFeedbackTriggerRef,
    quickAskSeedRef: controller.quickAskSeedRef,
    ...state,
    ...controller.actions,
  };
}

export function useProjectOverlayState(userId: string | undefined) {
  const controllerRef = useRef<ProjectOverlayController | null>(null);
  if (!controllerRef.current) {
    controllerRef.current = createProjectOverlayController();
  }
  const controller = controllerRef.current;
  const state = useSyncExternalStore(
    controller.store.subscribe,
    controller.store.getSnapshot,
    controller.store.getSnapshot,
  );

  useEffect(() => {
    void userId;
    controller.store.set("saveToProject", null);
  }, [userId, controller]);

  const projectSettingsOpen = state.projectSettings !== null || state.ungroupedAssetsOpen;

  return {
    controller,
    store: controller.store,
    actions: controller.actions,
    projectSettingsOpen,
    ...state,
    ...controller.actions,
  };
}

export type DetailPaneStateInput = {
  isWideViewport: boolean;
  readInitialOpen: () => boolean;
  writeOpen: (open: boolean) => void;
  widthConfig: ResizableWidthOptions;
  /** 可选：显式传入真实侧栏宽度（折叠时传 0）；缺省自动同步侧栏实时拖宽与折叠态。 */
  sidebarWidth?: number;
  /** 可选：显式传入侧栏折叠态。 */
  sidebarCollapsed?: boolean;
};

type DetailPaneStoreState = {
  paneOpen: boolean;
  paneSheetOpen: boolean;
  paneSheetFull: boolean;
  paneRequest: PaneRequest | null;
  paneActive: ToolLike | null;
};

function noopSubscribe(): () => void {
  return () => {};
}

function getUndefinedSnapshot(): undefined {
  return undefined;
}

function getDesktopSidebarCollapsedSnapshot(): boolean | undefined {
  return liveDesktopSidebarCollapsed;
}

function getSidebarWidthSnapshot(): number | undefined {
  return getLiveResizableWidth(SIDEBAR_WIDTH_STORAGE_KEY);
}

function subscribeSidebarWidthSnapshot(listener: () => void): () => void {
  return subscribeResizableWidth(SIDEBAR_WIDTH_STORAGE_KEY, listener);
}

function getViewportWidthSnapshot(): number {
  return typeof window !== "undefined" ? window.innerWidth : 1440;
}

function subscribeViewportWidth(listener: () => void): () => void {
  if (typeof window === "undefined") return () => {};
  window.addEventListener("resize", listener, { passive: true });
  return () => window.removeEventListener("resize", listener);
}

function resolveEffectiveSidebarWidth(
  explicitWidth: number | undefined,
  explicitCollapsed: boolean | undefined,
  liveCollapsed: boolean | undefined,
  liveWidth: number | undefined,
): number {
  if (explicitCollapsed === true) return 0;
  if (typeof explicitWidth === "number" && Number.isFinite(explicitWidth)) {
    return Math.max(0, Math.round(explicitWidth));
  }
  if (liveCollapsed === true) return 0;
  if (liveCollapsed === false && typeof liveWidth === "number") {
    return Math.max(0, liveWidth);
  }
  const domWidth = measureDesktopSidebarWidth();
  if (domWidth > 0) return domWidth;
  if (liveCollapsed === undefined && typeof liveWidth === "number") {
    return Math.max(0, liveWidth);
  }
  return 0;
}

function createDetailPaneController(readInitialOpen: () => boolean) {
  const store = createOverlayStore<DetailPaneStoreState>({
    paneOpen: readInitialOpen(),
    paneSheetOpen: false,
    paneSheetFull: false,
    paneRequest: null,
    paneActive: null,
  });
  return { store, ...createOverlaySetters(store) };
}

type DetailPaneController = ReturnType<typeof createDetailPaneController>;

export function useDetailPaneState({
  isWideViewport,
  readInitialOpen,
  writeOpen,
  widthConfig,
  sidebarWidth: explicitSidebarWidth,
  sidebarCollapsed: explicitSidebarCollapsed,
}: DetailPaneStateInput) {
  const paneStoreRef = useRef<DetailPaneController | null>(null);
  if (!paneStoreRef.current) {
    paneStoreRef.current = createDetailPaneController(readInitialOpen);
  }
  const paneBag = paneStoreRef.current;
  const paneState = useSyncExternalStore(paneBag.store.subscribe, paneBag.store.getSnapshot, paneBag.store.getSnapshot);
  const viewportWidth = useSyncExternalStore(subscribeViewportWidth, getViewportWidthSnapshot, () => 1440);
  const hasExplicitCollapsed = explicitSidebarCollapsed !== undefined;
  const hasExplicitWidth = explicitSidebarWidth !== undefined;
  const liveCollapsed = useSyncExternalStore(
    hasExplicitCollapsed ? noopSubscribe : subscribeDesktopSidebarCollapsed,
    hasExplicitCollapsed ? getUndefinedSnapshot : getDesktopSidebarCollapsedSnapshot,
    getUndefinedSnapshot,
  );
  const liveSidebarWidth = useSyncExternalStore(
    hasExplicitWidth ? noopSubscribe : subscribeSidebarWidthSnapshot,
    hasExplicitWidth ? getUndefinedSnapshot : getSidebarWidthSnapshot,
    getUndefinedSnapshot,
  );
  const effectiveSidebarWidth = resolveEffectiveSidebarWidth(explicitSidebarWidth, explicitSidebarCollapsed, liveCollapsed, liveSidebarWidth);
  const dynamicMax =
    viewportWidth >= 1024
      ? Math.min(widthConfig.max, computeDynamicPaneMaxWidth(viewportWidth, effectiveSidebarWidth))
      : widthConfig.max;
  const syncedWidthConfig = useMemo<ResizableWidthOptions>(
    () => ({ ...widthConfig, max: Math.max(widthConfig.min, dynamicMax) }),
    [widthConfig, dynamicMax],
  );
  const paneWidthBase = useResizableWidth(syncedWidthConfig);
  const paneWidth = useMemo<ResizableWidth>(
    () => ({ ...paneWidthBase, sidebarWidth: effectiveSidebarWidth }),
    [
      paneWidthBase.width,
      paneWidthBase.min,
      paneWidthBase.max,
      paneWidthBase.resizing,
      paneWidthBase.onResizeStart,
      paneWidthBase.onResizeKeyDown,
      effectiveSidebarWidth,
    ],
  );
  const writeOpenRef = useRef(writeOpen);
  writeOpenRef.current = writeOpen;
  const paneToggleRef = useRef<(() => void) | null>(null);
  const activeIdRef = useRef<string | null>(null);
  const isWideRef = useRef(isWideViewport);
  isWideRef.current = isWideViewport;
  const setPaneOpen = useCallback((open: boolean) => {
    paneBag.store.set("paneOpen", open);
    writeOpenRef.current(open);
  }, [paneBag]);
  const openPane = useCallback(
    (tab?: PaneTab, message?: ToolLike | null, liveBrowser?: PaneRequest["liveBrowser"], targetSessionId?: string | null) => {
      paneBag.store.patch((prev) => ({
        paneRequest: {
          tab, message, liveBrowser,
          nonce: Math.max(Date.now(), (prev.paneRequest?.nonce ?? 0) + 1),
          sessionId: targetSessionId !== undefined ? targetSessionId : activeIdRef.current,
        },
        ...(isWideRef.current ? { paneOpen: true } : { paneSheetOpen: true }),
      }));
      if (isWideRef.current) writeOpenRef.current(true);
    },
    [paneBag],
  );

  // U3: 监听对话代码块 / 宽表格的一键「在工作台展开」事件，直接投射到右侧工作台（免改 App 接线）。
  useEffect(() => {
    return subscribeWorkbenchProjection((input) => {
      const targetSessionId = activeIdRef.current;
      paneBag.store.patch((prev) => {
        const nextNonce = Math.max(Date.now(), (prev.paneRequest?.nonce ?? 0) + 1);
        const projection: WorkbenchProjection = {
          ...input,
          nonce: nextNonce,
          sessionId: targetSessionId,
        };
        return {
          paneRequest: {
            tab: "outputs",
            projection,
            nonce: nextNonce,
            sessionId: targetSessionId,
          },
          ...(isWideRef.current ? { paneOpen: true } : { paneSheetOpen: true }),
        };
      });
      publishSessionWorkbenchProjection(targetSessionId, true);
      if (isWideRef.current) writeOpenRef.current(true);
    });
  }, [paneBag]);

  const closePaneSheet = useCallback(() => paneBag.store.patch({ paneSheetOpen: false, paneSheetFull: false }), [paneBag]);

  return {
    ...paneState,
    setPaneOpen,
    setPaneSheetOpen: paneBag.setPaneSheetOpen,
    setPaneSheetFull: paneBag.setPaneSheetFull,
    setPaneRequest: paneBag.setPaneRequest,
    setPaneActive: paneBag.setPaneActive,
    paneWidth, paneToggleRef, activeIdRef, isWideRef, openPane, closePaneSheet,
  };
}

function isInOtherWorkspace(input: {
  boardOpen: boolean;
  sitesOpen: boolean;
  libraryOpen?: boolean;
  expertsOpen?: boolean;
  pluginsSkillsOpen?: boolean;
  automationsOpen?: boolean;
  memoryOpen?: boolean;
  clusterOpen?: boolean;
  orgOpen?: boolean;
  projectHome: ProjectRoute | null;
}): boolean {
  return Boolean(
    input.boardOpen || input.sitesOpen || input.libraryOpen || input.expertsOpen ||
      input.pluginsSkillsOpen || input.automationsOpen || input.memoryOpen ||
      input.clusterOpen || input.orgOpen || input.projectHome,
  );
}

export function useDetailPaneSync(input: {
  activeId: string | undefined;
  boardOpen: boolean;
  sitesOpen: boolean;
  libraryOpen?: boolean;
  expertsOpen?: boolean;
  pluginsSkillsOpen?: boolean;
  automationsOpen?: boolean;
  memoryOpen?: boolean;
  clusterOpen?: boolean;
  orgOpen?: boolean;
  projectHome: ProjectRoute | null;
  demo: boolean;
  auth: AuthSession | null;
  agentId: string;
  wsMessageCount: number;
  viewportClass: ViewportClass;
  isWideViewport: boolean;
  paneOpen: boolean;
  paneSheetOpen: boolean;
  paneRequest: PaneRequest | null;
  setPaneRequest: React.Dispatch<React.SetStateAction<PaneRequest | null>>;
  setPaneActive: React.Dispatch<React.SetStateAction<ToolLike | null>>;
  setPaneSheetOpen: React.Dispatch<React.SetStateAction<boolean>>;
  setPaneOpen: (open: boolean) => void;
  setCollapsed: React.Dispatch<React.SetStateAction<boolean>>;
  closePaneSheet: () => void;
  openPane: (
    tab?: PaneTab,
    message?: ToolLike | null,
    liveBrowser?: PaneRequest["liveBrowser"],
    targetSessionId?: string | null,
  ) => void;
  paneToggleRef: React.MutableRefObject<(() => void) | null>;
  resolveRequestForSession: (req: PaneRequest | null, sid: string | undefined) => PaneRequest | null;
  /** 可选：显式传入左侧栏折叠态（缺省自动订阅 useCentersOverlayState 发布的实时状态）。 */
  collapsed?: boolean;
  /** 可选：显式传入视口宽度（缺省自动订阅 window.innerWidth，便于单测确定性验证）。 */
  viewportWidth?: number;
  /** 可选：显式传入当前会话是否存在工作台产出/投射内容（缺省自动订阅会话内容摘要）。 */
  sessionHasContent?: boolean;
}) {
  const {
    activeId, demo, auth, agentId, wsMessageCount, viewportClass, isWideViewport, paneOpen, paneSheetOpen,
    paneRequest, setPaneRequest, setPaneActive, setPaneSheetOpen, setPaneOpen, setCollapsed, closePaneSheet,
    openPane, paneToggleRef, resolveRequestForSession,
    collapsed: explicitCollapsed,
    viewportWidth: explicitViewportWidth,
    sessionHasContent: explicitSessionHasContent,
  } = input;

  const paneRequestRef = useRef(paneRequest);
  paneRequestRef.current = paneRequest;

  const liveViewportWidth = useSyncExternalStore(
    explicitViewportWidth !== undefined ? noopSubscribe : subscribeViewportWidth,
    explicitViewportWidth !== undefined ? () => explicitViewportWidth : getViewportWidthSnapshot,
    () => 1440,
  );
  const effectiveViewportWidth = explicitViewportWidth ?? liveViewportWidth;

  const liveCollapsed = useSyncExternalStore(
    explicitCollapsed !== undefined ? noopSubscribe : subscribeDesktopSidebarCollapsed,
    explicitCollapsed !== undefined ? getUndefinedSnapshot : getDesktopSidebarCollapsedSnapshot,
    getUndefinedSnapshot,
  );
  const effectiveCollapsed = explicitCollapsed !== undefined ? explicitCollapsed : liveCollapsed;

  const reportedSessionHasContent = useSyncExternalStore(
    explicitSessionHasContent !== undefined ? noopSubscribe : subscribeSessionWorkbenchContent,
    explicitSessionHasContent !== undefined
      ? getUndefinedSnapshot
      : () => getSessionWorkbenchContentState(activeId ?? null),
    getUndefinedSnapshot,
  );

  // 空会话同步发布到共享内容摘要，确保顶栏工作台开关在无消息时也即时呈现静默弱化态。
  useEffect(() => {
    if (wsMessageCount === 0) {
      publishSessionWorkbenchEmpty(activeId ?? null);
    }
  }, [activeId, wsMessageCount]);

  const inOtherWorkspace = isInOtherWorkspace(input);
  useEffect(() => {
    const keepForActiveSession =
      !inOtherWorkspace &&
      Boolean(activeId && paneRequestRef.current && paneRequestRef.current.sessionId === activeId);
    setPaneRequest((prev) => (!inOtherWorkspace && prev && prev.sessionId === activeId ? prev : null));
    setPaneActive(null);
    if (!keepForActiveSession) {
      setPaneSheetOpen(false);
    }
  }, [activeId, inOtherWorkspace, setPaneRequest, setPaneActive, setPaneSheetOpen]);

  // 跟踪用户在本会话中是否显式打开过工作台，防止刷新或切到空会话时自动恢复 440px 空面板纯白墙。
  const explicitOpenSessionRef = useRef<{ sessionKey: string; open: boolean }>({
    sessionKey: activeId ?? "",
    open: false,
  });
  const prevPaneOpenRef = useRef(paneOpen);
  const activeSessionKey = activeId ?? "";
  if (explicitOpenSessionRef.current.sessionKey !== activeSessionKey) {
    explicitOpenSessionRef.current = { sessionKey: activeSessionKey, open: false };
  }
  if (!prevPaneOpenRef.current && paneOpen) {
    explicitOpenSessionRef.current = { sessionKey: activeSessionKey, open: true };
  } else if (!paneOpen && explicitOpenSessionRef.current.open) {
    explicitOpenSessionRef.current = { sessionKey: activeSessionKey, open: false };
  }
  prevPaneOpenRef.current = paneOpen;

  const paneAvailable =
    !inOtherWorkspace &&
    (demo
      ? Boolean(paneRequest?.message || paneRequest?.projection)
      : (Boolean(activeId) && wsMessageCount > 0) || Boolean(auth && agentId));
  const paneRequestHere = resolveRequestForSession(paneRequest, activeId);

  const hasExplicitOpenHere = Boolean(paneRequestHere) || explicitOpenSessionRef.current.open;
  const sessionKnownEmpty =
    explicitSessionHasContent !== undefined
      ? !explicitSessionHasContent
      : wsMessageCount === 0
        ? reportedSessionHasContent !== true
        : reportedSessionHasContent === false;
  const suppressEmptyAutoRestore = !hasExplicitOpenHere && sessionKnownEmpty;
  const paneInline = paneAvailable && isWideViewport && paneOpen && !suppressEmptyAutoRestore;

  // U3: 1100px–1360px 笔记本三栏智能避让 —— 打开右侧工作台时若左侧栏展开且未被用户显式钉住，
  // 自动平滑收起左侧栏（释放 268px 给主对话列），关闭工作台或拉宽视口后自动还原；
  // 若用户在三栏区间手动再次展开左侧栏，则尊重用户选择不再强收。
  const inYieldBand =
    viewportClass === "expanded" || (isWideViewport && shouldAutoYieldSidebar(effectiveViewportWidth));
  const autoCollapsedRef = useRef(false);
  const userPinnedThreeColRef = useRef(false);
  const lastIssuedCollapseRef = useRef<boolean | null>(null);
  const prevCollapsedRef = useRef<boolean | undefined>(effectiveCollapsed);

  useEffect(() => {
    const prevCollapsed = prevCollapsedRef.current;
    prevCollapsedRef.current = effectiveCollapsed;

    if (
      effectiveCollapsed !== undefined &&
      prevCollapsed !== undefined &&
      effectiveCollapsed !== prevCollapsed
    ) {
      if (lastIssuedCollapseRef.current === effectiveCollapsed) {
        lastIssuedCollapseRef.current = null;
      } else if (effectiveCollapsed === false && paneInline && inYieldBand) {
        userPinnedThreeColRef.current = true;
        autoCollapsedRef.current = false;
      } else if (effectiveCollapsed === true) {
        userPinnedThreeColRef.current = false;
        autoCollapsedRef.current = false;
      }
    }

    if (paneInline && inYieldBand) {
      if (!userPinnedThreeColRef.current && effectiveCollapsed !== true && !autoCollapsedRef.current) {
        autoCollapsedRef.current = true;
        lastIssuedCollapseRef.current = true;
        setCollapsed(true);
      }
    } else if (autoCollapsedRef.current) {
      autoCollapsedRef.current = false;
      if (effectiveCollapsed !== false) {
        lastIssuedCollapseRef.current = false;
        setCollapsed(false);
      }
    }
  }, [effectiveCollapsed, inYieldBand, paneInline, setCollapsed]);

  const paneShown = paneInline || (paneAvailable && !isWideViewport && paneSheetOpen);
  const togglePane = () => {
    if (paneShown) {
      if (isWideViewport) setPaneOpen(false);
      else closePaneSheet();
      return;
    }
    openPane();
  };
  paneToggleRef.current = paneAvailable && !demo ? togglePane : null;

  return { paneAvailable, paneRequestHere, paneInline, paneShown, togglePane };
}
