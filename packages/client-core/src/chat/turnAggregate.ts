/**
 * Pure, zero-DOM `TurnAggregate` projection engine (OCV5-1185 P0-4B).
 *
 * Read-only projection from `ChatMessage[]` into `TurnAggregate` records keyed by
 * `turnRootId`: zero in-place mutation of caller `ChatMessage` objects, unified
 * automatic recovery & `m-recovery-giveup-*` lineage, typed spans, `blockedOnPrompt`,
 * `settledCredits`, `telemetry`, `phase`, and monotonic `terminalDecision`.
 */
import { normalizeTurnErrorCode } from '@openclaude/protocol/turnErrorTaxonomy'
import { hasVisibleAssistantContent } from '../assistantVisibleContent'
import { currentTurnStartIndex } from '../turnBoundary'
import type { ChatMessage } from './model'
import { isPlatedAssistantMessage, isRecoveryControlUserTurn } from './pure'
import {
  type FrozenErrorCardSnapshot,
  isCollapsedAnchorTerminalEvidence,
  isErrorCardHeld,
  isErrorCardHeldWithAnswer,
  isSealedDispatchFailure,
  projectFrozenErrorCardSnapshots,
  resolveErrorCardSnapshot,
} from './render'
import { isSyntheticEmptyTurnNotice } from './sanitizeChatMessages'
import {
  IDLE_TURN_PHASE,
  type TurnLifecycleOutcome,
  type TurnLifecyclePhase,
  turnPhaseClientMessageId,
} from './turnLifecycle'
import {
  type TurnTelemetrySummary,
  type TurnTelemetryTracker,
  projectTurnTelemetrySummary,
} from './turnTelemetryTracker'

export type TurnSpanKind = 'thinking' | 'narrative' | 'toolGroup' | 'permission' | 'swarm'
export type TurnOutcomeKind = 'done' | 'stopped' | 'failed'

export interface TurnTerminalDecision {
  readonly outcome: TurnOutcomeKind
  readonly errorCode?: string
  readonly errorSnapshot?: FrozenErrorCardSnapshot
  readonly terminalMessageId?: string
  readonly isGiveUp?: boolean
}

export interface TurnAttemptSummary {
  readonly attemptIndex: number
  readonly clientMessageId: string
  readonly rootClientMessageId: string
  readonly parentClientMessageId?: string
  readonly automaticRecovery: boolean
  readonly isGiveUpCard: boolean
  readonly recoveryMode?: 'checkpoint' | 'replay'
  readonly startedAt?: number
  readonly endedAt?: number
  readonly messageIds: readonly string[]
  readonly settled: boolean
  readonly errorCode?: string
  readonly errorSnapshot?: FrozenErrorCardSnapshot
  readonly outcome: TurnOutcomeKind | 'in_progress' | 'superseded'
}

export interface TurnSpanSummary {
  readonly kind: TurnSpanKind
  readonly startIndex: number
  readonly endIndex: number
  readonly messageIds: readonly string[]
  readonly pending: boolean
  readonly hasError: boolean
  readonly costCredits?: string
}

export interface TurnAggregate {
  readonly turnRootId: string
  readonly turnStartIndex: number
  readonly turnEndIndex: number
  readonly userMessage?: Readonly<ChatMessage>
  readonly messages: readonly Readonly<ChatMessage>[]
  readonly phase: Readonly<TurnLifecyclePhase>
  readonly attempts: readonly TurnAttemptSummary[]
  readonly spans: readonly TurnSpanSummary[]
  readonly blockedOnPrompt: boolean
  readonly settledCredits?: string
  readonly answerCredits?: string
  readonly processCredits?: string
  readonly settled: boolean
  readonly terminalDecision?: Readonly<TurnTerminalDecision>
  readonly telemetry?: Readonly<TurnTelemetrySummary>
}

export interface TurnProjectionOptions {
  readonly now?: number
  readonly activeClientMessageId?: string
  readonly sessionPhase?: TurnLifecyclePhase
  readonly liveSettledCredits?: string | null
  readonly deferredClientMessageId?: string
  readonly cancelledClientMessageIds?: ReadonlySet<string>
  readonly activeRecoverySourceClientMessageIds?: ReadonlySet<string>
  readonly preserveHeldErrorCards?: boolean
  readonly telemetryTracker?: TurnTelemetryTracker
  readonly parents?: ReadonlyMap<string, string>
}

export interface TurnProjectionResult {
  readonly byRootId: ReadonlyMap<string, TurnAggregate>
  readonly ordered: readonly TurnAggregate[]
  readonly lineageParents: ReadonlyMap<string, string>
}

export interface TurnProjectionEngine {
  buildTurnAggregates(
    messages: readonly ChatMessage[],
    options?: TurnProjectionOptions,
  ): TurnProjectionResult
  projectTurnAggregates(
    messages: readonly ChatMessage[],
    options?: TurnProjectionOptions,
  ): TurnProjectionResult
  projectSingleTurnAggregate(
    messages: readonly ChatMessage[],
    turnStartIdx: number,
    options?: TurnProjectionOptions,
  ): TurnAggregate
}

const RECOVERY_GIVEUP_PREFIX = 'm-recovery-giveup-'
const SWARM_TOOL_RE =
  /^(?:Swarm(?:Manage|Post|ReadBoard|Wait)|swarm|post_message|read_board|swarm_wait)$/i
const STEP_WORK_ROLES = new Set<ChatMessage['role']>([
  'tool',
  'thinking',
  'plan',
  'agent-group',
  'delegate-progress',
])

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0
}

export function isRecoveryGiveUpMessage(message: Readonly<ChatMessage> | undefined): boolean {
  if (!message || message.role !== 'assistant') return false
  if (isNonEmptyString(message.id) && message.id.startsWith(RECOVERY_GIVEUP_PREFIX)) return true
  const code = message._userError?.code
  return isNonEmptyString(code) && code.startsWith('automatic_retry_')
}

export function extractRecoveryGiveUpTargetId(
  message: Readonly<ChatMessage> | undefined,
): string | undefined {
  if (!message || !isRecoveryGiveUpMessage(message)) return undefined
  if (isNonEmptyString(message._clientMessageId)) return message._clientMessageId
  if (isNonEmptyString(message.id) && message.id.startsWith(RECOVERY_GIVEUP_PREFIX)) {
    const target = message.id.slice(RECOVERY_GIVEUP_PREFIX.length)
    if (target.length > 0) return target
  }
  return undefined
}

