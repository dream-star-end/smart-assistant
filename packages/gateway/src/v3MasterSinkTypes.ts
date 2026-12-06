/**
 * Shared pure types, wire payload contracts, error class, and retry-queue port
 * for `v3MasterSink.ts` and `v3MasterRetryQueue.ts`.
 *
 * Extracted as a leaf seam in `gateway-master-client` (`v3*.ts`) to break the
 * 5-file cycle involving `subprocessRunner.ts`, `ccbTranscriptRestore.ts`,
 * `v3MasterSink.ts`, `v3MasterRetryQueue.ts`, and `ccbMessageParser.ts`.
 */
import type { DurableAgentGroup, DurableCodexBilling, TurnWaiveReason } from '@openclaude/protocol'
import type { DurableRuntimeEvent, SegmentRecord, TurnToolEntry } from './engine/engineEvents.js'

/**
 * Wire-shape payload. Mirrors what attemptSend serializes to the master.
 *
 * Wire optional vs live required: the on-disk retry queue may carry
 * entries written by a pre-Fix-A gateway image (no `agentId` field) —
 * the drainer must be able to deserialize them. So this wire shape
 * marks `agentId?: string`. Live callers in sessionManager use the
 * stricter {@link V3MasterSinkPayload} that requires `agentId`.
 */
export interface V3MasterSinkWirePayload {
  /** Agent that produced this turn. Optional on the wire ONLY to allow
   *  the retry queue to deserialize legacy on-disk entries. */
  agentId?: string
  sessionId: string
  turnIndex: number
  /** Browser-authored persisted user-row id for this webchat turn. */
  clientMessageId?: string
  /** RFC-v5-durable-turn-dispatch §2.4/§3 — durable dispatch identity. */
  dispatchId?: string
  attemptNo?: number
  status: 'completed' | 'interrupted' | 'crashed'
  /** Stable logical turn identity used by lossless persistence and exact billing. */
  turnKey?: string
  /** Platform-owned reason for waiving this exact logical turn. */
  waiveReason?: TurnWaiveReason
  /** Immutable post-terminal continuation of an already finalized paid turn. */
  continuationOfTurnKey?: string
  /** Delegate usage is attributed to this leader turn when present. */
  parentTurnKey?: string
  /** Assistant text — the user-visible content. */
  text: string
  /** Optional full reasoning/thinking text accumulated by ccbMessageParser. */
  thinkingText?: string
  /** Optional client-supplied wall-clock ms. */
  createdAt?: number
  /** Joins this assistant message with the eventual `appendCostCredits` patch. */
  requestId?: string
  /** CCB agent session id (`runner.sessionId` / `ccb getSessionId`). */
  agentSessionId?: string
  /** Platform goal captured before this turn started. */
  goalId?: string
  goalStateRevision?: number
  /** Token usage gathered by the gateway-side stream finalizer at `message_stop`. */
  usage?: {
    inputTokens?: number
    outputTokens?: number
    cacheReadTokens?: number
    cacheCreationTokens?: number
    totalTokens?: number
    model?: string
    turn?: number
    traceId?: string
  }
  /** Turn was truncated (`max_tokens` / `stop_reason` diverged from `end_turn`). */
  truncated?: boolean
  truncatedReason?: 'max_tokens' | 'pause_turn'
  /** Short error code for refresh-stable error pill. */
  errorCode?: string
  errorDetail?: string
  /** Top-level tool calls completed in this turn. */
  tools?: TurnToolEntry[]
  /** Per-text-segment payload for interleaved refresh ordering. */
  assistantSegments?: SegmentRecord[]
  /** Per-thinking-segment payload for interleaved refresh ordering. */
  thinkingSegments?: SegmentRecord[]
  /** Completed delegations (team cards) for this leader turn. */
  agentGroups?: DurableAgentGroup[]
  /** Main-agent structured response blocks (plan + goal). */
  structuredBlocks?: Array<Record<string, unknown>>
  /** Exact opaque CCB/Codex protocol stream, globally ordered and uncapped. */
  runtimeEvents?: DurableRuntimeEvent[]
  /** Final engine-reported usage, durably co-located with the paid turn. */
  engineBilling?: DurableCodexBilling
  /** Detached ask_user cards (legacy v1 sidecar). */
  permissionCards?: Array<{
    requestId: string
    questions: Array<Record<string, unknown>>
    sessionKey: string
    expiresAt: number
    ts?: number
    channel?: string
    peer?: { id: string; kind: 'dm' | 'group' }
  }>
  /** Optional resolved-state patches for previously persisted ask_user cards. */
  permissionPatches?: Array<{
    requestId: string
    behavior: 'allow' | 'deny'
    settledReason: 'remote' | 'already_settled' | 'disconnect' | 'timeout' | 'crashed' | 'user_stop'
    answers?: Record<string, string>
  }>
  /** Optional user-answer rows that accompany an allow settlement. */
  userAnswerMessages?: Array<{
    id: string
    text: string
    ts?: number
  }>
}

/**
 * Live caller payload — tightens {@link V3MasterSinkWirePayload} by requiring `agentId`.
 */
export interface V3MasterSinkPayload extends V3MasterSinkWirePayload {
  agentId: string
}

export type V3SinkErrorClass = 'transient' | 'session_missing' | 'invalid_body' | 'fatal'

/** Base class so callers can `instanceof V3SinkError` to gate fallback. */
export class V3SinkError extends Error {
  constructor(
    message: string,
    public readonly errorClass: V3SinkErrorClass,
    public readonly httpStatus?: number,
  ) {
    super(message)
    this.name = 'V3SinkError'
  }
}

export interface V3MasterSinkConfig {
  baseUrl: string
  bearer: string
  capsuleRuntimeDisabled?: boolean
}

export interface V3MasterRetryEntry {
  schemaVersion: 1
  payload: V3MasterSinkWirePayload & { createdAt: number }
  firstSeenAt: number
  attempts: number
  lastErrorClass?: V3SinkErrorClass
  lastErrorAt?: number
  /** Truncated error message; never the bearer / payload body. */
  lastErrorMessage?: string
  /** Set after master 200 with settlementHandoff (rev2 B1). */
  settlementHandoff?: boolean
}

export interface DrainStats {
  considered: number
  drained: number
  retried: number
  ttlDropped: number
  fatalDropped: number
  errors: number
  /** Entry remained queued (transient/session_missing, attempts bumped). */
  pending: number
  /** Entries skipped in backoff window via in-memory index without readFile/JSON.parse. */
  backoffCacheHits?: number
  /** Crash-orphaned `*.json.tmp-<pid>-<hex>` files older than STALE_TMP_TTL_MS unlinked. */
  staleTmpCleaned?: number
}

export interface V3MasterRetryQueue {
  /** Persist before the first network attempt. Returns an opaque receipt. */
  stageDurable(entry: V3MasterRetryEntry): Promise<string>
  /** Remove only after master success or an explicit 410 deletion ACK. */
  ackDurable(receipt: string): Promise<void>
  enqueueDurable(entry: V3MasterRetryEntry): Promise<void>
  drainOnce(): Promise<DrainStats>
  /** Fire-and-forget kick. Always single-flight. */
  kick(): void
  startPeriodic(): void
  stopPeriodic(): void
  /** Inspect-only — used by tests + metrics. */
  pendingCount(): Promise<number>
  /** True if a staged entry exists for `(dispatchId, attemptNo)`. */
  hasEntryForDispatch(dispatchId: string, attemptNo: number): Promise<boolean>
}
