import { configuredDelegateMcpBudgetEnvironment } from './contracts/engineMcpBudget.js'

const UNKNOWN_MCP_TOOL_TIMEOUT_MS = 60_000

/** Clients without a declared deadline use the conservative fallback policy. */
export function delegateMcpBudgetEnvironment(toolTimeoutMs = UNKNOWN_MCP_TOOL_TIMEOUT_MS): Record<string, string> {
  return configuredDelegateMcpBudgetEnvironment(toolTimeoutMs)
}

export { ccbDelegateMcpBudgetEnvironment } from './execEnv/ccbMcpBudget.js'
