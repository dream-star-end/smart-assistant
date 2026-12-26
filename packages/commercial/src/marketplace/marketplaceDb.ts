/**
 * Postgres data layer facade for the station-internal skill/agent/connector marketplace.
 *
 * The marketplace keeps live channel resolution for its public gates and repositories.
 */

import { resolveMarketplaceChannel } from '../configRegistry/runtimeLabels.js'
import {
  getInstallableVersionTarget,
  installApprovedVersion,
  installMarketplaceBundle,
  type MarketplaceBundleInstallResult,
  recordUninstall,
  updateInstalledAgentScope,
} from './db/bundleInstallRepo.js'
import { getApprovedSkillVersions } from './db/capabilityValidation.js'
import {
  type ApprovedSearchRow,
  getListingDetail,
  type ListingDetail,
  listApprovedForSearch,
} from './db/catalogSearchAndDetailRepo.js'
import {
  getMyPublishVersionDetail,
  type InstalledRow,
  listInstalled,
  listMyPublishes,
  type MyPublishRow,
  type MyPublishVersionDetail,
} from './db/installedAndMyPublishRepo.js'
import {
  ownerUnlistListing,
  publishOfficialBiliAccountVersion,
  publishOfficialDouyinVersion,
  publishOfficialKnowledgePlanetVersion,
  publishOfficialLiteratureVersion,
  publishOfficialMarketConnectorVersion,
  publishOfficialWeiboVersion,
  publishOfficialZhihuVersion,
  publishSkillVersion,
  revokeListing,
  setListingFeaturedRank,
  withdrawPublishVersion,
} from './db/publishingRepo.js'
import {
  type AgentCapabilityReadiness,
  type AgentCapabilityReadinessItem,
  getAgentCapabilityReadiness,
  getAgentCapabilityReadinessMany,
} from './db/readinessRepo.js'
import {
  type AiReviewCandidate,
  type AiReviewRecord,
  approvePlatformVersion,
  claimNextAiReview,
  finishAiReviewEscalate,
  listPendingVersions,
  listRecentAiReviews,
  markAiReviewSkipped,
  type PendingVersionRow,
  type ReviewVersionBatchResult,
  recoverStaleAiReviews,
  reviewVersion,
  reviewVersions,
  skipQueuedAiReviews,
} from './db/reviewAndAiRepo.js'
import {
  type InstalledAgent,
  type InstalledArtifact,
  listActiveInstalledAgents,
  listActiveInstalledArtifacts,
  listPlatformPresetAgents,
  listRuntimeReadyAgentSets,
  listRuntimeReadyInstalledAgents,
  listRuntimeReadyPlatformPresetAgents,
  loadMarketplaceRuntimeSnapshot,
} from './db/runtimeAgentsRepo.js'
import {
  type ArtifactKind,
  type CallerOrgId,
  DEFAULT_INSTALL_AGENT_IDS,
  FEATURED_RANK_MAX,
  FEATURED_RANK_MIN,
  getMarketplaceCatalogRevision,
  type InstallScopeMode,
  isMarketplaceAgentsChannelEnabled,
  isMarketplaceConnectorsChannelEnabled,
  MarketplaceError,
  normalizeInstallAgentIds,
  type PublishInput,
  RATING_MIN_SAMPLE,
  RetryableInstallConflictError,
  resolveCallerOrgId,
  setMarketplaceRuntimeChannelResolver,
} from './db/typesAndErrors.js'

setMarketplaceRuntimeChannelResolver(resolveMarketplaceChannel)

export function marketplaceAgentsEnabled(
  channel: string = resolveMarketplaceChannel(),
): boolean {
  return isMarketplaceAgentsChannelEnabled(channel)
}

export function marketplaceConnectorsEnabled(
  channel: string = resolveMarketplaceChannel(),
): boolean {
  return isMarketplaceConnectorsChannelEnabled(channel)
}

export type {
  AgentCapabilityReadiness,
  AgentCapabilityReadinessItem,
  AiReviewCandidate,
  AiReviewRecord,
  ApprovedSearchRow,
  ArtifactKind,
  CallerOrgId,
  InstalledAgent,
  InstalledArtifact,
  InstalledRow,
  InstallScopeMode,
  ListingDetail,
  MarketplaceBundleInstallResult,
  MyPublishRow,
  MyPublishVersionDetail,
  PendingVersionRow,
  PublishInput,
  ReviewVersionBatchResult,
}

export {
  approvePlatformVersion,
  claimNextAiReview,
  DEFAULT_INSTALL_AGENT_IDS,
  FEATURED_RANK_MAX,
  FEATURED_RANK_MIN,
  finishAiReviewEscalate,
  getAgentCapabilityReadiness,
  getAgentCapabilityReadinessMany,
  getApprovedSkillVersions,
  getInstallableVersionTarget,
  getListingDetail,
  getMarketplaceCatalogRevision,
  getMyPublishVersionDetail,
  installApprovedVersion,
  installMarketplaceBundle,
  listActiveInstalledAgents,
  listActiveInstalledArtifacts,
  listApprovedForSearch,
  listInstalled,
  listMyPublishes,
  listPendingVersions,
  listPlatformPresetAgents,
  listRecentAiReviews,
  listRuntimeReadyAgentSets,
  listRuntimeReadyInstalledAgents,
  listRuntimeReadyPlatformPresetAgents,
  loadMarketplaceRuntimeSnapshot,
  MarketplaceError,
  markAiReviewSkipped,
  normalizeInstallAgentIds,
  ownerUnlistListing,
  publishOfficialBiliAccountVersion,
  publishOfficialDouyinVersion,
  publishOfficialKnowledgePlanetVersion,
  publishOfficialLiteratureVersion,
  publishOfficialMarketConnectorVersion,
  publishOfficialWeiboVersion,
  publishOfficialZhihuVersion,
  publishSkillVersion,
  RATING_MIN_SAMPLE,
  RetryableInstallConflictError,
  recordUninstall,
  recoverStaleAiReviews,
  resolveCallerOrgId,
  reviewVersion,
  reviewVersions,
  revokeListing,
  setListingFeaturedRank,
  skipQueuedAiReviews,
  updateInstalledAgentScope,
  withdrawPublishVersion,
}
