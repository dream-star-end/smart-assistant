/**
 * App-level dialogs and lazy panels (settings, feedback, palette, projects, inbox, media, share, repo, org).
 *
 * Consumes 12 domain-grouped props and subscribes directly to CentersOverlayController & ProjectOverlayController
 * stores so App.tsx no longer flattens 135 discrete overlay/dialog props across every render.
 */
import type { MediaGenerationJob } from "@openclaude/protocol/mediaGeneration";
import { memo, useSyncExternalStore } from "react";
import type { AppDialogsPropsInput } from "../hooks/useAppDialogsProps";
import { buildAppDialogsProps } from "../hooks/useAppDialogsProps";
import type { ProjectRoute } from "../hooks/useAppRoute";
import type {
  CentersOverlayActions,
  CentersOverlayController,
  CentersOverlayState,
  ProjectOverlayController,
  ProjectOverlayState,
} from "../hooks/useCentersOverlayState";
import type { CreateProjectInput } from "../hooks/useChatProjects";
import type { UseChatSocket } from "../hooks/useChatSocket";
import type { Theme } from "../hooks/useTheme";
import type { Agent } from "../lib/agents";
import type { ChangelogResponse } from "../lib/api";
import type { RepoBindErrorWire, RepoStatusWire } from "../lib/chat/frames";
import { taskContinuationPrompt } from "../lib/chat/manualTaskContinuation";
import type { ChatMessage, ChatSession } from "../lib/chat/model";
import { triggerDesktopShellAction } from "../lib/desktopClientEnv";
import type { ManageTab } from "../lib/manageTabs";
import { type ExecutionEnv, isModelIdRemotePool } from "../lib/modelExecutionEnv";
import type { PrefsView } from "../lib/modelPreferences";
import type { ProductFeatureId, SettingsDestinationSection } from "../lib/productCapabilities";
import type { SessionNeedsYouKind } from "../lib/sessionStatus";
import { isSitesFeatureEnabled, isTaskboardEnabled } from "../lib/taskboardFeature";
import type {
  AuthSession,
  ChatProject,
  DeletedChatProject,
  InboxUnreadByCategory,
  ProjectAsset,
  PublicModel,
  RepoSelection,
  Session,
  SessionSearchHit,
  User,
} from "../lib/types";
import type { AuthMode } from "./AuthGate";
import { LazyBoundary } from "./ChunkErrorBoundary";
import { DialogFallback } from "./DialogFallback";
import type { ChatError } from "./ErrorBanner";
import type { PaletteSiteItem } from "./palette/paletteModel";
import type { ToastFn } from "./ui/Toast";
import { createRetryableLazy } from "./ui/retryableLazy";

const PendingPaymentRecovery = createRetryableLazy(() =>
  import("./payment/PendingPaymentRecovery").then((m) => ({ default: m.PendingPaymentRecovery })),
);
const SettingsCenter = createRetryableLazy(() =>
  import("./SettingsCenter").then((m) => ({ default: m.SettingsCenter })),
);
const MessageFeedbackDialog = createRetryableLazy(() =>
  import("./chat/MessageFeedbackDialog").then((m) => ({ default: m.MessageFeedbackDialog })),
);
const ProjectArchiveDialog = createRetryableLazy(() =>
  import("./ProjectArchiveDialog").then((m) => ({ default: m.ProjectArchiveDialog })),
);
const CommandPalette = createRetryableLazy(() =>
  import("./CommandPalette").then((m) => ({ default: m.CommandPalette })),
);
const ContextHealthPopover = createRetryableLazy(() =>
  import("./chat/ContextHealthPopover").then((m) => ({ default: m.ContextHealthPopover })),
);
const SaveToProjectDialog = createRetryableLazy(() =>
  import("./project/SaveToProjectDialog").then((m) => ({ default: m.SaveToProjectDialog })),
);
const CreateProjectDialog = createRetryableLazy(() =>
  import("./CreateProjectDialog").then((m) => ({ default: m.CreateProjectDialog })),
);
const ProjectSettingsDialog = createRetryableLazy(() =>
  import("./ProjectSettingsDialog").then((m) => ({ default: m.ProjectSettingsDialog })),
);
const InboxDialog = createRetryableLazy(() =>
  import("./InboxDialog").then((m) => ({ default: m.InboxDialog })),
);
const MediaTaskCenter = createRetryableLazy(() =>
  import("./MediaTaskCenter").then((m) => ({ default: m.MediaTaskCenter })),
);
const ShareDialog = createRetryableLazy(() =>
  import("./ShareDialog").then((m) => ({ default: m.ShareDialog })),
);
const ChangelogDialog = createRetryableLazy(() =>
  import("./ChangelogDialog").then((m) => ({ default: m.ChangelogDialog })),
);
const GithubRepoModal = createRetryableLazy(() =>
  import("./github/GithubRepoModal").then((m) => ({ default: m.GithubRepoModal })),
);
const OrgCenter = createRetryableLazy(() =>
  import("./OrgCenter").then((m) => ({ default: m.OrgCenter })),
);
const FeatureHelpModal = createRetryableLazy(() =>
  import("./tutorials/FeatureHelpModal").then((m) => ({ default: m.FeatureHelpModal })),
);