function readRecoveryParentPair(
  m: Readonly<ChatMessage>,
): { direct?: string; root?: string } | undefined {
  if (m?.role !== 'user') return undefined
  const direct = isNonEmptyString(m._recoveryOfClientMessageId)
    ? m._recoveryOfClientMessageId
    : undefined
  const root = isNonEmptyString(m._automaticRecoveryRootClientMessageId)
    ? m._automaticRecoveryRootClientMessageId
    : undefined
  return direct || root ? { direct, root } : undefined
}

export function resolveTurnLineageParents(messages: readonly ChatMessage[]): Map<string, string> {
  const parentOf = new Map<string, string>()
  const pairs: Array<{ m: Readonly<ChatMessage>; direct?: string; root?: string }> = []
  for (const m of messages) {
    const pair = readRecoveryParentPair(m)
    if (!pair) continue
    pairs.push({ m, ...pair })
    const parent = pair.direct ?? pair.root!
    if (isNonEmptyString(m.id)) parentOf.set(m.id, parent)
    if (isNonEmptyString(m._clientMessageId)) parentOf.set(m._clientMessageId, parent)
  }
  for (const { direct, root } of pairs) {
    if (direct && root && direct !== root && !parentOf.has(direct)) parentOf.set(direct, root)
  }
  return parentOf
}

export function resolveTurnLineageRoot(
  messages: readonly ChatMessage[],
  parents?: ReadonlyMap<string, string>,
): (id: string) => string {
  const parentOf = parents ?? resolveTurnLineageParents(messages)
  return (id: string): string => {
    let current = id
    for (let hops = 0; hops < 64; hops += 1) {
      const parent = parentOf.get(current)
      if (!parent || parent === current) break
      current = parent
    }
    return current
  }
}

export function resolveExplicitMessageTurnRoot(
  message: Readonly<ChatMessage> | undefined,
  rootOf: (id: string) => string,
): string | undefined {
  if (!message) return undefined
  if (message.role === 'user') return isNonEmptyString(message.id) ? rootOf(message.id) : undefined
  const giveUpTarget = extractRecoveryGiveUpTargetId(message)
  if (giveUpTarget) return rootOf(giveUpTarget)
  const raw =
    (isNonEmptyString(message._turnOwnerId) ? message._turnOwnerId : undefined) ??
    (isNonEmptyString(message._clientMessageId) ? message._clientMessageId : undefined)
  return raw ? rootOf(raw) : undefined
}

const STOPPED_OUTCOME_TOKENS = new Set(['stopped', 'user_cancelled', 'cancelled', 'interrupted'])
const FAILED_OUTCOME_TOKENS = new Set([
  'crashed',
  'error',
  'failed',
  'executed_error',
  'not_accepted',
])

function readRowErrorCode(message: Readonly<ChatMessage>): string | undefined {
  if (isNonEmptyString(message._errorCode) && message._errorCode.trim().length > 0) {
    return message._errorCode.trim()
  }
  if ('errorCode' in message) {
    const raw = (message as { errorCode?: unknown }).errorCode
    if (isNonEmptyString(raw) && raw.trim().length > 0) return raw.trim()
  }
  return undefined
}

function isUserStopErrorCode(code: string | undefined): boolean {
  if (!code) return false
  const lower = code.trim().toLowerCase()
  if (STOPPED_OUTCOME_TOKENS.has(lower)) return true
  const normalized = normalizeTurnErrorCode(code)
  return STOPPED_OUTCOME_TOKENS.has(normalized)
}

function outcomeFromStatusToken(raw: unknown): 'stopped' | 'failed' | undefined {
  if (!isNonEmptyString(raw)) return undefined
  const token = raw.trim().toLowerCase()
  if (STOPPED_OUTCOME_TOKENS.has(token)) return 'stopped'
  if (FAILED_OUTCOME_TOKENS.has(token)) return 'failed'
  return undefined
}

function outcomeFromRowTerminalStatus(
  message: Readonly<ChatMessage>,
): 'stopped' | 'failed' | undefined {
  if (message.role === 'user') return undefined
  return outcomeFromStatusToken(message.status) ?? outcomeFromStatusToken(message._dispatchOutcome)
}

function hasCompletedDispatchOutcome(message: Readonly<ChatMessage>): boolean {
  if (message.role === 'user') return false
  const dispatch = isNonEmptyString(message._dispatchOutcome)
    ? message._dispatchOutcome.trim().toLowerCase()
    : ''
  return dispatch === 'completed'
}

export function isAnsweredPermissionPrompt(message: Readonly<ChatMessage>): boolean {
  return (
    message.role === 'permission' && message._resolved === true && message._controlPending !== true
  )
}

export function isUnansweredActivePermissionPrompt(
  message: Readonly<ChatMessage>,
  now?: number,
): boolean {
  if (message.role !== 'permission' || isAnsweredPermissionPrompt(message)) return false
  return !(
    typeof now === 'number' &&
    typeof message._askUserExpiresAt === 'number' &&
    message._askUserExpiresAt > 0 &&
    message._askUserExpiresAt <= now
  )
}

export function sumAssistantCostCredits(
  messages: readonly Readonly<ChatMessage>[] | undefined,
): string | null {
  if (!messages) return null
  let sum = 0n
  let any = false
  for (const message of messages) {
    if (message.role !== 'assistant') continue
    const credits = message.usage?.costCredits
    if (typeof credits !== 'string' || !/^\d+$/.test(credits)) continue
    const value = BigInt(credits)
    if (value <= 0n) continue
    sum += value
    any = true
  }
  return any ? sum.toString() : null
}

function isSwarmToolRow(message: Readonly<ChatMessage>): boolean {
  if (message.role !== 'tool') return false
  const normalized = (message.toolName ?? '').trim().replace(/^mcp__?openclaude-memory__?/i, '')
  return SWARM_TOOL_RE.test(normalized)
}

