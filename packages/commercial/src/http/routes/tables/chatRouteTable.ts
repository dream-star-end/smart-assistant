/**
 * User account, sessions, goals, inbox, research library & pending decisions route table.
 */
import { scienceHttp } from '../scienceCompute.js'
import { dispatchResearchLibraryRoute } from '../../../research/libraryRoutes.js'
import { dispatchSystemActionsBrowserRoute } from '../../../system-assistant/browserHttp.js'
import { authenticateActiveCommercialUser } from '../../activeUserAuth.js'
import { handleFileContentAppeal } from '../../admin/contentReviews.js'
import { handleSessionPreheat } from '../../admin/remotePool.js'
import {
  handleCreateMyApiKey,
  handleGetMyApiKeyUsage,
  handleListMyApiKeyMessages,
  handleListMyApiKeyUsageRecent,
  handleListMyApiKeys,
  handleListMyDeveloperApiModels,
  handleRevokeMyApiKey,
  handleUpdateMyApiKey,
} from '../../apiKeyAdmin.js'
import {
  handleDeleteMyGithub,
  handleDeleteSessionGithubSelection,
  handleGetMyGithub,
  handleGetSessionGithubSelection,
  handleListMyGithubBranches,
  handleListMyGithubRepos,
  handlePutSessionGithubSelection,
} from '../../githubApi.js'
import { dispatchGoalRoute } from '../../goalRoutes.js'
import { handleChatApps } from '../../chatApps.js'
import { handleReleaseNotices } from '../../releaseNotices.js'
import { handleModelSwitchCost } from '../../modelSwitchCost.js'
import {
  PENDING_DECISIONS_RESOLVE_RE,
  handleListPendingDecisions,
  handleResolvePendingDecision,
} from '../../pendingDecisionsHandlers.js'
import { dispatchSessionMetadataRead } from '../../sessionMetadata.js'
import {
  dispatchSessionShareDelete,
  dispatchSessionShareGet,
  dispatchSessionSharePost,
} from '../../sessionShareRoutes.js'
import { HttpError } from '../../util.js'
import { ANY_METHOD, type CommercialHttpDeps, type Route, type RouteHandler } from '../shared.js'

export interface ChatAccountCoreHandlers {
  handleMe: RouteHandler
  handleGetMyPreferences: RouteHandler
  handlePatchMyPreferences: RouteHandler
  handleGetMyQqBinding: RouteHandler
  handleStartMyQqBinding: RouteHandler
  handleDeleteMyQqBinding: RouteHandler
  handleGetMyUsage: RouteHandler
  handleGetMyUsageReport: RouteHandler
  handleListResearchLibrary: RouteHandler
  handleUploadResearchLibraryDoc: RouteHandler
  handleDeleteResearchLibraryDoc: RouteHandler
  handleListMyInbox: RouteHandler
  handleCountMyInboxUnread: RouteHandler
  handleReadAllInbox: RouteHandler
  handleMarkInboxRead: RouteHandler
}