/** No active-session fallback: an old media job belongs only to its original session. */
export function mediaTaskContinuationDraft(
  job: { prompt?: string; sessionId?: string | null },
  sessions: readonly Pick<Session, "id">[],
): { sessionId: string; text: string } | null {
  const sessionId = job.sessionId;
  if (!sessionId || !job.prompt?.trim() || !sessions.some((session) => session.id === sessionId)) return null;
  return { sessionId, text: taskContinuationPrompt(job.prompt) };
}

export type AppDialogsAccountProps = {
  demo: boolean;
  authed: boolean;
  auth: AuthSession | null;
  authRef: React.RefObject<AuthSession>;
  user: User | null;
  refreshMe: () => Promise<void>;
  setAuthMode: React.Dispatch<React.SetStateAction<AuthMode>>;
  setView: React.Dispatch<React.SetStateAction<"home" | "app">>;
};

export type AppDialogsUiProps = {
  theme: Theme;
  setTheme: React.Dispatch<React.SetStateAction<Theme>>;
  onToggleTheme?: () => void;
  toast: ToastFn;
  preferencesRevision?: number;
};

export type AppDialogsSessionProps = {
  activeId: string | undefined;
  activeSess: ChatSession | undefined;
  chatViewActiveId: string | undefined;
  chat: UseChatSocket;
  sessions: Session[];
  wsMessages: ChatMessage[];
  sending: boolean;
  agent: Agent;
  myAgents: Agent[];
  setAgent: React.Dispatch<React.SetStateAction<Agent>>;
  setChatError: React.Dispatch<React.SetStateAction<ChatError | null>>;
  modelId: string | undefined;
  models: PublicModel[];
  selectModel?: (modelId: string) => void;
  selectSession: (id: string) => void;
  handleNew: () => void;
  newSession: () => void;
  newSessionInProject: (projectId: string) => void;
  liveTerminal?: (id: string) => { lastOutcome?: string | null; lastErrorCode?: string | null } | undefined;
  sessionNeedsYou?: (id: string) => SessionNeedsYouKind | null | undefined;
  unreadIds?: ReadonlySet<string>;
  swarmSessionIds?: ReadonlySet<string>;
  onMarkRead?: (id: string) => void;
  onClearExpertTeam?: () => void;
  onCompactSession?: () => void;
  contextHealthOpen?: boolean;
  onContextHealthOpenChange?: (open: boolean) => void;
};

export type AppDialogsProjectsProps = {
  projects: ChatProject[];
  homeProject: ChatProject | undefined;
  draftProjectId: string | null;
  setDraftProject: (projectId: string | null) => void;
  setProjectHome: React.Dispatch<React.SetStateAction<ProjectRoute | null>>;
  setPendingRouteProject: React.Dispatch<React.SetStateAction<ProjectRoute | null>>;
  createProject: (input: CreateProjectInput) => Promise<ChatProject | null>;
  listDeletedProjects: () => Promise<DeletedChatProject[]>;
  restoreProject: (projectId: string) => Promise<boolean>;
  setProjectArchived: (p: ChatProject, archived: boolean) => Promise<void>;
  updateProject: (
    id: string,
    patch: { name?: string | undefined; color?: string | null | undefined; instructions?: string | null | undefined },
  ) => Promise<void>;
  moveSessionToProject: (s: Session, projectId: string | null) => Promise<void>;
  prepareProjectBoard: (boardProjectId: string) => Promise<boolean>;
};

