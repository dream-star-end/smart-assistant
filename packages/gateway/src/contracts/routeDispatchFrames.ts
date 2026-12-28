// Shared dispatch frame identities. The verified sidecars are keyed by the exact
// ingress object; neither a copied frame nor serialized user content can supply one.
import {
  TURN_DISPATCH_STATE_PATH,
  DURABLE_TURN_DISPATCH_CAPABILITY,
  attachmentTotalExceededFailureCode,
  parseAttachmentTotalExceeded,
} from '@openclaude/protocol/portable'
import type { TurnDispatchInboxRow } from '@openclaude/storage'
import type { DispatchTurnContext } from '../turnDispatchInbox.js'

export const PROMPT_QUEUE_DISPATCH_REQUEST_TYPE = 'outbound.prompt_queue.dispatch_request'
export const PROMPT_QUEUE_DISPATCH_RESULT_TYPE = 'outbound.prompt_queue.dispatch_result'
export const PROMPT_QUEUE_DISPATCH_CANCEL_TYPE = 'outbound.prompt_queue.dispatch_cancel'
export const PROMPT_QUEUE_DISPATCH_ACTIVATED_TYPE = 'outbound.prompt_queue.dispatch_activated'
export const PROMPT_QUEUE_GRANT_FIELD = '__oc_prompt_queue_grant'

/**
 * durable-turn-dispatch-v1 capability 广播判据(B5:attest + healthz 单一权威)。
 *
 * fail-closed:capability = 能验签(enabled)**且** 整条 durable 链路就绪(ready)。ready
 * 由 server 在 sink hooks 装配 ∧ 端点注册 ∧ boot recovery 首跑成功 后置真;任一不满足 →
 * 不申报 → master 便不建 dispatch(legacy 语义),不会出现"申报了却没法收敛"的孤儿。
 */
export function durableTurnDispatchCapabilities(enabled: boolean, ready: boolean): string[] {
  return enabled && ready ? [DURABLE_TURN_DISPATCH_CAPABILITY] : []
}

const dispatchByFrame = new WeakMap<object, DispatchTurnContext>()
const dispatchReceiptSender = new WeakMap<object, (row: TurnDispatchInboxRow) => void>()

export function attachDispatchContext(frame: object, ctx: DispatchTurnContext): void {
  dispatchByFrame.set(frame, ctx)
}

/** 该 frame 的 dispatch 准入身份(无 = 非 durable-dispatch turn → 调用方走 legacy)。 */
export function getDispatchContext(
  frame: object | null | undefined,
): DispatchTurnContext | undefined {
  if (!frame || typeof frame !== 'object') return undefined
  return dispatchByFrame.get(frame)
}

/** Attach a control-plane receipt callback keyed on an opaque turn/dispatch object (WeakMap, never serialized). */
export function attachDispatchReceiptSender(
  target: object,
  send: (row: TurnDispatchInboxRow) => void,
): void {
  dispatchReceiptSender.set(target, send)
}

/** Copy the receipt sender from a verified DispatchTurnContext onto the session's dispatchContext object. */
export function forwardDispatchReceiptSender(source: object, target: object): void {
  const send = dispatchReceiptSender.get(source)
  if (send) dispatchReceiptSender.set(target, send)
}

/**
 * Select the bridge WebSocket to deliver a follow-up `running` dispatch receipt.
 * Prefers the originating socket when still open; otherwise falls back strictly
 * to an open bridge socket bound to the exact same `peerKey` and `userId`.
 * Returns `null` (skip cleanly) when no matching bridge socket exists.
 */
export function selectBridgeReceiptSocket<S extends { readyState: number }>(
  primaryWs: S,
  peerSockets: Iterable<S> | undefined,
  isBridge: (ws: S) => boolean,
  expectedUserId: string,
  getUserId: (ws: S) => string,
  openState = 1,
): S | null {
  if (primaryWs.readyState === openState) return primaryWs
  if (!peerSockets) return null
  for (const candidate of peerSockets) {
    if (
      candidate.readyState === openState &&
      isBridge(candidate) &&
      getUserId(candidate) === expectedUserId
    ) {
      return candidate
    }
  }
  return null
}

/** Emit the `running` receipt (with `turnKey`) once inbox running CAS commits. Fail-soft, never throws. */
export function notifyDispatchRunningReceipt(
  target: object | null | undefined,
  row: TurnDispatchInboxRow,
): void {
  if (!target || typeof target !== 'object') return
  const send = dispatchReceiptSender.get(target)
  if (!send) return
  try {
    send(row)
  } catch { /* transport loss must not affect turn execution */ }
}

/** Trusted, nonserializable ingress sidecar. No opaque grant enters a prompt or tape. */
const bootstrapByFrame = new WeakMap<object, string>()
export function captureSystemHelpFrame(frame: object, bootstrap: string | undefined, isFromBridge: boolean): void {
  if (isFromBridge && getDispatchContext(frame) && typeof bootstrap === 'string' && bootstrap.length > 0 && bootstrap.length <= 4096) bootstrapByFrame.set(frame, bootstrap)
}
export function getSystemHelpBootstrap(frame: object): string | undefined { return bootstrapByFrame.get(frame) }

/** Only the attachment-total code is forwarded. Other reject reasons stay generic. */
export function readUploadUserFailureCode(frame: object): string | undefined {
  const code = (frame as { __oc_upload_user_failure_code?: unknown }).__oc_upload_user_failure_code
  const parsed = parseAttachmentTotalExceeded(code)
  return parsed ? attachmentTotalExceededFailureCode(parsed.totalBytes) : undefined
}

// Replay-safe delivery consumes the exception before admission's catch. Retain
// the reason on the verified local identity only, never on a wire field.
const privacyRejected = new WeakSet<DispatchTurnContext>()
export function notePrivacyRejection(frame: object): void {
  const ctx = getDispatchContext(frame)
  if (ctx) privacyRejected.add(ctx)
}

export function wasPrivacyRejected(context: DispatchTurnContext): boolean {
  return privacyRejected.has(context)
}

/**
 * inbox/tombstone 逻辑键的 user_id 归一(B1)—— 统一为**裸 uid**(与 descriptor.uid / OC_USER_ID
 * 同源)。master 端点若漏传 `c:<uid>` 前缀形态(commercial userChatBridge 会话用 c: 前缀),
 * 归一到裸 uid,避免同一用户在 inbox 里裂成两把键(准入去重失效)。已是裸形态 → 原样返回。
 */
export function normalizeDispatchUserId(userId: string): string {
  return userId.startsWith('c:') ? userId.slice(2) : userId
}

/**
 * master→容器 internal 通道的 method 白名单:POST 为默认;GET **仅**放行
 * turn-dispatch-state(reconciler 只读求证,RFC §2.4/§3)。
 *
 * 共享 bypass 曾钉死 POST,durable 批新增 GET 端点后鉴权恒 401 —— §2.4 收敛链在
 * SSRF 网段错配之下还叠着这一层,两层都是"上线以来零次成功"的静默死链
 * (2026-07-19,SSRF 修通后才暴露)。新增 GET 端点必须在这里显式登记。
 */
export function isInboundBypassMethodAllowed(method: string, pathname: string): boolean {
  if (method === 'POST') return true
  return method === 'GET' && pathname === TURN_DISPATCH_STATE_PATH
}
