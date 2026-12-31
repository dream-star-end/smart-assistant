/**
 * Stream-JSON line handling, step adjudication, result settlement, and turn
 * finalization for AntigravityAdapter (OCV5-928).
 */
import { TOOL_FAILED_EMPTY_SENTINEL, type OutboundContentBlock, type SwarmPhase } from '@openclaude/protocol'
import { createLogger } from '../../logger.js'
import type { SegmentRecord, TurnToolEntry } from '../engineEvents.js'
import { BINARY_BLOCK_OMITTED_NOTICE, countBinaryInputBlocks } from '../promptInput.js'
import { antigravityProductToolInput, antigravityProductToolName, antigravityToolOutput } from '../antigravityToolNormalize.js'
import { AntigravityToolBackfiller, isBackfillableAntigravityFileTool } from '../antigravityToolBackfill.js'
import { buildAntigravityTurnBillingPair } from '../antigravityDeadlockGuard.js'
import { recoverAntigravityNativeTrajectory } from '../antigravityNativeTrajectory.js'
import { reconcileAndCleanupNativeSwarmOnTurnEndAsync } from '../antigravitySwarmAsyncCleanup.js'
import { isSwarmActivatingToolCall } from '../antigravitySwarmFormat.js'
import { THINKING_STEP_TYPES, appendAntigravityThinking, extractDirectThinkingDelta } from './thinkingWatcher.js'
import {
  ANTIGRAVITY_BODY_REJECTED, ANTIGRAVITY_ERROR_STEP, BOUNDED_FILE_TOOLS, BUDGET_EXHAUSTED_RE, CLI_STDERR_ERROR_RE,
  CONVERSATION_ID_RE, EMPTY_RUN_RE, EMPTY_SIGNALS, QUOTA_RE, REQUEST_ID_RE, RESULT_SETTLE_MS,
  SOFT_DENY_RE, STALE_ERROR_EXIT_WAIT_MS, SWARM_NATIVE_TOOLS,
  asText, attachAntigravityOcpSummary, authError, buildAntigravityErrorEvent, buildAntigravityFinalEvent,
  canKeepPersistentProcessOnResult, classifyAntigravityTurnError, count, hasAntigravityConversationMismatch,
  normalizeAntigravityErrorDetail, ocpTerminalMetadataOf, recordOf, usageSnapshotOf,
  type AgyLine, type AntigravityDeliveryDependencies, type AntigravityTimingTestHooks, type TurnContext,
} from './types.js'

import { nativeTaskStep } from './nativeTasks.js'

const log = createLogger({ module: 'antigravityAdapter' })

export interface AntigravityStreamHost {
  readonly sessionKey: string
  readonly deliveryDeps: AntigravityDeliveryDependencies
  getTimingHooks(): AntigravityTimingTestHooks | null
  ensureSwarmWatcher(ctx: TurnContext, conversationId: string): void
  ensureThinkingWatcher?(ctx: TurnContext, conversationId: string): void
  stopKeepalive(ctx: TurnContext): void
  commitTerminalSwarmBoard(ctx: TurnContext, phase: SwarmPhase, opts: { emitEvent: boolean; readDisk: boolean }): void
  reapTurnProcessGroupBounded(ctx: TurnContext, opts?: { naturalExitGraceMs?: number }): Promise<boolean>
  commitNativeId(conversationId: string): void
  emitAdapterEvent(event: string, payload: unknown): void
}

export function emitOmittedBinaryNotice(ctx: TurnContext): void {
  if (countBinaryInputBlocks(ctx.params.input) === 0) return
  const text = `${BINARY_BLOCK_OMITTED_NOTICE}\n\n`
  const segment: SegmentRecord = {
    index: ctx.assistantSegments.length,
    text,
    ts: Date.now(),
    eventOrdinal: ctx.params.nextDurableEventOrdinal?.(),
  }
  ctx.assistantSegments.push(segment)
  ctx.assistantText += text
  const messageIdBase = ctx.params.assistantMessageId
  ctx.params.onEvent({
    kind: 'block',
    block: { kind: 'text', text, ...(messageIdBase ? { messageId: `${messageIdBase}-s${segment.index}` } : {}) },
  })
}

export { appendAntigravityThinking }

export function appendAntigravityText(ctx: TurnContext, text: string): void {
  if (text.trim()) {
    ctx.timing.once('first_text')
    ctx.trailingErrorStep = false
    ctx.trailingErrorDetail = null
  }
  ctx.sawOutput = true
  ctx.lastWasThinking = false
  if (!ctx.lastWasText) {
    ctx.assistantSegments.push({
      index: ctx.assistantSegments.length,
      text: '',
      ts: Date.now(),
      eventOrdinal: ctx.params.nextDurableEventOrdinal?.(),
    })
  }
  ctx.lastWasText = true
  ctx.assistantText += text
  ctx.answerText += text
  const segment = ctx.assistantSegments.at(-1)!
  segment.text += text
  const messageIdBase = ctx.params.assistantMessageId
  ctx.params.onEvent({
    kind: 'block',
    block: { kind: 'text', text, ...(messageIdBase ? { messageId: `${messageIdBase}-s${segment.index}` } : {}) },
  })
}

