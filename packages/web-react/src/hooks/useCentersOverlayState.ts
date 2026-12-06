import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { ComposerLibraryFileRef } from "../components/ComposerPlusMenu";
import type { ImageAnnotationSource } from "../components/ImageAnnotationEditor";
import type { OrgSection } from "../components/OrgCenter";
import type { SettingsSection } from "../components/SettingsCenter";
import type { FeedbackContext } from "../components/chat/cards";
import {
  type PaneRequest,
  type PaneTab,
  computeDynamicPaneMaxWidth,
  measureDesktopSidebarWidth,
} from "../components/chat/inspectorState";
import type { SaveToProjectRequest } from "../components/project/SaveToProjectDialog";
import type { ToolLike } from "../components/tool/format";
import type { BlogViewRequest } from "../components/tutorials/blog/CommunityBlog";
import type { ProductFeatureId } from "../lib/productCapabilities";
import { readCollapsed, writeCollapsed } from "../lib/sidebarCollapsed";
import type { TutorialCaseId } from "../lib/tutorialCaseCatalog";
import type { AuthSession, ChatProject } from "../lib/types";
import type { MessageReplyQuote, RoundtableHandoffPayload } from "@openclaude/protocol/browser";
import type { BlogOpenTarget } from "./useChatCardActions";
import {
  type PanelParam,
  type ProjectRoute,
  type TutorialTab,
  type TutorialWorkId,
  parsePanelParam,
  parseTutorialCase,
  parseTutorialCommunity,
  parseTutorialStep,
  parseTutorialTab,
  parseTutorialTopic,
  parseTutorialWork,
} from "./useAppRoute";
import {
  type ResizableWidthOptions,
  getLiveResizableWidth,
  subscribeResizableWidth,
  useResizableWidth,
} from "./useResizableWidth";
import { SIDEBAR_WIDTH_STORAGE_KEY } from "./useSidebarWidth";
import type { ViewportClass } from "./useMdViewport";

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

export type ComposerPrefillState = {
  text: string;
  nonce: number;
  mode?: "replace" | "append";
  selectPlaceholder?: boolean;
  libraryFiles?: ComposerLibraryFileRef[];
  roundtableHandoff?: RoundtableHandoffPayload;
};

function useMountedOnceFlag(open: boolean): boolean {
  const [mounted, setMounted] = useState(open);
  if (open && !mounted) setMounted(true);
  return mounted || open;
}

function useTutorialOverlayState(urlRoute: AppUrlRouteInit) {
  const [tutorialOpen, setTutorialOpen] = useState(urlRoute.panel === "help");
  const [tutorialTopic, setTutorialTopic] = useState<ProductFeatureId | null>(urlRoute.tutorialTopic);
  const [tutorialCase, setTutorialCase] = useState<TutorialCaseId | null>(urlRoute.tutorialCase);
  const [tutorialCommunity, setTutorialCommunity] = useState<string | null>(urlRoute.tutorialCommunity);
  const [tutorialTab, setTutorialTab] = useState<TutorialTab | null>(urlRoute.tutorialTab);
  const [blogRequest, setBlogRequest] = useState<BlogViewRequest | null>(null);
  const [tutorialWork, setTutorialWork] = useState<TutorialWorkId | null>(urlRoute.tutorialWork);
  const [tutorialStep, setTutorialStep] = useState<number | null>(urlRoute.tutorialStep);

  useEffect(() => {
    if (!tutorialOpen) setBlogRequest(null);
  }, [tutorialOpen]);

  const resetTutorialForClearAuth = useCallback((routingEnabled: boolean) => {
    const publicQuery = new URLSearchParams(location.search);
    const keepPublic = routingEnabled && parsePanelParam(publicQuery) === "help";
    setTutorialOpen(keepPublic);
    setTutorialCase(keepPublic ? parseTutorialCase(publicQuery) : null);
    setTutorialTopic(keepPublic ? parseTutorialTopic(publicQuery) : null);
    setTutorialCommunity(keepPublic ? parseTutorialCommunity(publicQuery) : null);
    setTutorialTab(keepPublic ? parseTutorialTab(publicQuery) : null);
    setTutorialWork(keepPublic ? parseTutorialWork(publicQuery) : null);
    setTutorialStep(keepPublic ? parseTutorialStep(publicQuery) : null);
  }, []);

  const applyTutorialPopPanel = useCallback(
    (
      isHelp: boolean,
      topic: ProductFeatureId | null,
      caseId: TutorialCaseId | null,
      communityId: string | null,
      extras: { tab: TutorialTab | null; work: TutorialWorkId | null; step: number | null },
    ) => {
      setTutorialOpen(isHelp);
      setTutorialTopic(isHelp ? topic : null);
      setTutorialCase(isHelp ? caseId : null);
      setTutorialCommunity(isHelp ? communityId : null);
      setTutorialTab(isHelp ? extras.tab : null);
      setTutorialWork(isHelp ? extras.work : null);
      setTutorialStep(isHelp ? extras.step : null);
    },
    [],
  );

  const openBlogTarget = useCallback((target: BlogOpenTarget, openTutorial: () => void) => {
    openTutorial();
    setTutorialTab("blog");
    if (target.kind === "post") setTutorialCommunity(target.id);
    setBlogRequest(target.kind === "post" ? null : { ...target, nonce: Date.now() });
  }, []);

  return {
    tutorialOpen, setTutorialOpen,
    tutorialTopic, setTutorialTopic,
    tutorialCase, setTutorialCase,
    tutorialCommunity, setTutorialCommunity,
    tutorialTab, setTutorialTab,
    blogRequest, setBlogRequest,
    tutorialWork, setTutorialWork,
    tutorialStep, setTutorialStep,
    resetTutorialForClearAuth,
    applyTutorialPopPanel,
    openBlogTarget,
  };
}

