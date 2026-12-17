/**
 * OCV5-978 — Tool cancellation & concurrent in-flight tool lifecycle helpers for `RemotePoolRelay`.
 *
 * Extracted from `relay.ts` so `relay.ts` stays within its frozen file-size & complexity ratchets
 * while cleanly supporting concurrent in-flight tool calls and `tool-cancel` SSH frames.
 *
 * Invariants:
 * - Zero `process.env`, zero `syncIo`, zero `emptyCatch`, zero `any` escapes.
 */
import type { EventEmitter } from 'node:events'
import { createLimitRegistry, type LimitOnHit, type LimitTier } from '@openclaude/kernel'
import { validatePendingToolRequest, type RemotePendingToolRequest } from '@openclaude/protocol'
import type { Cc5ToolResult } from './toolCatalog.js'
import { remotePoolNeed, type RemotePoolBinding, type RemoteRelayedFrame } from './types.js'

const _lim = createLimitRegistry()
const reg = (id: string, value: number, unit: string, rationale: string, tier: LimitTier = 'L1_protocol', onHit: LimitOnHit = 'fail_loud') => { _lim.register({ id, domain: 'gateway.relay_tool_cancel', tier, unit, rationale, onHit, owner: 'gateway', value }); return _lim.resolve(id) }
export const MAX_RELAY_INFLIGHT_TOOLS = reg('gateway.relay_tool_cancel.max_relay_inflight_tools', 32, 'tools', 'Maximum concurrent in-flight tool calls per relay turn', 'L2_budget', 'backpressure')
export const DEFAULT_RELAY_TOOL_ACK_TIMEOUT_MS = reg('gateway.relay_tool_cancel.default_relay_tool_ack_timeout_ms', 10_000, 'ms', 'Default ack wait timeout for relayed tool execution')
const TOOL_CANCEL_CALL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/
const MAX_PENDING_CANCELS = reg('gateway.relay_tool_cancel.max_pending_cancels', 256, 'cancels', 'Maximum buffered pending tool-cancel frames per relay session', 'L0_physical')
const MAX_JOURNALED_UNSUBMITTED_CALL_IDS = reg('gateway.relay_tool_cancel.max_journaled_unsubmitted_call_ids', 128, 'ids', 'Maximum journaled unsubmitted call IDs tracked across relay reconnects', 'L0_physical', 'truncate_with_ref')

export interface PendingToolState {
  readonly seq: number
  readonly wireBody: Record<string, unknown>
  readonly request: RemotePendingToolRequest
  delivered: boolean
  cancelled?: boolean
  cancelReason?: string
  result?: Cc5ToolResult
  acknowledged: boolean
}

export interface PendingToolCancel {
  readonly targetSeq?: number
  readonly reason?: string
}

export interface ParsedToolCancelFrame {
  readonly callId: string
  readonly targetSeq?: number
  readonly reason?: string
}

export function assertToolInflightCapacity(tools: ReadonlyMap<string, PendingToolState>): void {
  let inflight = 0
  for (const existing of tools.values()) {
    if (!existing.acknowledged) inflight += 1
  }
  remotePoolNeed(inflight < MAX_RELAY_INFLIGHT_TOOLS, 'REMOTE_TOOL_BACKPRESSURE')
}

export function decodeValidatedToolRequestWireBody(input: {
  readonly rawBytes: Buffer
  readonly binding: Readonly<RemotePoolBinding>
  readonly tools: ReadonlyMap<string, PendingToolState>
  readonly sandboxDuplicateFaultMode: boolean
}): { readonly wireBody: Record<string, unknown>; readonly pendingReq: RemotePendingToolRequest } {
  const wireBody = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(input.rawBytes)) as Record<string, unknown>
  const b = input.binding
  const scopeOk =
    Boolean(wireBody) &&
    typeof wireBody === 'object' &&
    wireBody.version === 4 &&
    wireBody.driverId === b.driverId &&
    wireBody.engineId === b.engineId &&
    wireBody.operationId === b.operationId &&
    wireBody.runId === b.runId &&
    wireBody.generation === b.generation &&
    wireBody.profileId === b.profileId &&
    wireBody.authEpoch === b.authEpoch
  const callIdOk =
    typeof wireBody.callId === 'string' &&
    (!input.tools.has(wireBody.callId) || input.sandboxDuplicateFaultMode)
  remotePoolNeed(scopeOk && callIdOk, 'REMOTE_TOOL_WIRE_BODY_INVALID')
  const pendingReq = validatePendingToolRequest({
    rpcId: wireBody.rpcId,
    callId: wireBody.callId,
    nativeSessionId: wireBody.nativeSessionId,
    ...(wireBody.nativeTurnId !== undefined ? { nativeTurnId: wireBody.nativeTurnId } : {}),
    server: wireBody.server,
    name: wireBody.name,
    arguments: wireBody.arguments,
    argsHash: wireBody.argsHash,
  })
  return { wireBody, pendingReq }
}

