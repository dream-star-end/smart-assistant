/**
 * Community tutorials (public + user + admin), remote hosts, feedback, ratings & selfheal repair callback route table.
 */
import {
  handleAdminListCommunityTutorials,
  handleAdminListTutorialModerations,
  handleAdminPendingCommunityTutorials,
  handleAdminTutorialModerationStats,
  handleAdminTutorialWrite,
  handleListCommunityTutorials,
  handleListOwnCommunityTutorials,
  handlePrecheckCommunityTutorial,
  handleSubmitCommunityTutorial,
  handleSubmitTutorialSnapshot,
  handleTutorialUserGet,
  handleTutorialUserPost,
  handleUploadTutorialImage,
} from '../../../tutorials/communityTutorialRoutes.js'
import {
  handleGetTutorialBlob,
  handleGetTutorialEmbed,
} from '../../../tutorials/tutorialBlobRoutes.js'
import {
  handleAdminTutorialControlGet,
  handleAdminTutorialControlPost,
} from '../../../tutorials/tutorialEvalRoutes.js'
import { handleHarmonyLab } from '../../harmonyLab.js'
import { handleAndroidLab, handleIosLab } from '../../appDeviceLab.js'
import { handleClientErrorReport } from '../../clientErrors.js'
import {
  SELFHEAL_REPAIRS_PREFIX,
  dispatchSelfhealRepairsRoute,
} from '../../internal/selfhealRepairs.js'
import {
  handleCreateRemoteHost,
  handleDeleteRemoteHost,
  handleGetRemoteHost,
  handleListRemoteHosts,
  handlePatchRemoteHost,
  handleRemoteHostAction,
} from '../../remoteHosts.js'
import { handleGetResponseRatings, handlePostResponseRating } from '../../responseRatings.js'
import { handleSubmitFeedback } from '../inboxAndFeedbackRoutes.js'
import { ANY_METHOD, type CommercialHttpDeps, type Route } from '../shared.js'

export function buildMiscRoutes(deps: CommercialHttpDeps): Route[] {
  return [
    { method: 'POST', path: '/api/app-lab/harmony', handler: handleHarmonyLab },
    { method: 'POST', path: '/api/app-lab/android', handler: handleAndroidLab },
    { method: 'POST', path: '/api/app-lab/ios', handler: handleIosLab },
    // Community tutorials (public + user)
    { method: 'GET', path: '/api/tutorials', handler: handleListCommunityTutorials },
    {
      method: 'POST',
      path: '/api/tutorials',
      handler: (req, res) => handleSubmitCommunityTutorial(req, res, deps),
    },
    {
      method: 'POST',
      path: '/api/tutorials/snapshots',
      handler: (req, res) => handleSubmitTutorialSnapshot(req, res, deps),
    },
    {
      method: 'GET',
      path: '/api/tutorials/mine',
      handler: (req, res) => handleListOwnCommunityTutorials(req, res, deps),
    },
    {
      method: 'POST',
      path: '/api/tutorials/precheck',
      handler: (req, res) => handlePrecheckCommunityTutorial(req, res, deps),
    },
    {
      method: 'POST',
      path: '/api/tutorials/images',
      handler: (req, res) => handleUploadTutorialImage(req, res, deps),
    },
    {
      method: 'POST',
      pathPrefix: '/api/tutorials/',
      handler: (req, res) => handleTutorialUserPost(req, res, deps),
    },
    {
      method: 'GET',
      pathPrefix: '/api/tutorials/',
      handler: (req, res) => handleTutorialUserGet(req, res, deps),
    },
    { method: 'GET', pathPrefix: '/api/tutorial-blobs/', handler: handleGetTutorialBlob },
    { method: 'GET', pathPrefix: '/api/tutorial-embeds/', handler: handleGetTutorialEmbed },
    // Community tutorials admin moderation & eval control (order pinned by admin-route-inventory)
    {
      method: 'GET',
      path: '/api/admin/tutorials/pending',
      handler: (req, res) => handleAdminPendingCommunityTutorials(req, res, deps),
    },
    {
      method: 'GET',
      path: '/api/admin/tutorials',
      handler: (req, res) => handleAdminListCommunityTutorials(req, res, deps),
    },
    {
      method: 'GET',
      path: '/api/admin/tutorials/moderation-stats',
      handler: (req, res) => handleAdminTutorialModerationStats(req, res, deps),
    },
    {
      method: 'GET',
      path: '/api/admin/tutorials/moderations',
      handler: (req, res) => handleAdminListTutorialModerations(req, res, deps),
    },
    {
      method: 'GET',
      path: '/api/admin/tutorials/case-specs',
      handler: (req, res) => handleAdminTutorialControlGet(req, res, deps),
    },
    {
      method: 'GET',
      path: '/api/admin/tutorials/eval-jobs',
      handler: (req, res) => handleAdminTutorialControlGet(req, res, deps),
    },
    {
      method: 'GET',
      path: '/api/admin/tutorials/compass',
      handler: (req, res) => handleAdminTutorialControlGet(req, res, deps),
    },
    {
      method: 'POST',
      path: '/api/admin/tutorials/case-specs',
      handler: (req, res) => handleAdminTutorialControlPost(req, res, deps),
    },
    {
      method: 'POST',
      path: '/api/admin/tutorials/eval-jobs',
      handler: (req, res) => handleAdminTutorialControlPost(req, res, deps),
    },
    {
      method: 'POST',
      path: '/api/admin/tutorials/compass',
      handler: (req, res) => handleAdminTutorialControlPost(req, res, deps),
    },
    {
      method: 'POST',
      pathPrefix: '/api/admin/tutorials/eval-jobs/',
      handler: (req, res) => handleAdminTutorialControlPost(req, res, deps),
    },
    {
      method: 'POST',
      pathPrefix: '/api/admin/tutorials/',
      handler: (req, res) => handleAdminTutorialWrite(req, res, deps),
    },
    // FEATURE_REMOTE_SSH — user remote execution hosts
    { method: 'GET', path: '/api/remote-hosts', handler: handleListRemoteHosts },
    { method: 'POST', path: '/api/remote-hosts', handler: handleCreateRemoteHost },
    { method: 'GET', pathPrefix: '/api/remote-hosts/', handler: handleGetRemoteHost },
    { method: 'PATCH', pathPrefix: '/api/remote-hosts/', handler: handlePatchRemoteHost },
    { method: 'DELETE', pathPrefix: '/api/remote-hosts/', handler: handleDeleteRemoteHost },
    { method: 'POST', pathPrefix: '/api/remote-hosts/', handler: handleRemoteHostAction },
    // Feedback, client error reports & response ratings
    { method: 'POST', path: '/api/feedback', handler: handleSubmitFeedback },
    { method: 'POST', path: '/api/client-errors', handler: handleClientErrorReport },
    { method: 'POST', path: '/api/response-rating', handler: handlePostResponseRating },
    { method: 'GET', path: '/api/response-rating', handler: handleGetResponseRatings },
    // Selfheal codex repair callbacks (capability/webhook HMAC self-auth; not /api/admin/*)
    {
      method: ANY_METHOD,
      pathPrefix: SELFHEAL_REPAIRS_PREFIX,
      handler: dispatchSelfhealRepairsRoute,
    },
  ]
}
