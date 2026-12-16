/**
 * OCP-01 LimitRegistry declarations for direct container preview Quick Tunnels
 * (`directContainerPreview.ts`). Wires `onLimitHit` into `systemEvalRegistry`
 * so exceeded preview limits surface live in system eval telemetry.
 */
import type { IncomingHttpHeaders } from 'node:http'

import {
  type LimitDeclaration,
  type LimitHitEvent,
  type LimitHitHandler,
  type LimitRegistry,
  createLimitRegistry,
} from '@openclaude/kernel'
import { CONTAINER_PREVIEW_DIRECT_COOKIE } from '@openclaude/protocol'

import { recordLimitHitEvent } from '../observability/systemEvalRegistry.js'

export const DIRECT_CONTAINER_PREVIEW_LIMIT_IDS = {
  bootstrapTtlMs: 'direct_container_preview.session.bootstrap_ttl_ms',
  hardTtlMs: 'direct_container_preview.session.hard_ttl_ms',
  idleTtlMs: 'direct_container_preview.session.idle_ttl_ms',
  connectTimeoutMs: 'direct_container_preview.proxy.connect_timeout_ms',
  maxRequestBodyBytes: 'direct_container_preview.http.max_request_body_bytes',
  maxHttpRequestsPerSession: 'direct_container_preview.http.max_concurrent_per_session',
  defaultMaxWsPerSession: 'direct_container_preview.ws.default_max_per_session',
  defaultMaxWsGlobal: 'direct_container_preview.ws.default_max_global',
  maxTunnelLogBytes: 'direct_container_preview.tunnel.max_log_bytes',
  defaultGlobalCap: 'direct_container_preview.tunnel.default_global_cap',
  defaultTunnelAcquireTimeoutMs: 'direct_container_preview.tunnel.default_acquire_timeout_ms',
  tunnelStartTimeoutMs: 'direct_container_preview.tunnel.start_timeout_ms',
} as const