export function ensureToolBackfiller(ctx: TurnContext): AntigravityToolBackfiller | null {
  if (ctx.toolBackfiller) return ctx.toolBackfiller
  if (ctx.terminal || ctx.abandoned || !ctx.projection) return null
  const convId = ctx.conversationId ?? ctx.requestedConversationId
  if (!convId || !CONVERSATION_ID_RE.test(convId)) return null
  ctx.toolBackfiller = new AntigravityToolBackfiller({
    brainDir: ctx.projection.sessionBrainDir,
    conversationId: convId,
  })
  return ctx.toolBackfiller
}

function minOwnStepIndex(ctx: TurnContext): number {
  if (ctx.firstOwnStepIndex !== null) return ctx.firstOwnStepIndex
  const baseline = ctx.nativeBinding?.baseline
  return typeof baseline === 'number' && Number.isSafeInteger(baseline) ? baseline + 1 : 0
}

function toolIdFor(ctx: TurnContext, step: Record<string, unknown>): string {
  const conv = (ctx.conversationId ?? 'turn').slice(0, 8)
  return `agy-${conv}-${count(step.step_index)}`
}

function stepIndexOf(step: Record<string, unknown>): number | null {
  return typeof step.step_index === 'number' && Number.isSafeInteger(step.step_index) && step.step_index >= 0
    ? step.step_index
    : null
}

function tryBackfillFileToolInput(
  ctx: TurnContext,
  id: string,
  nativeName: string,
  currentInput: unknown,
  stepIndex: number | null,
): Record<string, unknown> | null {
  if (!isBackfillableAntigravityFileTool(nativeName)) return null
  const backfiller = ensureToolBackfiller(ctx)
  return backfiller?.tryBackfill({
    toolUseId: id,
    nativeName,
    productInput: currentInput,
    stepIndex,
    minStepIndex: minOwnStepIndex(ctx),
  }) ?? null
}

function registerNewToolStep(
  ctx: TurnContext,
  id: string,
  nativeName: string,
  parameters: unknown,
  stepIndex: number | null,
): void {
  const toolName = antigravityProductToolName(nativeName, parameters)
  let inputJson: unknown = antigravityProductToolInput(nativeName, parameters)
  const filled = tryBackfillFileToolInput(ctx, id, nativeName, inputJson, stepIndex)
  if (filled) inputJson = filled
  const now = Date.now()
  const tool: TurnToolEntry = {
    toolUseId: id,
    blockId: id,
    toolName,
    inputJson: structuredClone(inputJson),
    inputPreview: asText(inputJson).slice(0, 500),
    output: '',
    completed: false,
    isError: false,
    durationMs: 0,
    ts: now,
    arrivedAt: now,
    eventOrdinal: ctx.params.nextDurableEventOrdinal?.(),
  }
  ctx.tools.set(id, tool)
  ctx.toolStartedAt.set(id, now)
  ctx.pendingToolIds.add(id)
  ctx.params.toolUseIdToName.set(id, toolName)
  const block: OutboundContentBlock = {
    kind: 'tool_use',
    blockId: id,
    toolName,
    inputJson: structuredClone(inputJson),
    inputPreview: tool.inputPreview,
    partial: false,
  }
  ctx.params.onEvent({ kind: 'block', block })
  ctx.params.onEvent({
    kind: 'tool_use_detected',
    tool: {
      name: toolName,
      id,
      input: recordOf(inputJson) ? structuredClone(inputJson) as Record<string, unknown> : {},
    },
  })
}

function completeToolStep(
  ctx: TurnContext,
  id: string,
  nativeName: string,
  info: Record<string, unknown>,
  state: string,
  stepIndex: number | null,
): void {
  const tool = ctx.tools.get(id)!
  if (tool.completed) return
  const filled = tryBackfillFileToolInput(ctx, id, nativeName, tool.inputJson, stepIndex)
  if (filled) {
    tool.inputJson = structuredClone(filled)
    tool.inputPreview = asText(filled).slice(0, 500)
    ctx.params.onEvent({
      kind: 'block',
      block: {
        kind: 'tool_use',
        blockId: id,
        toolName: tool.toolName,
        inputJson: structuredClone(filled),
        inputPreview: tool.inputPreview,
        partial: false,
      },
    })
  }
  const error = recordOf(info.error)
  const isError = state === 'ERROR' || error !== null
  const raw = antigravityToolOutput(info.output, nativeName)
  const output = isError ? (asText(error?.message) || raw || TOOL_FAILED_EMPTY_SENTINEL) : raw
  tool.output = output
  tool.completed = true
  tool.isError = isError
  tool.durationMs = Date.now() - (ctx.toolStartedAt.get(id) ?? Date.now())
  tool.ts = Date.now()
  ctx.pendingToolIds.delete(id)
  ctx.boundedFileToolStartedAt.delete(id)
  ctx.params.onEvent({
    kind: 'block',
    block: { kind: 'tool_result', toolUseBlockId: id, toolName: tool.toolName, isError, output, preview: output.slice(0, 500) },
  })
  ctx.params.onEvent({
    kind: 'tool_result_detected',
    result: {
      toolUseId: id,
      toolName: tool.toolName,
      preview: output.slice(0, 500),
      isError,
      durationMs: tool.durationMs,
      inputPreview: tool.inputPreview,
      ...(isError ? { terminationReason: 'tool_error' as const } : {}),
    },
  })
}

