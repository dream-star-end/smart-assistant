/**
 * Public catalog, payments, subscriptions, agent lifecycle & container preview route table.
 */
import {
  handleAgentCancel,
  handleAgentOpen,
  handleAgentStatus,
  handleWorkspacePrepare,
} from '../../agent.js'
import { handleGetPublicChangelog } from '../../changelog.js'
import {
  handleCreateContainerPreviewTicket,
  handleHeartbeatContainerPreview,
  handleRevokeContainerPreview,
} from '../../containerPreview.js'
import {
  handleCreateHupi,
  handleGetOrder,
  handleHupiCallback,
  handleListPlans,
  handleWechatCallback,
} from '../../payment.js'
import {
  handleBuyPack,
  handleGetMySubscription,
  handleListSubscriptionPlans,
  handleSubscribe,
  handleUpgrade,
} from '../../subscription.js'
import { handleGetPublicSessionShare } from '../../sessionShareRoutes.js'
import type { Route, RouteHandler } from '../shared.js'

export interface BillingCoreHandlers {
  handleGetPublicConfig: RouteHandler
  handleListPublicModels: RouteHandler
}

export function buildBillingRoutes(core: BillingCoreHandlers): Route[] {
  return [
    // Public config, changelog & model catalog
    { method: 'GET', path: '/api/public/config', handler: core.handleGetPublicConfig },
    { method: 'GET', path: '/api/public/changelog', handler: handleGetPublicChangelog },
    { method: 'GET', path: '/api/changelog', handler: handleGetPublicChangelog },
    { method: 'GET', path: '/api/public/models', handler: core.handleListPublicModels },
    { method: 'GET', path: '/api/models', handler: core.handleListPublicModels },
    { method: 'GET', pathPrefix: '/api/public/shares/', handler: handleGetPublicSessionShare },
    // Payments & callbacks (WeChat Pay V3 primary + Hupijiao fallback, v3 + dedicated v5 path)
    { method: 'GET', path: '/api/payment/plans', handler: handleListPlans },
    { method: 'POST', path: '/api/payment/create', handler: handleCreateHupi },
    { method: 'POST', path: '/api/payment/hupi/create', handler: handleCreateHupi },
    { method: 'POST', path: '/api/payment/wechat/callback', handler: handleWechatCallback },
    { method: 'POST', path: '/api/payment/hupi/callback', handler: handleHupiCallback },
    { method: 'POST', path: '/api/payment/hupi/callback-v5', handler: handleHupiCallback },
    { method: 'GET', pathPrefix: '/api/payment/orders/', handler: handleGetOrder },
    // Monthly subscriptions & add-on packs
    { method: 'GET', path: '/api/subscription/plans', handler: handleListSubscriptionPlans },
    { method: 'GET', path: '/api/subscription/me', handler: handleGetMySubscription },
    { method: 'POST', path: '/api/subscription/subscribe', handler: handleSubscribe },
    { method: 'POST', path: '/api/subscription/upgrade', handler: handleUpgrade },
    { method: 'POST', path: '/api/subscription/pack', handler: handleBuyPack },
    // Agent container subscription lifecycle
    { method: 'POST', path: '/api/agent/open', handler: handleAgentOpen },
    { method: 'GET', path: '/api/agent/status', handler: handleAgentStatus },
    { method: 'POST', path: '/api/agent/prepare', handler: handleWorkspacePrepare },
    { method: 'POST', path: '/api/agent/cancel', handler: handleAgentCancel },
    // Container preview tickets
    {
      method: 'POST',
      path: '/api/container-preview/ticket',
      handler: handleCreateContainerPreviewTicket,
    },
    {
      method: 'POST',
      path: '/api/container-preview/heartbeat',
      handler: handleHeartbeatContainerPreview,
    },
    {
      method: 'POST',
      path: '/api/container-preview/revoke',
      handler: handleRevokeContainerPreview,
    },
  ]
}