export type AppDialogsNavigationProps = {
  boardOpen: boolean;
  setBoardOpen: (open: boolean) => void;
  setBoardOpenState: React.Dispatch<React.SetStateAction<boolean>>;
  sitesOpen?: boolean;
  libraryOpen?: boolean;
  expertsOpen?: boolean;
  pluginsSkillsOpen?: boolean;
  automationsOpen?: boolean;
  memoryOpen?: boolean;
  clusterOpen?: boolean;
  orgOpen?: boolean;
  sites?: readonly PaletteSiteItem[];
  openManage: (tab: ManageTab) => void;
  openRepo: () => void;
  openLibrary?: () => void;
  openSites?: (slug?: string | null) => void;
  openExperts?: () => void;
  openCluster?: () => void;
  openSettings?: (section?: SettingsDestinationSection) => void;
  openTutorial: (id?: ProductFeatureId) => void;
  openFeatureHelp: (id: ProductFeatureId) => void;
  applyConversationPreferences: (prefs: PrefsView, _patch?: Record<string, unknown> | undefined) => void;
  settingsFeedbackContext:
    | { sessionId: string | null; requestId: string }
    | { sessionId: string | null; requestId: null };
  onTogglePane?: () => void;
  onFindInSession?: () => void;
  onOpenQuickAsk?: () => void;
  onOpenGoal?: () => void;
  onToggleSwarm?: () => void;
  swarmModeActive?: boolean;
  onOpenSwarmBoard?: () => void;
};

export type AppDialogsPaletteProps = {
  userId: string | null;
  searchAssets: ((q: string, signal: AbortSignal, limit: number) => Promise<ProjectAsset[]>) | undefined;
  searchMessages: ((q: string, signal: AbortSignal) => Promise<SessionSearchHit[]>) | undefined;
};

export type AppDialogsInboxProps = {
  unreadCount: number;
  unreadByCategory?: InboxUnreadByCategory;
  refreshUnread: () => Promise<void>;
  setUnreadCount: React.Dispatch<React.SetStateAction<number>>;
  revision?: number;
};

export type AppDialogsChangelogProps = {
  data: ChangelogResponse | null;
  loading: boolean;
  error: string | null;
  version: string | null;
  reload: () => void;
};

export type AppDialogsRepoProps = {
  selection: RepoSelection | null;
  progressPct: number;
  showBanner: boolean;
  confirm: (owner: string, repo: string, branch: string) => Promise<void>;
  unbind: () => Promise<void>;
  refresh: () => void;
  dismissBanner: () => void;
  onRepoStatus: (frame: RepoStatusWire) => void;
  onRepoBindError: (frame: RepoBindErrorWire) => void;
};

export type AppDialogsLiveMediaJob = MediaGenerationJob | null;

export type AppDialogsProps = {
  overlays: CentersOverlayController;
  projectOverlays: ProjectOverlayController;
  account: AppDialogsAccountProps;
  ui: AppDialogsUiProps;
  session: AppDialogsSessionProps;
  projects: AppDialogsProjectsProps;
  navigation: AppDialogsNavigationProps;
  palette: AppDialogsPaletteProps;
  inbox: AppDialogsInboxProps;
  changelog: AppDialogsChangelogProps;
  repo: AppDialogsRepoProps;
  liveMediaJob: AppDialogsLiveMediaJob;
};

type DialogHostProps = AppDialogsProps & {
  ov: CentersOverlayState;
  pov: ProjectOverlayState;
};

function isInNonChatWorkspace(nav: AppDialogsNavigationProps): boolean {
  return Boolean(
    nav.boardOpen || nav.sitesOpen || nav.libraryOpen || nav.expertsOpen ||
      nav.pluginsSkillsOpen || nav.automationsOpen || nav.memoryOpen || nav.clusterOpen || nav.orgOpen,
  );
}

function resolvePaletteCurrentProjectId(
  projects: AppDialogsProjectsProps,
  session: AppDialogsSessionProps,
  navigation: AppDialogsNavigationProps,
): string | null {
  if (projects.homeProject?.id) return projects.homeProject.id;
  if (isInNonChatWorkspace(navigation)) return null;
  const activeProjectId = session.chatViewActiveId
    ? session.sessions.find((x) => x.id === session.chatViewActiveId)?.projectId
    : null;
  return activeProjectId ?? projects.draftProjectId;
}