const TERMINAL_TOOL_STEP_STATES = new Set(['DONE', 'ERROR', 'CANCELED', 'CANCELLED', 'SKIPPED'])

export function reconcilePendingAntigravityTools(ctx: TurnContext, emitEvent: boolean): void {
  if (ctx.pendingToolIds.size === 0) return
  for (const id of [...ctx.pendingToolIds]) {
    ctx.pendingToolIds.delete(id)
    ctx.boundedFileToolStartedAt.delete(id)
    const tool = ctx.tools.get(id)
    if (!tool || tool.completed) continue
    const now = Date.now()
    tool.output = ''
    tool.completed = true
    tool.isError = false
    tool.durationMs = Math.max(0, now - (ctx.toolStartedAt.get(id) ?? tool.ts))
    tool.ts = now
    if (emitEvent) {
      ctx.params.onEvent({
        kind: 'block',
        block: { kind: 'tool_result', toolUseBlockId: id, toolName: tool.toolName, isError: false, output: '', preview: '' },
      })
      ctx.params.onEvent({
        kind: 'tool_result_detected',
        result: {
          toolUseId: id,
          toolName: tool.toolName,
          preview: '',
          isError: false,
          durationMs: tool.durationMs,
          inputPreview: tool.inputPreview,
        },
      })
    }
  }
}

function handleToolStep(ctx: TurnContext, step: Record<string, unknown>, state: string): void {
  ctx.sawOutput = true
  ctx.trailingErrorStep = false
  ctx.trailingErrorDetail = null
  const id = toolIdFor(ctx, step)
  const info = recordOf(step.tool_info) ?? {}
  const nativeName = asText(info.name) || asText(step.tool_name)
  const stepIndex = stepIndexOf(step)
  if (
    state === 'ACTIVE' && BOUNDED_FILE_TOOLS.has(nativeName) &&
    ctx.firstOwnStepIndex !== null && stepIndex !== null && stepIndex >= ctx.firstOwnStepIndex &&
    !ctx.tools.get(id)?.completed && !ctx.boundedFileToolStartedAt.has(id)
  ) {
    ctx.boundedFileToolStartedAt.set(id, Date.now())
  }
  if (!ctx.tools.has(id)) registerNewToolStep(ctx, id, nativeName, info.parameters ?? {}, stepIndex)
  if (
    SWARM_NATIVE_TOOLS.has(nativeName) &&
    isSwarmActivatingToolCall(nativeName, info.parameters ?? ctx.tools.get(id)?.inputJson)
  ) {
    ctx.swarmWatcher?.activateTurnSwarm()
  }
  if (TERMINAL_TOOL_STEP_STATES.has(state)) completeToolStep(ctx, id, nativeName, info, state, stepIndex)
}

function handleAgentResponseStep(
  ctx: TurnContext,
  step: Record<string, unknown>,
  state: string,
  stepIndex: number | null,
): void {
  const thinkingDelta = extractDirectThinkingDelta(ctx, step, stepIndex, false)
  if (thinkingDelta) {
    appendAntigravityThinking(ctx, thinkingDelta)
  } else {
    // Flush any pending live SQLite thinking before emitting answer text so ordering stays chronological.
    ctx.thinkingWatcher?.pollNow()
  }
  const delta = typeof step.text_delta === 'string' ? step.text_delta : ''
  if (delta) appendAntigravityText(ctx, delta)
  const usage = recordOf(step.usage)
  if (state === 'DONE' && usage && (stepIndex === null || !ctx.usageSteps.has(stepIndex))) {
    if (stepIndex !== null) ctx.usageSteps.add(stepIndex)
    const input = count(usage.input_tokens)
    const cached = count(usage.cache_read_tokens)
    // DONE can arrive out of order. Do not let an older step or empty usage
    // replace the current context, even though every distinct step is billable.
    const previous = ctx.lastPrompt?.step
    if (input + cached > 0 && (previous == null || stepIndex === null || stepIndex > previous)) {
      ctx.lastPrompt = { step: stepIndex, tokens: input + cached }
    }
    ctx.usage.inputTokens += input
    ctx.usage.outputTokens += count(usage.output_tokens)
    ctx.usage.cacheReadTokens += cached
    ctx.usage.thinkingTokens += count(usage.thinking_tokens)
    ctx.params.onEvent({ kind: 'usage', usage: usageSnapshotOf(ctx) })
  }
}

