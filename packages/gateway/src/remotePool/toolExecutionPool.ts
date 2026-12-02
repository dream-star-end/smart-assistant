/**
 * OCV5-978 — Per-turn concurrent read-only tool scheduler, cancellation coordinator, and
 * accurate queue/execution timing + cancellation result formatting for `RemoteContainerLane`.
 *
 * Invariants:
 * - Read-only inspection tools run concurrently up to `maxReadOnly` (default 8) and NEVER wait
 *   behind an in-flight shell/write tool (eliminating 300s Bash head-of-line blocking).
 * - Mutating / shell / interactive tools remain strictly serialized in FIFO order.
 * - Cancelling a queued tool aborts it before it ever starts; cancelling an executing tool
 *   immediately triggers its `AbortController` and `onCancelActive` callback.
 * - Zero `process.env`, zero `syncIo`, zero `emptyCatch`, zero `any` escapes.
 */
import type { ToolTerminationReason } from '@openclaude/protocol'
import type { DetectedToolResult, TurnToolEntry } from '../engine/engineEvents.js'
import {
  invokeExternalBrokerTransport,
  type ExternalCapabilityTokenSupplier,
  type LaneToolHostLike,
  type RemoteLaneToolBroker,
  type ToolBrokerTransportWithAuth,
} from './containerLaneBroker.js'
import type { Cc5ToolResult } from './toolCatalog.js'

export const DEFAULT_REMOTE_READ_ONLY_CONCURRENCY = 8
export const MAX_REMOTE_INFLIGHT_DELIVERIES = 16

export interface RemoteToolTiming {
  readonly queueMs: number
  readonly execMs: number
}

interface QueuedWaiter {
  readonly signal: AbortSignal
  readonly onAbort: () => void
  readonly grant: () => void
  readonly reject: (err: Error) => void
}

interface ActiveToolSlot {
  readonly callId: string
  readonly controller: AbortController
  perCallCancelReason?: string
}

function abortReasonString(signal: AbortSignal, fallback: string): string {
  const raw = signal.reason
  if (raw instanceof Error && raw.message.trim().length > 0) return raw.message.trim()
  if (typeof raw === 'string' && raw.trim().length > 0) return raw.trim()
  return fallback
}

function renderResultPreviewText(result: Cc5ToolResult | undefined): string {
  if (!result || !Array.isArray(result.content)) return ''
  const parts: string[] = []
  for (const block of result.content) {
    if (block.type === 'text' && typeof block.text === 'string' && block.text.trim().length > 0) {
      parts.push(block.text.trim())
    }
  }
  return parts.join('\n')
}

export function inferRemoteToolTerminationReason(
  result: Cc5ToolResult,
  cancelReason?: string,
): ToolTerminationReason | undefined {
  if (cancelReason !== undefined && cancelReason.trim().length > 0) {
    return /timeout|timed.?out/i.test(cancelReason) ? 'timeout' : 'cancelled'
  }
  if (!result.isError) return undefined
  const text = renderResultPreviewText(result)
  if (/command timed out|timed out after|CC5_TOOLHOST_CALL_TIMEOUT/i.test(text)) {
    return 'timeout'
  }
  if (/tool cancelled|TOOL_CALL_CANCELLED|CC5_TOOLHOST_CALL_CANCELLED|REMOTE_TOOL_CANCELLED/i.test(text)) {
    return 'cancelled'
  }
  return 'tool_error'
}

export function formatCancelledToolResult(
  clientToolName: string,
  reason: string,
  timing: RemoteToolTiming,
  partial?: Cc5ToolResult,
): Cc5ToolResult {
  const safeReason = reason.trim().slice(0, 256) || 'REMOTE_TOOL_CANCELLED'
  const header = `[tool cancelled] ${clientToolName} aborted (${safeReason}; queueMs=${timing.queueMs}, execMs=${timing.execMs})`
  const priorText = renderResultPreviewText(partial)
  const text = priorText.length > 0 ? `${header}\n${priorText}` : header
  return {
    content: [{ type: 'text', text }],
    isError: true,
  }
}

