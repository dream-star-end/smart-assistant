import { createLazyApiDomain } from "./lazyDomain";

type IntegrationsLazyImpl = typeof import("./integrationsLazyImpl").integrationsLazyImpl;
type IntegrationsConfirmApiImpl =
  typeof import("./integrationsConfirmApiImpl").integrationsConfirmApiImpl;
type AdminMarketplaceApi = Pick<
  typeof import("./admin").adminApi,
  | "adminMarketplacePending"
  | "adminMarketplaceAiReviews"
  | "adminMarketplaceReview"
  | "adminMarketplaceReviewBatch"
  | "adminMarketplaceRevoke"
  | "setMarketplaceFeatured"
>;

const LITERATURE_AND_MARKETPLACE_KEYS: readonly (keyof IntegrationsLazyImpl)[] = [
  "getLiteratureSetupCapability", "startLiteratureSetup", "getLiteratureSetup", "getLiteratureSetupImage",
  "answerLiteratureSetup", "cancelLiteratureSetup", "downloadLiteratureArtifact", "literatureArtifactMeta",
  "searchMarketplace", "getMarketplaceRevision", "getMarketplaceDetail", "installMarketplace",
  "updateMarketplaceInstallAgents", "listMarketplaceInstalled", "uninstallMarketplace", "publishMarketplace",
  "publishMarketplaceAgent", "publishMarketplaceConnector", "listMarketplaceMyPublishes",
  "withdrawMarketplacePublish", "unlistMarketplaceListing", "listMyAgents",
];

const INBOX_AND_CONNECTOR_KEYS: readonly (keyof IntegrationsLazyImpl)[] = [
  "getInboxUnreadCount", "getInboxUnreadSnapshot",
  "listInboxMessages", "markInboxRead", "markInboxUnread", "appealContentStrike", "markAllInboxRead",
  "startGithubOAuth", "getGithubLink", "unlinkGithub", "listGithubRepos",
  "listGithubBranches", "getRepoSelection", "putRepoSelection", "deleteRepoSelection",
  "getConnectors", "bindConnector", "startConnectorOAuth", "renameConnector", "deleteConnector",
  "getDeclarativeCatalog", "getDeclarativeConnections", "getDeclarativeManagement",
  "bindDeclarativeConnector", "startDeclarativeOauth", "unbindDeclarativeConnector",
];

const PLUGIN_SETUP_AND_AUTOMATION_KEYS: readonly (keyof IntegrationsLazyImpl)[] = [
  "getLocalPlugins", "getPluginManagement", "startKnowledgePlanetSetup", "getKnowledgePlanetSetup",
  "getKnowledgePlanetSetupQr", "cancelKnowledgePlanetSetup", "startWeiboSetup", "getWeiboSetup",
  "getWeiboSetupQr", "cancelWeiboSetup", "startZhihuSetup", "getZhihuSetup",
  "getZhihuSetupQr", "cancelZhihuSetup", "startBiliAccountSetup", "getBiliAccountSetup",
  "getBiliAccountSetupQr", "cancelBiliAccountSetup", "startDouyinSetup", "getDouyinSetup",
  "getDouyinSetupQr", "cancelDouyinSetup", "revokePluginAccount", "setPluginWriteAccess",
  "setPluginWritePreapproval", "getKnowledgePlanetAutomation", "setKnowledgePlanetAutomation",
  "listKnowledgePlanetAutomationGroups", "createKnowledgePlanetAutomationRulesBatch",
  "createKnowledgePlanetAutomationRule", "patchKnowledgePlanetAutomationRule",
  "deleteKnowledgePlanetAutomationRule",
];

const integrationsLazyProxy = createLazyApiDomain<IntegrationsLazyImpl>(
  () => import("./integrationsLazyImpl").then((m) => m.integrationsLazyImpl),
  [
    ...LITERATURE_AND_MARKETPLACE_KEYS,
    ...INBOX_AND_CONNECTOR_KEYS,
    ...PLUGIN_SETUP_AND_AUTOMATION_KEYS,
  ],
);

const adminMarketplaceProxy = createLazyApiDomain<AdminMarketplaceApi>(
  () => import("./admin").then((m) => m.adminApi),
  [
    "adminMarketplacePending",
    "adminMarketplaceAiReviews",
    "adminMarketplaceReview",
    "adminMarketplaceReviewBatch",
    "adminMarketplaceRevoke",
    "setMarketplaceFeatured",
  ],
);

const integrationsConfirmProxy = createLazyApiDomain<IntegrationsConfirmApiImpl>(
  () => import("./integrationsConfirmApiImpl").then((m) => m.integrationsConfirmApiImpl),
  ["getConnectorConfirmation", "decideConnectorConfirmation"],
);

/**
 * api: marketplace, inbox, GitHub link and repo selection, connectors, local/managed
 * plugins, and Knowledge Planet automation.
 *
 * All methods forward via lazy dynamic imports to keep them out of the entry static closure.
 */
export const integrationsApi = {
  ...integrationsLazyProxy,
  ...adminMarketplaceProxy,
  ...integrationsConfirmProxy,
};
