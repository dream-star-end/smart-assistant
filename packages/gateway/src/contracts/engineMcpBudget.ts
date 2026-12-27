import { createLimitRegistry } from '@openclaude/kernel'

const limits = createLimitRegistry()
const unknownClientDeadline = 'gateway.delegate_mcp.undeclared_tool_timeout'
limits.register({
  id: unknownClientDeadline, domain: 'gateway.delegate_mcp', tier: 'L1_protocol',
  unit: 'ms', value: 60_000, owner: 'gateway',
  rationale: 'Conservative tools/call deadline for clients that do not declare a window',
  onHit: 'backpressure',
})
const UNKNOWN_MCP_TOOL_TIMEOUT_MS = limits.resolve(unknownClientDeadline)

/** Keep delegate polling inside the engine's tools/call window. The budget
 * includes job start and HTTP polling; leave time to hand off and return. */
export const DELEGATE_MCP_REPLY_MARGIN_MS = 15_000
export const GROK_MCP_TOOL_TIMEOUT_SEC = 600
const TURN_MAX_MS = 12 * 60 * 60_000

export function configuredDelegateMcpBudgetEnvironment(
  toolTimeoutMs: number,
): Record<string, string> {
  return {
    OPENCLAUDE_DELEGATE_MCP_BUDGET_MS: String(
      Math.max(1, Math.min(TURN_MAX_MS, toolTimeoutMs) - DELEGATE_MCP_REPLY_MARGIN_MS),
    ),
  }
}

/** Clients without a declared deadline use the conservative fallback policy. */
export function delegateMcpBudgetEnvironment(toolTimeoutMs = UNKNOWN_MCP_TOOL_TIMEOUT_MS): Record<string, string> {
  return configuredDelegateMcpBudgetEnvironment(toolTimeoutMs)
}
