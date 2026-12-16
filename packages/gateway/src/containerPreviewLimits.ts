/**
 * OCP-01 LimitRegistry declarations for in-container webpage preview
 * (`containerPreview.ts`). Replaces module-level hardcoded numeric constants with
 * audited limits and structured `limit.hit` logging.
 */
import {
  type LimitDeclaration,
  type LimitHitEvent,
  type LimitHitHandler,
  type LimitRegistry,
  createLimitRegistry,
} from '@openclaude/kernel'

import { createLogger } from './logger.js'

const log = createLogger({ module: 'containerPreviewLimits' })

export const CONTAINER_PREVIEW_LIMIT_IDS = {
  maxControlBytes: 'container_preview.ws.max_control_bytes',
  maxBufferedBytes: 'container_preview.ws.max_buffered_bytes',
  openTimeoutMs: 'container_preview.session.open_timeout_ms',
  initializationTimeoutMs: 'container_preview.browser.initialization_timeout_ms',
  hardTimeoutMs: 'container_preview.session.hard_timeout_ms',
  idleTimeoutMs: 'container_preview.session.idle_timeout_ms',
  probeTimeoutMs: 'container_preview.probe.timeout_ms',
  cleanupTimeoutMs: 'container_preview.browser.cleanup_timeout_ms',
  directConnectTimeoutMs: 'container_preview.direct.connect_timeout_ms',
  directIdleTimeoutMs: 'container_preview.direct.idle_timeout_ms',
  directAssertionCacheCap: 'container_preview.direct.assertion_cache_cap',
} as const