async function submitCreateProjectDialog(
  input: { name: string; instructions: string; color?: string | null; files: File[]; localFolder?: CreateProjectInput["localFolder"] },
  from: ProjectOverlayState["createProjectFrom"],
  props: AppDialogsProps,
): Promise<boolean> {
  const { account, ui, session, projects, navigation } = props;
  // 上传与之后的落位都绑定发起创建时的身份:中途换号/登出则停,不把文件传进另一个账号。
  const createAuth = account.authRef.current;
  const createEpoch = createAuth.snapshot().epoch;
  const identityChanged = () =>
    account.authRef.current !== createAuth || createAuth.snapshot().epoch !== createEpoch;
  const created = await projects.createProject({
    name: input.name,
    instructions: input.instructions,
    ...(input.color ? { color: input.color } : {}),
    ...(input.localFolder ? { localFolder: input.localFolder } : {}),
  });
  if (!created) return false;
  if (identityChanged()) return true;
  if (input.files.length > 0 && !account.demo && account.auth) {
    const result = await (await import("../lib/projectFileUpload")).uploadFilesToProject({
      auth: createAuth,
      projectId: created.id,
      files: input.files,
      identityChanged,
    });
    if (result.aborted) return true;
    if (result.failed > 0) {
      const detail = result.errors
        .slice(0, 2)
        .map((item) => `${item.fileName}（${item.reason}）`)
        .join("、");
      const suffix = result.errors.length > 2 ? ` 等 ${result.failed} 个文件` : "";
      ui.toast(
        detail
          ? `文件上传失败：${detail}${suffix}，可在项目设置的「文件」中重新上传`
          : `有 ${result.failed} 个文件没有上传成功，可以在项目设置的「文件」里重新上传`,
        "error",
      );
    }
  }
  const moving = from?.sessionId ? session.sessions.find((x) => x.id === from.sessionId) : undefined;
  if (moving) void projects.moveSessionToProject(moving, created.id);
  else {
    // 新建项目后进项目主页（体验官 10-27：以前开一个项目内空白会话，看起来像回到了空首页）。
    navigation.setBoardOpen(false);
    projects.setProjectHome({ projectId: created.id, tab: "overview" });
  }
  return true;
}

async function reuseMediaTaskPrompt(
  job: { prompt?: string; sessionId?: string | null },
  mediaAuthEpoch: number | undefined,
  props: AppDialogsProps,
  actions: CentersOverlayActions,
): Promise<void> {
  const { account, ui, session } = props;
  const { authed, auth, authRef } = account;
  if (!authed || !auth || authRef.current !== auth || auth.snapshot().epoch !== mediaAuthEpoch) return;
  const draft = mediaTaskContinuationDraft(job, session.sessions);
  if (!draft) {
    try {
      await navigator.clipboard.writeText(job.prompt ?? "");
      if (authRef.current === auth && auth.snapshot().epoch === mediaAuthEpoch) {
        ui.toast("原会话暂不可用，已复制提示词；没有发送新任务。", "info");
      }
    } catch {
      if (authRef.current === auth && auth.snapshot().epoch === mediaAuthEpoch) {
        ui.toast("原会话暂不可用，请手动复制提示词。", "info");
      }
    }
    return;
  }
  session.selectSession(draft.sessionId);
  actions.setMediaTasksOpen(false);
  actions.setComposerPrefill({ text: draft.text, nonce: Date.now() });
}

