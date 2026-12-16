/**
 * OCP-01 LimitRegistry declarations for session read-only share routes (`sessionShareRoutes.ts`).
 * Wires `onLimitHit` into `systemEvalRegistry.recordLimitHitEvent()` for live telemetry.
 */
import {
  type LimitDeclaration,
  type LimitHitEvent,
  type LimitHitHandler,
  type LimitRegistry,
  createLimitRegistry,
} from '@openclaude/kernel'
import { recordLimitHitEvent } from '../observability/systemEvalRegistry.js'

export const SESSION_SHARE_LIMIT_IDS = {
  maxActiveSharesPerSession: 'session_share.quota.max_active_per_session',
  maxSnapshotMessages: 'session_share.snapshot.max_messages',
  maxMessageTextChars: 'session_share.snapshot.max_message_text_chars',
  maxTitleChars: 'session_share.snapshot.max_title_chars',
  maxAgentNameChars: 'session_share.snapshot.max_agent_name_chars',
  maxBodyBytes: 'session_share.http.max_body_bytes',
  maxExpiresDays: 'session_share.ttl.max_expires_days',
} as const

export const SESSION_SHARE_LIMITS: readonly LimitDeclaration[] = Object.freeze([
  Object.freeze({
    id: SESSION_SHARE_LIMIT_IDS.maxActiveSharesPerSession,
    domain: 'commercial.session_share',
    tier: 'L2_budget',
    unit: 'shares',
    rationale: 'Cap active non-revoked share links per session at 50 to prevent unbounded snapshot row proliferation',
    onHit: 'fail_loud',
    owner: 'commercial-http',
    tunable: true,
    value: 50,
  }),
  Object.freeze({
    id: SESSION_SHARE_LIMIT_IDS.maxSnapshotMessages,
    domain: 'commercial.session_share',
    tier: 'L2_budget',
    unit: 'messages',
    rationale: 'Bound frozen share snapshots to 200 messages so public share payloads stay fast to store and render',
    onHit: 'truncate_with_ref',
    owner: 'commercial-http',
    tunable: true,
    value: 200,
  }),
  Object.freeze({
    id: SESSION_SHARE_LIMIT_IDS.maxMessageTextChars,
    domain: 'commercial.session_share',
    tier: 'L2_budget',
    unit: 'chars',
    rationale: 'Cap individual shared message text at 50k chars to keep frozen JSONB snapshot rows bounded',
    onHit: 'truncate_with_ref',
    owner: 'commercial-http',
    tunable: true,
    value: 50_000,
  }),
  Object.freeze({
    id: SESSION_SHARE_LIMIT_IDS.maxTitleChars,
    domain: 'commercial.session_share',
    tier: 'L1_protocol',
    unit: 'chars',
    rationale: 'Cap share snapshot title at 200 chars for metadata headers and share list UI density',
    onHit: 'truncate_with_ref',
    owner: 'commercial-http',
    tunable: false,
    value: 200,
  }),
  Object.freeze({
    id: SESSION_SHARE_LIMIT_IDS.maxAgentNameChars,
    domain: 'commercial.session_share',
    tier: 'L1_protocol',
    unit: 'chars',
    rationale: 'Cap share snapshot agent display name at 80 chars to fit public share badge layout',
    onHit: 'truncate_with_ref',
    owner: 'commercial-http',
    tunable: false,
    value: 80,
  }),
  Object.freeze({
    id: SESSION_SHARE_LIMIT_IDS.maxBodyBytes,
    domain: 'commercial.session_share',
    tier: 'L0_physical',
    unit: 'bytes',
    rationale: 'Enforce 512 KiB HTTP request body cap on share creation to protect server memory from oversized uploads',
    onHit: 'fail_loud',
    owner: 'commercial-http',
    tunable: true,
    value: 512 * 1024,
  }),
  Object.freeze({
    id: SESSION_SHARE_LIMIT_IDS.maxExpiresDays,
    domain: 'commercial.session_share',
    tier: 'L1_protocol',
    unit: 'days',
    rationale: 'Bound finite share link expiration requests to 365 days (permanent links use explicit null)',
    onHit: 'fail_loud',
    owner: 'commercial-http',
    tunable: true,
    value: 365,
  }),
])

export function createSessionShareLimitRegistry(onLimitHit?: LimitHitHandler): LimitRegistry {
  const handleHit: LimitHitHandler = (event: LimitHitEvent) => {
    recordLimitHitEvent(event)
    if (onLimitHit) return onLimitHit(event)
  }
  return createLimitRegistry({ initial: SESSION_SHARE_LIMITS, onLimitHit: handleHit })
}

export const sessionShareLimits: LimitRegistry = createSessionShareLimitRegistry()