function handleErrorMessageStep(
  ctx: TurnContext,
  step: Record<string, unknown>,
  stepIndex: number | null,
  sessionKey: string,
): void {
  const info = recordOf(step.error)
  const message = info ? asText(info.message) : asText(step.error)
  if (ctx.firstOwnStepIndex === null) {
    if (message) ctx.preludeErrorDetail = message
    return
  }
  if (stepIndex !== null && stepIndex < ctx.firstOwnStepIndex) {
    if (message) {
      log.warn('antigravity ignored error step from an earlier launch of the conversation', {
        sessionKey,
        stepIndex,
        firstOwnStepIndex: ctx.firstOwnStepIndex,
      })
    }
    return
  }
  ctx.ownErrorStep = true
  ctx.trailingErrorStep = true
  if (message) ctx.trailingErrorDetail = message
}

function isStepPastLaunchBoundary(
  ctx: TurnContext,
  type: string,
  stepIndex: number | null,
): boolean {
  const baseline = ctx.nativeBinding?.baseline ?? null
  if (stepIndex !== null && baseline !== null && stepIndex <= baseline) return false
  if (ctx.resumedLaunch && stepIndex === null && type !== 'error_message') return false
  if (type === 'user_input' && ctx.firstOwnStepIndex === null && stepIndex !== null) {
    ctx.firstOwnStepIndex = stepIndex
  }
  if (stepIndex !== null && ctx.firstOwnStepIndex !== null && stepIndex < ctx.firstOwnStepIndex) return false
  if (ctx.resumedLaunch && ctx.firstOwnStepIndex === null && type !== 'error_message') return false
  return true
}

function handleAntigravityStep(ctx: TurnContext, step: Record<string, unknown>, sessionKey: string): void {
  const stepConversation = asText(step.conversation_id)
  const boundConversation = ctx.conversationId ?? ctx.requestedConversationId
  if (stepConversation && boundConversation && stepConversation !== boundConversation) return
  const type = asText(step.step_type)
  const state = asText(step.state)
  const stepIndex = stepIndexOf(step)
  if (!isStepPastLaunchBoundary(ctx, type, stepIndex)) return
  if (stepIndex !== null) {
    ctx.maxObservedStepIndex = ctx.maxObservedStepIndex === null
      ? stepIndex
      : Math.max(ctx.maxObservedStepIndex, stepIndex)
  }
  if (type === 'agent_response') {
    handleAgentResponseStep(ctx, step, state, stepIndex)
    return
  }
  if (THINKING_STEP_TYPES.has(type)) {
    const thinkingDelta = extractDirectThinkingDelta(ctx, step, stepIndex, true)
    if (thinkingDelta) appendAntigravityThinking(ctx, thinkingDelta)
    return
  }
  ctx.lastWasText = false
  ctx.lastWasThinking = false
  if (stepIndex !== null && (type === 'tool' || step.subagent_info || type === 'subagent')) {
    const name = asText(recordOf(step.tool_info)?.name) || asText(step.tool_name)
    if (nativeTaskStep(ctx, toolIdFor(ctx, step), step, name, state)) {
      ctx.sawOutput = true
      ctx.trailingErrorStep = false
      ctx.trailingErrorDetail = null
      return
    }
  }
  if (type === 'tool') {
    // Flush any live SQLite planner thinking before registering the tool card so order is thinking -> tool.
    ctx.thinkingWatcher?.pollNow()
    handleToolStep(ctx, step, state)
    return
  }
  if (type === 'error_message') {
    handleErrorMessageStep(ctx, step, stepIndex, sessionKey)
  }
}

