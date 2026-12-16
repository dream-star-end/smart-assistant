/**
 * OCP-01 LimitRegistry declarations for direct container preview Quick Tunnels
 * (`directContainerPreview.ts`). Wires `onLimitHit` into `systemEvalRegistry`
 * so exceeded preview limits surface live in system eval telemetry.
 */
import {
  type LimitDeclaration,
  type LimitHitEvent,
  type LimitHitHandler,
  type LimitRegistry,
  createLimitRegistry,
} from '@openclaude/kernel'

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
