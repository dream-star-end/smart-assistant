/**
 * api: chat projects and project assets, uploads and signed media, plans / orders / subscriptions.
 *
 * All methods delegate through `createLazyApiDomain` to `projectsLazyImpl` so endpoint strings,
 * payload adapters, and `orgBilling` stay out of the entry static closure while preserving
 * `api.<method>` identity and `AuthEpochStaleError` safety.
 */
import type {
  BillingSubscriptionMeResponseContract,
  BillingSubscriptionPlansResponseContract,
  ChatProjectResponseContract,
  CreateChatProjectRequestContract,
  ListChatProjectsResponseContract,
  PatchChatProjectRequestContract,
  RestoreChatProjectResponseContract,
} from "@openclaude/protocol/httpContractsTypes";
import { createLazyApiDomain } from "./lazyDomain";

/**
 * OCV5-1151: wire contracts consumed by this domain (type-only → erased, 0 B in the bundle).
 * The implementations in `projectsLazyImpl` parse responses with exactly these shared types, so a
 * backend contract change surfaces as a compile error here instead of runtime drift.
 */
export type ProjectsApiWireContracts = {
  listChatProjects: ListChatProjectsResponseContract;
  createChatProject: { request: CreateChatProjectRequestContract; response: ChatProjectResponseContract };
  patchChatProject: { request: PatchChatProjectRequestContract; response: ChatProjectResponseContract };
  restoreChatProject: RestoreChatProjectResponseContract;
  getMySubscription: BillingSubscriptionMeResponseContract;
  listSubscriptionPlans: BillingSubscriptionPlansResponseContract;
};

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