export function parseToolCancelFrame(row: Record<string, unknown>): ParsedToolCancelFrame {
  const rawCallId = row.callId
  const rawTargetSeq = row.targetSeq
  const rawReason = row.reason
  const validCallId = typeof rawCallId === 'string' && TOOL_CANCEL_CALL_ID_RE.test(rawCallId)
  const validSeq =
    rawTargetSeq === undefined ||
    rawTargetSeq === null ||
    (typeof rawTargetSeq === 'number' && Number.isSafeInteger(rawTargetSeq) && rawTargetSeq > 0)
  const validReason =
    rawReason === undefined ||
    rawReason === null ||
    (typeof rawReason === 'string' && rawReason.length <= 256 && !rawReason.includes('\u0000'))
  remotePoolNeed(validCallId && validSeq && validReason, 'REMOTE_SOCKET_CANCEL_INVALID')
  const trimmedReason =
    typeof rawReason === 'string' && rawReason.trim().length > 0 ? rawReason.trim() : undefined
  return {
    callId: rawCallId as string,
    ...(typeof rawTargetSeq === 'number' ? { targetSeq: rawTargetSeq } : {}),
    ...(trimmedReason !== undefined ? { reason: trimmedReason } : {}),
  }
}

function recordAndPublishToolCancel(
  entry: PendingToolState,
  callId: string,
  reason: string | undefined,
  hooks: {
    readonly record: (kind: string, value: unknown) => void
    readonly publish: (frame: RemoteRelayedFrame) => void
    readonly emitStateChange: () => void
  },
): void {
  entry.cancelled = true
  if (reason !== undefined) entry.cancelReason = reason
  hooks.record('tool-cancel', {
    callId,
    seq: entry.seq,
    ...(reason !== undefined ? { reason } : {}),
  })
  hooks.publish({
    kind: 'tool_cancel',
    callId,
    ...(reason !== undefined ? { reason } : {}),
  })
  hooks.emitStateChange()
}

export function applyRelayToolCancel(input: {
  readonly parsed: ParsedToolCancelFrame
  readonly active: boolean
  readonly localStopped: boolean
  readonly tools: Map<string, PendingToolState>
  readonly pendingCancels: Map<string, PendingToolCancel>
  readonly record: (kind: string, value: unknown) => void
  readonly publish: (frame: RemoteRelayedFrame) => void
  readonly emitStateChange: () => void
}): void {
  if (!input.active || input.localStopped) return
  const { callId, targetSeq, reason } = input.parsed
  const tool = input.tools.get(callId)
  if (!tool) {
    if (input.pendingCancels.size >= MAX_PENDING_CANCELS) {
      const oldest = input.pendingCancels.keys().next().value
      if (oldest !== undefined) input.pendingCancels.delete(oldest)
    }
    input.pendingCancels.set(callId, {
      ...(targetSeq !== undefined ? { targetSeq } : {}),
      ...(reason !== undefined ? { reason } : {}),
    })
    return
  }
  if (tool.result !== undefined || tool.cancelled) return
  if (targetSeq !== undefined && tool.seq !== targetSeq) return
  recordAndPublishToolCancel(tool, callId, reason, input)
}

export function reconcilePendingToolCancel(input: {
  readonly entry: PendingToolState
  readonly pendingCancels: Map<string, PendingToolCancel>
  readonly record: (kind: string, value: unknown) => void
  readonly publish: (frame: RemoteRelayedFrame) => void
  readonly emitStateChange: () => void
}): void {
  const callId = input.entry.request.callId
  const early = input.pendingCancels.get(callId)
  if (!early) return
  if (early.targetSeq !== undefined && early.targetSeq !== input.entry.seq) return
  input.pendingCancels.delete(callId)
  recordAndPublishToolCancel(input.entry, callId, early.reason, input)
}

export function formatToolNextReply(
  tool: PendingToolState,
  admitted: { readonly authority: string; readonly lease: string; readonly turnKey: string },
): Record<string, unknown> {
  return {
    ok: true,
    request: tool.request,
    authority: admitted.authority,
    lease: admitted.lease,
    turnKey: admitted.turnKey,
    ...(tool.cancelled
      ? {
          cancelled: true,
          ...(tool.cancelReason !== undefined ? { cancelReason: tool.cancelReason } : {}),
        }
      : {}),
  }
}

