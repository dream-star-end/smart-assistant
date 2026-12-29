/**
 * Terminal accounting for normal, cancelled and failed Codex attempts.
 * Reconcile children before consuming usage and keep replayed quota snapshots
 * out of results, including the forced-shutdown path.
 */
import {
  _EMPTY_TOKEN_BREAKDOWN,
  _codexUsageToAnthropicShape,
  _subtractTokenBreakdown,
  log,
  type CodexTokenBreakdown,
} from './codexAppServerProtocol.js'
import { takeCodexReplay } from './codexReplayReceipt.js'
import type { CodexTurnExecutionHost } from './codexTurnExecution.js'
import type { CodexCompletion } from './codexTurnProgram.js'
import type { TurnRequest } from './codexTurnThread.js'

function authRotatedEmitField(host: CodexTurnExecutionHost): { authRotatedInTurn?: true } {
  return host.activeTurnAuthRotated ? { authRotatedInTurn: true } : {}
}

// Egress already recorded A and B separately. A CLI quota snapshot in the
// same turn can't safely be attributed to either, including on shutdown.
export function settleRelayReplay(host: CodexTurnExecutionHost, turnId: string | null): boolean {
  if (host.opts.remote || !takeCodexReplay(turnId)) return false
  host.clearRateLimitsForAuthRotation()
  return true
}

export function emitForcedShutdownResult(this: CodexTurnExecutionHost, reason: string): void {
  if (this.forcedShutdownResultEmitted) return
  if (!this.currentTurnCompleter && this.activeTurnId === null) return
  this.forcedShutdownResultEmitted = true
  settleRelayReplay(this, this.activeTurnId)
  const turnUsage = this.consumeActiveTurnUsage()
  const usage = turnUsage ? _codexUsageToAnthropicShape(turnUsage) : undefined
  this.emitResult({
    durationMs: 0,
    ok: false,
    error: reason,
    usage,
    requestId: this.activeRequestId,
    rateLimits: this._consumeRateLimitsForEmit(),
    ...authRotatedEmitField(this),
    stopReason: 'interrupted',
  })
}

export function consumeActiveTurnUsage(this: CodexTurnExecutionHost): CodexTokenBreakdown | null {
  const childDelta = this.nativeDelegation?.children.consumeBilledUsage() ?? null
  const hasChild = childDelta !== null && (
    childDelta.totalTokens > 0 ||
    childDelta.inputTokens > 0 ||
    childDelta.outputTokens > 0 ||
    childDelta.cachedInputTokens > 0 ||
    childDelta.reasoningOutputTokens > 0
  )
  if (this.activeTurnTotal === null && !hasChild) return null
  let delta: CodexTokenBreakdown
  if (this.activeTurnTotal !== null) {
    const baseline = this.priorTurnTotal ?? _EMPTY_TOKEN_BREAKDOWN
    delta = _subtractTokenBreakdown(this.activeTurnTotal, baseline)
    this.priorTurnTotal = this.activeTurnTotal
    this.activeTurnTotal = null
  } else {
    delta = { ..._EMPTY_TOKEN_BREAKDOWN }
  }
  if (hasChild && childDelta) {
    delta = {
      inputTokens: delta.inputTokens + childDelta.inputTokens,
      cachedInputTokens: delta.cachedInputTokens + childDelta.cachedInputTokens,
      outputTokens: delta.outputTokens + childDelta.outputTokens,
      reasoningOutputTokens: delta.reasoningOutputTokens + childDelta.reasoningOutputTokens,
      totalTokens: delta.totalTokens + childDelta.totalTokens,
    }
  }
  this.currentTurnUsage = delta
  return delta
}

/** Reconcile Ultra child threads on every turn exit (completed, failed/402,
 *  interrupted, or thrown error). If any child cannot confirm terminal stop,
 *  recycle the app-server process so OS SIGTERM/SIGKILL guarantees no orphan
 *  child thread keeps spending credits (OCV5-1561). */
export async function reconcileUltraChildrenOnExit(
  host: CodexTurnExecutionHost,
  wantNativeMultiAgent: boolean,
  completedNormally: boolean,
): Promise<void> {
  if (!wantNativeMultiAgent || !host.nativeDelegation) return
  const children = host.nativeDelegation.children
  let allTerminal: boolean
  if (completedNormally) {
    allTerminal = (await children.waitForTerminals()) && !children.hasUnsettledChildren
    if (!allTerminal) {
      allTerminal = (await children.stopAndDrain(
        target => host.sendRequest('turn/interrupt', target),
        children.boundCount,
      )) && !children.hasUnsettledChildren
    }
  } else {
    allTerminal = (await children.stopAndDrain(
      target => host.sendRequest('turn/interrupt', target),
      children.boundCount,
    )) && !children.hasUnsettledChildren
  }
  if (!allTerminal && !host.shuttingDown && host.proc && !host.proc.killed) {
    log.warn('codex ultra child threads did not confirm stop — recycling app-server', {
      sessionKey: host.opts.sessionKey,
      completedNormally,
    })
    // Preserve parent `activeTurnTotal` across `recycleProcKeepQueue` (`shutdown()` clears it),
    // otherwise the subsequent `consumeActiveTurnUsage()` would lose the parent's billed tokens.
    const savedActiveTotal = host.activeTurnTotal
    try {
      await host.recycleProcKeepQueue('ultra-children-unconfirmed-stop').catch((err: unknown) => {
        log.warn('codex ultra child stop recycle failed', {
          sessionKey: host.opts.sessionKey,
          err: err instanceof Error ? err.message : String(err),
        })
      })
    } finally {
      if (savedActiveTotal !== null && host.activeTurnTotal === null) {
        host.activeTurnTotal = savedActiveTotal
      }
    }
  }
}

