/** Signed container endpoints. Match only the wire grammar here; each implementation
 * verifies its own request (including body and replay) before any local effect. */
import type { ServerResponse } from 'node:http'
import { sendJson as kernelSendJson } from '@openclaude/kernel'
import {
  INTERNAL_OFFICE_PREVIEW_PATH, INTERNAL_OFFICE_PREVIEW_PAGE_PATH, INTERNAL_SWARM_COMMAND_PATH_RE,
} from '../contracts/containerRoutes.js'
import {
  INTERNAL_SESSION_BG_STATE_RE,
  INTERNAL_SESSION_DELEGATE_CANCEL_RE,
  INTERNAL_SESSION_BG_CMD_CANCEL_RE,
  INTERNAL_SESSION_ULTRA_RE,
} from '../contracts/sessionBackground.js'
import type { PlatformRoutesIo } from './platform.js'
import type { PreAuthRoutesIo } from './preAuth.js'
import { type HttpRoute, predicateRoute } from './routeTable.js'

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  kernelSendJson(res, status, payload, { 'Cache-Control': 'no-store' })
}

function sendPreviewError(res: ServerResponse, status: number, code: string, message: string): void {
  sendJson(res, status, { error: { code, message } })
}

export const OFFICE_PREVIEW_INTERNAL_ROUTES: readonly HttpRoute<PlatformRoutesIo>[] = [
  predicateRoute(
    'INTERNAL /internal/office-preview',
    (req, url) =>
      url.pathname === INTERNAL_OFFICE_PREVIEW_PATH &&
      (req.method === 'GET' || req.method === 'POST'),
    (io, req, res, url) => {
      io.containerBridgeRoutes.handleInternalOfficePreview(req, res, url, {
        readBody: (r, max) => io.readBody(r, max),
        agentCwds: () =>
          io.deps.agentsConfig.agents.map((a) => a.cwd).filter((c): c is string => Boolean(c)),
        onErrorLog: (code, detail) =>
          io.log.warn('internal office-preview error', { code, detail }),
      }).catch((err) => {
        io.log.error('internal office-preview handler crashed', undefined, err as Error)
        if (!res.headersSent) {
          sendPreviewError(res, 500, 'INTERNAL', 'internal office preview error')
        }
      })
      return true
    },
  ),
  predicateRoute(
    'GET /internal/office-preview/page',
    (req, url) => url.pathname === INTERNAL_OFFICE_PREVIEW_PAGE_PATH && req.method === 'GET',
    (io, req, res, url) => {
      io.containerBridgeRoutes.handleInternalOfficePreviewPage(req, res, url, {
        onErrorLog: (code, detail) =>
          io.log.warn('internal office-preview/page error', { code, detail }),
      }).catch((err) => {
        io.log.error('internal office-preview/page handler crashed', undefined, err as Error)
        if (!res.headersSent) {
          sendPreviewError(res, 500, 'INTERNAL', 'internal office preview page error')
        }
      })
      return true
    },
  ),
]

export const SWARM_COMMAND_INTERNAL_ROUTES: readonly HttpRoute<PlatformRoutesIo>[] = [
  predicateRoute(
    'POST /internal/swarm/command',
    (req, url) => INTERNAL_SWARM_COMMAND_PATH_RE.test(url.pathname) && req.method === 'POST',
    (io, req, res, url) => {
      io.containerBridgeRoutes.handleInternalSwarmCommand(req, res, url, {
        lookupSessionTarget: (sid) => io.sessions.resolveAntigravitySwarmTarget(sid),
      }).catch((err) => {
        io.log.error('internal swarm command handler crashed', undefined, err as Error)
        if (!res.headersSent) {
          sendJson(res, 500, { ok: false, code: 'INTERNAL', error: 'internal swarm command error' })
        }
      })
      return true
    },
  ),
]

export const SESSION_BACKGROUND_INTERNAL_ROUTES: readonly HttpRoute<PreAuthRoutesIo>[] = [
  predicateRoute(
    'POST /internal/sessions/:id/codex-ultra',
    (req, url) => req.method === 'POST' && INTERNAL_SESSION_ULTRA_RE.test(url.pathname),
    (io, req, res, url) => {
      io.verifiedSessionRoutes.handleInternalUltraConsent(req, res, url, { ultraSession: io.ultraSession, ultraOwner: io.ultraOwner }).catch(() => {
        if (!res.headersSent) sendJson(res, 500, { error: 'consent unavailable' })
      })
      return true
    },
  ),
  predicateRoute(
    'GET /internal/sessions/:id/background-state',
    (req, url) => INTERNAL_SESSION_BG_STATE_RE.test(url.pathname) && req.method === 'GET',
    (io, req, res, url) => {
      io.verifiedSessionRoutes.handleInternalSessionBackgroundState(req, res, url, {
        delegateJobs: io.delegateJobs,
        ensureDelegateInflightSurface: io.ensureDelegateInflightSurface,
        listCronJobsWithMeta: io.listCronJobsWithMeta,
      }).catch((err) => {
        io.log.error('internal session background-state handler crashed', undefined, err as Error)
        if (!res.headersSent) {
          sendJson(res, 500, { ok: false, code: 'INTERNAL', error: 'internal background state error' })
        }
      })
      return true
    },
  ),
  predicateRoute(
    'POST /internal/sessions/:id/inflight-delegates/:jobId/cancel',
    (req, url) => INTERNAL_SESSION_DELEGATE_CANCEL_RE.test(url.pathname) && req.method === 'POST',
    (io, req, res, url) => {
      io.verifiedSessionRoutes.handleInternalSessionDelegateCancel(req, res, url, {
        delegateCancelHost: io.delegateCancelHost,
      }).catch((err) => {
        io.log.error('internal delegate cancel handler crashed', undefined, err as Error)
        if (!res.headersSent) {
          sendJson(res, 500, { ok: false, code: 'INTERNAL', error: 'internal delegate cancel error' })
        }
      })
      return true
    },
  ),
  predicateRoute(
    'POST /internal/sessions/:id/bg-commands/:jobId/cancel',
    (req, url) => INTERNAL_SESSION_BG_CMD_CANCEL_RE.test(url.pathname) && req.method === 'POST',
    (io, req, res, url) => {
      io.verifiedSessionRoutes.handleInternalSessionBgCmdCancel(req, res, url).catch((err) => {
        io.log.error('internal bg-command cancel handler crashed', undefined, err as Error)
        if (!res.headersSent) {
          sendJson(res, 500, { ok: false, code: 'INTERNAL', error: 'internal bg command cancel error' })
        }
      })
      return true
    },
  ),
]