export function isRemoteToolCancelError(err: unknown): boolean {
  if (!(err instanceof Error)) return false
  return (
    err.message === 'CC5_TOOLHOST_CALL_CANCELLED' ||
    err.message === 'CC5_TOOLHOST_CALL_TIMEOUT' ||
    err.message === 'REMOTE_TOOL_CANCELLED' ||
    err.message === 'TOOL_CALL_CANCELLED' ||
    err.message === 'TURN_INTERRUPTED'
  )
}

export type ScheduledToolRunOutcome<T> =
  | { readonly kind: 'ok'; readonly value: T; readonly queueMs: number; readonly execMs: number; readonly cancelReason?: string }
  | { readonly kind: 'cancelled'; readonly reason: string; readonly queueMs: number; readonly execMs: number }
  | { readonly kind: 'aborted'; readonly reason: string; readonly queueMs: number; readonly execMs: number }

export class RemoteToolScheduler {
  private readonly maxReadOnly: number
  private readonly clock: () => number
  private readonly activeSlots = new Map<string, ActiveToolSlot>()
  private readonly preCancelled = new Map<string, string>()

  private activeReadOnly = 0
  private readonly readOnlyQueue: QueuedWaiter[] = []

  private mutatingBusy = false
  private readonly mutatingQueue: QueuedWaiter[] = []

  constructor(opts?: { readonly maxReadOnly?: number; readonly clock?: () => number }) {
    this.maxReadOnly = Math.max(1, Math.floor(opts?.maxReadOnly ?? DEFAULT_REMOTE_READ_ONLY_CONCURRENCY))
    this.clock = opts?.clock ?? (() => Date.now())
  }

  get activeCount(): number {
    return this.activeSlots.size
  }

  getCancelReason(callId: string): string | undefined {
    return this.activeSlots.get(callId)?.perCallCancelReason ?? this.preCancelled.get(callId)
  }

  cancel(
    callId: string,
    rawReason?: string,
    onCancelActive?: (callId: string, reason: string) => void,
  ): boolean {
    const reason = rawReason?.trim().slice(0, 256) || 'REMOTE_TOOL_CANCELLED'
    this.preCancelled.set(callId, reason)
    const slot = this.activeSlots.get(callId)
    if (!slot) return false
    if (!slot.perCallCancelReason) {
      slot.perCallCancelReason = reason
    }
    if (!slot.controller.signal.aborted) {
      slot.controller.abort(new Error(reason))
    }
    onCancelActive?.(callId, reason)
    return true
  }

  cancelAll(
    rawReason: string,
    onCancelActive?: (callId: string, reason: string) => void,
  ): void {
    const reason = rawReason.trim().slice(0, 256) || 'REMOTE_TOOL_CANCELLED'
    for (const callId of [...this.activeSlots.keys()]) {
      this.cancel(callId, reason, onCancelActive)
    }
  }

  private acquireReadOnly(signal: AbortSignal): Promise<() => void> {
    if (signal.aborted) {
      return Promise.reject(new Error(abortReasonString(signal, 'REMOTE_TOOL_CANCELLED')))
    }
    if (this.activeReadOnly < this.maxReadOnly) {
      this.activeReadOnly += 1
      return Promise.resolve(this.makeReadOnlyRelease())
    }
    return new Promise<() => void>((resolve, reject) => {
      const waiter: QueuedWaiter = {
        signal,
        onAbort: () => {
          const idx = this.readOnlyQueue.indexOf(waiter)
          if (idx >= 0) this.readOnlyQueue.splice(idx, 1)
          reject(new Error(abortReasonString(signal, 'REMOTE_TOOL_CANCELLED')))
        },
        grant: () => {
          signal.removeEventListener('abort', waiter.onAbort)
          this.activeReadOnly += 1
          resolve(this.makeReadOnlyRelease())
        },
        reject,
      }
      signal.addEventListener('abort', waiter.onAbort, { once: true })
      this.readOnlyQueue.push(waiter)
    })
  }

  private makeReadOnlyRelease(): () => void {
    let released = false
    return () => {
      if (released) return
      released = true
      this.activeReadOnly = Math.max(0, this.activeReadOnly - 1)
      const next = this.readOnlyQueue.shift()
      if (next) next.grant()
    }
  }

