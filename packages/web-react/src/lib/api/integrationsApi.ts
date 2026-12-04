import type { AuthSession } from "../types";
import { callWithRefresh, bearerHeaders, jsonOrThrow } from "./http";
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
 * Only `getInboxUnreadCount` (boot polling) stays inline; all secondary center domains
 * forward via lazy dynamic imports to keep them out of the first-screen static closure.
 */
export const integrationsApi = {
  ...integrationsLazyProxy,
  ...adminMarketplaceProxy,
  ...integrationsConfirmProxy,

  /** 仅未读数（GET /api/me/messages/unread_count，Bearer）。铃铛红点轮询用，轻量。 */
  getInboxUnreadCount: (a: AuthSession): Promise<number> =>
    jsonOrThrow<{ unread_count: number }>(
      callWithRefresh(a, (t) =>
        fetch("/api/me/messages/unread_count", {
          credentials: "include",
          headers: bearerHeaders(t),
        }),
      ),
    ).then((b) => b.unread_count),
};
