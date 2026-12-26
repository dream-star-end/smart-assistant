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