export function handleAntigravityLine(ctx: TurnContext, line: string, host: AntigravityStreamHost): void {
  let event: AgyLine
  try {
    event = JSON.parse(line) as AgyLine
  } catch (err) {
    host.emitAdapterEvent('parse_error', { line, err })
    return
  }
  if (ctx.terminal) return
  ctx.stdoutEvents += 1
  if (event.event === 'init') {
    ctx.timing.once('cli_init_received')
    const id = asText(event.conversation_id)
    if (CONVERSATION_ID_RE.test(id)) {
      if ((ctx.initConversationId && ctx.initConversationId !== id) ||
          (ctx.requestedConversationId && ctx.requestedConversationId !== id)) {
        ctx.errorDetail = 'ANTIGRAVITY_CONVERSATION_MISMATCH: init does not match this launch'
      } else {
        ctx.initConversationId = id
        ctx.conversationId = id
        host.ensureSwarmWatcher(ctx, id)
        host.ensureThinkingWatcher?.(ctx, id)
      }
    }
    return
  }
  if (event.event === 'step_update') {
    ctx.stepEvents += 1
    const step = recordOf(event.step_update)
    if (step) handleAntigravityStep(ctx, step, host.sessionKey)
    return
  }
  if (event.event === 'thinking_delta' || event.event === 'thought_delta' || event.event === 'agent_thought') {
    const payload = recordOf(event.thinking_delta) ?? recordOf(event.thought_delta) ?? recordOf(event.agent_thought) ?? event
    const stepIndex = stepIndexOf(payload)
    const thinkingDelta = extractDirectThinkingDelta(ctx, payload, stepIndex, true)
    if (thinkingDelta) appendAntigravityThinking(ctx, thinkingDelta)
    return
  }
  if (event.event === 'result') {
    handleAntigravityResult(ctx, recordOf(event.result) ?? {}, host)
  }
}

export function mayBeRepeatedOldError(ctx: TurnContext, result: Record<string, unknown>): boolean {
  return asText(result.status) === 'ERROR' &&
    (ctx.resumedLaunch || ctx.ownErrorStep) &&
    !CLI_STDERR_ERROR_RE.test(ctx.stderr) &&
    !ctx.trailingErrorStep &&
    ctx.errorDetail === null &&
    ctx.firstOwnStepIndex !== null &&
    (ctx.answerText.trim() !== '' || asText(result.response).trim() !== '')
}

export function handleAntigravityResult(
  ctx: TurnContext,
  result: Record<string, unknown>,
  host: AntigravityStreamHost,
): void {
  if (ctx.sawResult) return
  ctx.sawResult = true
  ctx.pendingResult = result
  ctx.thinkingWatcher?.pollNow()
  const id = asText(result.conversation_id)
  ctx.resultConversationId = CONVERSATION_ID_RE.test(id) ? id : null
  if (ctx.resultConversationId && !ctx.conversationId && !ctx.requestedConversationId) {
    ctx.conversationId = ctx.resultConversationId
  }
  if (canKeepPersistentProcessOnResult(ctx, result)) {
    queueMicrotask(() => { void settleAntigravityResult(ctx, host) })
    return
  }
  if (ctx.persistentTurn && ctx.persistentRetire) {
    ctx.persistentRetire('non_reusable_result')
  }
  try {
    ctx.proc?.stdin.end()
  } catch (err) {
    void err
  }
  const settleMs = host.getTimingHooks()?.resultSettleMs ?? RESULT_SETTLE_MS
  ctx.resultTimer = setTimeout(() => {
    void settleAntigravityResult(ctx, host)
  }, settleMs)
  ctx.resultTimer.unref()
}

function shouldDeferResultSettlement(
  ctx: TurnContext,
  result: Record<string, unknown>,
  host: AntigravityStreamHost,
): boolean {
  const emptySuccess = asText(result.status) === 'SUCCESS' && !ctx.answerText.trim() &&
    (!asText(result.response).trim() || (ctx.resumedLaunch && ctx.firstOwnStepIndex === null))
  if (ctx.procClosed || (!emptySuccess && !mayBeRepeatedOldError(ctx, result))) return false
  const now = Date.now()
  ctx.awaitingExitSince ??= now
  const wait = host.getTimingHooks()?.staleErrorExitWaitMs ?? STALE_ERROR_EXIT_WAIT_MS
  const left = ctx.awaitingExitSince + wait - now
  if (left > 0) {
    ctx.resultTimer = setTimeout(() => {
      void settleAntigravityResult(ctx, host)
    }, left)
    ctx.resultTimer.unref()
    return true
  }
  if (emptySuccess) ctx.errorDetail ??= 'ANTIGRAVITY_EXIT_TIMEOUT: CLI did not close after its empty result'
  return false
}

function resolveNonSuccessErrorDetail(
  ctx: TurnContext,
  result: Record<string, unknown>,
  status: string,
): string {
  const direct = asText(result.error) || ctx.preludeErrorDetail || ctx.stderr.trim()
  if (direct) return direct
  if (ctx.procClosed && ctx.exitCode !== 0) {
    return `antigravity exited with code ${String(ctx.exitCode)}`
  }
  return `Antigravity turn ended with status ${status || 'unknown'}`
}