function classifySpanKind(message: Readonly<ChatMessage>): TurnSpanKind | null {
  if (
    message.role === 'user' ||
    message.role === 'runtime-event' ||
    message._turnTapeProcess === true ||
    message._timelineAuxiliary !== undefined ||
    message._hideUnpublishedFallback === true
  ) {
    return null
  }
  if (message.role === 'permission') return 'permission'
  if (
    message.role === 'agent-group' ||
    message.role === 'delegate-progress' ||
    isSwarmToolRow(message)
  )
    return 'swarm'
  if (message.role === 'thinking') return 'thinking'
  if (message.role === 'assistant') return message._turnStatusRecord === true ? null : 'narrative'
  if (message.role === 'tool' || message.role === 'plan' || message.role === 'goal')
    return 'toolGroup'
  return null
}

function isRowSpanPending(message: Readonly<ChatMessage>, now?: number): boolean {
  if (message.role === 'tool') return !message._completed && !message.error && !message._isError
  if (message.role === 'permission') return isUnansweredActivePermissionPrompt(message, now)
  if (message.role === 'agent-group' || message.role === 'delegate-progress') {
    const s = message._delegateStatus
    return (
      !message._completed &&
      s !== 'ok' &&
      s !== 'failed' &&
      s !== 'timeout' &&
      !message.error &&
      !message._isError
    )
  }
  return false
}

type IndexedMessage = { readonly index: number; readonly message: Readonly<ChatMessage> }

function buildTurnSpans(
  entries: readonly IndexedMessage[],
  now?: number,
): readonly TurnSpanSummary[] {
  const spans: TurnSpanSummary[] = []
  let activeKind: TurnSpanKind | null = null
  let startIndex = -1
  let endIndex = -1
  let messageIds: string[] = []
  let pending = false
  let hasError = false
  let spanMessages: Readonly<ChatMessage>[] = []

  const flush = () => {
    if (!activeKind) return
    const credits = activeKind === 'narrative' ? sumAssistantCostCredits(spanMessages) : null
    spans.push(
      Object.freeze({
        kind: activeKind,
        startIndex,
        endIndex,
        messageIds: Object.freeze(messageIds),
        pending,
        hasError,
        ...(credits ? { costCredits: credits } : {}),
      }),
    )
    activeKind = null
    messageIds = []
    spanMessages = []
  }

  for (const { index, message } of entries) {
    const kind = classifySpanKind(message)
    if (!kind) continue
    const rowPending = isRowSpanPending(message, now)
    const rowError = Boolean(
      message.error || message._isError || message._errorCode || message._userError,
    )
    if (activeKind === kind && (kind === 'toolGroup' || kind === 'thinking' || kind === 'swarm')) {
      endIndex = index
      messageIds.push(message.id)
      spanMessages.push(message)
      pending = pending || rowPending
      hasError = hasError || rowError
    } else {
      flush()
      activeKind = kind
      startIndex = index
      endIndex = index
      messageIds = [message.id]
      spanMessages = [message]
      pending = rowPending
      hasError = rowError
    }
  }
  flush()
  return Object.freeze(spans)
}

function makeFailureDecision(
  message: Readonly<ChatMessage>,
  outcome: TurnOutcomeKind,
  isGiveUp = false,
  explicitCode?: string,
): TurnTerminalDecision {
  const code = explicitCode ?? readRowErrorCode(message)
  const snapshot = message._errorCardSnapshot ?? resolveErrorCardSnapshot(message)
  return Object.freeze({
    outcome,
    ...(isNonEmptyString(code) ? { errorCode: code } : {}),
    ...(snapshot ? { errorSnapshot: snapshot } : {}),
    terminalMessageId: message.id,
    ...(isGiveUp ? { isGiveUp: true } : {}),
  })
}

function rowHasTerminalFailure(message: Readonly<ChatMessage>): TurnTerminalDecision | undefined {
  if (isErrorCardHeld(message) || isErrorCardHeldWithAnswer(message)) return undefined
  if (isRecoveryGiveUpMessage(message)) return makeFailureDecision(message, 'failed', true)
  const code = readRowErrorCode(message)
  if (code) {
    return makeFailureDecision(
      message,
      isUserStopErrorCode(code) ? 'stopped' : 'failed',
      false,
      code,
    )
  }
  const byStatus = outcomeFromRowTerminalStatus(message)
  if (byStatus) return makeFailureDecision(message, byStatus)
  if (STEP_WORK_ROLES.has(message.role)) return undefined
  const sealedFail = isSealedDispatchFailure(message)
  const isStatus =
    message._turnStatusRecord === true ||
    message._dispatchTerminal === true ||
    message._dispatchLost === true ||
    sealedFail
  if (message.role !== 'assistant' && !isStatus) return undefined
  const hasFailure =
    message.error === true ||
    message._isError === true ||
    Boolean(message._userError) ||
    message._dispatchLost === true ||
    (message._turnStatusRecord === true && message._dispatchTerminal === true) ||
    sealedFail
  if (!hasFailure) return undefined
  return makeFailureDecision(message, 'failed')
}

function isSubstantiveRecoveryProgressRow(m: Readonly<ChatMessage>): boolean {
  if (
    m._hideUnpublishedFallback === true ||
    m._turnTapeProcess === true ||
    m._timelineAuxiliary !== undefined ||
    m._turnStatusRecord === true ||
    m._genPlaceholder !== undefined ||
    m.role === 'runtime-event' ||
    isSyntheticEmptyTurnNotice(m) ||
    isRecoveryGiveUpMessage(m) ||
    Boolean(readRowErrorCode(m)) ||
    Boolean(outcomeFromRowTerminalStatus(m))
  ) {
    return false
  }
  if (STEP_WORK_ROLES.has(m.role) || isAnsweredPermissionPrompt(m)) return true
  if (m.role !== 'assistant' || m.error === true || m._isError === true || Boolean(m._userError)) {
    return false
  }
  return typeof m.text === 'string' && hasVisibleAssistantContent(m.text)
}

function rowCarriesSettledEvidence(m: Readonly<ChatMessage>): boolean {
  return (
    m._turnTapeComplete === true ||
    m._turnStatusRecord === true ||
    m._dispatchTerminal === true ||
    Boolean(readRowErrorCode(m)) ||
    Boolean(outcomeFromRowTerminalStatus(m)) ||
    hasCompletedDispatchOutcome(m) ||
    isRecoveryGiveUpMessage(m) ||
    isCollapsedAnchorTerminalEvidence(m as ChatMessage)
  )
}

