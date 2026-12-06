/**
 * Hosted Sites browser route table (`/api/sites*`, `/api/site-invites/*`).
 */
import { dispatchSitesBrowserRoute } from '../../../sites/browserHttp.js'
import { ANY_METHOD, type Route } from '../shared.js'

export function buildSitesRoutes(): Route[] {
  return [
    { method: ANY_METHOD, path: '/api/sites', handler: dispatchSitesBrowserRoute },
    { method: ANY_METHOD, pathPrefix: '/api/sites/', handler: dispatchSitesBrowserRoute },
    { method: ANY_METHOD, pathPrefix: '/api/site-invites/', handler: dispatchSitesBrowserRoute },
  ]
}