export const DIRECT_CONTAINER_PREVIEW_LIMITS: readonly LimitDeclaration[] = Object.freeze([
  Object.freeze({
    id: DIRECT_CONTAINER_PREVIEW_LIMIT_IDS.bootstrapTtlMs,
    domain: 'direct_container_preview.session',
    tier: 'L1_protocol',
    unit: 'ms',
    rationale:
      'Expire one-use direct preview bootstrap tickets after 30s to limit replay window and reclaim abandoned tunnels',
    onHit: 'fail_loud',
    owner: 'commercial-preview',
    tunable: false,
    value: 30_000,
  }),
  Object.freeze({
    id: DIRECT_CONTAINER_PREVIEW_LIMIT_IDS.hardTtlMs,
    domain: 'direct_container_preview.session',
    tier: 'L2_budget',
    unit: 'ms',
    rationale:
      'Cap total direct preview Quick Tunnel lifetime at 30 minutes to prevent indefinite tunnel slot and process retention',
    onHit: 'fail_loud',
    owner: 'commercial-preview',
    tunable: true,
    value: 30 * 60_000,
  }),
  Object.freeze({
    id: DIRECT_CONTAINER_PREVIEW_LIMIT_IDS.idleTtlMs,
    domain: 'direct_container_preview.session',
    tier: 'L2_budget',
    unit: 'ms',
    rationale:
      'Revoke direct preview sessions after 10 minutes without owner heartbeat to release cloudflared tunnel capacity',
    onHit: 'fail_loud',
    owner: 'commercial-preview',
    tunable: true,
    value: 10 * 60_000,
  }),
  Object.freeze({
    id: DIRECT_CONTAINER_PREVIEW_LIMIT_IDS.connectTimeoutMs,
    domain: 'direct_container_preview.proxy',
    tier: 'L1_protocol',
    unit: 'ms',
    rationale:
      'Abort stalled master-to-container TCP/TLS preview dials after 5s so browser requests fail fast instead of hanging',
    onHit: 'fail_loud',
    owner: 'commercial-preview',
    tunable: true,
    value: 5_000,
  }),
  Object.freeze({
    id: DIRECT_CONTAINER_PREVIEW_LIMIT_IDS.maxRequestBodyBytes,
    domain: 'direct_container_preview.http',
    tier: 'L0_physical',
    unit: 'bytes',
    rationale:
      'Cap proxied preview HTTP request body size at 16 MiB to protect master memory and loopback bandwidth',
    onHit: 'fail_loud',
    owner: 'commercial-preview',
    tunable: true,
    value: 16 * 1024 * 1024,
  }),
  Object.freeze({
    id: DIRECT_CONTAINER_PREVIEW_LIMIT_IDS.maxHttpRequestsPerSession,
    domain: 'direct_container_preview.http',
    tier: 'L0_physical',
    unit: 'requests',
    rationale:
      'Bound concurrent in-flight HTTP proxy requests per preview session to prevent socket exhaustion against a single container',
    onHit: 'backpressure',
    owner: 'commercial-preview',
    tunable: true,
    value: 32,
  }),
  Object.freeze({
    id: DIRECT_CONTAINER_PREVIEW_LIMIT_IDS.defaultMaxWsPerSession,
    domain: 'direct_container_preview.ws',
    tier: 'L0_physical',
    unit: 'connections',
    rationale:
      'Cap concurrent pending and active WebSocket upgrades per preview session (e.g. Vite HMR) to protect container FDs',
    onHit: 'backpressure',
    owner: 'commercial-preview',
    tunable: true,
    value: 16,
  }),
  Object.freeze({
    id: DIRECT_CONTAINER_PREVIEW_LIMIT_IDS.defaultMaxWsGlobal,
    domain: 'direct_container_preview.ws',
    tier: 'L0_physical',
    unit: 'connections',
    rationale:
      'Bound aggregate proxied preview WebSockets across the master slot to protect host socket and memory headroom',
    onHit: 'backpressure',
    owner: 'commercial-preview',
    tunable: true,
    value: 64,
  }),
  Object.freeze({
    id: DIRECT_CONTAINER_PREVIEW_LIMIT_IDS.maxTunnelLogBytes,
    domain: 'direct_container_preview.tunnel',
    tier: 'L0_physical',
    unit: 'bytes',
    rationale:
      'Keep only a 64 KiB rolling stderr/stdout tail per cloudflared process to bound diagnostic memory per tunnel',
    onHit: 'truncate_with_ref',
    owner: 'commercial-preview',
    tunable: false,
    value: 64 * 1024,
  }),
  Object.freeze({
    id: DIRECT_CONTAINER_PREVIEW_LIMIT_IDS.defaultGlobalCap,
    domain: 'direct_container_preview.tunnel',
    tier: 'L0_physical',
    unit: 'sessions',
    rationale:
      'Bound concurrent Quick Tunnel child processes per master slot to control host process, FD, and egress overhead',
    onHit: 'backpressure',
    owner: 'commercial-preview',
    tunable: true,
    value: 4,
  }),
  Object.freeze({
    id: DIRECT_CONTAINER_PREVIEW_LIMIT_IDS.defaultTunnelAcquireTimeoutMs,
    domain: 'direct_container_preview.tunnel',
    tier: 'L1_protocol',
    unit: 'ms',
    rationale:
      'Bound cold Quick Tunnel lease wait at 4s so preview issuance falls back promptly when cloudflared startup is slow',
    onHit: 'fail_loud',
    owner: 'commercial-preview',
    tunable: true,
    value: 4_000,
  }),
  Object.freeze({
    id: DIRECT_CONTAINER_PREVIEW_LIMIT_IDS.tunnelStartTimeoutMs,
    domain: 'direct_container_preview.tunnel',
    tier: 'L0_physical',
    unit: 'ms',
    rationale:
      'Kill cloudflared child processes that fail to publish a trycloudflare.com URL within 20s to avoid zombie tunnels',
    onHit: 'fail_loud',
    owner: 'commercial-preview',
    tunable: true,
    value: 20_000,
  }),
])

