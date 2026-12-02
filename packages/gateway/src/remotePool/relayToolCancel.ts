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
import { validatePendingToolRequest, type RemotePendingToolRequest } from '@openclaude/protocol'
import type { Cc5ToolResult } from './toolCatalog.js'
import { remotePoolNeed, type RemotePoolBinding, type RemoteRelayedFrame } from './types.js'

export const MAX_RELAY_INFLIGHT_TOOLS = 32
const TOOL_CANCEL_CALL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/
const MAX_PENDING_CANCELS = 256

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
  if (initial && initial.delivered && initial.result === undefined && !initial.cancelled && !input.isRevoked()) {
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
