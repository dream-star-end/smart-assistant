import { canonicalUserFailureCode } from '@openclaude/protocol'

/** Same closed pre-start allowlist for live receipts and durable reconciliation. */
export function rejectedDispatchFailureCode(res: { kind: string; userFailureCode?: unknown }): string {
  const code = res.kind === 'ok' ? canonicalUserFailureCode(res.userFailureCode) : undefined
  return code ?? 'DISPATCH_NOT_ACCEPTED'
}