function computeMonotonicTerminalDecision(
  rows: readonly Readonly<ChatMessage>[],
  userMessage: Readonly<ChatMessage> | undefined,
  settled: boolean,
): Readonly<TurnTerminalDecision> | undefined {
  let latestFailure: Readonly<TurnTerminalDecision> | undefined
  let giveUpDecision: Readonly<TurnTerminalDecision> | undefined
  for (const row of rows) {
    if (row.role === 'user') continue
    const failure = rowHasTerminalFailure(row)
    if (failure) {
      latestFailure = failure
      if (failure.isGiveUp) giveUpDecision = failure
    } else if (latestFailure && !giveUpDecision && isSubstantiveRecoveryProgressRow(row)) {
      latestFailure = undefined
    }
  }
  if (giveUpDecision) return giveUpDecision
  if (latestFailure) return latestFailure
  if (userMessage?.status === 'error' && rows.every((r) => !isSubstantiveRecoveryProgressRow(r))) {
    return Object.freeze({ outcome: 'failed', terminalMessageId: userMessage.id })
  }
  return settled ? Object.freeze({ outcome: 'done' }) : undefined
}

type AttemptBucket = {
  clientMessageId: string
  parentClientMessageId?: string
  automaticRecovery: boolean
  recoveryMode?: 'checkpoint' | 'replay'
  userRow?: Readonly<ChatMessage>
  rows: Readonly<ChatMessage>[]
}

function summarizeAttemptBucket(
  turnRootId: string,
  bucket: AttemptBucket,
  idx: number,
  hasLaterAttempt: boolean,
): TurnAttemptSummary {
  const userSettled = bucket.userRow?.status === 'replied' || bucket.userRow?.status === 'error'
  const settled = userSettled || bucket.rows.some(rowCarriesSettledEvidence)
  const decision = computeMonotonicTerminalDecision(bucket.rows, bucket.userRow, settled)
  const giveUpRow = bucket.rows.find(isRecoveryGiveUpMessage)
  const heldErrorRow = hasLaterAttempt
    ? [...bucket.rows].reverse().find((r) => Boolean(readRowErrorCode(r)))
    : undefined
  const tsList = [bucket.userRow?.ts, ...bucket.rows.map((r) => r.completedAt ?? r.ts)].filter(
    (v): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0,
  )
  const supersededByRecovery =
    hasLaterAttempt && !giveUpRow && (decision?.outcome === 'failed' || Boolean(heldErrorRow))
  const outcome: TurnAttemptSummary['outcome'] = supersededByRecovery
    ? 'superseded'
    : (decision?.outcome ?? 'in_progress')
  const errorCode =
    decision?.errorCode ?? (heldErrorRow ? readRowErrorCode(heldErrorRow) : undefined)
  return Object.freeze({
    attemptIndex: idx,
    clientMessageId: bucket.clientMessageId,
    rootClientMessageId: turnRootId,
    ...(bucket.parentClientMessageId
      ? { parentClientMessageId: bucket.parentClientMessageId }
      : {}),
    automaticRecovery: bucket.automaticRecovery,
    isGiveUpCard: Boolean(giveUpRow),
    ...(bucket.recoveryMode ? { recoveryMode: bucket.recoveryMode } : {}),
    ...(tsList.length > 0 ? { startedAt: Math.min(...tsList), endedAt: Math.max(...tsList) } : {}),
    messageIds: Object.freeze(bucket.rows.map((r) => r.id)),
    settled,
    ...(errorCode ? { errorCode } : {}),
    ...(decision?.errorSnapshot ? { errorSnapshot: decision.errorSnapshot } : {}),
    outcome,
  })
}

function buildAttemptSummaries(
  turnRootId: string,
  rootUser: Readonly<ChatMessage> | undefined,
  entries: readonly IndexedMessage[],
): readonly TurnAttemptSummary[] {
  const buckets = new Map<string, AttemptBucket>()
  const ensure = (
    cmid: string,
    init?: Partial<
      Pick<
        AttemptBucket,
        'parentClientMessageId' | 'automaticRecovery' | 'recoveryMode' | 'userRow'
      >
    >,
  ): AttemptBucket => {
    let b = buckets.get(cmid)
    if (!b) {
      b = {
        clientMessageId: cmid,
        parentClientMessageId: init?.parentClientMessageId,
        automaticRecovery: Boolean(init?.automaticRecovery),
        recoveryMode: init?.recoveryMode,
        userRow: init?.userRow,
        rows: [],
      }
      buckets.set(cmid, b)
    } else if (init) {
      if (init.parentClientMessageId) b.parentClientMessageId = init.parentClientMessageId
      if (init.automaticRecovery) b.automaticRecovery = true
      if (init.recoveryMode) b.recoveryMode = init.recoveryMode
      if (init.userRow) b.userRow = init.userRow
    }
    return b
  }
  let currentAttemptId = rootUser?.id ?? turnRootId
  ensure(currentAttemptId, { userRow: rootUser, automaticRecovery: false })
  for (const { message } of entries) {
    if (message.role === 'user') {
      if (rootUser && message.id === rootUser.id) continue
      currentAttemptId = message.id
      ensure(currentAttemptId, {
        userRow: message,
        parentClientMessageId: message._recoveryOfClientMessageId,
        automaticRecovery:
          message._automaticRecovery === true || isRecoveryControlUserTurn(message as ChatMessage),
        recoveryMode: message._recoveryMode,
      })
      continue
    }
    const targetCmid = isRecoveryGiveUpMessage(message)
      ? currentAttemptId
      : isNonEmptyString(message._clientMessageId)
        ? message._clientMessageId
        : currentAttemptId
    ensure(targetCmid, {
      automaticRecovery: targetCmid !== (rootUser?.id ?? turnRootId),
    }).rows.push(message)
  }
  const list = [...buckets.values()]
  return Object.freeze(
    list.map((b, idx) => summarizeAttemptBucket(turnRootId, b, idx, idx < list.length - 1)),
  )
}

function outcomeToLifecycleOutcome(outcome: TurnOutcomeKind): TurnLifecycleOutcome {
  if (outcome === 'stopped') return 'interrupted'
  return outcome === 'failed' ? 'error' : 'completed'
}

function isTurnRecoveringHeld(
  turnRootId: string,
  outputRows: readonly Readonly<ChatMessage>[],
  rootOf: (id: string) => string,
  options?: TurnProjectionOptions,
): boolean {
  if (outputRows.some(isErrorCardHeld)) return true
  if (options?.deferredClientMessageId && rootOf(options.deferredClientMessageId) === turnRootId)
    return true
  if (!options?.activeRecoverySourceClientMessageIds) return false
  for (const sourceId of options.activeRecoverySourceClientMessageIds) {
    if (rootOf(sourceId) === turnRootId) return true
  }
  return false
}

