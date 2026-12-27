/**
 * App config routes (/api/features, /api/config)
 *
 * Ordered route table moved out of Gateway._handleHttpAfterCommercial (FINDINGS §7.5 step 2b,
 * OCV5-468). Each entry's match is the original branch condition and its handler the original
 * branch body (`return` → `return true`; a branch that falls through returns false; `path` /
 * `method` are the method's own `url.pathname` / `req.method ?? 'GET'` copies), so dispatchRoutes()
 * over this table behaves exactly like the if-chain it replaces. The Gateway dispatches it at the spot
 * the inline block used to be. Order matters: the first entry whose handler returns true wins.
 *
 * Dependencies are the narrow AppConfigRoutesIo below instead of the whole Gateway (read-only Gateway fields are
 * exposed as getters). Equivalence with the original chain: __tests__/httpRouteTables.test.ts.
 */
import { createHash } from 'node:crypto'
import type { ServerResponse } from 'node:http'
import type { ServerFeatures } from '@openclaude/protocol'
import { serverFeatureSnapshot } from '../gatewayRuntimeSettings.js'
import type { GatewayDeps } from '../gatewayTypes.js'
import { type HttpRoute, predicateRoute } from './routeTable.js'

export interface AppConfigRoutesIo {
  sendError(res: ServerResponse, code: number, message: string): void
  sendJson(res: ServerResponse, code: number, body: unknown): void
  readonly deps: GatewayDeps
  getServerFeatures?: () => ServerFeatures
  getRuntimeConfigMeta?: () => { epoch: string; etag: string }
}

function normalizeEtagToken(tag: string): string {
  const trimmed = tag.trim()
  return trimmed.startsWith('W/') ? trimmed.slice(2).trim() : trimmed
}

function matchesIfNoneMatch(
  header: string | string[] | undefined,
  currentEtag: string,
): boolean {
  if (!header || !currentEtag) return false
  const raw = Array.isArray(header) ? header.join(',') : header
  const target = normalizeEtagToken(currentEtag)
  for (const part of raw.split(',')) {
    const token = part.trim()
    if (!token) continue
    if (token === '*') return true
    if (normalizeEtagToken(token) === target) return true
  }
  return false
}

function computeWeaklessEtag(prefix: string, epoch: string, payload: unknown): string {
  const digest = createHash('sha256')
    .update(`${epoch}:${JSON.stringify(payload)}`)
    .digest('hex')
    .slice(0, 12)
  return `"${prefix}-${epoch}-${digest}"`
}

export const APP_CONFIG_ROUTES: readonly HttpRoute<AppConfigRoutesIo>[] = [
  // Server-side feature flags for the web UI (live RuntimeConfigClient with process.env fallback).
  // Its own route because /api/config stays host-only: the master proxies only this one.
  predicateRoute(
    '/api/features',
    (_req, url) => url.pathname === '/api/features',
    (io, req, res, _url) => {
      if (req.method !== 'GET') {
        io.sendError(res, 405, 'method not allowed')
        return true
      }
      const features = io.getServerFeatures
        ? io.getServerFeatures()
        : serverFeatureSnapshot()
      const meta = io.getRuntimeConfigMeta
        ? io.getRuntimeConfigMeta()
        : { epoch: '0', etag: '' }
      const epoch = meta.epoch || '0'
      const etag = meta.etag || computeWeaklessEtag('features', epoch, features)
      const headers = {
        ETag: etag,
        'X-OpenClaude-Config-Epoch': epoch,
        'Cache-Control': 'no-store',
      }
      if (matchesIfNoneMatch(req.headers['if-none-match'], etag)) {
        res.writeHead(304, headers)
        res.end()
        return true
      }
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', ...headers })
      res.end(JSON.stringify({ features, config_epoch: epoch }))
      return true
    },
  ),
  predicateRoute(
    '/api/config',
    (_req, url) => url.pathname === '/api/config',
    (io, req, res, _url) => {
      const activeMcps: Array<{ id: string; label?: string; provider?: string; tools?: string[] }> =
        []
      const activeProvider = io.deps.config.provider
      for (const srv of io.deps.config.mcpServers ?? []) {
        if (srv.enabled === false) continue
        if (srv.provider && srv.provider !== activeProvider) continue
        activeMcps.push({ id: srv.id, label: srv.label, provider: srv.provider, tools: srv.tools })
      }
      const authInfo: Record<string, any> = { mode: io.deps.config.auth.mode }
      if (io.deps.config.auth.claudeOAuth?.accessToken) {
        authInfo.claudeOAuth = {
          active: true,
          expiresAt: io.deps.config.auth.claudeOAuth.expiresAt,
        }
      }
      const features = io.getServerFeatures
        ? io.getServerFeatures()
        : serverFeatureSnapshot()
      const meta = io.getRuntimeConfigMeta
        ? io.getRuntimeConfigMeta()
        : { epoch: '0', etag: '' }
      const epoch = meta.epoch || '0'
      const payload = {
        gateway: { bind: io.deps.config.gateway.bind, port: io.deps.config.gateway.port },
        defaults: io.deps.config.defaults,
        channels: Object.keys(io.deps.config.channels),
        provider: activeProvider,
        auth: authInfo,
        mcpServers: activeMcps,
        features,
        config_epoch: epoch,
      }
      const etag = computeWeaklessEtag('config', epoch, payload)
      const headers = {
        ETag: etag,
        'X-OpenClaude-Config-Epoch': epoch,
        'Cache-Control': 'no-store',
      }
      if (matchesIfNoneMatch(req.headers['if-none-match'], etag)) {
        res.writeHead(304, headers)
        res.end()
        return true
      }
      res.writeHead(200, { 'Content-Type': 'application/json', ...headers })
      res.end(JSON.stringify(payload))
      return true
    },
  ),
]
