/**
 * Skill/agent/connector marketplace user & admin route table (`/api/marketplace/*`, `/api/admin/marketplace/*`).
 */
import {
  handleAdminMarketplaceAiReviews,
  handleAdminMarketplaceFeatured,
  handleAdminMarketplaceFunnel,
  handleAdminMarketplacePending,
  handleAdminMarketplaceReview,
  handleAdminMarketplaceReviewBatch,
  handleAdminMarketplaceRevoke,
  handleMarketplaceAgentPublish,
  handleMarketplaceConnectorPublish,
  handleMarketplaceDetail,
  handleMarketplaceInstall,
  handleMarketplaceInstalled,
  handleMarketplaceInstalledScope,
  handleMarketplaceMyAgents,
  handleMarketplaceMyPublishes,
  handleMarketplacePublish,
  handleMarketplaceRevision,
  handleMarketplaceUninstall,
  handleMarketplaceUnlist,
  handleMarketplaceWithdrawPublish,
} from '../../../marketplace/marketplaceRoutes.js'
import { prepareConnectorPublish } from '../../../connectors/spec/publishConnectorPipeline.js'
import { prepareSearchEmbedding } from '../../../openai/platformSkillEmbedding.js'
import { handleMarketplaceSearch } from '../../../marketplace/marketplaceSearch.js'
import type { CommercialHttpDeps, Route } from '../shared.js'

export function buildMarketplaceRoutes(deps: CommercialHttpDeps): Route[] {
  return [
    {
      method: 'POST',
      path: '/api/marketplace/publish',
      handler: (req, res) => handleMarketplacePublish(req, res, deps),
    },
    {
      method: 'GET',
      path: '/api/admin/marketplace/funnel',
      handler: (req, res) => handleAdminMarketplaceFunnel(req, res, deps),
    },
    {
      method: 'GET',
      path: '/api/marketplace/search',
      handler: (req, res) => handleMarketplaceSearch(req, res, deps, prepareSearchEmbedding),
    },
    {
      method: 'GET',
      path: '/api/marketplace/revision',
      handler: (req, res) => handleMarketplaceRevision(req, res, deps),
    },
    {
      method: 'POST',
      path: '/api/marketplace/agent/publish',
      handler: (req, res) => handleMarketplaceAgentPublish(req, res, deps),
    },
    {
      method: 'POST',
      path: '/api/marketplace/connector/publish',
      handler: (req, res) => handleMarketplaceConnectorPublish(req, res, deps, prepareConnectorPublish),
    },
    {
      method: 'GET',
      path: '/api/marketplace/my-agents',
      handler: (req, res) => handleMarketplaceMyAgents(req, res, deps),
    },
    {
      method: 'POST',
      path: '/api/marketplace/install',
      handler: (req, res) => handleMarketplaceInstall(req, res, deps),
    },
    {
      method: 'GET',
      path: '/api/marketplace/installed',
      handler: (req, res) => handleMarketplaceInstalled(req, res, deps),
    },
    {
      method: 'PATCH',
      pathPrefix: '/api/marketplace/installed/',
      handler: (req, res) => handleMarketplaceInstalledScope(req, res, deps),
    },
    {
      method: 'GET',
      path: '/api/marketplace/my-publishes',
      handler: (req, res) => handleMarketplaceMyPublishes(req, res, deps),
    },
    {
      method: 'POST',
      pathPrefix: '/api/marketplace/my-publishes/',
      handler: (req, res) => handleMarketplaceWithdrawPublish(req, res, deps),
    },
    {
      method: 'DELETE',
      pathPrefix: '/api/marketplace/installed/',
      handler: (req, res) => handleMarketplaceUninstall(req, res, deps),
    },
    {
      method: 'POST',
      pathPrefix: '/api/marketplace/',
      handler: (req, res) => handleMarketplaceUnlist(req, res, deps),
    },
    // detail by slug — prefix; exact /installed and /search match first
    {
      method: 'GET',
      pathPrefix: '/api/marketplace/',
      handler: (req, res) => handleMarketplaceDetail(req, res, deps),
    },
    {
      method: 'GET',
      path: '/api/admin/marketplace/pending',
      handler: (req, res) => handleAdminMarketplacePending(req, res, deps),
    },
    {
      method: 'GET',
      path: '/api/admin/marketplace/ai-reviews',
      handler: (req, res) => handleAdminMarketplaceAiReviews(req, res, deps),
    },
    {
      method: 'POST',
      path: '/api/admin/marketplace/review-batch',
      handler: (req, res) => handleAdminMarketplaceReviewBatch(req, res, deps),
    },
    {
      method: 'POST',
      pathPrefix: '/api/admin/marketplace/',
      handler: (req, res) =>
        (req.url ?? '').includes('/featured')
          ? handleAdminMarketplaceFeatured(req, res, deps)
          : (req.url ?? '').includes('/revoke')
            ? handleAdminMarketplaceRevoke(req, res, deps)
            : handleAdminMarketplaceReview(req, res, deps),
    },
  ]
}