function deriveProjectedTurnPhase(input: {
  turnRootId: string
  latestAttemptId: string
  userMessage?: Readonly<ChatMessage>
  outputRows: readonly Readonly<ChatMessage>[]
  settled: boolean
  isHistorical: boolean
  terminalDecision?: Readonly<TurnTerminalDecision>
  rootOf: (id: string) => string
  options?: TurnProjectionOptions
}): Readonly<TurnLifecyclePhase> {
  const { options, rootOf, turnRootId, latestAttemptId, userMessage, outputRows } = input
  const sessionPhase = options?.sessionPhase
  const phaseCmid = turnPhaseClientMessageId(sessionPhase)
  if (
    sessionPhase &&
    sessionPhase.kind !== 'idle' &&
    sessionPhase.kind !== 'terminal' &&
    !input.settled &&
    phaseCmid &&
    rootOf(phaseCmid) === turnRootId
  ) {
    return Object.freeze({ ...sessionPhase })
  }
  const startedAt = userMessage?.ts ?? outputRows[0]?.ts ?? 0
  const lastFrameAt = outputRows.reduce(
    (acc, r) => Math.max(acc, r.completedAt ?? r.ts ?? 0),
    startedAt,
  )
  if (
    !input.terminalDecision?.isGiveUp &&
    isTurnRecoveringHeld(turnRootId, outputRows, rootOf, options)
  ) {
    return Object.freeze({
      kind: 'recovering',
      clientMessageId: latestAttemptId,
      startedAt,
      graceDeadlineAt: lastFrameAt,
    })
  }
  if (input.settled || input.isHistorical) {
    const outcome = outcomeToLifecycleOutcome(input.terminalDecision?.outcome ?? 'done')
    return Object.freeze({
      kind: 'terminal',
      clientMessageId: latestAttemptId,
      outcome,
      settledAt: lastFrameAt,
    })
  }
  if (userMessage?.status === 'queued' || userMessage?.status === 'sending') {
    return Object.freeze({
      kind: 'queued',
      clientMessageId: latestAttemptId,
      enqueuedAt: startedAt,
      ...(userMessage.status === 'sending' ? { awaitingAdmission: true } : {}),
    })
  }
  if (outputRows.length === 0) {
    return userMessage
      ? Object.freeze({ kind: 'admitted', clientMessageId: latestAttemptId, startedAt })
      : IDLE_TURN_PHASE
  }
  const hasPlated = outputRows.some(
    (m) => !m.cronPush && isPlatedAssistantMessage(m as ChatMessage),
  )
  return Object.freeze({
    kind: 'streaming',
    clientMessageId: latestAttemptId,
    startedAt,
    lastFrameAt,
    hasPlated,
  })
}

type RawTurnGroup = {
  turnRootId: string
  startIndex: number
  endIndex: number
  userMessage?: Readonly<ChatMessage>
  entries: IndexedMessage[]
}

function isAutonomousTurnId(id: string | undefined): boolean {
  return isNonEmptyString(id) && id.startsWith('ccb-tn-')
}

function groupMessagesIntoTurns(
  projectedMessages: readonly Readonly<ChatMessage>[],
  rootOf: (id: string) => string,
): RawTurnGroup[] {
  const groups = new Map<string, RawTurnGroup>()
  const ordered: RawTurnGroup[] = []
  let currentRootId = '__head__'
  const ensureGroup = (
    rootId: string,
    index: number,
    userMessage?: Readonly<ChatMessage>,
  ): RawTurnGroup => {
    let g = groups.get(rootId)
    if (!g) {
      g = { turnRootId: rootId, startIndex: index, endIndex: index, userMessage, entries: [] }
      groups.set(rootId, g)
      ordered.push(g)
    } else {
      g.endIndex = Math.max(g.endIndex, index)
      if (userMessage && !g.userMessage) g.userMessage = userMessage
    }
    return g
  }
  for (let i = 0; i < projectedMessages.length; i += 1) {
    const m = projectedMessages[i]
    if (!m) continue
    if (m.role === 'user') {
      const resolvedRoot = isNonEmptyString(m.id) ? rootOf(m.id) : `user-${i}`
      const isChild =
        resolvedRoot !== m.id ||
        m._automaticRecovery === true ||
        isRecoveryControlUserTurn(m as ChatMessage)
      currentRootId = resolvedRoot
      ensureGroup(resolvedRoot, i, isChild ? undefined : m).entries.push({ index: i, message: m })
      continue
    }
    const explicitRoot = resolveExplicitMessageTurnRoot(m, rootOf)
    let targetRoot = currentRootId
    if (explicitRoot) {
      if (currentRootId === '__head__' && groups.has('__head__') && !groups.has(explicitRoot)) {
        const headGroup = groups.get('__head__')!
        groups.delete('__head__')
        headGroup.turnRootId = explicitRoot
        groups.set(explicitRoot, headGroup)
      }
      targetRoot = explicitRoot
      currentRootId = explicitRoot
    }
    ensureGroup(targetRoot, i).entries.push({ index: i, message: m })
  }
  return ordered
}