  private acquireMutating(signal: AbortSignal): Promise<() => void> {
    if (signal.aborted) {
      return Promise.reject(new Error(abortReasonString(signal, 'REMOTE_TOOL_CANCELLED')))
    }
    if (!this.mutatingBusy) {
      this.mutatingBusy = true
      return Promise.resolve(this.makeMutatingRelease())
    }
    return new Promise<() => void>((resolve, reject) => {
      const waiter: QueuedWaiter = {
        signal,
        onAbort: () => {
          const idx = this.mutatingQueue.indexOf(waiter)
          if (idx >= 0) this.mutatingQueue.splice(idx, 1)
          reject(new Error(abortReasonString(signal, 'REMOTE_TOOL_CANCELLED')))
        },
        grant: () => {
          signal.removeEventListener('abort', waiter.onAbort)
          this.mutatingBusy = true
          resolve(this.makeMutatingRelease())
        },
        reject,
      }
      signal.addEventListener('abort', waiter.onAbort, { once: true })
      this.mutatingQueue.push(waiter)
    })
  }

  private makeMutatingRelease(): () => void {
    let released = false
    return () => {
      if (released) return
      released = true
      this.mutatingBusy = false
      const next = this.mutatingQueue.shift()
      if (next) next.grant()
    }
  }

  private registerRunSlot(callId: string, parentSignal: AbortSignal): {
    readonly slot: ActiveToolSlot
    readonly cleanup: () => void
  } {
    const controller = new AbortController()
    const slot: ActiveToolSlot = { callId, controller }
    const priorCancel = this.preCancelled.get(callId)
    if (priorCancel !== undefined) {
      slot.perCallCancelReason = priorCancel
      controller.abort(new Error(priorCancel))
    }
    const onParentAbort = () => {
      if (!controller.signal.aborted) {
        controller.abort(new Error(abortReasonString(parentSignal, 'REMOTE_TURN_ABORTED')))
      }
    }
    if (parentSignal.aborted) onParentAbort()
    else parentSignal.addEventListener('abort', onParentAbort, { once: true })
    this.activeSlots.set(callId, slot)
    return {
      slot,
      cleanup: () => {
        parentSignal.removeEventListener('abort', onParentAbort)
        this.activeSlots.delete(callId)
      },
    }
  }

  private tryAcquireImmediate(readOnlyConcurrent: boolean): (() => void) | undefined {
    if (readOnlyConcurrent) {
      if (this.activeReadOnly >= this.maxReadOnly) return undefined
      this.activeReadOnly += 1
      return this.makeReadOnlyRelease()
    }
    if (this.mutatingBusy) return undefined
    this.mutatingBusy = true
    return this.makeMutatingRelease()
  }

  private async waitSlotOrAbort(
    slot: ActiveToolSlot,
    readOnlyConcurrent: boolean,
    parentSignal: AbortSignal,
    receivedAt: number,
  ): Promise<
    | { readonly acquired: true; readonly release: () => void }
    | { readonly acquired: false; readonly outcome: ScheduledToolRunOutcome<never> }
  > {
    try {
      const release = readOnlyConcurrent
        ? await this.acquireReadOnly(slot.controller.signal)
        : await this.acquireMutating(slot.controller.signal)
      return { acquired: true, release }
    } catch (err) {
      const queueMs = Math.max(0, this.clock() - receivedAt)
      const queuedCancel = slot.perCallCancelReason ?? this.preCancelled.get(slot.callId)
      if (queuedCancel !== undefined) {
        return { acquired: false, outcome: { kind: 'cancelled', reason: queuedCancel, queueMs, execMs: 0 } }
      }
      if (parentSignal.aborted || slot.controller.signal.aborted) {
        return {
          acquired: false,
          outcome: { kind: 'aborted', reason: abortReasonString(slot.controller.signal, 'REMOTE_TURN_ABORTED'), queueMs, execMs: 0 },
        }
      }
      throw err
    }
  }