// The host consumes usage once, after all retries, regardless of which
// program decoded the ACK. Keep interrupted-process recycling after emit.
export function emitNativeTurnResult(
  this: CodexTurnExecutionHost,
  turn: CodexCompletion,
  startedAt: number,
  requestId: string | undefined,
  relayReplayed: boolean,
): void {
  const durationMs = Date.now() - startedAt
  const status = turn?.status
  const turnUsage = this.consumeActiveTurnUsage()
  log.info('codex app-server turn end', {
    sessionKey: this.opts.sessionKey,
    status,
    durationMs,
    assistantChars: this.currentAssistantBuf.length,
    ...(turnUsage
      ? {
          inputTokens: turnUsage.inputTokens,
          outputTokens: turnUsage.outputTokens,
          cachedInputTokens: turnUsage.cachedInputTokens,
          reasoningOutputTokens: turnUsage.reasoningOutputTokens,
        }
      : {}),
  })

  const usagePayload = turnUsage ? _codexUsageToAnthropicShape(turnUsage) : undefined
  const rateLimitsPayload = relayReplayed ? undefined : this._consumeRateLimitsForEmit()

  if (status === 'completed') {
    this.emitResult({
      durationMs,
      ok: true,
      text: this.currentAssistantBuf,
      usage: usagePayload,
      requestId,
      rateLimits: rateLimitsPayload,
      ...authRotatedEmitField(this),
      stopReason: 'end_turn',
    })
  } else if (status === 'failed') {
    const errMsg = turn?.error?.message ?? 'codex turn failed'
    const codexErrorInfo = turn?.error?.codexErrorInfo
    const errorClass = this.classifyErrorClass(errMsg, codexErrorInfo)
    log.error('codex app-server turn failed status', {
      sessionKey: this.opts.sessionKey,
      errMsg,
      ...(errorClass ? { errorClass } : {}),
      ...(codexErrorInfo !== undefined ? { codexErrorInfo } : {}),
    })
    this.emitResult({
      durationMs,
      ok: false,
      error: errMsg,
      usage: usagePayload,
      requestId,
      rateLimits: rateLimitsPayload,
      ...authRotatedEmitField(this),
      ...(errorClass ? { errorClass } : {}),
    })
  } else if (status === 'interrupted') {
    this.activeTurnId = null
    this.currentTurnCompleter = null
    this.emitResult({
      durationMs,
      ok: false,
      error: 'codex turn interrupted',
      usage: usagePayload,
      requestId,
      rateLimits: rateLimitsPayload,
      ...authRotatedEmitField(this),
      stopReason: 'interrupted',
      terminalCode: 'USER_CANCELLED',
    })
    // Recycle the interrupted app-server asynchronously after settling the
    // turn so user Stop finishes in ~100ms instead of blocking on SIGTERM.
    // recycleProcKeepQueue synchronously arms recycleInflight + shuttingDown
    // so any immediate follow-up turn waits for the clean recycle before spawning.
    void this.recycleAfterUserCancelled().catch((err: unknown) => {
      log.warn('codex app-server async recycle after user-cancelled failed', {
        sessionKey: this.opts.sessionKey,
        err: err instanceof Error ? err.message : String(err),
      })
    })
  } else {
    this.emitResult({
      durationMs,
      ok: false,
      error: `codex turn unexpected status=${status ?? 'unknown'}`,
      usage: usagePayload,
      requestId,
      rateLimits: rateLimitsPayload,
      ...authRotatedEmitField(this),
    })
  }
}

export function emitCancelledTurn(
  host: CodexTurnExecutionHost,
  requestId: string | undefined,
  durationMs: number,
  usage?: CodexTokenBreakdown | null,
): void {
  host.emitResult({
    durationMs,
    ok: false,
    error: 'codex turn interrupted',
    // A Stop before send has no usage field. Later cancellations settle usage once.
    ...(usage === undefined ? {} : { usage: usage ? _codexUsageToAnthropicShape(usage) : undefined }),
    requestId,
    rateLimits: host._consumeRateLimitsForEmit(),
    ...authRotatedEmitField(host),
    stopReason: 'interrupted',
    terminalCode: 'USER_CANCELLED',
  })
}

export function settleTurnFailure(
  host: CodexTurnExecutionHost,
  { requestId, startedAt }: TurnRequest,
  replayTurnId: string | null,
  err: unknown,
): void {
  const failedTurnUsage = host.consumeActiveTurnUsage()
  settleRelayReplay(host, replayTurnId)
  host.settleAllPendingUserInputs('turn failed')
  const durationMs = Date.now() - startedAt
  if (host.pendingStartInterrupt) {
    host.pendingStartInterrupt = false
    log.info('codex turn stopped before start', {
      sessionKey: host.opts.sessionKey,
      err: (err as Error).message,
    })
    emitCancelledTurn(host, requestId, durationMs, failedTurnUsage)
    return
  }
  const errMsg = `codex app-server: ${(err as Error).message}`
  const errorClass = host.classifyErrorClass(errMsg)
  log.error('codex app-server turn failed', {
    sessionKey: host.opts.sessionKey,
    err: (err as Error).message,
    ...(errorClass ? { errorClass } : {}),
  })
  host.emitResult({
    durationMs,
    ok: false,
    error: errMsg,
    usage: failedTurnUsage ? _codexUsageToAnthropicShape(failedTurnUsage) : undefined,
    requestId,
    rateLimits: host._consumeRateLimitsForEmit(),
    ...authRotatedEmitField(host),
    ...(errorClass ? { errorClass } : {}),
  })
}