function adjudicateResultStatusAndErrors(
  ctx: TurnContext,
  result: Record<string, unknown>,
  sessionKey: string,
): string {
  let status = asText(result.status)
  if (ctx.procClosed && ctx.exitCode === 0 && mayBeRepeatedOldError(ctx, result)) {
    log.warn('antigravity CLI repeated an earlier launch error on a run that answered', {
      sessionKey,
      error: asText(result.error).slice(0, 300),
    })
    status = 'SUCCESS'
  }
  if (hasAntigravityConversationMismatch(ctx)) {
    ctx.errorDetail ??= 'ANTIGRAVITY_CONVERSATION_MISMATCH: result does not match this launch'
  }
  if (status === 'CANCELED' || status === 'INTERRUPTED') ctx.interrupted = true
  if (ctx.trailingErrorStep && ctx.trailingErrorDetail && ctx.errorDetail === null) {
    ctx.errorDetail = ctx.trailingErrorDetail
  }
  if (status !== 'SUCCESS' && ctx.errorDetail === null) {
    ctx.errorDetail = resolveNonSuccessErrorDetail(ctx, result, status)
  }
  if (ctx.procClosed && ctx.exitCode !== 0 && !ctx.interrupted) {
    ctx.errorDetail ??= ctx.stderr.trim() || `antigravity exited with code ${String(ctx.exitCode)}`
  }
  applySuccessGuardChecks(ctx, result, status)
  return status
}

function applySuccessGuardChecks(ctx: TurnContext, result: Record<string, unknown>, status: string): void {
  if (status !== 'SUCCESS' || ctx.errorDetail !== null) return
  const denied = Array.isArray(result.denied_actions) ? result.denied_actions : []
  if (ctx.trailingErrorStep) {
    const why = asText(result.error) || ctx.stderr.trim().slice(-500) || 'CLI reported success after an error step'
    ctx.errorDetail = `${ANTIGRAVITY_ERROR_STEP}: ${why}`
  } else if (denied.length > 0 || SOFT_DENY_RE.test(ctx.stderr)) {
    const actions = denied.map((d) => asText(recordOf(d)?.action) || asText(d)).filter(Boolean)
    ctx.errorDetail = `ANTIGRAVITY_TOOL_DENIED: ${actions.length > 0 ? actions.join(',') : ctx.stderr.trim().slice(0, 500)}`
  }
}

function canAttemptNativeRecovery(
  ctx: TurnContext,
  result: Record<string, unknown>,
  status: string,
  unanchoredResumeResponse: boolean,
): boolean {
  if (status !== 'SUCCESS' || ctx.errorDetail !== null || ctx.interrupted) return false
  if (!ctx.procClosed || ctx.exitCode !== 0 || !ctx.nativeBinding) return false
  if (ctx.answerText.trim() || CLI_STDERR_ERROR_RE.test(ctx.stderr)) return false
  return !asText(result.response).trim() || unanchoredResumeResponse
}

function applyNativeRecoveryOutcome(
  ctx: TurnContext,
  result: Record<string, unknown>,
  recovered: { ok: true; text: string } | { ok: false; reason: string },
  unanchoredResumeResponse: boolean,
): void {
  if (ctx.interrupted || ctx.errorDetail !== null) return
  ctx.nativeRecovery = recovered.ok ? 'recovered' : recovered.reason
  if (recovered.ok && (!unanchoredResumeResponse || recovered.text === asText(result.response))) {
    appendAntigravityText(ctx, recovered.text)
    return
  }
  if (unanchoredResumeResponse) {
    ctx.errorDetail = 'ANTIGRAVITY_UNVERIFIED_RESULT: no current launch answer boundary'
  }
}

async function maybeRecoverNativeAnswer(
  ctx: TurnContext,
  result: Record<string, unknown>,
  status: string,
  unanchoredResumeResponse: boolean,
  host: AntigravityStreamHost,
): Promise<boolean> {
  if (!canAttemptNativeRecovery(ctx, result, status, unanchoredResumeResponse) || !ctx.nativeBinding) {
    return true
  }
  const recoverFn = host.deliveryDeps.nativeTrajectory?.recover ?? recoverAntigravityNativeTrajectory
  const recovered = await recoverFn(
    ctx.nativeBinding,
    ctx.initConversationId ?? undefined,
    ctx.resultConversationId ?? undefined,
  )
  if (ctx.terminal || ctx.abandoned) return false
  applyNativeRecoveryOutcome(ctx, result, recovered, unanchoredResumeResponse)
  return true
}

function finalizeResultTextAndSession(
  ctx: TurnContext,
  result: Record<string, unknown>,
  status: string,
  unanchoredResumeResponse: boolean,
  host: AntigravityStreamHost,
): void {
  if (unanchoredResumeResponse && !ctx.answerText.trim()) {
    ctx.errorDetail ??= 'ANTIGRAVITY_UNVERIFIED_RESULT: no current launch answer boundary'
  }
  if (status === 'SUCCESS' && !ctx.interrupted && ctx.errorDetail === null &&
      !ctx.sawOutput && !asText(result.response).trim()) {
    ctx.errorDetail = EMPTY_RUN_RE.test(ctx.stderr)
      ? `ANTIGRAVITY_EMPTY_RUN: ${ctx.stderr.trim().slice(0, 500)}`
      : 'ANTIGRAVITY_EMPTY_RUN: CLI reported success with no output'
  }
  if (!ctx.interrupted && ctx.errorDetail === null) {
    const response = asText(result.response)
    if (response.trim() && response.startsWith(ctx.answerText)) {
      const missing = response.slice(ctx.answerText.length)
      if (missing) appendAntigravityText(ctx, missing)
    }
  }
  if (!ctx.interrupted && ctx.errorDetail === null && ctx.conversationId !== null) {
    host.commitNativeId(ctx.conversationId)
  }
}