export const CONTAINER_PREVIEW_LIMITS: readonly LimitDeclaration[] = Object.freeze([
  Object.freeze({
    id: CONTAINER_PREVIEW_LIMIT_IDS.maxControlBytes,
    domain: 'container_preview.ws',
    tier: 'L1_protocol',
    unit: 'bytes',
    rationale:
      'Cap control WebSocket JSON payload size at 64 KiB to prevent oversized control frames from stalling container gateway',
    onHit: 'fail_loud',
    owner: 'gateway-preview',
    tunable: false,
    value: 64 * 1024,
  }),
  Object.freeze({
    id: CONTAINER_PREVIEW_LIMIT_IDS.maxBufferedBytes,
    domain: 'container_preview.ws',
    tier: 'L0_physical',
    unit: 'bytes',
    rationale:
      'Drop screencast frames when WebSocket send buffer exceeds 2 MiB to bound container memory under slow links',
    onHit: 'backpressure',
    owner: 'gateway-preview',
    tunable: true,
    value: 2 * 1024 * 1024,
  }),
  Object.freeze({
    id: CONTAINER_PREVIEW_LIMIT_IDS.openTimeoutMs,
    domain: 'container_preview.session',
    tier: 'L1_protocol',
    unit: 'ms',
    rationale:
      'Close authenticated preview WebSockets that do not send an open message within 5s to avoid idle connection leaks',
    onHit: 'fail_loud',
    owner: 'gateway-preview',
    tunable: true,
    value: 5_000,
  }),
  Object.freeze({
    id: CONTAINER_PREVIEW_LIMIT_IDS.initializationTimeoutMs,
    domain: 'container_preview.browser',
    tier: 'L0_physical',
    unit: 'ms',
    rationale:
      'Abort Chromium launch and initial CDP page setup after 30s so stuck browser startups fail fast and release resources',
    onHit: 'fail_loud',
    owner: 'gateway-preview',
    tunable: true,
    value: 30_000,
  }),
  Object.freeze({
    id: CONTAINER_PREVIEW_LIMIT_IDS.hardTimeoutMs,
    domain: 'container_preview.session',
    tier: 'L2_budget',
    unit: 'ms',
    rationale:
      'Cap total in-container Chromium preview session duration at 15 minutes to reclaim headless browser RAM/CPU',
    onHit: 'fail_loud',
    owner: 'gateway-preview',
    tunable: true,
    value: 15 * 60_000,
  }),
  Object.freeze({
    id: CONTAINER_PREVIEW_LIMIT_IDS.idleTimeoutMs,
    domain: 'container_preview.session',
    tier: 'L2_budget',
    unit: 'ms',
    rationale:
      'Tear down idle headless Chromium preview sessions after 3 minutes of inactivity to preserve container memory',
    onHit: 'fail_loud',
    owner: 'gateway-preview',
    tunable: true,
    value: 3 * 60_000,
  }),
  Object.freeze({
    id: CONTAINER_PREVIEW_LIMIT_IDS.probeTimeoutMs,
    domain: 'container_preview.probe',
    tier: 'L1_protocol',
    unit: 'ms',
    rationale:
      'Enforce an 8s wall-clock ceiling on local preview URL HTML probes so unresponsive dev servers do not hang callers',
    onHit: 'fail_loud',
    owner: 'gateway-preview',
    tunable: true,
    value: 8_000,
  }),
  Object.freeze({
    id: CONTAINER_PREVIEW_LIMIT_IDS.cleanupTimeoutMs,
    domain: 'container_preview.browser',
    tier: 'L0_physical',
    unit: 'ms',
    rationale:
      'Bound graceful CDP/Chromium teardown at 2s before escalating to SIGKILL so replacement preview sessions are never blocked',
    onHit: 'fail_loud',
    owner: 'gateway-preview',
    tunable: true,
    value: 2_000,
  }),
  Object.freeze({
    id: CONTAINER_PREVIEW_LIMIT_IDS.directConnectTimeoutMs,
    domain: 'container_preview.direct',
    tier: 'L1_protocol',
    unit: 'ms',
    rationale:
      'Abort direct preview loopback connections to local container dev servers after 5s to surface dead targets quickly',
    onHit: 'fail_loud',
    owner: 'gateway-preview',
    tunable: true,
    value: 5_000,
  }),
  Object.freeze({
    id: CONTAINER_PREVIEW_LIMIT_IDS.directIdleTimeoutMs,
    domain: 'container_preview.direct',
    tier: 'L0_physical',
    unit: 'ms',
    rationale:
      'Close stalled direct preview upstream HTTP responses after 60s of socket inactivity to prevent FD leaks',
    onHit: 'fail_loud',
    owner: 'gateway-preview',
    tunable: true,
    value: 60_000,
  }),
  Object.freeze({
    id: CONTAINER_PREVIEW_LIMIT_IDS.directAssertionCacheCap,
    domain: 'container_preview.direct',
    tier: 'L0_physical',
    unit: 'entries',
    rationale:
      'Cap in-memory consumed one-use preview assertion replay map at 4,096 entries to bound heap usage under high request rates',
    onHit: 'truncate_with_ref',
    owner: 'gateway-preview',
    tunable: true,
    value: 4_096,
  }),
])

function handleContainerPreviewLimitHit(event: LimitHitEvent): void {
  log.info('limit.hit', {
    limitId: event.limitId,
    domain: event.domain,
    tier: event.tier,
    unit: event.unit,
    actual: event.actual,
    cap: event.cap,
    actionTaken: event.actionTaken,
  })
}

export function createContainerPreviewLimitRegistry(
  onLimitHit?: LimitHitHandler,
): LimitRegistry {
  return createLimitRegistry({
    initial: CONTAINER_PREVIEW_LIMITS,
    onLimitHit: onLimitHit ?? handleContainerPreviewLimitHit,
  })
}

export const containerPreviewLimits: LimitRegistry = createContainerPreviewLimitRegistry()

export function parsePositiveSafeInteger(value: string | undefined): number | null {
  if (!value || !/^[1-9][0-9]{0,15}$/.test(value)) return null
  const parsed = Number(value)
  return Number.isSafeInteger(parsed) ? parsed : null
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

export function finite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

export function clampCoordinate(value: number, limit: number): number {
  return Math.min(limit, Math.max(0, value))
}

export function clampDelta(value: number): number {
  return Math.min(4_000, Math.max(-4_000, value))
}

export function bounded(value: string, max: number): string {
  return value.length <= max ? value : value.slice(0, max)
}