function buildSingleAggregateFromGroup(
  group: RawTurnGroup,
  isHistorical: boolean,
  rootOf: (id: string) => string,
  options?: TurnProjectionOptions,
): TurnAggregate {
  const outputEntries = group.entries.filter((e) => e.message.role !== 'user')
  const outputRows = Object.freeze(outputEntries.map((e) => e.message))
  const attempts = buildAttemptSummaries(group.turnRootId, group.userMessage, group.entries)
  const latestAttempt = attempts.at(-1)
  const settled = latestAttempt ? latestAttempt.settled : false
  const terminalDecision = computeMonotonicTerminalDecision(
    outputRows,
    group.userMessage,
    settled || isHistorical,
  )
  const spans = buildTurnSpans(outputEntries, options?.now)
  const blockedOnPrompt = outputRows.some((m) =>
    isUnansweredActivePermissionPrompt(m, options?.now),
  )
  const liveCreditsValid =
    isNonEmptyString(options?.liveSettledCredits) && /^[1-9]\d*$/.test(options.liveSettledCredits)
  const totalCredits = sumAssistantCostCredits(outputRows) ?? undefined
  const settledCredits = liveCreditsValid ? (options!.liveSettledCredits as string) : totalCredits
  const latestAttemptId = latestAttempt?.clientMessageId ?? group.turnRootId
  const phase = deriveProjectedTurnPhase({
    turnRootId: group.turnRootId,
    latestAttemptId,
    userMessage: group.userMessage,
    outputRows,
    settled,
    isHistorical,
    terminalDecision,
    rootOf,
    options,
  })
  const telemetry = projectTurnTelemetrySummary(
    group.turnRootId,
    outputRows,
    group.userMessage,
    options?.telemetryTracker,
  )
  return Object.freeze({
    turnRootId: group.turnRootId,
    turnStartIndex: group.startIndex,
    turnEndIndex: group.endIndex,
    ...(group.userMessage ? { userMessage: group.userMessage } : {}),
    messages: Object.freeze(group.entries.map((e) => e.message)),
    phase,
    attempts,
    spans,
    blockedOnPrompt,
    ...(settledCredits ? { settledCredits } : {}),
    ...(totalCredits ? { answerCredits: totalCredits, processCredits: totalCredits } : {}),
    settled,
    ...(terminalDecision ? { terminalDecision } : {}),
    ...(telemetry ? { telemetry } : {}),
  })
}

type PermissionRowStamp = {
  readonly idx: number
  readonly ref: Readonly<ChatMessage>
  readonly answered: boolean
  readonly resolved: boolean
}

type ArrayTailStamp = {
  readonly length: number
  readonly firstRef: Readonly<ChatMessage> | undefined
  readonly prevRef: Readonly<ChatMessage> | undefined
  readonly lastRef: Readonly<ChatMessage> | undefined
  readonly lastUserIdx: number
  readonly lastUserRef: Readonly<ChatMessage> | undefined
  readonly lastUserStatus: string | undefined
  readonly tailRowSig: string
  readonly permissionStamps: readonly PermissionRowStamp[]
}

type CachedTurnProjectionSlot = {
  stamp: ArrayTailStamp
  expiringPromptDeadlines: readonly number[]
  byModeKey: Map<string, TurnProjectionResult>
}

const TURN_AGGREGATES_CACHE = new WeakMap<readonly ChatMessage[], CachedTurnProjectionSlot>()

function isCacheableProjectionOptions(options?: TurnProjectionOptions): boolean {
  if (!options) return true
  return (
    options.activeClientMessageId === undefined &&
    options.sessionPhase === undefined &&
    options.liveSettledCredits === undefined &&
    options.deferredClientMessageId === undefined &&
    options.cancelledClientMessageIds === undefined &&
    options.activeRecoverySourceClientMessageIds === undefined &&
    options.telemetryTracker === undefined &&
    options.parents === undefined
  )
}

function computeTailRowSig(row: Readonly<ChatMessage> | undefined): string {
  if (!row) return ''
  return [
    row.id,
    row.role,
    row.status ?? '',
    typeof row.text === 'string' ? row.text.length : 0,
    row.completedAt ?? 0,
    row.ts ?? 0,
    row._completed ? 1 : 0,
    row.error ? 1 : 0,
    row._isError ? 1 : 0,
    row._turnTapeComplete ? 1 : 0,
    row._turnStatusRecord ? 1 : 0,
    row._dispatchTerminal ? 1 : 0,
    row._dispatchLost ? 1 : 0,
    row._dispatchOutcome ?? '',
    readRowErrorCode(row) ?? '',
    row._errorHeldForRecovery ? 1 : 0,
    row._resolved ? 1 : 0,
    row._controlPending ? 1 : 0,
    row._askUserExpiresAt ?? 0,
    row._delegateStatus ?? '',
    row.usage?.costCredits ?? '',
  ].join('|')
}

function buildArrayTailStamp(
  messages: readonly ChatMessage[],
  lastUserIdx: number,
  permissionStamps: readonly PermissionRowStamp[],
): ArrayTailStamp {
  const len = messages.length
  const lastRef = len > 0 ? messages[len - 1] : undefined
  const lastUserRef = lastUserIdx >= 0 ? messages[lastUserIdx] : undefined
  return {
    length: len,
    firstRef: len > 0 ? messages[0] : undefined,
    prevRef: len > 1 ? messages[len - 2] : undefined,
    lastRef,
    lastUserIdx,
    lastUserRef,
    lastUserStatus: lastUserRef?.status,
    tailRowSig: computeTailRowSig(lastRef),
    permissionStamps,
  }
}

function matchesArrayTailStamp(messages: readonly ChatMessage[], stamp: ArrayTailStamp): boolean {
  if (
    Object.isFrozen(messages) &&
    (stamp.length === 0 ||
      (Boolean(stamp.lastRef && Object.isFrozen(stamp.lastRef)) &&
        Boolean(!stamp.lastUserRef || Object.isFrozen(stamp.lastUserRef)) &&
        stamp.permissionStamps.every((p) => Object.isFrozen(p.ref))))
  ) {
    return true
  }
  const len = messages.length
  if (len !== stamp.length) return false
  if ((len > 0 ? messages[0] : undefined) !== stamp.firstRef) return false
  if ((len > 1 ? messages[len - 2] : undefined) !== stamp.prevRef) return false
  const lastRef = len > 0 ? messages[len - 1] : undefined
  if (lastRef !== stamp.lastRef) return false
  if (stamp.lastUserIdx >= 0) {
    const userRow = messages[stamp.lastUserIdx]
    if (userRow !== stamp.lastUserRef || userRow?.status !== stamp.lastUserStatus) return false
  }
  for (let i = 0; i < stamp.permissionStamps.length; i += 1) {
    const ps = stamp.permissionStamps[i]!
    const cur = messages[ps.idx]
    if (
      cur !== ps.ref ||
      isAnsweredPermissionPrompt(cur) !== ps.answered ||
      Boolean(cur._resolved) !== ps.resolved
    ) {
      return false
    }
  }
  return computeTailRowSig(lastRef) === stamp.tailRowSig
}

