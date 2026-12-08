/**
 * api: chat projects and project assets, uploads and signed media, plans / orders / subscriptions.
 *
 * All methods delegate through `createLazyApiDomain` to `projectsLazyImpl` so endpoint strings,
 * payload adapters, and `orgBilling` stay out of the entry static closure while preserving
 * `api.<method>` identity and `AuthEpochStaleError` safety.
 */
import { createLazyApiDomain } from "./lazyDomain";

type ProjectsLazyImpl = typeof import("./projectsLazyImpl").projectsLazyImpl;

const projectsLazyProxy = createLazyApiDomain<ProjectsLazyImpl>(
  () => import("./projectsLazyImpl").then((m) => m.projectsLazyImpl),
  [
    "listChatProjects",
    "uploadFile",
    "mediaSign",
    "getMySubscription",
    "createChatProject",
    "patchChatProject",
    "deleteChatProject",
    "listDeletedChatProjects",
    "restoreChatProject",
    "searchProjectAssets",
    "listProjectAssets",
    "createProjectAsset",
    "patchProjectAsset",
    "listProjectAssetVersions",
    "restoreProjectAssetVersion",
    "deleteProjectAsset",
    "fetchSignedMedia",
    "listPlans",
    "createHupiOrder",
    "getOrder",
    "listSubscriptionPlans",
    "listOrgPlansPublic",
    "subscribe",
    "upgradeSubscription",
    "buyPack",
  ],
);

export const projectsApi = {
  ...projectsLazyProxy,
};