async function settleSwarmReapAndTurnEndCleanup(
  ctx: TurnContext,
  host: AntigravityStreamHost,
): Promise<boolean> {
  if (ctx.swarmWatcher?.hasTurnActivity() && ctx.proc) {
    ctx.reapConfirmed = await host.reapTurnProcessGroupBounded(ctx, {
      naturalExitGraceMs: ctx.procClosed ? 0 : 150,
    })
    if (ctx.terminal || ctx.abandoned) return false
  } else if (!ctx.proc) {
    ctx.reapConfirmed = true
  }
  const hadSwarm = Boolean(ctx.swarmWatcher?.hasTurnActivity()) || ctx.lastEmittedSwarmSnapshot !== null
  if (!hadSwarm || ctx.params.readOnly === true || !ctx.projection) return true
  const hooks = host.getTimingHooks()
  const allowRemove = ctx.reapConfirmed === true && (!ctx.proc || ctx.procClosed) && !ctx.abandoned
  const cleanup = await reconcileAndCleanupNativeSwarmOnTurnEndAsync(
    ctx.projection.sessionBrainDir,
    ctx.conversationId ?? ctx.requestedConversationId,
    ctx.workspaceCwd,
    { allowRemove, totalBudgetMs: hooks?.turnEndCleanupBudgetMs, gitBin: hooks?.gitBin },
  )
  if (ctx.terminal || ctx.abandoned) return false
  ctx.turnEndSwarmCleanup = { ...cleanup, allowRemoveApplied: allowRemove }
  return true
}

export async function settleAntigravityResult(ctx: TurnContext, host: AntigravityStreamHost): Promise<void> {
  const result = ctx.pendingResult
  if (!result || ctx.terminal || ctx.abandoned || ctx.settling) return
  if (ctx.resultTimer) {
    clearTimeout(ctx.resultTimer)
    ctx.resultTimer = null
  }
  if (shouldDeferResultSettlement(ctx, result, host)) return
  ctx.settling = true
  let resolveSettlingDone!: () => void
  ctx.settlingDone = new Promise<void>((r) => { resolveSettlingDone = r })
  try {
    ctx.pendingResult = null
    ctx.resultResponseBytes = Buffer.byteLength(asText(result.response), 'utf8')
    const status = adjudicateResultStatusAndErrors(ctx, result, host.sessionKey)
    const unanchoredResumeResponse = ctx.resumedLaunch && ctx.firstOwnStepIndex === null && asText(result.response).trim() !== ''
    const keepGoing = await maybeRecoverNativeAnswer(ctx, result, status, unanchoredResumeResponse, host)
    if (!keepGoing || ctx.terminal || ctx.abandoned) return
    finalizeResultTextAndSession(ctx, result, status, unanchoredResumeResponse, host)
    if (!(await settleSwarmReapAndTurnEndCleanup(ctx, host))) return
    finishAntigravityTurn(ctx, typeof result.num_turns === 'number' ? count(result.num_turns) : 1, host)
  } finally {
    ctx.settling = false
    resolveSettlingDone()
  }
}

function emitExternalBilling(
  ctx: TurnContext,
  isError: boolean,
  usage: ReturnType<typeof usageSnapshotOf>,
  host: AntigravityStreamHost,
): void {
  const requestId = ctx.params.requestId
  if (!requestId || !REQUEST_ID_RE.test(requestId)) return
  const detail = ctx.errorDetail ?? ''
  const { external, durable } = buildAntigravityTurnBillingPair({
    requestId,
    sessionKey: host.sessionKey,
    turnKey: ctx.params.turnKey,
    parentTurnKey: ctx.params.usageAttribution?.parentTurnKey,
    parentSessionId: ctx.params.usageAttribution?.parentSessionId,
    delegateAgentId: ctx.params.usageAttribution?.delegateAgentId,
    isError,
    interrupted: ctx.interrupted,
    interruptReason: ctx.interruptReason,
    errorDetail: ctx.errorDetail,
    isAuthError: authError(detail),
    isBudgetExhausted: BUDGET_EXHAUSTED_RE.test(detail),
    isQuotaError: QUOTA_RE.test(detail),
    durationMs: Date.now() - ctx.startedAt,
    usage,
  })
  host.emitAdapterEvent('external_billing', external)
  host.emitAdapterEvent('billing', durable)
}