function AppAccountDialogsHost(props: DialogHostProps) {
  const { ov, overlays, projectOverlays, account, ui, session, projects, navigation, changelog } = props;
  const { demo, authed, auth, user, refreshMe } = account;
  const { actions } = overlays;
  const openCurrentProjectSettings = () => {
    const pid = session.sessions.find((s) => s.id === session.activeId)?.projectId;
    const p = pid ? projects.projects.find((x) => x.id === pid) : null;
    if (!p) return;
    projectOverlays.actions.setUngroupedAssetsOpen(false);
    projectOverlays.actions.setProjectSettings(p);
  };
  return (
    <>
      {!demo && authed && auth && (
        <LazyBoundary fallback={null}>
          <PendingPaymentRecovery auth={auth} onPaid={refreshMe} />
        </LazyBoundary>
      )}
      {ov.settingsOpen && (
        <LazyBoundary fallback={<DialogFallback />}>
          <SettingsCenter
            preferencesRevision={ui.preferencesRevision}
            memorySession={demo || !auth ? undefined : {
              canOpen: (id) => session.sessions.some((s) => s.id === id),
              open: (id) => {
                if (!session.sessions.some((s) => s.id === id)) return;
                actions.setSubscribeOpenSignal(0);
                actions.setSettingsOpen(false);
                projects.setDraftProject(null);
                navigation.setBoardOpen(false);
                session.selectSession(id);
              },
            }}
            activeSessionId={session.activeId}
            agentId={session.agent.id}
            agents={session.myAgents}
            modelId={session.modelId}
            open={ov.settingsOpen}
            initialSection={ov.settingsSection}
            mobileInitialView={ov.settingsMobileLanding}
            auth={auth}
            user={user}
            theme={ui.theme}
            demo={demo}
            onClose={() => {
              actions.setSubscribeOpenSignal(0);
              actions.setSettingsOpen(false);
            }}
            onSetTheme={ui.setTheme}
            onRefreshMe={refreshMe}
            onPreferencesChange={navigation.applyConversationPreferences}
            feedbackContext={navigation.settingsFeedbackContext}
            onSwitchToManage={
              demo
                ? undefined
                : (tab) => {
                    actions.setSubscribeOpenSignal(0);
                    actions.setSettingsOpen(false);
                    navigation.openManage(tab);
                  }
            }
            onOpenHelp={demo ? undefined : navigation.openFeatureHelp}
            changelogVersion={changelog.version}
            onOpenChangelog={() => actions.setChangelogOpen(true)}
            onOpenRepo={demo ? undefined : navigation.openRepo}
            onOpenProjectSettings={openCurrentProjectSettings}
            subscribeOpenSignal={ov.subscribeOpenSignal}
            onSubscribeSignalConsumed={() => actions.setSubscribeOpenSignal(0)}
          />
        </LazyBoundary>
      )}
      {!demo && auth && ov.messageFeedbackMounted && (
        <LazyBoundary fallback={<DialogFallback />}>
          <MessageFeedbackDialog
            open={ov.messageFeedback !== null}
            auth={auth}
            sessionId={session.activeId ?? null}
            context={ov.messageFeedback}
            returnFocus={overlays.messageFeedbackTriggerRef.current}
            onOpenChange={(open) => {
              if (!open) actions.setMessageFeedback(null);
            }}
          />
        </LazyBoundary>
      )}
      {ov.changelogOpen && (
        <LazyBoundary fallback={<DialogFallback />}>
          <ChangelogDialog
            open={ov.changelogOpen}
            onOpenChange={actions.setChangelogOpen}
            data={changelog.data}
            loading={changelog.loading}
            error={changelog.error}
            onRetry={changelog.reload}
          />
        </LazyBoundary>
      )}
      {ov.orgOpen && (
        <LazyBoundary fallback={<DialogFallback />}>
          <OrgCenter
            open={ov.orgOpen}
            initialSection={ov.orgSection}
            auth={auth}
            user={user}
            onClose={() => actions.setOrgOpen(false)}
            onRefreshMe={refreshMe}
          />
        </LazyBoundary>
      )}
    </>
  );
}

function buildPaletteAgentCallbacks(
  demo: boolean,
  session: AppDialogsSessionProps,
  navigation: AppDialogsNavigationProps,
) {
  if (demo) return { agents: undefined, activeAgentId: undefined, onSelectAgent: undefined };
  return {
    agents: session.myAgents
      .filter((a) => a.ready !== false)
      .map((a) => ({ id: a.id, name: a.name, description: a.description })),
    activeAgentId: session.agent.id,
    onSelectAgent: (id: string) => {
      const target = session.myAgents.find((x) => x.id === id && x.ready !== false);
      if (!target) return;
      if (session.activeId && target.id !== session.agent.id) session.chat.switchAgent(session.activeId, target.id);
      session.onClearExpertTeam?.();
      session.setAgent(target);
      session.setChatError(null);
      navigation.setBoardOpen(false);
    },
  };
}

