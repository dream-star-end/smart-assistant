/**
 * Auth & desktop enrollment route table (`/api/auth/*`, `/api/desktop/*`).
 */
import { dispatchSystemActionsBrowserRoute } from '../../../system-assistant/browserHttp.js'
import { handlePilotDecision } from '../pilotDecision.js'
import { handleClientBootstrap } from '../../clientBootstrap.js'
import { handleDesktopBootstrap, handleDesktopRuntimeManifest } from '../../desktopBootstrap.js'
import { handleDesktopProjectRoots } from '../../desktopProjectRoots.js'
import {
  handleDesktopDevicesList,
  handleDesktopRename,
  handleDesktopEnrollConfirm,
  handleDesktopEnrollFinish,
  handleDesktopEnrollStart,
  handleDesktopRevoke,
  handleDesktopRoutingMode,
  handleDesktopTokenMint,
  handleDesktopTokenRefresh,
} from '../../desktopEnroll.js'
import {
  handleDesktopReleasesLatest,
  handleDesktopReleasesLatestYml,
} from '../../desktopReleases.js'
import { handleGithubCallback, handleGithubStart } from '../../oauthGithub.js'
import { handleLinuxdoCallback, handleLinuxdoStart } from '../../oauthLinuxdo.js'
import {
  handleCheckVerification,
  handleClearSession,
  handleConfirmPasswordReset,
  handleCreateSession,
  handleLogin,
  handleLogout,
  handleNativeAuthorize,
  handleNativeWebSession,
  handleOAuthExchange,
  handleRefresh,
  handleRegister,
  handleRequestPasswordReset,
  handleResendVerification,
  handleVerifyEmail,
} from '../authRoutes.js'
import { ANY_METHOD, type Route } from '../shared.js'

export function buildAuthRoutes(): Route[] {
  return [
    { method: 'POST', path: '/api/auth/register', handler: handleRegister },
    { method: 'POST', path: '/api/auth/login', handler: handleLogin },
    { method: 'POST', path: '/api/auth/refresh', handler: handleRefresh },
    { method: 'POST', path: '/api/auth/logout', handler: handleLogout },
    { method: 'POST', path: '/api/auth/verify-email', handler: handleVerifyEmail },
    { method: 'POST', path: '/api/auth/resend-verification', handler: handleResendVerification },
    { method: 'GET', path: '/api/auth/check-verification', handler: handleCheckVerification },
    {
      method: 'POST',
      path: '/api/auth/request-password-reset',
      handler: handleRequestPasswordReset,
    },
    {
      method: 'POST',
      path: '/api/auth/confirm-password-reset',
      handler: (req, res) => handleConfirmPasswordReset(req, res),
    },
    // Native PKCE + Deep Link / Loopback: one-time auth_code → session (no cookies)
    { method: 'POST', path: '/api/auth/oauth/exchange', handler: handleOAuthExchange },
    // Generic browser PKCE authorization for native clients (independent refresh family)
    { method: 'POST', path: '/api/auth/native/authorize', handler: handleNativeAuthorize },
    // Native PKCE → embedded WebView independent HttpOnly session cookie handoff
    { method: 'POST', path: '/api/auth/native/web-session', handler: handleNativeWebSession },
    // LINUX DO Connect (LDC) SSO
    { method: 'GET', path: '/api/auth/linuxdo/start', handler: handleLinuxdoStart },
    { method: 'GET', path: '/api/auth/linuxdo/callback', handler: handleLinuxdoCallback },
    // GitHub OAuth account linking
    { method: 'POST', path: '/api/auth/github/start', handler: handleGithubStart },
    { method: 'GET', path: '/api/auth/github/callback', handler: handleGithubCallback },
    // Unified multi-client bootstrap (Web / Desktop / Mobile, anonymous, OCV5-1169)
    { method: 'GET', path: '/api/client/bootstrap', handler: handleClientBootstrap },
    // Desktop enrollment, bootstrap, releases, device management & mTLS token issuance
    { method: 'GET', path: '/api/desktop/pilot/decision', handler: handlePilotDecision },
    { method: 'POST', path: '/api/desktop/pilot/decision', handler: handlePilotDecision },
    { method: 'GET', path: '/api/desktop/devices', handler: handleDesktopDevicesList },
    { method: 'POST', path: '/api/desktop/rename', handler: handleDesktopRename },
    { method: 'POST', path: '/api/desktop/routing-mode', handler: handleDesktopRoutingMode },
    { method: 'POST', path: '/api/desktop/project-roots', handler: handleDesktopProjectRoots },
    { method: 'GET', path: '/api/desktop/releases/latest', handler: handleDesktopReleasesLatest },
    { method: 'GET', path: '/api/desktop/releases/latest.yml', handler: handleDesktopReleasesLatestYml },
    { method: 'POST', path: '/api/desktop/enroll/start', handler: handleDesktopEnrollStart },
    { method: 'POST', path: '/api/desktop/enroll/confirm', handler: handleDesktopEnrollConfirm },
    { method: 'POST', path: '/api/desktop/enroll/finish', handler: handleDesktopEnrollFinish },
    { method: 'GET', path: '/api/desktop/bootstrap', handler: handleDesktopBootstrap },
    { method: 'GET', path: '/api/desktop/runtime-manifest', handler: handleDesktopRuntimeManifest },
    { method: 'POST', path: '/api/desktop/token', handler: handleDesktopTokenMint },
    { method: 'POST', path: '/api/desktop/token/refresh', handler: handleDesktopTokenRefresh },
    { method: 'POST', path: '/api/desktop/revoke', handler: handleDesktopRevoke },
    // HttpOnly oc_session cookie lifecycle
    { method: 'POST', path: '/api/auth/session', handler: handleCreateSession },
    { method: 'POST', path: '/api/auth/session/logout', handler: handleClearSession },
    {
      method: ANY_METHOD,
      pathPrefix: '/api/auth/system-actions/',
      handler: dispatchSystemActionsBrowserRoute,
    },
  ]
}