  async run<T>(input: {
    readonly callId: string
    readonly readOnlyConcurrent: boolean
    readonly parentSignal: AbortSignal
    readonly execute: (ctx: {
      readonly signal: AbortSignal
      readonly queueMs: number
    }) => Promise<T>
  }): Promise<ScheduledToolRunOutcome<T>> {
    const receivedAt = this.clock()
    const { slot, cleanup } = this.registerRunSlot(input.callId, input.parentSignal)
    let release: (() => void) | undefined
    try {
      const preCancel = slot.perCallCancelReason ?? this.preCancelled.get(input.callId)
      if (preCancel !== undefined) return { kind: 'cancelled', reason: preCancel, queueMs: 0, execMs: 0 }
      if (slot.controller.signal.aborted) {
        return { kind: 'aborted', reason: abortReasonString(slot.controller.signal, 'REMOTE_TURN_ABORTED'), queueMs: 0, execMs: 0 }
      }
      release = this.tryAcquireImmediate(input.readOnlyConcurrent)
      if (!release) {
        const waited = await this.waitSlotOrAbort(slot, input.readOnlyConcurrent, input.parentSignal, receivedAt)
        if (!waited.acquired) return waited.outcome
        release = waited.release
      }
      const execStartAt = this.clock()
      const queueMs = Math.max(0, execStartAt - receivedAt)
      const postCancel = slot.perCallCancelReason ?? this.preCancelled.get(input.callId)
      if (postCancel !== undefined) return { kind: 'cancelled', reason: postCancel, queueMs, execMs: 0 }
      try {
        const value = await input.execute({ signal: slot.controller.signal, queueMs })
        const execMs = Math.max(0, this.clock() - execStartAt)
        const lateCancel = slot.perCallCancelReason ?? this.preCancelled.get(input.callId)
        return { kind: 'ok', value, queueMs, execMs, ...(lateCancel !== undefined ? { cancelReason: lateCancel } : {}) }
      } catch (err) {
        const execMs = Math.max(0, this.clock() - execStartAt)
        const activeCancel = slot.perCallCancelReason ?? this.preCancelled.get(input.callId)
        if (activeCancel !== undefined || isRemoteToolCancelError(err)) {
          const reason = activeCancel ?? (err instanceof Error && err.message ? err.message : 'REMOTE_TOOL_CANCELLED')
          return { kind: 'cancelled', reason, queueMs, execMs }
        }
        throw err
      }
    } finally {
      release?.()
      cleanup()
    }
  }
}

export function extractSignalAbortReason(signal: AbortSignal, fallback: string): string {
  return abortReasonString(signal, fallback)
}

export function settleScheduledToolOutcome(
  clientToolName: string,
  outcome: Exclude<ScheduledToolRunOutcome<Cc5ToolResult>, { readonly kind: 'aborted' }>,
): {
  readonly result: Cc5ToolResult
  readonly terminationReason?: ToolTerminationReason
  readonly cancelReason?: string
} {
  if (outcome.kind === 'cancelled') {
    const result = formatCancelledToolResult(clientToolName, outcome.reason, {
      queueMs: outcome.queueMs,
      execMs: outcome.execMs,
    })
    return {
      result,
      terminationReason: inferRemoteToolTerminationReason(result, outcome.reason),
      cancelReason: outcome.reason,
    }
  }
  if (outcome.cancelReason !== undefined) {
    const result = formatCancelledToolResult(
      clientToolName,
      outcome.cancelReason,
      { queueMs: outcome.queueMs, execMs: outcome.execMs },
      outcome.value,
    )
    return {
      result,
      terminationReason: inferRemoteToolTerminationReason(result, outcome.cancelReason),
      cancelReason: outcome.cancelReason,
    }
  }
  return {
    result: outcome.value,
    terminationReason: inferRemoteToolTerminationReason(outcome.value),
  }
}

