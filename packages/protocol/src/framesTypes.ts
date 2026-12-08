/**
 * Pure zero-TypeBox runtime constants, validators, and type-only re-exports for frames.
 * Browser/frontend consumers should import from `@openclaude/protocol/framesTypes` instead
 * of `@openclaude/protocol/frames` or `@openclaude/protocol/browser` to avoid pulling
 * `@sinclair/typebox` into the first-screen bundle.
 */

/** Browser-authored user-message id carried across the active-turn replay
 * protocol. Keep one validator for gateway ingress and lossless-tape parsing
 * so the runtime marker and durable attribution cannot drift. */
export const CLIENT_MESSAGE_ID_PATTERN = '^[A-Za-z0-9_-]{1,128}$'
export const CLIENT_MESSAGE_ID_RE = new RegExp(CLIENT_MESSAGE_ID_PATTERN)
export const isClientMessageId = (value: unknown): value is string =>
  typeof value === 'string' && CLIENT_MESSAGE_ID_RE.test(value)

/** Durable session rows predate the browser protocol contract and may contain
 * a legacy colon-delimited id (for example `cm:user:large`). Readers and the
 * legacy REST append route must accept the union without weakening new
 * browser-authored frame validation. */
export const PERSISTED_CLIENT_MESSAGE_ID_PATTERN =
  '^(?:[A-Za-z0-9_-]{1,128}|[A-Za-z0-9_:-]{1,80})$'
export const PERSISTED_CLIENT_MESSAGE_ID_RE = new RegExp(PERSISTED_CLIENT_MESSAGE_ID_PATTERN)
export const isPersistedClientMessageId = (value: unknown): value is string =>
  typeof value === 'string' && PERSISTED_CLIENT_MESSAGE_ID_RE.test(value)

export const CONTROL_ID_PATTERN = '^[A-Za-z0-9._:-]{1,128}$'
export const CONTROL_ID_RE = new RegExp(CONTROL_ID_PATTERN)
export const isControlId = (value: unknown): value is string =>
  typeof value === 'string' && CONTROL_ID_RE.test(value)

export type SessionWorkspaceMode = 'legacy' | 'isolated_v1'
export const parseSessionWorkspaceMode = (value: unknown): SessionWorkspaceMode | null =>
  value === 'legacy' || value === 'isolated_v1' ? value : null

export const MAX_ATTACHMENTS_PER_MESSAGE = 8

/** Prompt queue durable JSON and HTTP body budget. Referenced attachment
 * bytes use MAX_UPLOAD_TOTAL_BYTES and are not copied into this body. */
export const PROMPT_QUEUE_MAX_TOTAL_CONTENT_BYTES = 300 * 1024 * 1024

export const PROMPT_QUEUE_V1_ENV = 'OC_PROMPT_QUEUE_V1'
export const PROMPT_STEER_CODEX_NATIVE_ENV = 'OC_PROMPT_STEER_CODEX_NATIVE'
export const PROMPT_STEER_CCB_FORK_ENV = 'OC_PROMPT_STEER_CCB_FORK'
export const PROMPT_QUEUE_V1_CAPABILITY = 'promptQueueV1'

export const PROMPT_QUEUE_VERSION_PATTERN = '^(0|[1-9][0-9]*)$'
const PROMPT_QUEUE_VERSION_RE = new RegExp(PROMPT_QUEUE_VERSION_PATTERN)
export type PromptQueueVersion = string

export const isPromptQueueVersion = (value: unknown): value is PromptQueueVersion =>
  typeof value === 'string' && PROMPT_QUEUE_VERSION_RE.test(value)

/** Parse the canonical decimal wire version without crossing JS's safe-integer boundary. */
export function parsePromptQueueVersion(value: PromptQueueVersion): bigint {
  if (!isPromptQueueVersion(value)) throw new TypeError('invalid prompt queue version')
  return BigInt(value)
}

/** Return the next canonical wire version. The result is strictly greater than the input. */
export function nextPromptQueueVersion(value: PromptQueueVersion): PromptQueueVersion {
  return (parsePromptQueueVersion(value) + 1n).toString()
}

/** Compare canonical queue versions while preserving the full BIGINT range. */
export function comparePromptQueueVersions(
  left: PromptQueueVersion,
  right: PromptQueueVersion,
): -1 | 0 | 1 {
  const leftValue = parsePromptQueueVersion(left)
  const rightValue = parsePromptQueueVersion(right)
  return leftValue < rightValue ? -1 : leftValue > rightValue ? 1 : 0
}

export type PromptQueueItemId = string
export const isPromptQueueItemId = isClientMessageId

export function promptQueueItemIdFromClientMessageId(clientMessageId: string): PromptQueueItemId {
  if (!isPromptQueueItemId(clientMessageId)) {
    throw new TypeError('invalid prompt queue item id')
  }
  return clientMessageId
}

// Type-only re-exports of frame contracts (erased at compile time; zero runtime TypeBox edge).
export type {
  AnyFrame,
  CallTokenUsageSnapshot,
  ControlCompact,
  ControlFrame,
  GoalStateSnapshot,
  InboundFrame,
  InboundMessage,
  InboundPromptQueueDelete,
  InboundPromptQueueInterject,
  InboundPromptQueueReorder,
  MediaRef,
  OutboundAck,
  OutboundActiveTurnReplayStart,
  OutboundCallUsage,
  OutboundCodexBilling,
  OutboundContentBlock,
  OutboundControlReceipt,
  OutboundError,
  OutboundExternalEngineBilling,
  OutboundMessage,
  OutboundModelSwitchPrepared,
  OutboundPermissionRequest,
  OutboundPermissionSettled,
  OutboundResumeFailed,
  OutboundSessionCompactResult,
  OutboundSessionSnapshot,
  OutboundTurnStatus,
  OutboundTurnUsage,
  Peer,
  PromptQueueMutationFrame,
  RetryStatus,
  SessionContextPressure,
  SessionSnapshot,
  SysContextCompacted,
  SysContextRebuilt,
  SysGoalSnapshot,
  SysIncident,
  SysMuseResult,
  SysRecoveryStatus,
  SysStudioEvent,
  TurnTokenUsageSnapshot,
} from './frames.js'