function buildPaletteActionCallbacks(props: DialogHostProps) {
  const { overlays, projectOverlays, account, ui, session, navigation } = props;
  const { actions } = overlays;
  const base = {
    onOpenSettings: navigation.openSettings
      ? () => navigation.openSettings?.("preferences")
      : () => actions.setSettingsOpen(true),
    onToggleTheme: ui.onToggleTheme ?? (() => ui.setTheme((t) => (t === "dark" ? "light" : "dark"))),
    onCreateProject: (name?: string) => {
      if (!account.demo && !name && triggerDesktopShellAction("open-folder-project")) return;
      projectOverlays.actions.setCreateProjectFrom(name ? { title: name } : {});
    },
  };
  if (account.demo) return base;
  return {
    ...base,
    onOpenLibrary: navigation.openLibrary ? () => navigation.openLibrary?.() : undefined,
    onOpenBoard: isTaskboardEnabled() ? () => navigation.setBoardOpen(true) : undefined,
    onOpenSites:
      navigation.openSites && isSitesFeatureEnabled()
        ? () => navigation.openSites?.(null)
        : undefined,
    onOpenExperts: navigation.openExperts ? () => navigation.openExperts?.() : undefined,
    onOpenCluster: navigation.openCluster ? () => navigation.openCluster?.() : undefined,
    sites: isSitesFeatureEnabled() ? navigation.sites : undefined,
    onOpenSite:
      navigation.openSites && isSitesFeatureEnabled()
        ? (slug: string) => navigation.openSites?.(slug)
        : undefined,
    onOpenManage: (tab: ManageTab) => navigation.openManage(tab),
    onOpenGoal: navigation.onOpenGoal,
    onFindInSession: session.wsMessages.length > 0 ? navigation.onFindInSession : undefined,
    onShareSession: session.chatViewActiveId ? () => actions.setShareOpen(true) : undefined,
    onOpenInbox: () => actions.setInboxOpen(true),
    onCompactSession: session.onCompactSession,
    onOpenContextHealth: session.onContextHealthOpenChange
      ? () => session.onContextHealthOpenChange?.(true)
      : undefined,
  };
}

function AppCommandPaletteHost(props: DialogHostProps) {
  const { ov, overlays, projectOverlays, account, session, projects, navigation, palette } = props;
  if (!ov.paletteMounted) return null;
  const { actions } = overlays;
  const { demo } = account;
  const agentSelection = buildPaletteAgentCallbacks(demo, session, navigation);
  const actionCallbacks = buildPaletteActionCallbacks(props);
  const activeSession = session.chatViewActiveId
    ? (session.sessions.find((x) => x.id === session.chatViewActiveId) ?? null)
    : null;
  const executionEnv: ExecutionEnv = demo ? "cloud" : (session.chat.execution?.executionEnv ?? "cloud");
  const handleSelectPaletteModel = session.selectModel
    ? (modelId: string) => {
        if (executionEnv === "desktop" && !isModelIdRemotePool(modelId, session.models)) {
          props.ui.toast("该模型仅云端可用，请换用本机支持的模型或在云端继续。", "info");
          return;
        }
        session.selectModel?.(modelId);
      }
    : undefined;
  return (
    <LazyBoundary fallback={null}>
      <CommandPalette
        open={ov.paletteOpen}
        onOpenChange={actions.setPaletteOpen}
        userId={palette.userId}
        projects={projects.projects}
        sessions={session.sessions}
        currentProjectId={resolvePaletteCurrentProjectId(projects, session, navigation)}
        onProjectHome={Boolean(projects.homeProject)}
        activeSession={activeSession}
        searchMessages={palette.searchMessages}
        searchAssets={palette.searchAssets}
        onOpenProject={(projectId, tab) => {
          if (!projects.projects.some((x) => x.id === projectId)) return;
          projects.setPendingRouteProject(null);
          navigation.setBoardOpen(false);
          projects.setProjectHome({ projectId, tab: tab ?? "overview" });
        }}
        onOpenSession={(id) => {
          projects.setDraftProject(null);
          navigation.setBoardOpen(false);
          session.selectSession(id);
        }}
        onOpenUngroupedAssets={() => {
          projectOverlays.actions.setProjectSettings(null);
          projectOverlays.actions.setUngroupedAssetsOpen(true);
        }}
        onNewSession={() => {
          navigation.setBoardOpen(false);
          session.handleNew();
        }}
        onNewSessionInProject={(projectId) => {
          navigation.setBoardOpen(false);
          session.newSessionInProject(projectId);
        }}
        onMoveSession={(sess, projectId) => void projects.moveSessionToProject(sess, projectId)}
        isSending={(id) => !demo && session.chat.isSending(id)}
        liveTerminal={session.liveTerminal}
        sessionNeedsYou={session.sessionNeedsYou}
        unreadIds={session.unreadIds}
        swarmSessionIds={session.swarmSessionIds}
        onMarkRead={session.onMarkRead}
        models={session.models}
        activeModelId={session.modelId}
        onSelectModel={handleSelectPaletteModel}
        executionEnv={executionEnv}
        onOpenQuickAsk={navigation.onOpenQuickAsk}
        onTogglePane={navigation.onTogglePane}
        onToggleSwarm={navigation.onToggleSwarm}
        swarmModeActive={navigation.swarmModeActive}
        onOpenSwarmBoard={navigation.onOpenSwarmBoard}
        {...agentSelection}
        {...actionCallbacks}
      />
    </LazyBoundary>
  );
}