export function createDirectContainerPreviewLimitRegistry(
  onLimitHit?: LimitHitHandler,
): LimitRegistry {
  const handleLimitHit: LimitHitHandler = (event: LimitHitEvent) => {
    recordLimitHitEvent(event)
    if (onLimitHit) return onLimitHit(event)
  }
  return createLimitRegistry({
    initial: DIRECT_CONTAINER_PREVIEW_LIMITS,
    onLimitHit: handleLimitHit,
  })
}

export const directContainerPreviewLimits: LimitRegistry =
  createDirectContainerPreviewLimitRegistry()

export function previewRequestHeaders(
  incoming: IncomingHttpHeaders,
  websocket = false,
): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {}
  const hop = new Set([
    'connection',
    'keep-alive',
    'proxy-authenticate',
    'proxy-authorization',
    'te',
    'trailer',
    'transfer-encoding',
    'upgrade',
  ])
  for (const [name, value] of Object.entries(incoming)) {
    if (value === undefined) continue
    const lower = name.toLowerCase()
    if (lower === 'host' || lower === 'authorization' || lower === 'proxy-authorization') continue
    if (lower.startsWith('cf-') || lower.startsWith('x-forwarded-')) continue
    if (lower.startsWith('x-openclaude-') || lower.startsWith('x-oc-')) continue
    if (hop.has(lower) && !websocket) continue
    if (lower === 'cookie') {
      const sanitized = stripReservedCookie(Array.isArray(value) ? value.join('; ') : value)
      if (sanitized) out.cookie = sanitized
      continue
    }
    if (Array.isArray(value)) {
      const safe = value.filter((entry) => !/[\r\n]/.test(entry))
      if (safe.length > 0) out[name] = safe
    } else if (!/[\r\n]/.test(value)) {
      out[name] = value
    }
  }
  out['accept-encoding'] = 'identity'
  if (websocket) {
    out.connection = 'Upgrade'
    out.upgrade = 'websocket'
  }
  return out
}

export function stripReservedCookie(raw: string): string {
  return raw
    .split(';')
    .map((part) => part.trim())
    .filter((part) => part && part.split('=', 1)[0] !== CONTAINER_PREVIEW_DIRECT_COOKIE)
    .join('; ')
}

export function sanitizeAppSetCookie(raw: string): string | null {
  if (/[\r\n]/.test(raw)) return null
  const first = raw.split(';', 1)[0] ?? ''
  if (first.slice(0, first.indexOf('=')).trim() === CONTAINER_PREVIEW_DIRECT_COOKIE) return null
  const parts = raw
    .split(';')
    .map((part) => part.trim())
    .filter(
      (part, index) =>
        index === 0 || !/^(?:domain\s*=|samesite\s*=|secure$|partitioned$)/i.test(part),
    )
  if (!parts[0]?.includes('=')) return null
  // The app is rendered in a cross-site iframe. Re-scope its cookies to the
  // one-off preview partition so ordinary local auth/session flows still work
  // without ever becoming unpartitioned third-party state.
  return `${parts.join('; ')}; Secure; SameSite=None; Partitioned`
}

export function sanitizeUpgradeResponseHeaders(rawHeaders: string[]): string | null {
  const lines: string[] = []
  for (let index = 0; index + 1 < rawHeaders.length; index += 2) {
    const name = rawHeaders[index]!
    const value = rawHeaders[index + 1]!
    if (/[\r\n]/.test(name) || /[\r\n]/.test(value)) return null
    const lower = name.toLowerCase()
    if (lower.startsWith('x-openclaude-') || lower.startsWith('x-oc-')) continue
    if (lower === 'set-cookie') {
      const cookie = sanitizeAppSetCookie(value)
      if (cookie) lines.push(`${name}: ${cookie}`)
      continue
    }
    lines.push(`${name}: ${value}`)
  }
  return `${lines.join('\r\n')}\r\n`
}

export function clampInt(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, Math.trunc(value)))
}

export function finiteOr(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}
