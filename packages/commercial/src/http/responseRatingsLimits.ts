/**
 * OCP-01 LimitRegistry declarations for `/api/response-rating` input sanitization (`responseRatings.ts`).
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

export const RESPONSE_RATING_LIMIT_IDS = {
  maxMessageId: 'response_rating.input.max_message_id_chars',
  maxSessionId: 'response_rating.input.max_session_id_chars',
  maxTraceId: 'response_rating.input.max_trace_id_chars',
  maxModel: 'response_rating.input.max_model_chars',
  maxTags: 'response_rating.input.max_tags_count',
  maxTagLen: 'response_rating.input.max_tag_chars',
  maxComment: 'response_rating.input.max_comment_chars',
} as const

export const RESPONSE_RATING_LIMITS: readonly LimitDeclaration[] = Object.freeze([
  Object.freeze({
    id: RESPONSE_RATING_LIMIT_IDS.maxMessageId,
    domain: 'commercial.response_rating',
    tier: 'L1_protocol',
    unit: 'chars',
    rationale: 'Bound messageId upsert key length to match PostgreSQL index column budget without rejecting valid IDs',
    onHit: 'truncate_with_ref',
    owner: 'commercial-http',
    tunable: false,
    value: 256,
  }),
  Object.freeze({
    id: RESPONSE_RATING_LIMIT_IDS.maxSessionId,
    domain: 'commercial.response_rating',
    tier: 'L1_protocol',
    unit: 'chars',
    rationale: 'Bound sessionId lookup/storage length to 128 chars to match session key schema and protect index size',
    onHit: 'truncate_with_ref',
    owner: 'commercial-http',
    tunable: false,
    value: 128,
  }),
  Object.freeze({
    id: RESPONSE_RATING_LIMIT_IDS.maxTraceId,
    domain: 'commercial.response_rating',
    tier: 'L1_protocol',
    unit: 'chars',
    rationale: 'Bound traceId correlation identifier to 128 chars to prevent oversized metadata writes',
    onHit: 'truncate_with_ref',
    owner: 'commercial-http',
    tunable: false,
    value: 128,
  }),
  Object.freeze({
    id: RESPONSE_RATING_LIMIT_IDS.maxModel,
    domain: 'commercial.response_rating',
    tier: 'L1_protocol',
    unit: 'chars',
    rationale: 'Bound model slug string to 128 chars for structured logs and response_rating analytics columns',
    onHit: 'truncate_with_ref',
    owner: 'commercial-http',
    tunable: false,
    value: 128,
  }),
  Object.freeze({
    id: RESPONSE_RATING_LIMIT_IDS.maxTags,
    domain: 'commercial.response_rating',
    tier: 'L1_protocol',
    unit: 'items',
    rationale: 'Cap deduplicated reason tags per rating at 8 items to bound array storage and aggregation cardinality',
    onHit: 'truncate_with_ref',
    owner: 'commercial-http',
    tunable: true,
    value: 8,
  }),
  Object.freeze({
    id: RESPONSE_RATING_LIMIT_IDS.maxTagLen,
    domain: 'commercial.response_rating',
    tier: 'L1_protocol',
    unit: 'chars',
    rationale: 'Cap each rating reason tag at 32 chars so tag chips stay concise in admin analytics and storage',
    onHit: 'truncate_with_ref',
    owner: 'commercial-http',
    tunable: true,
    value: 32,
  }),
  Object.freeze({
    id: RESPONSE_RATING_LIMIT_IDS.maxComment,
    domain: 'commercial.response_rating',
    tier: 'L2_budget',
    unit: 'chars',
    rationale: 'Cap lightweight rating comment at 500 chars to keep per-response feedback compact and separate from full bug reports',
    onHit: 'truncate_with_ref',
    owner: 'commercial-http',
    tunable: true,
    value: 500,
  }),
])

export function createResponseRatingLimitRegistry(onLimitHit?: LimitHitHandler): LimitRegistry {
  const handleHit: LimitHitHandler = (event: LimitHitEvent) => {
    recordLimitHitEvent(event)
    if (onLimitHit) return onLimitHit(event)
  }
  return createLimitRegistry({ initial: RESPONSE_RATING_LIMITS, onLimitHit: handleHit })
}

export const responseRatingLimits: LimitRegistry = createResponseRatingLimitRegistry()