export function buildChatRoutes(deps: CommercialHttpDeps, core: ChatAccountCoreHandlers): Route[] {
  return [
    { method: 'GET', path: '/api/me', handler: core.handleMe },
    { method: 'GET', path: '/api/me/release-notices', handler: handleReleaseNotices },
    {
      method: 'POST',
      pathPrefix: '/api/me/sessions/',
      handler: (req, res, ctx, d) =>
        dispatchSessionSharePost(req, res, ctx, d, (r, s) => handleModelSwitchCost(r, s, d)),
    },
    // Session GoalState. Method/action semantics are centralized in the dispatcher.
    {
      method: ANY_METHOD,
      pathPrefix: '/api/session-goals/',
      handler: (req, res) => dispatchGoalRoute(req, res, deps),
    },
    {
      method: ANY_METHOD,
      pathPrefix: '/api/me/system-actions/',
      handler: dispatchSystemActionsBrowserRoute,
    },
    { method: 'GET', path: '/api/me/chat-apps', handler: handleChatApps },
    { method: 'POST', path: '/api/me/chat-apps', handler: handleChatApps },
    // User preferences & QQ binding
    { method: 'GET', path: '/api/me/preferences', handler: core.handleGetMyPreferences },
    { method: 'PATCH', path: '/api/me/preferences', handler: core.handlePatchMyPreferences },
    { method: 'GET', path: '/api/me/qq-binding', handler: core.handleGetMyQqBinding },
    { method: 'POST', path: '/api/me/qq-binding/start', handler: core.handleStartMyQqBinding },
    { method: 'DELETE', path: '/api/me/qq-binding', handler: core.handleDeleteMyQqBinding },
    // Usage & usage report
    { method: 'GET', path: '/api/me/usage', handler: core.handleGetMyUsage },
    { method: 'GET', path: '/api/me/usage/report', handler: core.handleGetMyUsageReport },
    // External CC / Developer API keys management (exact paths before prefix)
    { method: 'GET', path: '/api/me/api-keys', handler: handleListMyApiKeys },
    { method: 'POST', path: '/api/me/api-keys', handler: handleCreateMyApiKey },
    { method: 'GET', path: '/api/me/api-keys/models', handler: handleListMyDeveloperApiModels },
    { method: 'GET', path: '/api/me/api-keys/usage', handler: handleGetMyApiKeyUsage },
    {
      method: 'GET',
      path: '/api/me/api-keys/usage/recent',
      handler: handleListMyApiKeyUsageRecent,
    },
    { method: 'GET', path: '/api/me/api-keys/messages', handler: handleListMyApiKeyMessages },
    { method: 'DELETE', pathPrefix: '/api/me/api-keys/', handler: handleRevokeMyApiKey },
    { method: 'PATCH', pathPrefix: '/api/me/api-keys/', handler: handleUpdateMyApiKey },
    { method: 'GET', path: '/api/science-compute/jobs', handler: scienceHttp },
    { method: 'POST', path: '/api/science-compute/jobs', handler: scienceHttp },
    { method: 'GET', pathPrefix: '/api/science-compute/jobs/', handler: scienceHttp },
    { method: 'POST', pathPrefix: '/api/science-compute/jobs/', handler: scienceHttp },
    // User research library
    { method: 'GET', path: '/api/me/research/library', handler: core.handleListResearchLibrary },
    {
      method: 'POST',
      path: '/api/me/research/library',
      handler: core.handleUploadResearchLibraryDoc,
    },
    {
      method: 'POST',
      path: '/api/me/research/library/import-ids',
      handler: (req, res, _ctx, d) =>
        dispatchResearchLibraryRoute(req, res, {
          jwtSecret: d.jwtSecret,
          authenticate: (r) =>
            authenticateActiveCommercialUser(r, d.jwtSecret, {
              pool: d.v3Supervisor?.pool,
              verifyActiveAccount: d.verifyActiveAccount,
            }),
          ...d.researchLibraryRouteDeps,
        }),
    },
    {
      method: 'POST',
      path: '/api/me/research/verify-claim',
      handler: (req, res, _ctx, d) =>
        dispatchResearchLibraryRoute(req, res, {
          jwtSecret: d.jwtSecret,
          authenticate: (r) =>
            authenticateActiveCommercialUser(r, d.jwtSecret, {
              pool: d.v3Supervisor?.pool,
              verifyActiveAccount: d.verifyActiveAccount,
            }),
          ...d.researchLibraryRouteDeps,
        }),
    },
    {
      method: 'GET',
      pathPrefix: '/api/me/research/library/',
      handler: (req, res, _ctx, d) =>
        dispatchResearchLibraryRoute(req, res, {
          jwtSecret: d.jwtSecret,
          authenticate: (r) =>
            authenticateActiveCommercialUser(r, d.jwtSecret, {
              pool: d.v3Supervisor?.pool,
              verifyActiveAccount: d.verifyActiveAccount,
            }),
          ...d.researchLibraryRouteDeps,
        }),
    },
    {
      method: 'DELETE',
      pathPrefix: '/api/me/research/library/',
      handler: core.handleDeleteResearchLibraryDoc,
    },
    // Unified Pending Decisions inbox (OCV5-827 / OCV5-832)
    {
      method: 'GET',
      path: '/api/me/pending-decisions',
      handler: (req, res, _ctx, d) =>
        handleListPendingDecisions(req, res, {
          jwtSecret: d.jwtSecret,
          service: d.pendingDecisionsService,
          authenticate: (r) =>
            authenticateActiveCommercialUser(r, d.jwtSecret, {
              pool: d.v3Supervisor?.pool,
              verifyActiveAccount: d.verifyActiveAccount,
            }),
        }),
    },
    {
      method: 'POST',
      pathPrefix: '/api/me/pending-decisions/',
      handler: (req, res, _ctx, d) => {
        const pathname = new URL(req.url ?? '/', 'http://x').pathname
        const m = PENDING_DECISIONS_RESOLVE_RE.exec(pathname)
        if (!m) throw new HttpError(404, 'NOT_FOUND', 'pending decision route not found')
        return handleResolvePendingDecision(
          req,
          res,
          {
            jwtSecret: d.jwtSecret,
            service: d.pendingDecisionsService,
            authenticate: (r) =>
              authenticateActiveCommercialUser(r, d.jwtSecret, {
                pool: d.v3Supervisor?.pool,
                verifyActiveAccount: d.verifyActiveAccount,
              }),
          },
          m[1]!,
        )
      },
    },
    // GitHub integration & per-session selection / metadata
    { method: 'GET', path: '/api/me/github', handler: handleGetMyGithub },
    { method: 'DELETE', path: '/api/me/github', handler: handleDeleteMyGithub },
    { method: 'GET', path: '/api/me/github/repos', handler: handleListMyGithubRepos },
    { method: 'GET', pathPrefix: '/api/me/github/repos/', handler: handleListMyGithubBranches },
    {
      method: 'GET',
      pathPrefix: '/api/me/sessions/',
      handler: (req, res, ctx, d) =>
        dispatchSessionShareGet(req, res, ctx, d, (r, s, c, dp) =>
          dispatchSessionMetadataRead(r, s, c, dp, handleGetSessionGithubSelection),
        ),
    },
    { method: 'PUT', pathPrefix: '/api/me/sessions/', handler: handlePutSessionGithubSelection },
    {
      method: 'DELETE',
      pathPrefix: '/api/me/sessions/',
      handler: (req, res, ctx, d) =>
        dispatchSessionShareDelete(req, res, ctx, d, handleDeleteSessionGithubSelection),
    },
    // In-app inbox & content appeals
    { method: 'GET', path: '/api/me/messages', handler: core.handleListMyInbox },
    {
      method: 'GET',
      path: '/api/me/messages/unread_count',
      handler: core.handleCountMyInboxUnread,
    },
    { method: 'POST', path: '/api/me/messages/read_all', handler: core.handleReadAllInbox },
    { method: 'POST', pathPrefix: '/api/me/messages/', handler: core.handleMarkInboxRead },
    { method: 'POST', path: '/api/me/content-appeals', handler: handleFileContentAppeal },
    // Remote-pool session preheat
    { method: 'POST', path: '/api/sessions/preheat', handler: handleSessionPreheat },
  ]
}
