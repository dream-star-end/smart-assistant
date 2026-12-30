import type {
  AppDialogsAccountProps,
  AppDialogsChangelogProps,
  AppDialogsInboxProps,
  AppDialogsLiveMediaJob,
  AppDialogsNavigationProps,
  AppDialogsPaletteProps,
  AppDialogsProjectsProps,
  AppDialogsProps,
  AppDialogsRepoProps,
  AppDialogsSessionProps,
  AppDialogsUiProps,
} from "../components/AppDialogs";
import type { useAppNavigationActions } from "./useAppNavigationActions";
import type { useCentersOverlayState, useProjectOverlayState } from "./useCentersOverlayState";
import type { useChatProjects } from "./useChatProjects";
import type { useSessionList } from "./useSessionList";
import type { useSessionModelAndCollab } from "./useSessionModelAndCollab";
import type { useSwarmBoard } from "./useSwarmUi";

export type AppDialogsPropsInput = {
  sessionGoalsEnabled: boolean;
  account: AppDialogsAccountProps;
  ui: AppDialogsUiProps;
  session: Omit<AppDialogsSessionProps, "selectModel" | "onCompactSession">;
  projects: Pick<
    AppDialogsProjectsProps,
    "projects" | "homeProject" | "draftProjectId" | "setDraftProject" | "setProjectHome" | "setPendingRouteProject" | "prepareProjectBoard"
  >;
  workspace: Pick<
    AppDialogsNavigationProps,
    | "boardOpen"
    | "setBoardOpen"
    | "setBoardOpenState"
    | "sitesOpen"
    | "libraryOpen"
    | "expertsOpen"
    | "pluginsSkillsOpen"
    | "automationsOpen"
    | "memoryOpen"
    | "clusterOpen"
    | "orgOpen"
    | "sites"
    | "openLibrary"
    | "openCluster"
    | "openSettings"
    | "onTogglePane"
    | "onFindInSession"
  >;
  inbox: AppDialogsInboxProps;
  repo: AppDialogsRepoProps;
  liveMediaJob: AppDialogsLiveMediaJob;
  overlays: ReturnType<typeof useCentersOverlayState>;
  projectOverlays: ReturnType<typeof useProjectOverlayState>;
  modelCollab: ReturnType<typeof useSessionModelAndCollab>;
  chatProjects: ReturnType<typeof useChatProjects>;
  sessionList: ReturnType<typeof useSessionList>;
  navActions: ReturnType<typeof useAppNavigationActions>;
  palette: {
    paletteUserId: string | null;
    paletteSearchMessages: AppDialogsPaletteProps["searchMessages"];
    paletteSearchAssets: AppDialogsPaletteProps["searchAssets"];
  };
  changelog: {
    data: AppDialogsChangelogProps["data"];
    loading: boolean;
    error: string | null;
    latestVersion: string | null;
    reload: () => void;
  };
  gated: boolean;
  openSites: (slug?: string | null) => void;
  openExperts: () => void;
  swarmUi: ReturnType<typeof useSwarmBoard>;
  swarmSupported: boolean;
  swarmMode: boolean;
  toggleSwarmMode: () => void;
  handleCompactSession: () => Promise<void>;
};

export function buildAppDialogsProps(input: AppDialogsPropsInput): AppDialogsProps {
  const {
    account,
    ui,
    session,
    projects,
    workspace,
    inbox,
    repo,
    liveMediaJob,
    overlays,
    projectOverlays,
    modelCollab,
    chatProjects,
    sessionList,
    navActions,
    palette,
    changelog,
    gated,
    openSites,
    openExperts,
    swarmUi,
    swarmSupported,
    swarmMode,
    toggleSwarmMode,
    handleCompactSession,
  } = input;
  const { demo } = account;
  const latestCard = swarmUi.latestCard;
  return {
    overlays: overlays.controller,
    projectOverlays: projectOverlays.controller,
    account,
    ui,
    session: {
      ...session,
      selectModel: modelCollab.selectModel,
      onCompactSession:
        demo || gated || !session.activeId ? undefined : () => void handleCompactSession(),
    },
    projects: {
      ...projects,
      createProject: chatProjects.createProject,
      listDeletedProjects: chatProjects.listDeletedProjects,
      restoreProject: chatProjects.restoreProject,
      setProjectArchived: chatProjects.setProjectArchived,
      updateProject: chatProjects.updateProject,
      moveSessionToProject: sessionList.moveSessionToProject,
    },
    navigation: {
      ...workspace,
      applyConversationPreferences: navActions.applyConversationPreferences,
      openManage: navActions.openManage,
      openRepo: navActions.openRepo,
      openSites: demo ? undefined : (slug) => openSites(slug ?? null),
      openExperts: demo ? undefined : openExperts,
      openTutorial: navActions.openTutorial,
      openFeatureHelp: navActions.openFeatureHelp,
      settingsFeedbackContext: navActions.settingsFeedbackContext,
      onToggleSwarm: !demo && swarmSupported ? toggleSwarmMode : undefined,
      swarmModeActive: swarmMode,
      onOpenSwarmBoard: latestCard
        ? () =>
            swarmUi.openBoard({
              snapshot: latestCard.snapshot,
              cardId: latestCard.messageId,
              blockId: latestCard.blockId,
            })
        : undefined,
      onOpenQuickAsk: gated
        ? undefined
        : () => overlays.setQuickAsk((s) => ({ ...s, open: true, mounted: true })),
      onOpenGoal: !input.sessionGoalsEnabled || demo
        ? undefined
        : () => {
            workspace.setBoardOpen(false);
            overlays.requestGoalIntent();
          },
    },
    palette: {
      userId: palette.paletteUserId,
      searchAssets: palette.paletteSearchAssets,
      searchMessages: palette.paletteSearchMessages,
    },
    inbox,
    changelog: {
      data: changelog.data,
      loading: changelog.loading,
      error: changelog.error,
      version: changelog.latestVersion,
      reload: changelog.reload,
    },
    repo,
    liveMediaJob,
  };
}
