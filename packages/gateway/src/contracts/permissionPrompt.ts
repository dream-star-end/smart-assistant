import { AUTHORITY_TURN_MAX_LIFETIME_MS } from '@openclaude/protocol/portable'
import { createLimitRegistry } from '@openclaude/kernel'

// Shared by the issuing engine and the reconnect snapshot. Blocking human
// input has a separate turn lifetime; it must not inherit this idle timeout.
const limits = createLimitRegistry()
limits.register({
  id: 'gateway.permission.pending_ttl_ms',
  domain: 'gateway.permission',
  tier: 'L1_protocol',
  unit: 'ms',
  owner: 'gateway',
  value: 30 * 60_000,
  onHit: 'fail_loud',
  rationale: 'Reject stale one-shot permission grants after the ordinary prompt window closes',
})

export const GATEWAY_PENDING_PERMISSION_TTL_MS = limits.resolve('gateway.permission.pending_ttl_ms')

/**
 * Tools whose permission prompt is the turn's only way forward: the engine
 * cannot proceed, retry or degrade until the user decides (AskUserQuestion
 * answers; ExitPlanMode 按此计划执行 / 继续规划). Their prompts must not be
 * auto-denied by the 30-minute idle TTL nor by a bridge disconnect — the
 * user simply may not be looking. Ordinary tool approvals (Bash/Edit/…)
 * keep the short TTL because a timed-out deny is a safe, recoverable answer.
 * INC-20260904-EXITPLAN-PROMPT-BURIED (the same buried card was auto-denied
 * at 30 min and the plan degraded into a text dump).
 */
export const BLOCKING_USER_INPUT_TOOLS: ReadonlySet<string> = new Set([
  'AskUserQuestion',
  'ExitPlanMode',
])

export function _isBlockingUserInputTool(toolName: string): boolean {
  return BLOCKING_USER_INPUT_TOOLS.has(toolName)
}

export function _permissionRequestExpiresAt(
  blockingUserInput: boolean,
  nowMs: number = Date.now(),
): number {
  return (
    nowMs + (blockingUserInput ? AUTHORITY_TURN_MAX_LIFETIME_MS : GATEWAY_PENDING_PERMISSION_TTL_MS)
  )
}
