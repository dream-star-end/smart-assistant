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
  | "newSessionInProject" | "prepareProjectBoard" | "projects" | "refreshMe" | "refreshMyAgents"
  | "repo" | "selectSession" | "sending" | "sessions" | "setAgent" | "setAuthMode" | "setBoardOpen"
  | "setBoardOpenState" | "setChatError" | "setDraftProject" | "setMyAgents" | "setPendingRouteProject"
  | "setProjectHome" | "setTheme" | "setView" | "sitesOpen" | "libraryOpen" | "pluginsSkillsOpen" | "automationsOpen" | "theme" | "toast" | "user" | "wsMessages"
  | "liveTerminal" | "sessionNeedsYou" | "unreadIds" | "swarmSessionIds" | "onMarkRead"
  | "contextHealthOpen" | "onContextHealthOpenChange"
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
  chatGptProxyEnabled: boolean;
  gated: boolean;
  openSites: (slug?: string | null) => void;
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
    chatGptProxyOpen: overlays.chatGptProxyOpen,
    inboxMounted: overlays.inboxMounted,
    inboxOpen: overlays.inboxOpen,
    manageAutoAuthorizePluginSlug: overlays.manageAutoAuthorizePluginSlug,
    manageOpen: overlays.manageOpen,
    manageTab: overlays.manageTab,
    marketplaceBrowseKind: overlays.marketplaceBrowseKind,
    marketplaceOpen: overlays.marketplaceOpen,
    marketplaceTab: overlays.marketplaceTab,
    mediaTasksOpen: overlays.mediaTasksOpen,
    messageFeedback: overlays.messageFeedback,
    messageFeedbackMounted: overlays.messageFeedbackMounted,
    messageFeedbackTriggerRef: overlays.messageFeedbackTriggerRef,
    orgOpen: overlays.orgOpen,
    orgSection: overlays.orgSection,
    paletteMounted: overlays.paletteMounted,
    paletteOpen: overlays.paletteOpen,
    pickerOpen: overlays.pickerOpen,
    repoModalMounted: overlays.repoModalMounted,
    repoModalOpen: overlays.repoModalOpen,
    settingsOpen: overlays.settingsOpen,
    settingsSection: overlays.settingsSection,
    shareOpen: overlays.shareOpen,
    subscribeOpenSignal: overlays.subscribeOpenSignal,
    setChatGptProxyOpen: overlays.setChatGptProxyOpen,
    setComposerPrefill: overlays.setComposerPrefill,
    setInboxOpen: overlays.setInboxOpen,
    setManageAutoAuthorizePluginSlug: overlays.setManageAutoAuthorizePluginSlug,
    setManageOpen: overlays.setManageOpen,
    setManageTab: overlays.setManageTab,
    setMarketplaceOpen: overlays.setMarketplaceOpen,
    setMarketplaceTab: overlays.setMarketplaceTab,
    setMediaTasksOpen: overlays.setMediaTasksOpen,
    setMessageFeedback: overlays.setMessageFeedback,
    setOrgOpen: overlays.setOrgOpen,
    setPaletteOpen: overlays.setPaletteOpen,
    setPickerOpen: overlays.setPickerOpen,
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
    palette, chatGptProxyEnabled, gated, openSites, swarmUi,
    swarmSupported, swarmMode, toggleSwarmMode, handleCompactSession,
    ...rest
  } = input;
  const latestCard = swarmUi.latestCard;
  return {
    ...rest,
    ...buildOverlayDialogFields(overlays, projectOverlays),
    chatGptProxyEnabled,
    applyConversationPreferences: navActions.applyConversationPreferences,
    openManage: navActions.openManage,
    openMarketplace: navActions.openMarketplace,
    openRepo: navActions.openRepo,
    openSites: rest.demo ? undefined : (slug) => openSites(slug ?? null),
    openTutorial: navActions.openTutorial,
    settingsFeedbackContext: navActions.settingsFeedbackContext,
    collabAsDefault: modelCollab.collabAsDefault,
    collabMode: modelCollab.collabMode,
    collabSaveError: modelCollab.collabSaveError,
    collabUi: modelCollab.collabUi,
    persistCollab: modelCollab.persistCollab,
    selectModel: modelCollab.selectModel,
    setCollabAsDefault: modelCollab.setCollabAsDefault,
    setCollabMode: modelCollab.setCollabMode,
    setTeamMode: modelCollab.setTeamMode,
    teamMode: modelCollab.teamMode,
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
    onCompactSession:
      rest.demo || gated || !rest.activeId ? undefined : () => void handleCompactSession(),
  };
}
