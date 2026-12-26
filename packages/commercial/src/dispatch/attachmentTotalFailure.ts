import {
  attachmentTotalExceededFailureCode,
  parseAttachmentTotalExceeded,
  parseIdleRecoveryPending,
  PROMPT_PRIVACY_UNAVAILABLE,
  SESSION_COMPACT_IN_PROGRESS,
} from '@openclaude/protocol'

/** Never trust an arbitrary container error as a user-facing failure code. */
export function rejectedDispatchFailureCode(res: { kind: string; userFailureCode?: unknown }): string {
  if (res.kind === 'ok') {
    if (res.userFailureCode === PROMPT_PRIVACY_UNAVAILABLE) return PROMPT_PRIVACY_UNAVAILABLE
    if (res.userFailureCode === SESSION_COMPACT_IN_PROGRESS) return SESSION_COMPACT_IN_PROGRESS
    const minutes = parseIdleRecoveryPending(res.userFailureCode)
    if (minutes) return `IDLE_RECOVERY_PENDING:${minutes}`
    const parsed = parseAttachmentTotalExceeded(res.userFailureCode)
    if (parsed) return attachmentTotalExceededFailureCode(parsed.totalBytes)
  }
  return 'DISPATCH_NOT_ACCEPTED'
}