function AppProjectDialogsHost(props: DialogHostProps) {
  const { pov, projectOverlays, account, session, projects, navigation } = props;
  const { actions } = projectOverlays;
  const projectSettingsOpen = pov.projectSettings !== null || pov.ungroupedAssetsOpen;
  return (
    <>
      {pov.projectArchiveMounted && (
        <LazyBoundary fallback={<DialogFallback />}>
          <ProjectArchiveDialog
            open={pov.projectArchiveOpen}
            onOpenChange={actions.setProjectArchiveOpen}
            archived={projects.projects.filter((p) => p.archivedAt)}
            loadDeleted={projects.listDeletedProjects}
            onUnarchive={(p) => projects.setProjectArchived(p, false)}
            onRestore={projects.restoreProject}
          />
        </LazyBoundary>
      )}
      {pov.saveToProjectMounted && (
        <LazyBoundary fallback={<DialogFallback />}>
          <SaveToProjectDialog
            request={pov.saveToProject}
            onClose={() => actions.setSaveToProject(null)}
            currentAuth={() => account.authRef.current}
            prepareBoard={projects.prepareProjectBoard}
            onShowSurface={(surface) => {
              projects.setProjectHome(null);
              navigation.setBoardOpen(false);
              navigation.openManage(surface);
            }}
          />
        </LazyBoundary>
      )}
      {pov.createProjectMounted && (
        <LazyBoundary fallback={<DialogFallback />}>
          <CreateProjectDialog
            open={pov.createProjectFrom !== null}
            onOpenChange={(o) => {
              if (!o) actions.setCreateProjectFrom(null);
            }}
            fromSessionTitle={pov.createProjectFrom?.sessionId ? (pov.createProjectFrom.title ?? "") : null}
            initialName={
              pov.createProjectFrom && !pov.createProjectFrom.sessionId
                ? (pov.createProjectFrom.title ?? null)
                : null
            }
            onSubmit={(input) => submitCreateProjectDialog(input, pov.createProjectFrom, props)}
          />
        </LazyBoundary>
      )}
      {pov.projectSettingsMounted && (
        <LazyBoundary fallback={<DialogFallback />}>
          <ProjectSettingsDialog
            project={pov.projectSettings}
            assetsOnly={pov.ungroupedAssetsOpen}
            open={projectSettingsOpen}
            onClose={() => {
              actions.setProjectSettings(null);
              actions.setUngroupedAssetsOpen(false);
            }}
            onSave={async (patch) => {
              if (!pov.projectSettings) return;
              await projects.updateProject(pov.projectSettings.id, patch);
            }}
            demo={account.demo}
            auth={account.auth}
            authSession={account.authRef.current}
            sessions={session.sessions}
            onOpenSession={(sessionId) => {
              actions.setProjectSettings(null);
              actions.setUngroupedAssetsOpen(false);
              navigation.setBoardOpen(false);
              session.selectSession(sessionId);
            }}
          />
        </LazyBoundary>
      )}
    </>
  );
}