export async function verifyObservedToolCompleted(input: {
  readonly callId: string
  readonly tools: ReadonlyMap<string, PendingToolState>
  readonly stateEvents: EventEmitter
  readonly isRevoked: () => boolean
  readonly timeoutMs?: number
}): Promise<void> {
  const initial = input.tools.get(input.callId)
  if (initial?.delivered && initial.result === undefined && !initial.cancelled && !input.isRevoked()) {
    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer)
        input.stateEvents.removeListener('change', check)
        resolve()
      }
      const check = () => {
        const cur = input.tools.get(input.callId)
        if (!cur || cur.result !== undefined || cur.cancelled || input.isRevoked()) done()
      }
      const timer = setTimeout(done, input.timeoutMs ?? 500)
      timer.unref()
      input.stateEvents.on('change', check)
      check()
    })
  }
  const latest = input.tools.get(input.callId)
  remotePoolNeed(
    latest?.result !== undefined || latest?.cancelled === true,
    'REMOTE_TOOL_COMPLETED_BEFORE_RESULT',
  )
}

export function areRelayToolsSettled(
  tools: ReadonlyMap<string, PendingToolState>,
  pendingToolSocketRequests = 0,
): boolean {
  if (pendingToolSocketRequests > 0) return false
  for (const tool of tools.values()) {
    if (tool.result === undefined || !tool.acknowledged) return false
  }
  return true
}

export function waitRelayToolAcknowledgements(input: {
  readonly tools: ReadonlyMap<string, PendingToolState>
  readonly acknowledgements: EventEmitter
  readonly isRevoked: () => boolean
  readonly getPendingToolSocketRequests: () => number
  readonly timeoutMs?: number
}): Promise<void> {
  const timeoutMs =
    typeof input.timeoutMs === 'number' && Number.isFinite(input.timeoutMs) && input.timeoutMs > 0
      ? input.timeoutMs
      : DEFAULT_RELAY_TOOL_ACK_TIMEOUT_MS
  return new Promise((resolve, reject) => {
    const finish = (err?: Error) => {
      clearTimeout(timer)
      input.acknowledgements.removeListener('change', check)
      if (err) reject(err)
      else resolve()
    }
    const check = () => {
      if (input.isRevoked()) finish(new Error('REMOTE_TOOL_RECEIPT_UNPROVEN'))
      else if (areRelayToolsSettled(input.tools, input.getPendingToolSocketRequests())) finish()
    }
    const timer = setTimeout(() => finish(new Error('REMOTE_TOOL_RECEIPT_UNPROVEN')), timeoutMs)
    timer.unref()
    input.acknowledgements.on('change', check)
    check()
  })
}

/**
 * Reconcile observed vs submitted tool calls at `turnTerminal(success)` (OCV5-1002).
 *
 * Every tool call that entered `tool-socket` (`tools` or mid-authorization `pendingToolSocketRequests`)
 * MUST still have a proven `/tool/result` + `/tool/ack` receipt before settlement.
 * By contrast, an `observedTurnCallIds` entry that NEVER arrived on `tool-socket` (e.g. CLI-rejected
 * malformed/truncated call, Claude Code sibling-error skip, or `mcp_client.py` concurrency rejection)
 * never reached the container tool host and had zero container side effects; it is returned for durable
 * audit journaling instead of vetoing an otherwise completed turn with `REMOTE_TOOL_RECEIPT_UNPROVEN`.
 */
export function verifyObservedToolsAtTerminal(input: {
  readonly terminalId: string
  readonly observedTurnCallIds: ReadonlySet<string>
  readonly tools: ReadonlyMap<string, PendingToolState>
  readonly pendingToolSocketRequests: number
  readonly record?: (kind: string, value: unknown) => void
}): { readonly unsubmittedCount: number; readonly unsubmittedCallIds: readonly string[] } {
  remotePoolNeed(input.pendingToolSocketRequests === 0, 'REMOTE_TOOL_RECEIPT_UNPROVEN')
  const unsubmitted: string[] = []
  for (const callId of input.observedTurnCallIds) {
    const tool = input.tools.get(callId)
    if (!tool) {
      unsubmitted.push(callId)
      continue
    }
    remotePoolNeed(tool.result !== undefined && tool.acknowledged, 'REMOTE_TOOL_RECEIPT_UNPROVEN')
  }
  for (const tool of input.tools.values()) {
    remotePoolNeed(tool.result !== undefined && tool.acknowledged, 'REMOTE_TOOL_RECEIPT_UNPROVEN')
  }
  const result = {
    unsubmittedCount: unsubmitted.length,
    unsubmittedCallIds: unsubmitted.slice(0, MAX_JOURNALED_UNSUBMITTED_CALL_IDS),
  }
  if (result.unsubmittedCount > 0) {
    input.record?.('unsubmitted-observed-tools', {
      terminalId: input.terminalId,
      observedCount: input.observedTurnCallIds.size,
      executedCount: input.tools.size,
      ...result,
    })
  }
  return result
}