export async function runConcurrentToolPump<TDelivery extends { readonly request?: unknown }>(input: {
  readonly signal: AbortSignal
  readonly isSettled: () => boolean
  readonly isStopping: () => boolean
  readonly toolNext: () => Promise<TDelivery>
  readonly pollOnce: () => Promise<unknown>
  readonly serveDelivery: (delivery: TDelivery) => Promise<void>
  readonly onFatalError: (err: Error) => void
  readonly pauseIdle: () => Promise<void>
  readonly maxInflight?: number
}): Promise<void> {
  const activeDeliveries = new Set<Promise<void>>()
  const maxInflight = input.maxInflight ?? MAX_REMOTE_INFLIGHT_DELIVERIES
  let fatalError: Error | undefined
  try {
    while (!input.signal.aborted && !input.isSettled() && !fatalError) {
      if (activeDeliveries.size >= maxInflight) {
        await Promise.race(activeDeliveries)
        continue
      }
      const delivery = await input.toolNext()
      if (!delivery.request) {
        await input.pauseIdle()
        continue
      }
      await input.pollOnce()
      if (input.isSettled() || input.signal.aborted || fatalError) break
      const task = input.serveDelivery(delivery).catch((err: unknown) => {
        if (!input.isSettled() && !input.isStopping() && !fatalError) {
          fatalError = err instanceof Error ? err : new Error('REMOTE_TOOL_PUMP_FAILED')
          input.onFatalError(fatalError)
        }
      })
      const tracked = task.finally(() => {
        activeDeliveries.delete(tracked)
      })
      activeDeliveries.add(tracked)
    }
  } finally {
    if (activeDeliveries.size > 0) {
      await Promise.allSettled([...activeDeliveries])
    }
  }
  if (fatalError && !input.isSettled()) {
    throw fatalError
  }
}

export async function executeLaneToolViaBrokerOrHost(input: {
  readonly callId: string
  readonly clientToolName: string
  readonly arguments: Readonly<Record<string, unknown>>
  readonly schema?: Record<string, unknown>
  readonly authorityTurnId: string
  readonly turnKey: string
  readonly nativeSessionUuid: string
  readonly sessionKey: string
  readonly readOnly: boolean
  readonly signal: AbortSignal
  readonly broker?: ToolBrokerTransportWithAuth
  readonly brokerLeaseId: string
  readonly fencing?: { readonly fencingToken: string; readonly brainGen: number }
  readonly issueCapabilityToken?: ExternalCapabilityTokenSupplier
  readonly laneBroker?: RemoteLaneToolBroker
  readonly host?: LaneToolHostLike
  readonly hasPerCallCancel: () => boolean
}): Promise<Cc5ToolResult> {
  try {
    if (input.broker) {
      const onCancel = () => {
        const reason = abortReasonString(input.signal, 'REMOTE_TOOL_CANCELLED')
        void input.broker!.cancel(input.callId, reason).catch((err) => {
          void err
        })
      }
      if (input.signal.aborted) onCancel()
      else input.signal.addEventListener('abort', onCancel, { once: true })
      try {
        return await invokeExternalBrokerTransport({
          broker: input.broker,
          leaseId: input.brokerLeaseId,
          turnId: input.authorityTurnId,
          callId: input.callId,
          clientToolName: input.clientToolName,
          sessionKey: input.sessionKey,
          arguments: input.arguments,
          schema: input.schema,
          fencing: input.fencing,
          issueCapabilityToken: input.issueCapabilityToken,
        })
      } finally {
        input.signal.removeEventListener('abort', onCancel)
      }
    }
    if (input.laneBroker) {
      return await input.laneBroker.executeHostTool({
        host: input.host!,
        clientToolName: input.clientToolName,
        arguments: input.arguments,
        schema: input.schema,
        callId: input.callId,
        authorityTurnId: input.authorityTurnId,
        turnKey: input.turnKey,
        nativeSessionUuid: input.nativeSessionUuid,
        readOnly: input.readOnly,
        signal: input.signal,
      })
    }
    const onHostCancel = () => {
      if (input.host && typeof input.host.cancel === 'function') {
        input.host.cancel(input.callId, abortReasonString(input.signal, 'REMOTE_TOOL_CANCELLED'))
      }
    }
    if (input.signal.aborted) onHostCancel()
    else input.signal.addEventListener('abort', onHostCancel, { once: true })
    try {
      return await input.host!.execute(
        input.clientToolName,
        input.arguments,
        {
          nativeSessionId: input.nativeSessionUuid,
          turnKey: input.turnKey,
          toolUseId: input.callId,
        },
        { signal: input.signal },
      )
    } finally {
      input.signal.removeEventListener('abort', onHostCancel)
    }
  } catch (err) {
    if (err instanceof Error && /^(CC5|REMOTE)_[A-Z0-9_]+$/.test(err.message)) throw err
    if (input.signal.aborted && input.hasPerCallCancel()) throw new Error('REMOTE_TOOL_CANCELLED')
    throw new Error('REMOTE_TOOL_EFFECT_UNKNOWN')
  }
}

