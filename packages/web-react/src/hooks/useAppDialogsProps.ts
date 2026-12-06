import type { AppDialogsProps } from "../components/AppDialogs";
import type { useAppNavigationActions } from "./useAppNavigationActions";
import type { useCentersOverlayState, useProjectOverlayState } from "./useCentersOverlayState";
import type { useChatProjects } from "./useChatProjects";
import type { useSessionList } from "./useSessionList";
import type { useSessionModelAndCollab } from "./useSessionModelAndCollab";
import type { useSwarmBoard } from "./useSwarmUi";

export type AppDialogsPropsInput = Pick<
  AppDialogsProps,
  | "preferencesRevision" | "inboxRevision" | "activeId" | "activeSess" | "agent" | "auth" | "authRef"
  | "authed" | "boardOpen" | "chat" | "chatViewActiveId" | "demo" | "draftProjectId" | "handleNew"
  | "homeProject" | "inbox" | "liveMediaJob" | "modelId" | "models" | "myAgents" | "newSession"
  | "newSessionInProject" | "prepareProjectBoard" | "projects" | "refreshMe"
  | "repo" | "selectSession" | "sending" | "sessions" | "setAgent" | "setAuthMode" | "setBoardOpen"
  | "setBoardOpenState" | "setChatError" | "setDraftProject" | "setPendingRouteProject"
  | "setProjectHome" | "setTheme" | "setView" | "sitesOpen" | "libraryOpen" | "expertsOpen" | "pluginsSkillsOpen" | "automationsOpen" | "memoryOpen" | "theme" | "toast" | "user" | "wsMessages"
  | "liveTerminal" | "sessionNeedsYou" | "unreadIds" | "swarmSessionIds" | "onMarkRead"
  | "contextHealthOpen" | "onContextHealthOpenChange" | "onClearExpertTeam"
> & {
  overlays: ReturnType<typeof useCentersOverlayState>;
  projectOverlays: ReturnType<typeof useProjectOverlayState>;
  modelCollab: ReturnType<typeof useSessionModelAndCollab>;
  chatProjects: ReturnType<typeof useChatProjects>;
  sessionList: ReturnType<typeof useSessionList>;
  navActions: ReturnType<typeof useAppNavigationActions>;
  palette: {
    paletteUserId: string | null;
    paletteSearchMessages: AppDialogsProps["paletteSearchMessages"];
    paletteSearchAssets: AppDialogsProps["paletteSearchAssets"];
  };
  changelog: {
    data: AppDialogsProps["changelogData"];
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

function buildOverlayDialogFields(
  overlays: AppDialogsPropsInput["overlays"],
  projectOverlays: AppDialogsPropsInput["projectOverlays"],
) {
  return {
    changelogOpen: overlays.changelogOpen,
    inboxMounted: overlays.inboxMounted,
    inboxOpen: overlays.inboxOpen,
    mediaTasksOpen: overlays.mediaTasksOpen,
    messageFeedback: overlays.messageFeedback,
    messageFeedbackMounted: overlays.messageFeedbackMounted,
    messageFeedbackTriggerRef: overlays.messageFeedbackTriggerRef,
    orgOpen: overlays.orgOpen,
    orgSection: overlays.orgSection,
    paletteMounted: overlays.paletteMounted,
    paletteOpen: overlays.paletteOpen,
    repoModalMounted: overlays.repoModalMounted,
    repoModalOpen: overlays.repoModalOpen,
    settingsOpen: overlays.settingsOpen,
    settingsSection: overlays.settingsSection,
    settingsMobileLanding: overlays.settingsMobileLanding,
    shareOpen: overlays.shareOpen,
    subscribeOpenSignal: overlays.subscribeOpenSignal,
    setChangelogOpen: overlays.setChangelogOpen,
    setComposerPrefill: overlays.setComposerPrefill,
    setInboxOpen: overlays.setInboxOpen,
    setMediaTasksOpen: overlays.setMediaTasksOpen,
    setMessageFeedback: overlays.setMessageFeedback,
    setOrgOpen: overlays.setOrgOpen,
    setPaletteOpen: overlays.setPaletteOpen,
    setRepoModalOpen: overlays.setRepoModalOpen,
    setSettingsOpen: overlays.setSettingsOpen,
    setShareOpen: overlays.setShareOpen,
    setSubscribeOpenSignal: overlays.setSubscribeOpenSignal,
    createProjectFrom: projectOverlays.createProjectFrom,
    createProjectMounted: projectOverlays.createProjectMounted,
    projectArchiveMounted: projectOverlays.projectArchiveMounted,
    projectArchiveOpen: projectOverlays.projectArchiveOpen,
    projectSettings: projectOverlays.projectSettings,
    projectSettingsMounted: projectOverlays.projectSettingsMounted,
    projectSettingsOpen: projectOverlays.projectSettingsOpen,
    saveToProject: projectOverlays.saveToProject,
    saveToProjectMounted: projectOverlays.saveToProjectMounted,
    ungroupedAssetsOpen: projectOverlays.ungroupedAssetsOpen,
    setCreateProjectFrom: projectOverlays.setCreateProjectFrom,
    setProjectArchiveOpen: projectOverlays.setProjectArchiveOpen,
    setProjectSettings: projectOverlays.setProjectSettings,
    setSaveToProject: projectOverlays.setSaveToProject,
    setUngroupedAssetsOpen: projectOverlays.setUngroupedAssetsOpen,
  };
}

export function buildAppDialogsProps(input: AppDialogsPropsInput): AppDialogsProps {
  const {
    overlays, projectOverlays, modelCollab, chatProjects, sessionList, navActions,
    palette, changelog, gated, openSites, openExperts, swarmUi,
    swarmSupported, swarmMode, toggleSwarmMode, handleCompactSession,
    ...rest
  } = input;
  const latestCard = swarmUi.latestCard;
  return {
    ...rest,
    ...buildOverlayDialogFields(overlays, projectOverlays),
    changelogData: changelog.data,
    changelogLoading: changelog.loading,
    changelogError: changelog.error,
    changelogVersion: changelog.latestVersion,
    reloadChangelog: changelog.reload,
    applyConversationPreferences: navActions.applyConversationPreferences,
    openManage: navActions.openManage,
    openRepo: navActions.openRepo,
    openSites: rest.demo ? undefined : (slug) => openSites(slug ?? null),
    openExperts: rest.demo ? undefined : openExperts,
    openTutorial: navActions.openTutorial,
    settingsFeedbackContext: navActions.settingsFeedbackContext,
    selectModel: modelCollab.selectModel,
    createProject: chatProjects.createProject,
    listDeletedProjects: chatProjects.listDeletedProjects,
    restoreProject: chatProjects.restoreProject,
    setProjectArchived: chatProjects.setProjectArchived,
    updateProject: chatProjects.updateProject,
    moveSessionToProject: sessionList.moveSessionToProject,
    paletteSearchAssets: palette.paletteSearchAssets,
    paletteSearchMessages: palette.paletteSearchMessages,
    paletteUserId: palette.paletteUserId,
    onToggleSwarm: !rest.demo && swarmSupported ? toggleSwarmMode : undefined,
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
    onOpenGoal: rest.demo
      ? undefined
      : () => {
          rest.setBoardOpen(false);
          overlays.requestGoalIntent();
        },
    onCompactSession:
      rest.demo || gated || !rest.activeId ? undefined : () => void handleCompactSession(),
  };
}
