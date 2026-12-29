import type {
  PromptQueueAttachmentRef,
  PromptQueueDetailContract,
  PromptQueueMutationOperation,
  PromptQueueMutationOutcome,
  PromptQueueSnapshot,
} from '@openclaude/protocol'
import type { PoolClient } from 'pg'

export const CLAIM_TTL_SECONDS = 30
export const PG_BIGINT_MAX = 9_223_372_036_854_775_807n
export const ITEM_ID_RE = /^[A-Za-z0-9_-]{1,128}$/
export const MEDIA_URL_RE = /^\/api\/media\/[0-9a-f]{64}\.[A-Za-z0-9]{1,32}$/
export const MEDIA_KINDS = new Set(['image', 'audio', 'video', 'file'])

export interface PromptQueueOwner {
  userId: bigint
  sessionKey: string
  clientSessionId: string
  agentId: string
  peer: { id: string; kind: 'dm' }
}

export interface PromptQueueMutationResult {
  snapshot: PromptQueueSnapshot
  /** Server-only native/fork delivery dedupe token; never browser-authored. */
  deliveryToken?: string
}

export type { PromptQueueClaimRequest, PromptQueueClaimResult } from '@openclaude/protocol'

export type PromptQueueDetail = PromptQueueDetailContract<Record<string, unknown>>

export class PromptQueueStoreError extends Error {
  constructor(
    readonly code:
      | 'INVALID_OWNER'
      | 'INVALID_REQUEST'
      | 'IDEMPOTENCY_CONFLICT'
      | 'ITEM_NOT_FOUND'
      | 'QUEUE_LIMIT'
      | 'CONTENT_LIMIT'
      | 'CLAIM_CAS_MISMATCH'
      | 'EPOCH_EXHAUSTED'
      | 'VERSION_EXHAUSTED',
    message: string,
  ) {
    super(message)
    this.name = 'PromptQueueStoreError'
  }
}

export interface HeadRow {
  owner_user_id: string
  session_key: string
  client_session_id: string
  agent_id: string
  version: string
  active_turn_id: string | null
  active_item_id: string | null
  active_trace_id: string | null
  active_started_at: Date | null
  steer_delivery: 'native' | 'fork-native' | 'turn-boundary' | null
  coordinator_epoch: string
  lease_owner: string | null
  lease_until: Date | null
  current_claim_token: string | null
}

export interface ItemRow {
  item_id: string
  client_message_id: string
  position: number | null
  state: 'queued' | 'dispatch_claimed' | 'active' | 'steer_pending' | 'delivery_unknown' | 'blocked'
  display_text: string
  content_json: Record<string, unknown>
  content_sha256: string
  content_bytes: string
  requested_execution: Record<string, unknown>
  delivery_mode: string | null
  expected_turn_id: string | null
  delivery_idempotency_key: string | null
  delivery_token: string | null
  engine_receipt: Record<string, unknown> | null
  blocked_reason_code: string | null
  created_at: Date
  updated_at: Date
}

export interface MutationRow {
  idempotency_key: string
  operation: PromptQueueMutationOperation
  request_sha256: string
  outcome: Exclude<PromptQueueMutationOutcome, 'duplicate'>
  applied_version: string | null
  result_code: string | null
  delivery_token: string | null
}

export interface MutationProjection {
  idempotencyKey: string
  operation: PromptQueueMutationOperation
  outcome: PromptQueueMutationOutcome
  appliedVersion?: string
  code?: string
}

export interface PreparedContent {
  content: Record<string, unknown>
  canonical: string
  hash: string
  bytes: bigint
  displayText: string
  attachments: PromptQueueAttachmentRef[]
}

export type Db = Pick<PoolClient, 'query'>