export interface ToolResultCompletionMeta {
  readonly queueMs?: number
  readonly execMs?: number
  readonly terminationReason?: ToolTerminationReason
}

export function applyCompletedToolResultEntry(input: {
  readonly toolsById: Map<string, TurnToolEntry>
  readonly callId: string
  readonly toolName: string
  readonly content: unknown
  readonly fullOutput: string
  readonly isError: boolean
  readonly startedPerf?: number
  readonly nowMs: number
  readonly nextOrdinal: () => number
  readonly meta?: ToolResultCompletionMeta
}): { readonly preview: string; readonly detected: DetectedToolResult } {
  const preview = input.fullOutput.length > 3000 ? `${input.fullOutput.slice(0, 3000)}…` : input.fullOutput
  const queueDurationMs = input.meta?.queueMs !== undefined ? Math.max(0, Math.round(input.meta.queueMs)) : undefined
  const execDurationMs = input.meta?.execMs !== undefined ? Math.max(0, Math.round(input.meta.execMs)) : undefined
  const fallbackMs = queueDurationMs !== undefined && execDurationMs !== undefined ? queueDurationMs + execDurationMs : 0
  const durationMs =
    input.startedPerf !== undefined ? Math.max(0, Math.round(performance.now() - input.startedPerf)) : fallbackMs
  const terminationReason = input.meta?.terminationReason
  const existing = input.toolsById.get(input.callId)
  const inputPreview = existing?.inputPreview ?? '{}'
  if (existing) {
    existing.output = input.fullOutput
    existing.outputJson = input.content
    existing.completed = true
    existing.isError = input.isError
    existing.durationMs = durationMs
    if (queueDurationMs !== undefined) existing.queueDurationMs = queueDurationMs
    if (execDurationMs !== undefined) existing.execDurationMs = execDurationMs
    if (terminationReason !== undefined) existing.terminationReason = terminationReason
    existing.ts = input.nowMs
  } else {
    input.toolsById.set(input.callId, {
      toolUseId: input.callId,
      blockId: input.callId,
      toolName: input.toolName,
      inputJson: {},
      inputPreview,
      output: input.fullOutput,
      outputJson: input.content,
      completed: true,
      isError: input.isError,
      durationMs,
      ...(queueDurationMs !== undefined ? { queueDurationMs } : {}),
      ...(execDurationMs !== undefined ? { execDurationMs } : {}),
      ...(terminationReason !== undefined ? { terminationReason } : {}),
      ts: input.nowMs,
      arrivedAt: input.nowMs,
      eventOrdinal: input.nextOrdinal(),
    })
  }
  return {
    preview,
    detected: {
      toolUseId: input.callId,
      toolName: input.toolName,
      preview: preview.slice(0, 500),
      isError: input.isError,
      durationMs,
      ...(queueDurationMs !== undefined ? { queueDurationMs } : {}),
      ...(execDurationMs !== undefined ? { execDurationMs } : {}),
      ...(terminationReason !== undefined ? { terminationReason } : {}),
      inputPreview,
    },
  }
}

export function snapshotSettledTurnTools(
  toolsById: ReadonlyMap<string, TurnToolEntry>,
  isInterrupted: boolean,
): TurnToolEntry[] {
  return [...toolsById.values()].map((t) => {
    const copy = structuredClone(t)
    if (!copy.completed) {
      copy.isError = true
      copy.terminationReason ??= isInterrupted ? 'cancelled' : 'tool_error'
    }
    return copy
  })
}
