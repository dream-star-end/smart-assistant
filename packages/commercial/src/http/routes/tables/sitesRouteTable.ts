/**
 * Hosted Sites & Site Pay route table (`/api/sites*`, `/api/site-invites/*`, `/api/site-pay/*`, `/api/creator/earnings*`).
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import { SitePayError } from '../../../site-pay/types.js'
import { dispatchSitesBrowserRoute } from '../../../sites/browserHttp.js'
import { tryDispatchSitePgSlugRoute } from '../../siteDbRoutes.js'
import {
  handleGetCreatorEarnings,
  handlePublicSitePayCheckout,
  handleRequestCreatorWithdrawal,
  handleSitePayHupijiaoCallback,
  handleSitePayWechatCallback,
  handleTransferEarningsToCredits,
  tryDispatchSitePaySlugRoute,
} from '../../sitePayRoutes.js'
import { HttpError } from '../../util.js'
import { ANY_METHOD, type CommercialHttpDeps, type RequestContext, type Route } from '../shared.js'

async function dispatchSitesOrSitePayRoute(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: RequestContext,
  deps: CommercialHttpDeps,
): Promise<void> {
  if (await tryDispatchSitePgSlugRoute(req, res, ctx, deps)) {
    return
  }
  if (await tryDispatchSitePaySlugRoute(req, res, ctx, deps)) {
    return
  }
  try {
    await dispatchSitesBrowserRoute(req, res, ctx, deps)
  } catch (err) {
    if (err instanceof SitePayError) {
      throw new HttpError(err.status, err.code, err.message)
    }
    throw err
  }
}

export function buildSitesRoutes(): Route[] {
  return [
    { method: ANY_METHOD, path: '/api/sites', handler: dispatchSitesBrowserRoute },
    { method: ANY_METHOD, pathPrefix: '/api/sites/', handler: dispatchSitesOrSitePayRoute },
    { method: ANY_METHOD, pathPrefix: '/api/site-invites/', handler: dispatchSitesBrowserRoute },
    // Creator earnings & dual-exit routes (requireAuth)
    { method: 'GET', path: '/api/creator/earnings', handler: handleGetCreatorEarnings },
    {
      method: 'POST',
      path: '/api/creator/earnings/transfer-credits',
      handler: handleTransferEarningsToCredits,
    },
    {
      method: 'POST',
      path: '/api/creator/earnings/withdraw',
      handler: handleRequestCreatorWithdrawal,
    },
    // Public visitor checkout & payment callbacks (unauthenticated)
    { method: 'GET', pathPrefix: '/api/site-pay/checkout/', handler: handlePublicSitePayCheckout },
    { method: 'POST', pathPrefix: '/api/site-pay/checkout/', handler: handlePublicSitePayCheckout },
    {
      method: 'POST',
      path: '/api/site-pay/callbacks/wechat',
      handler: handleSitePayWechatCallback,
    },
    {
      method: 'POST',
      path: '/api/site-pay/callbacks/hupijiao',
      handler: handleSitePayHupijiaoCallback,
    },
  ]
}