function useProjectOverlayState(userId: string | undefined) {
  const [projectSettings, setProjectSettings] = useState<ChatProject | null>(null);
  const [ungroupedAssetsOpen, setUngroupedAssetsOpen] = useState(false);
  const projectSettingsOpen = projectSettings !== null || ungroupedAssetsOpen;
  const projectSettingsMounted = useMountedOnceFlag(projectSettingsOpen);
  const [createProjectFrom, setCreateProjectFrom] = useState<{ sessionId?: string; title?: string } | null>(null);
  const createProjectMounted = useMountedOnceFlag(createProjectFrom !== null);
  const [projectArchiveOpen, setProjectArchiveOpen] = useState(false);
  const projectArchiveMounted = useMountedOnceFlag(projectArchiveOpen);
  const [saveToProject, setSaveToProject] = useState<SaveToProjectRequest | null>(null);
  const saveToProjectMounted = useMountedOnceFlag(saveToProject !== null);

  useEffect(() => {
    void userId;
    setSaveToProject(null);
  }, [userId]);

  return {
    projectSettings, setProjectSettings,
    ungroupedAssetsOpen, setUngroupedAssetsOpen,
    projectSettingsOpen, projectSettingsMounted,
    createProjectFrom, setCreateProjectFrom, createProjectMounted,
    projectArchiveOpen, setProjectArchiveOpen, projectArchiveMounted,
    saveToProject, setSaveToProject, saveToProjectMounted,
  };
}

function useComposerOverlayState() {
  const [composerPrefill, setComposerPrefillRaw] = useState<ComposerPrefillState | null>(null);
  const setComposerPrefill: React.Dispatch<React.SetStateAction<ComposerPrefillState | null>> = useCallback(
    (next) => setComposerPrefillRaw((prev) => (typeof next === "function" ? next(prev) : next)),
    [],
  );
  const appendToComposer = useCallback(
    (text: string) => setComposerPrefillRaw({ text, nonce: Date.now(), mode: "append" }),
    [],
  );
  const quickAskSeedRef = useRef(0);
  const [quickAsk, setQuickAsk] = useState<QuickAskState>({
    open: false,
    mounted: false,
    sending: false,
    seed: null,
  });
  const closeQuickAsk = useCallback(() => setQuickAsk((s) => (s.open ? { ...s, open: false } : s)), []);
  const onQuickAskSending = useCallback(
    (v: boolean) => setQuickAsk((s) => (s.sending === v ? s : { ...s, sending: v })),
    [],
  );
  const [modelPickerOpen, setModelPickerOpen] = useState(false);
  const [goalIntentNonce, setGoalIntentNonce] = useState(0);
  const requestGoalIntent = useCallback(() => setGoalIntentNonce((n) => n + 1), []);
  const consumeGoalIntent = useCallback(() => setGoalIntentNonce(0), []);
  const [messageReplyTarget, setMessageReplyTarget] = useState<{
    sessionId: string;
    quote: MessageReplyQuote;
  } | null>(null);

  return {
    composerPrefill, setComposerPrefill, appendToComposer,
    quickAskSeedRef, quickAsk, setQuickAsk, closeQuickAsk, onQuickAskSending,
    modelPickerOpen, setModelPickerOpen,
    goalIntentNonce, requestGoalIntent, consumeGoalIntent,
    messageReplyTarget, setMessageReplyTarget,
  };
}