function AppSessionDialogsHost(props: DialogHostProps) {
  const { ov, overlays, account, ui, session, projects, navigation, inbox, repo, liveMediaJob } = props;
  const { actions } = overlays;
  const { demo, auth, user } = account;
  const mediaAuthEpoch = auth?.snapshot().epoch;
  return (
    <>
      {session.contextHealthOpen && session.onContextHealthOpenChange && (
        <LazyBoundary fallback={null}>
          <ContextHealthPopover
            open={session.contextHealthOpen}
            onOpenChange={session.onContextHealthOpenChange}
            pressure={session.activeSess?._contextPressure ?? null}
            compacting={Boolean(
              session.activeSess?._compactingManual || session.activeSess?._turnStatus === "compacting",
            )}
            canCompact={Boolean(session.activeId && !demo && session.onCompactSession)}
            onCompact={session.onCompactSession}
            onStartNewSession={demo ? undefined : session.handleNew}
            onOpenManageMemory={demo ? undefined : () => navigation.openManage("memory")}
          />
        </LazyBoundary>
      )}
      {ov.inboxMounted && (
        <LazyBoundary fallback={<DialogFallback />}>
          <InboxDialog
            key={`inbox:${user?.id ?? "none"}:${mediaAuthEpoch ?? -1}`}
            refreshRevision={inbox.revision}
            open={ov.inboxOpen}
            auth={auth}
            unreadByCategory={inbox.unreadByCategory}
            onClose={() => actions.setInboxOpen(false)}
            onUnreadChange={inbox.refreshUnread}
            onAskAssistant={(prompt) => {
              actions.setInboxOpen(false);
              navigation.setBoardOpen(false);
              projects.setProjectHome(null);
              actions.setComposerPrefill({ text: prompt, nonce: Date.now() });
            }}
          />
        </LazyBoundary>
      )}
      {!demo && ov.mediaTasksOpen && (
        <LazyBoundary fallback={<DialogFallback />}>
          <MediaTaskCenter
            open={ov.mediaTasksOpen}
            auth={auth}
            liveJob={liveMediaJob}
            onOpenChange={actions.setMediaTasksOpen}
            onReusePrompt={(job) => reuseMediaTaskPrompt(job, mediaAuthEpoch, props, actions)}
          />
        </LazyBoundary>
      )}
      {!demo && ov.shareOpen && (
        <LazyBoundary fallback={<DialogFallback />}>
          <ShareDialog
            open={ov.shareOpen}
            onOpenChange={actions.setShareOpen}
            messages={session.wsMessages}
            sending={session.sending}
            title={session.activeSess?.title}
            agentName={session.agent.name || "助手"}
            auth={auth}
            sessionId={session.activeId}
          />
        </LazyBoundary>
      )}
      {ov.repoModalMounted && (
        <LazyBoundary fallback={<DialogFallback />}>
          <GithubRepoModal
            open={ov.repoModalOpen}
            auth={auth}
            sessionId={session.activeId}
            selection={repo.selection}
            onClose={() => actions.setRepoModalOpen(false)}
            onConfirm={repo.confirm}
            onUnbind={repo.unbind}
            onAccountUnlinked={repo.refresh}
            toast={ui.toast}
          />
        </LazyBoundary>
      )}
    </>
  );
}

export const AppDialogs = memo(function AppDialogs(props: AppDialogsProps) {
  const ov = useSyncExternalStore(
    props.overlays.store.subscribe,
    props.overlays.store.getSnapshot,
    props.overlays.store.getSnapshot,
  );
  const pov = useSyncExternalStore(
    props.projectOverlays.store.subscribe,
    props.projectOverlays.store.getSnapshot,
    props.projectOverlays.store.getSnapshot,
  );
  const hostProps: DialogHostProps = { ...props, ov, pov };
  return (
    <>
      <AppAccountDialogsHost {...hostProps} />
      <AppCommandPaletteHost {...hostProps} />
      <AppProjectDialogsHost {...hostProps} />
      <AppSessionDialogsHost {...hostProps} />
      {ov.featureHelpTopic !== null && (
        <LazyBoundary fallback={<DialogFallback />}>
          <FeatureHelpModal
            open={ov.featureHelpTopic !== null}
            topicId={ov.featureHelpTopic}
            onOpenChange={(open) => {
              if (!open) props.overlays.actions.setFeatureHelpTopic(null);
            }}
          />
        </LazyBoundary>
      )}
    </>
  );
});

/** Lazy-chunk entry adapter so `useAppDialogsProps` stays out of the first-screen entry bundle. */
export const AppDialogsAdapter = memo(function AppDialogsAdapter(input: AppDialogsPropsInput) {
  return <AppDialogs {...buildAppDialogsProps(input)} />;
});
