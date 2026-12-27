import { CC5_TOOLHOST_CALL_TIMEOUT_MS } from './remoteToolPrimitives.js'
import { configuredDelegateMcpBudgetEnvironment } from '../contracts/engineMcpBudget.js'
import { ccbMcpDeadlineSettings } from '../gatewayRuntimeSettings.js'

/** Match CCB getMcpToolTimeoutMs; for tool-only remote hosts, also expose resumable `oc_bash`. */
export function ccbDelegateMcpBudgetEnvironment(
  env: NodeJS.ProcessEnv = ccbMcpDeadlineSettings(),
  opts?: { readonly toolOnly?: boolean },
): Record<string, string> {
  const toolTimeoutMs = Number.parseInt(env.MCP_TOOL_TIMEOUT || '', 10) || 100_000_000
  // A remote tools/call wraps CCB's own MCP call. Hand the durable jobId back
  // before the first deadline; the outer timer cannot see per-poll progress.
  const deadlineMs = opts?.toolOnly ? Math.min(toolTimeoutMs, CC5_TOOLHOST_CALL_TIMEOUT_MS) : toolTimeoutMs
  return {
    ...configuredDelegateMcpBudgetEnvironment(deadlineMs),
    ...(opts?.toolOnly ? { OPENCLAUDE_ENGINE: 'antigravity' } : {}),
  }
}