export function finishAntigravityTurn(ctx: TurnContext, numTurns: number, host: AntigravityStreamHost): void {
  host.stopKeepalive(ctx)
  if (ctx.resultTimer) {
    clearTimeout(ctx.resultTimer)
    ctx.resultTimer = null
  }
  if (ctx.terminal) return
  ctx.terminal = true
  if (ctx.interrupted && ctx.errorDetail === null) {
    ctx.errorDetail = ctx.interruptReason === 'user'
      ? 'Antigravity turn cancelled'
      : 'Antigravity turn interrupted by system'
  }
  // The CLI can wrap a rejected upload as a 502 or a later conversation mismatch.
  // A successful answer or a user stop must still win over a failed auxiliary call.
  if (!ctx.interrupted && ctx.errorDetail !== null) {
    ctx.errorDetail = ctx.generationTooLarge
      ? ANTIGRAVITY_BODY_REJECTED
      : normalizeAntigravityErrorDetail(ctx.errorDetail)
  }
  const sizeError = ctx.errorDetail === ANTIGRAVITY_BODY_REJECTED
    ? { errorClass: 'request_too_large' as const } : {}
  const ocpError = classifyAntigravityTurnError(ctx)
  log.info('antigravity turn delivery', {
    sessionKey: host.sessionKey,
    traceId: ctx.params.traceId,
    conversationId: ctx.conversationId,
    resumed: ctx.resumedLaunch,
    elidedPlatformContext: ctx.elidedPlatformContext,
    firstOwnStepIndex: ctx.firstOwnStepIndex,
    inputBytes: ctx.inputBytes,
    stdoutEvents: ctx.stdoutEvents,
    stepEvents: ctx.stepEvents,
    textBytes: Buffer.byteLength(ctx.assistantText, 'utf8'),
    resultResponseBytes: ctx.resultResponseBytes,
    tools: ctx.tools.size,
    nativeRecovery: ctx.nativeRecovery,
    baseline: ctx.nativeBinding?.baseline,
    exitCode: ctx.exitCode,
    interrupted: ctx.interrupted,
    failed: ctx.errorDetail !== null,
    ...ocpTerminalMetadataOf(ocpError),
  })
  ctx.thinkingWatcher?.pollNow()
  ctx.thinkingWatcher?.stop()
  ctx.thinkingWatcher = null
  reconcilePendingAntigravityTools(ctx, true)
  const isError = ctx.errorDetail !== null
  ctx.deliveredSuccess = !isError && !ctx.interrupted && !ctx.abandoned
  const stopReason = ctx.interrupted ? 'interrupted' : isError ? 'error' : 'end_turn'
  const finalSwarmPhase: SwarmPhase = ctx.interrupted ? 'interrupted' : isError ? 'error' : 'completed'
  host.commitTerminalSwarmBoard(ctx, finalSwarmPhase, { emitEvent: true, readDisk: true })
  ctx.params.sessionTotals.turns += 1
  if (isError) ctx.params.onEvent({ ...buildAntigravityErrorEvent(ctx.errorDetail!, ocpError), ...sizeError })
  const usage = usageSnapshotOf(ctx)
  emitExternalBilling(ctx, isError, usage, host)
  ctx.params.onEvent(buildAntigravityFinalEvent({ ...usage, stopReason, cost: 0 }, ocpError))
  ctx.resolveSummary(attachAntigravityOcpSummary({
    ...sizeError,
    usage: { cost: 0, ...usage },
    lastCallContextTokens: ctx.lastPrompt?.tokens ?? 0,
    assistantText: ctx.assistantText,
    thinkingText: ctx.thinkingText,
    assistantSegments: ctx.assistantSegments.map((segment) => ({ ...segment })),
    thinkingSegments: ctx.thinkingSegments.map((segment) => ({ ...segment })),
    tools: [...ctx.tools.values()].map((tool) => structuredClone(tool)),
    runtimeEvents: [],
    stopReason,
    numTurns,
    isError,
    ...(isError
      ? { errorKind: authError(ctx.errorDetail!) ? 'auth' as const : 'other' as const, errorDetail: ctx.errorDetail! }
      : {}),
    staleResumeId: false,
    phantomSignals: { ...EMPTY_SIGNALS },
  }, ocpError))
  if (ctx.persistentTurn && ctx.persistentRelease && ctx.deliveredSuccess) {
    const release = ctx.persistentRelease
    ctx.persistentRelease = null
    release({
      cleanSuccess: true,
      conversationId: ctx.conversationId,
      maxStepIndex: ctx.maxObservedStepIndex,
    })
  }
}

export function finishAntigravityError(ctx: TurnContext, detail: string, host: AntigravityStreamHost): void {
  if (ctx.terminal) return
  if (ctx.errorDetail === null) ctx.errorDetail = detail
  finishAntigravityTurn(ctx, 1, host)
}