function usePanelToggleStates(urlRoute: AppUrlRouteInit, initialSettingsMemory = false) {
  const [pickerOpen, setPickerOpen] = useState(false);
  const [subscribeOpenSignal, setSubscribeOpenSignal] = useState(0);
  const [bannersExpanded, setBannersExpanded] = useState(false);
  const [imageAnnotationSource, setImageAnnotationSource] = useState<ImageAnnotationSource | null>(null);
  const [containerPreviewUrl, setContainerPreviewUrl] = useState<string | null>(null);
  const initialSection: SettingsSection = initialSettingsMemory
    ? "memory"
    : (urlRoute.settingsSection ?? "account");
  const initialSectionExplicit =
    initialSettingsMemory ||
    (urlRoute.panel === "settings" && urlRoute.settingsSection != null);
  const [settingsOpen, setSettingsOpen] = useState(
    urlRoute.panel === "settings" || initialSettingsMemory,
  );
  const [settingsSection, setSettingsSection] = useState<SettingsSection>(initialSection);
  const [settingsMobileLanding, setSettingsMobileLanding] = useState<"home" | "detail">(
    initialSectionExplicit ? "detail" : "home",
  );
  const [messageFeedback, setMessageFeedback] = useState<FeedbackContext | null>(null);
  const messageFeedbackTriggerRef = useRef<HTMLElement | null>(null);
  const messageFeedbackMounted = useMountedOnceFlag(messageFeedback !== null);
  const [inboxOpen, setInboxOpen] = useState(false);
  const inboxMounted = useMountedOnceFlag(inboxOpen);
  const [findOpen, setFindOpen] = useState(false);
  const [shareOpen, setShareOpen] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const paletteMounted = useMountedOnceFlag(paletteOpen);
  const [mediaTasksOpen, setMediaTasksOpen] = useState(false);
  const [changelogOpen, setChangelogOpen] = useState(false);
  const [repoModalOpen, setRepoModalOpen] = useState(false);
  const repoModalMounted = useMountedOnceFlag(repoModalOpen);
  const [manageAutoAuthorizePluginSlug, setManageAutoAuthorizePluginSlug] = useState<string | null>(null);
  const [orgOpen, setOrgOpen] = useState(urlRoute.panel === "org");
  const [orgSection, setOrgSection] = useState<OrgSection>("overview");
  return {
    pickerOpen, setPickerOpen, subscribeOpenSignal, setSubscribeOpenSignal,
    bannersExpanded, setBannersExpanded, imageAnnotationSource, setImageAnnotationSource,
    containerPreviewUrl, setContainerPreviewUrl, settingsOpen, setSettingsOpen,
    settingsSection, setSettingsSection, settingsMobileLanding, setSettingsMobileLanding,
    messageFeedback, setMessageFeedback,
    messageFeedbackTriggerRef, messageFeedbackMounted, inboxOpen, setInboxOpen, inboxMounted,
    findOpen, setFindOpen, shareOpen, setShareOpen, paletteOpen, setPaletteOpen, paletteMounted,
    mediaTasksOpen, setMediaTasksOpen, changelogOpen, setChangelogOpen,
    repoModalOpen, setRepoModalOpen, repoModalMounted,
    manageAutoAuthorizePluginSlug, setManageAutoAuthorizePluginSlug,
    orgOpen, setOrgOpen, orgSection, setOrgSection,
  };
}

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
  const [collapsed, setCollapsed] = useState(() => readCollapsed());
  useEffect(() => {
    writeCollapsed(collapsed);
  }, [collapsed]);
  useEffect(() => {
    publishDesktopSidebarCollapsed(collapsed);
  }, [collapsed]);
  useEffect(
    () => () => {
      publishDesktopSidebarCollapsed(undefined);
    },
    [],
  );
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  useEffect(() => {
    if (isMdViewport) setMobileNavOpen(false);
  }, [isMdViewport]);
  const panels = usePanelToggleStates(urlRoute, initialSettingsMemory);
  const tutorial = useTutorialOverlayState(urlRoute);
  const composer = useComposerOverlayState();

  const resetForClearAuth = useCallback(
    (routingEnabled: boolean, clearLiveMediaJobs: () => void) => {
      composer.setQuickAsk({ open: false, mounted: false, sending: false, seed: null });
      composer.consumeGoalIntent();
      panels.setContainerPreviewUrl(null);
      panels.setSettingsOpen(false);
      panels.setSubscribeOpenSignal(0);
      panels.setMediaTasksOpen(false);
      clearLiveMediaJobs();
      panels.setManageAutoAuthorizePluginSlug(null);
      panels.setOrgOpen(false);
      tutorial.resetTutorialForClearAuth(routingEnabled);
    },
    [
      composer.setQuickAsk, composer.consumeGoalIntent, panels.setContainerPreviewUrl, panels.setSettingsOpen,
      panels.setSubscribeOpenSignal, panels.setMediaTasksOpen,
      panels.setManageAutoAuthorizePluginSlug, panels.setOrgOpen, tutorial.resetTutorialForClearAuth,
    ],
  );

  const resetForAccountSwitch = useCallback(
    (clearLiveMediaJobs: () => void) => {
      composer.consumeGoalIntent();
      panels.setContainerPreviewUrl(null);
      panels.setSettingsOpen(false);
      panels.setSubscribeOpenSignal(0);
      panels.setMediaTasksOpen(false);
      panels.setChangelogOpen(false);
      clearLiveMediaJobs();
      panels.setManageAutoAuthorizePluginSlug(null);
      panels.setOrgOpen(false);
      tutorial.setTutorialOpen(false);
    },
    [
      composer.consumeGoalIntent, panels.setContainerPreviewUrl, panels.setSettingsOpen, panels.setSubscribeOpenSignal,
      panels.setMediaTasksOpen, panels.setChangelogOpen, panels.setManageAutoAuthorizePluginSlug, panels.setOrgOpen,
      tutorial.setTutorialOpen,
    ],
  );

  const applyPopPanel = useCallback(
    (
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
    ) => {
      panels.setSubscribeOpenSignal(0);
      if (panel === "settings") {
        panels.setSettingsSection(extras.settingsSection ?? "account");
        panels.setSettingsMobileLanding(extras.settingsSection ? "detail" : "home");
      }
      panels.setSettingsOpen(panel === "settings");
      panels.setOrgOpen(panel === "org");
      tutorial.applyTutorialPopPanel(panel === "help", topic, caseId, communityId, extras);
    },
    [
      panels.setSubscribeOpenSignal, panels.setSettingsSection, panels.setSettingsMobileLanding,
      panels.setSettingsOpen, panels.setOrgOpen, tutorial.applyTutorialPopPanel,
    ],
  );

  return {
    collapsed, setCollapsed, mobileNavOpen, setMobileNavOpen,
    ...panels, ...tutorial, ...composer,
    resetForClearAuth, resetForAccountSwitch, applyPopPanel,
  };
}

