import { attachmentTotalExceededFailureCode, parseAttachmentTotalExceeded } from './uploadLimits.js'

export function parseIdleRecoveryPending(code: unknown): number | undefined {
  if (typeof code !== 'string') return undefined
  const match = /^IDLE_RECOVERY_PENDING:([1-9]|1[0-5])$/i.exec(code)
  return match ? Number(match[1]) : undefined
}
export function idleRecoveryPendingMessage(minutes: number): string {
  return `正在整理长对话，约 ${minutes} 分钟后可继续。本条消息尚未处理，未计费。`
}
export const PROMPT_PRIVACY_UNAVAILABLE = 'PROMPT_PRIVACY_UNAVAILABLE'
export const PROMPT_PRIVACY_MESSAGE = '暂时无法核验助手隐私设置。这条消息没有发送给模型，未计费。请稍后重试。'
export const SESSION_COMPACT_IN_PROGRESS = 'SESSION_COMPACT_IN_PROGRESS'
export const SESSION_COMPACT_MESSAGE = '正在整理长对话，本条消息尚未处理，请稍后继续。'

/** Presentation only: never use the message ID prefix as authorization to replay. */
export function isSystemCallbackClientMessageId(value: unknown): value is string {
  return typeof value === 'string' && /^(?:lsc-|dlgcb-|cron-origin-|rt-exec-|rt-review-)/.test(value)
}

/** A background hand-off that did not start is not a failed user turn. An
 * explicit execution outcome always wins over an older pre-start code. */
export function isUnstartedSystemCallback(message: {
  _clientMessageId?: string
  _errorCode?: string
  _dispatchOutcome?: string
}): boolean {
  if (!isSystemCallbackClientMessageId(message._clientMessageId)) return false
  if (message._dispatchOutcome && message._dispatchOutcome !== 'not_accepted') return false
  const code = message._errorCode
  if (typeof code !== 'string') return false
  switch (code.toUpperCase()) {
    case SESSION_COMPACT_IN_PROGRESS:
    case 'DISPATCH_NOT_ACCEPTED':
    case 'DISPATCH_LOST':
    case 'ADMISSION_RESTART_UNEXECUTED':
      return true
    default:
      return parseIdleRecoveryPending(code) !== undefined
  }
}

/** Narrow durable pre-start rejection allowlist, shared by container and master. */
export function canonicalUserFailureCode(code: unknown): string | undefined {
  if (code === PROMPT_PRIVACY_UNAVAILABLE || code === SESSION_COMPACT_IN_PROGRESS) return code
  const minutes = parseIdleRecoveryPending(code)
  if (minutes) return `IDLE_RECOVERY_PENDING:${minutes}`
  const attachment = parseAttachmentTotalExceeded(code)
  return attachment ? attachmentTotalExceededFailureCode(attachment.totalBytes) : undefined
}
