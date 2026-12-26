import { CC5_TOOLHOST_CALL_TIMEOUT_MS } from './execEnv/remoteToolPrimitives.js'
import { configuredDelegateMcpBudgetEnvironment } from './contracts/engineMcpBudget.js'

const UNKNOWN_MCP_TOOL_TIMEOUT_MS = 60_000

/** Clients without a declared deadline use the conservative fallback policy. */
export function delegateMcpBudgetEnvironment(toolTimeoutMs = UNKNOWN_MCP_TOOL_TIMEOUT_MS): Record<string, string> {
  return configuredDelegateMcpBudgetEnvironment(toolTimeoutMs)
}

/** Match CCB getMcpToolTimeoutMs; for tool-only remote hosts, also expose resumable `oc_bash`. */
export function ccbDelegateMcpBudgetEnvironment(
  env: NodeJS.ProcessEnv = process.env,
  opts?: { readonly toolOnly?: boolean },
): Record<string, string> {
  const toolTimeoutMs = Number.parseInt(env.MCP_TOOL_TIMEOUT || '', 10) || 100_000_000
  // A remote tools/call wraps CCB's own MCP call. Hand the durable jobId back
  // before the first deadline; the outer timer cannot see per-poll progress.
  const deadlineMs = opts?.toolOnly ? Math.min(toolTimeoutMs, CC5_TOOLHOST_CALL_TIMEOUT_MS) : toolTimeoutMs
  return {
    ...delegateMcpBudgetEnvironment(deadlineMs),
    ...(opts?.toolOnly ? { OPENCLAUDE_ENGINE: 'antigravity' } : {}),
  }
}