export { useProjectOverlayState };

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

function getDesktopSidebarCollapsedSnapshot(): boolean | undefined {
  return liveDesktopSidebarCollapsed;
}

function getSidebarWidthSnapshot(): number | undefined {
  return getLiveResizableWidth(SIDEBAR_WIDTH_STORAGE_KEY);
}

function subscribeSidebarWidthSnapshot(listener: () => void): () => void {
  return subscribeResizableWidth(SIDEBAR_WIDTH_STORAGE_KEY, listener);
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

export function useDetailPaneState({
  isWideViewport,
  readInitialOpen,
  writeOpen,
  widthConfig,
  sidebarWidth: explicitSidebarWidth,
  sidebarCollapsed: explicitSidebarCollapsed,
}: DetailPaneStateInput) {
  const [paneOpen, setPaneOpenState] = useState(readInitialOpen);
  const [paneSheetOpen, setPaneSheetOpen] = useState(false);
  const [paneSheetFull, setPaneSheetFull] = useState(false);
  const [paneRequest, setPaneRequest] = useState<PaneRequest | null>(null);
  const [paneActive, setPaneActive] = useState<ToolLike | null>(null);

  const [viewportWidth, setViewportWidth] = useState(() =>
    typeof window !== "undefined" ? window.innerWidth : 1440,
  );
  const liveCollapsed = useSyncExternalStore(
    subscribeDesktopSidebarCollapsed,
    getDesktopSidebarCollapsedSnapshot,
    () => undefined,
  );
  const liveSidebarWidth = useSyncExternalStore(
    subscribeSidebarWidthSnapshot,
    getSidebarWidthSnapshot,
    () => undefined,
  );

  useEffect(() => {
    if (typeof window === "undefined") return;
    const onResize = () => setViewportWidth(window.innerWidth);
    window.addEventListener("resize", onResize, { passive: true });
    return () => window.removeEventListener("resize", onResize);
  }, []);

  const effectiveSidebarWidth = resolveEffectiveSidebarWidth(
    explicitSidebarWidth,
    explicitSidebarCollapsed,
    liveCollapsed,
    liveSidebarWidth,
  );
  const dynamicMax =
    viewportWidth >= 1024
      ? Math.min(widthConfig.max, computeDynamicPaneMaxWidth(viewportWidth, effectiveSidebarWidth))
      : widthConfig.max;
  const syncedWidthConfig = useMemo<ResizableWidthOptions>(
    () => ({ ...widthConfig, max: Math.max(widthConfig.min, dynamicMax) }),
    [widthConfig, dynamicMax],
  );
  const paneWidth = useResizableWidth(syncedWidthConfig);
  const writeOpenRef = useRef(writeOpen);
  writeOpenRef.current = writeOpen;
  const setPaneOpen = useCallback((open: boolean) => {
    setPaneOpenState(open);
    writeOpenRef.current(open);
  }, []);
  const paneToggleRef = useRef<(() => void) | null>(null);
  const activeIdRef = useRef<string | null>(null);
  const isWideRef = useRef(isWideViewport);
  isWideRef.current = isWideViewport;
  const openPane = useCallback(
    (tab?: PaneTab, message?: ToolLike | null, liveBrowser?: PaneRequest["liveBrowser"], targetSessionId?: string | null) => {
      setPaneRequest((prev) => ({
        tab,
        message,
        liveBrowser,
        nonce: Math.max(Date.now(), (prev?.nonce ?? 0) + 1),
        sessionId: targetSessionId !== undefined ? targetSessionId : activeIdRef.current,
      }));
      if (isWideRef.current) setPaneOpen(true);
      else setPaneSheetOpen(true);
    },
    [setPaneOpen],
  );
  const closePaneSheet = useCallback(() => {
    setPaneSheetOpen(false);
    setPaneSheetFull(false);
  }, []);

  return {
    paneOpen, setPaneOpen,
    paneSheetOpen, setPaneSheetOpen,
    paneSheetFull, setPaneSheetFull,
    paneRequest, setPaneRequest,
    paneActive, setPaneActive,
    paneWidth, paneToggleRef, activeIdRef, isWideRef,
    openPane, closePaneSheet,
  };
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
  openPane: (tab?: PaneTab, message?: ToolLike | null, liveBrowser?: PaneRequest["liveBrowser"], targetSessionId?: string | null) => void;
  paneToggleRef: React.MutableRefObject<(() => void) | null>;
  resolveRequestForSession: (req: PaneRequest | null, sid: string | undefined) => PaneRequest | null;
}) {
  const {
    activeId, boardOpen, sitesOpen, libraryOpen, expertsOpen, pluginsSkillsOpen, automationsOpen, memoryOpen, projectHome, demo, auth, agentId, wsMessageCount,
    viewportClass, isWideViewport, paneOpen, paneSheetOpen, paneRequest,
    setPaneRequest, setPaneActive, setPaneSheetOpen, setPaneOpen, setCollapsed,
    closePaneSheet, openPane, paneToggleRef, resolveRequestForSession,
  } = input;

  const paneRequestRef = useRef(paneRequest);
  paneRequestRef.current = paneRequest;

  useEffect(() => {
    const inOtherWorkspace = Boolean(
      boardOpen ||
        sitesOpen ||
        libraryOpen ||
        expertsOpen ||
        pluginsSkillsOpen ||
        automationsOpen ||
        memoryOpen ||
        projectHome,
    );
    const keepForActiveSession =
      !inOtherWorkspace &&
      Boolean(
        activeId &&
          paneRequestRef.current &&
          paneRequestRef.current.sessionId === activeId,
      );
    setPaneRequest((prev) =>
      !inOtherWorkspace && prev && prev.sessionId === activeId ? prev : null,
    );
    setPaneActive(null);
    if (!keepForActiveSession) {
      setPaneSheetOpen(false);
    }
  }, [activeId, boardOpen, sitesOpen, libraryOpen, expertsOpen, pluginsSkillsOpen, automationsOpen, memoryOpen, projectHome, setPaneRequest, setPaneActive, setPaneSheetOpen]);

  const paneAvailable =
    !boardOpen &&
    !sitesOpen &&
    !libraryOpen &&
    !expertsOpen &&
    !pluginsSkillsOpen &&
    !automationsOpen &&
    !memoryOpen &&
    !projectHome &&
    (demo ? !!paneRequest?.message : (!!activeId && wsMessageCount > 0) || Boolean(auth && agentId));
  const paneRequestHere = resolveRequestForSession(paneRequest, activeId);
  const paneInline = paneAvailable && isWideViewport && paneOpen;

  useEffect(() => {
    if (viewportClass === "expanded" && paneInline) setCollapsed(true);
  }, [viewportClass, paneInline, setCollapsed]);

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
