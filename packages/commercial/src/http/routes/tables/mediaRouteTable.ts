/**
 * Media, signed URLs, WeChat live, Muse bridge, Studio & Office preview route table.
 */
import { dispatchMediaGenerationRoute } from '../../../media-generation/http.js'
import { dispatchStudioRoute } from '../../../media-studio/http.js'
import { dispatchMuseBridgeRoute } from '../../../muse/bridgeHttp.js'
import { MUSE_BRIDGE_PREFIX } from '../../../muse/protocol.js'
import { dispatchFlowBridgeRoute } from '../../../flow/bridgeHttp.js'
import { FLOW_BRIDGE_PREFIX } from '../../../flow/protocol.js'
import {
  handleCommercialOfficePreview,
  handleCommercialOfficePreviewPage,
} from '../../containerOfficePreviewProxy.js'
import { handleWechatLivePage, handleWechatLiveSnapshot } from '../../wechatLive.js'
import { handleMediaSign } from '../mediaSignedRoutes.js'
import { ANY_METHOD, type Route, type RouteHandler } from '../shared.js'

export interface MediaCoreHandlers {
  handleMediaSigned: RouteHandler
}

export function buildMediaRoutes(core: MediaCoreHandlers): Route[] {
  return [
    // v3 signed media URL
    { method: 'POST', path: '/api/media-sign', handler: handleMediaSign },
    { method: 'GET', path: '/api/media-signed', handler: core.handleMediaSigned },
    { method: 'GET', path: '/wx/live', handler: handleWechatLivePage },
    { method: 'GET', path: '/api/wechat/live', handler: handleWechatLiveSnapshot },
    { method: ANY_METHOD, path: '/api/media-generation', handler: dispatchMediaGenerationRoute },
    {
      method: ANY_METHOD,
      pathPrefix: '/api/media-generation/',
      handler: dispatchMediaGenerationRoute,
    },
    // OCV5-561 Muse bridge (bridge-token auth in the handler).
    { method: ANY_METHOD, pathPrefix: MUSE_BRIDGE_PREFIX, handler: dispatchMuseBridgeRoute },
    // OCV5-1206 Google Flow bridge (bridge-token auth in the handler).
    { method: ANY_METHOD, pathPrefix: FLOW_BRIDGE_PREFIX, handler: dispatchFlowBridgeRoute },
    // OCV5-591 media studio (404 unless OC_STUDIO_ENABLED=1 and the user is allowed).
    { method: ANY_METHOD, pathPrefix: '/api/studio/', handler: dispatchStudioRoute },
    // Office zero-turn cached preview (OCV5-828 / OCV5-832).
    { method: 'GET', path: '/api/file/office-preview', handler: handleCommercialOfficePreview },
    { method: 'POST', path: '/api/file/office-preview', handler: handleCommercialOfficePreview },
    {
      method: 'GET',
      path: '/api/file/office-preview/page',
      handler: handleCommercialOfficePreviewPage,
    },
    {
      method: 'GET',
      pathPrefix: '/api/file/office-preview/page/',
      handler: handleCommercialOfficePreviewPage,
    },
  ]
}