function collectMetadataForCache(messages: readonly ChatMessage[]): {
  lastUserIdx: number
  expiringPromptDeadlines: readonly number[]
  permissionStamps: readonly PermissionRowStamp[]
} {
  let lastUserIdx = -1
  const deadlines: number[] = []
  const permissionStamps: PermissionRowStamp[] = []
  for (let i = 0; i < messages.length; i += 1) {
    const m = messages[i]
    if (!m) continue
    if (m.role === 'user') lastUserIdx = i
    else if (m.role === 'permission') {
      const answered = isAnsweredPermissionPrompt(m)
      permissionStamps.push({
        idx: i,
        ref: m,
        answered,
        resolved: Boolean(m._resolved),
      })
      if (!answered && typeof m._askUserExpiresAt === 'number' && m._askUserExpiresAt > 0) {
        deadlines.push(m._askUserExpiresAt)
      }
    }
  }
  return {
    lastUserIdx,
    expiringPromptDeadlines: Object.freeze(deadlines),
    permissionStamps: Object.freeze(permissionStamps),
  }
}

function buildProjectionModeKey(
  options: TurnProjectionOptions | undefined,
  expiringPromptDeadlines: readonly number[],
): string {
  const base = options?.preserveHeldErrorCards ? 'preserveHeld' : 'default'
  if (expiringPromptDeadlines.length === 0) return base
  const now = options?.now
  if (typeof now !== 'number') return `${base}|now:none`
  let mask = ''
  for (let i = 0; i < expiringPromptDeadlines.length; i += 1) {
    mask += expiringPromptDeadlines[i]! <= now ? '1' : '0'
  }
  return `${base}|exp:${mask}`
}

function computeTurnAggregatesUncached(
  messages: readonly ChatMessage[],
  options?: TurnProjectionOptions,
): TurnProjectionResult {
  const lineageParents = options?.parents ?? resolveTurnLineageParents(messages)
  const rootOf = resolveTurnLineageRoot(messages, lineageParents)
  const rawSnapshots = projectFrozenErrorCardSnapshots(
    messages,
    options?.deferredClientMessageId,
    options?.cancelledClientMessageIds,
    options?.activeRecoverySourceClientMessageIds,
  )
  const frozenSnapshots =
    options?.preserveHeldErrorCards && rawSnapshots !== messages
      ? rawSnapshots.map((proj, idx) => (isErrorCardHeld(messages[idx]!) ? messages[idx]! : proj))
      : rawSnapshots
  const groups = groupMessagesIntoTurns(frozenSnapshots, rootOf)
  const byRootId = new Map<string, TurnAggregate>()
  const ordered: TurnAggregate[] = []
  for (let i = 0; i < groups.length; i += 1) {
    const aggregate = buildSingleAggregateFromGroup(
      groups[i]!,
      i < groups.length - 1,
      rootOf,
      options,
    )
    byRootId.set(aggregate.turnRootId, aggregate)
    ordered.push(aggregate)
  }
  return Object.freeze({ byRootId, ordered: Object.freeze(ordered), lineageParents })
}

export function buildTurnAggregates(
  messages: readonly ChatMessage[],
  options?: TurnProjectionOptions,
): TurnProjectionResult {
  if (!isCacheableProjectionOptions(options)) {
    return computeTurnAggregatesUncached(messages, options)
  }
  const existing = TURN_AGGREGATES_CACHE.get(messages)
  if (existing && matchesArrayTailStamp(messages, existing.stamp)) {
    const modeKey = buildProjectionModeKey(options, existing.expiringPromptDeadlines)
    const hit = existing.byModeKey.get(modeKey)
    if (hit) return hit
    const computed = computeTurnAggregatesUncached(messages, options)
    existing.byModeKey.set(modeKey, computed)
    return computed
  }
  const { lastUserIdx, expiringPromptDeadlines, permissionStamps } =
    collectMetadataForCache(messages)
  const stamp = buildArrayTailStamp(messages, lastUserIdx, permissionStamps)
  const modeKey = buildProjectionModeKey(options, expiringPromptDeadlines)
  const computed = computeTurnAggregatesUncached(messages, options)
  TURN_AGGREGATES_CACHE.set(messages, {
    stamp,
    expiringPromptDeadlines,
    byModeKey: new Map([[modeKey, computed]]),
  })
  return computed
}

export function projectTurnAggregates(
  messages: readonly ChatMessage[],
  options?: TurnProjectionOptions,
): TurnProjectionResult {
  return buildTurnAggregates(messages, options)
}

const EMPTY_TURN_AGGREGATE: TurnAggregate = Object.freeze({
  turnRootId: '__empty__',
  turnStartIndex: 0,
  turnEndIndex: 0,
  messages: Object.freeze([]),
  phase: IDLE_TURN_PHASE,
  attempts: Object.freeze([]),
  spans: Object.freeze([]),
  blockedOnPrompt: false,
  settled: false,
})

export function projectSingleTurnAggregate(
  messages: readonly ChatMessage[],
  turnStartIdx: number,
  options?: TurnProjectionOptions,
): TurnAggregate {
  if (messages.length === 0) return EMPTY_TURN_AGGREGATE
  const projected = buildTurnAggregates(messages, options)
  const clamped = Math.max(0, Math.min(messages.length - 1, turnStartIdx))
  const targetRow = messages[clamped]
  const prevRow = clamped > 0 ? messages[clamped - 1] : undefined
  const rootOf = resolveTurnLineageRoot(messages, projected.lineageParents)
  const candidateRoot =
    (targetRow?.role === 'user' ? resolveExplicitMessageTurnRoot(targetRow, rootOf) : undefined) ??
    (prevRow?.role === 'user' ? resolveExplicitMessageTurnRoot(prevRow, rootOf) : undefined) ??
    resolveExplicitMessageTurnRoot(targetRow, rootOf)
  const exact = candidateRoot ? projected.byRootId.get(candidateRoot) : undefined
  return (
    exact ??
    projected.ordered.find((agg) => clamped >= agg.turnStartIndex && clamped <= agg.turnEndIndex) ??
    projected.ordered[projected.ordered.length - 1]!
  )
}

export function createTurnProjectionEngine(): TurnProjectionEngine {
  return Object.freeze({ buildTurnAggregates, projectTurnAggregates, projectSingleTurnAggregate })
}

export const turnProjectionEngine: TurnProjectionEngine = createTurnProjectionEngine()

export function selectCurrentTurnSettled(messages: readonly ChatMessage[]): boolean {
  return (
    messages.length > 0 &&
    projectSingleTurnAggregate(messages, currentTurnStartIndex(messages)).settled
  )
}

function findTailAutonomousTurnOwner(
  messages: readonly ChatMessage[] | undefined,
): string | undefined {
  if (!messages) return undefined
  const rootOf = resolveTurnLineageRoot(messages)
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const resolved = resolveExplicitMessageTurnRoot(messages[i], rootOf)
    if (isAutonomousTurnId(resolved)) return resolved
  }
  return undefined
}

function sliceSameTurnFollowing(
  following: readonly ChatMessage[] | undefined,
  explicitOwnerId?: string,
  initialTrackedId?: string,
): readonly ChatMessage[] {
  if (!following?.length) return []
  const rootOf = resolveTurnLineageRoot(following)
  const normalizedOwner = explicitOwnerId ? rootOf(explicitOwnerId) : undefined
  let tracked = normalizedOwner ?? (initialTrackedId ? rootOf(initialTrackedId) : undefined)
  const scoped: ChatMessage[] = []
  for (const m of following) {
    if (m.role === 'user') break
    const msgRoot = resolveExplicitMessageTurnRoot(m, rootOf)
    if (normalizedOwner && msgRoot && msgRoot !== normalizedOwner) break
    if (
      !normalizedOwner &&
      tracked &&
      msgRoot &&
      msgRoot !== tracked &&
      (isAutonomousTurnId(msgRoot) || isAutonomousTurnId(tracked))
    ) {
      break
    }
    if (!tracked && msgRoot) tracked = msgRoot
    scoped.push(m)
  }
  return scoped.length === following.length ? following : scoped
}

function pickTailTurnAggregate(
  aggregates: readonly TurnAggregate[] | undefined,
): TurnAggregate | undefined {
  if (!aggregates?.length) return undefined
  let winner = aggregates[0]!
  for (let i = 1; i < aggregates.length; i += 1) {
    const cand = aggregates[i]!
    if (cand.turnEndIndex >= winner.turnEndIndex) winner = cand
  }
  return winner
}

function sumAggregatesCredits(aggregates: readonly TurnAggregate[] | undefined): string | null {
  if (!aggregates?.length) return null
  let total = 0n
  let any = false
  for (const agg of aggregates) {
    if (agg.settledCredits && /^\d+$/.test(agg.settledCredits)) {
      const val = BigInt(agg.settledCredits)
      if (val > 0n) {
        total += val
        any = true
      }
    }
  }
  return any ? total.toString() : null
}

function projectScopedDisclosureSlice(
  sectionMessages: readonly ChatMessage[] | undefined,
  following: readonly ChatMessage[] | undefined,
  ownerId?: string,
  now?: number,
) {
  const autonomousOwner = findTailAutonomousTurnOwner(sectionMessages)
  const scopedFollowing = sliceSameTurnFollowing(following, ownerId, autonomousOwner)
  const combined: readonly ChatMessage[] = !sectionMessages?.length
    ? scopedFollowing
    : scopedFollowing.length === 0
      ? sectionMessages
      : [...sectionMessages, ...scopedFollowing]
  const projOpts: TurnProjectionOptions = { now, preserveHeldErrorCards: true }
  const projected = combined.length > 0 ? buildTurnAggregates(combined, projOpts) : undefined
  const normalizedOwner =
    ownerId && projected
      ? resolveTurnLineageRoot(combined, projected.lineageParents)(ownerId)
      : undefined
  const target =
    (normalizedOwner ? projected?.byRootId.get(normalizedOwner) : undefined) ??
    pickTailTurnAggregate(projected?.ordered)
  const followingProjected =
    scopedFollowing.length === 0
      ? undefined
      : scopedFollowing === combined
        ? projected
        : buildTurnAggregates(scopedFollowing, projOpts)
  return { scopedFollowing, target, followingProjected }
}

export function selectFollowingTurnOutcome(
  following: readonly ChatMessage[] | undefined,
  ownerId?: string,
  sectionMessages?: readonly ChatMessage[],
): TurnOutcomeKind {
  return (
    projectScopedDisclosureSlice(sectionMessages, following, ownerId).target?.terminalDecision
      ?.outcome ?? 'done'
  )
}

export function selectProcessRoundCredits(input: {
  active: boolean
  settledCredits?: string | null
  sectionMessages: readonly ChatMessage[]
  following?: readonly ChatMessage[]
  ownerId?: string
}): string | null {
  if (input.active) {
    return typeof input.settledCredits === 'string' && /^[1-9]\d*$/.test(input.settledCredits)
      ? input.settledCredits
      : null
  }
  const { followingProjected } = projectScopedDisclosureSlice(
    input.sectionMessages,
    input.following,
    input.ownerId,
  )
  const followingCredits = sumAggregatesCredits(followingProjected?.ordered)
  if (followingCredits) return followingCredits
  const assistants = input.sectionMessages.filter((m) => m.role === 'assistant')
  return assistants.length > 0
    ? sumAggregatesCredits(
        projectTurnAggregates(assistants, { preserveHeldErrorCards: true }).ordered,
      )
    : null
}

export function selectProcessDisclosureTurnState(input: {
  active: boolean
  now?: number
  settledCredits?: string | null
  sectionMessages: readonly ChatMessage[]
  following?: readonly ChatMessage[]
}): {
  readonly blockedOnPrompt: boolean
  readonly outcome: TurnOutcomeKind
  readonly roundCredits: string | null
} {
  const { target, followingProjected } = projectScopedDisclosureSlice(
    input.sectionMessages,
    input.following,
    undefined,
    input.now,
  )
  const blockedOnPrompt = Boolean(
    input.active && followingProjected?.ordered.some((agg) => agg.blockedOnPrompt),
  )
  const roundCredits = input.active
    ? typeof input.settledCredits === 'string' && /^[1-9]\d*$/.test(input.settledCredits)
      ? input.settledCredits
      : null
    : (sumAggregatesCredits(followingProjected?.ordered) ??
      (() => {
        const assistants = input.sectionMessages.filter((m) => m.role === 'assistant')
        return assistants.length > 0
          ? sumAggregatesCredits(
              projectTurnAggregates(assistants, { preserveHeldErrorCards: true }).ordered,
            )
          : null
      })())
  return Object.freeze({
    blockedOnPrompt,
    outcome: target?.terminalDecision?.outcome ?? 'done',
    roundCredits,
  })
}
