import { CC5_TOOLHOST_CALL_TIMEOUT_MS } from './execEnv/remoteToolPrimitives.js'

/** Keep delegate polling inside the engine's tools/call window. The budget
 * includes job start and HTTP polling; leave time to hand off and return. */
export const DELEGATE_MCP_REPLY_MARGIN_MS = 15_000
export const GROK_MCP_TOOL_TIMEOUT_SEC = 600
const TURN_MAX_MS = 12 * 60 * 60_000
const UNKNOWN_MCP_TOOL_TIMEOUT_MS = 60_000

export function delegateMcpBudgetEnvironment(
  toolTimeoutMs = UNKNOWN_MCP_TOOL_TIMEOUT_MS,
): Record<string, string> {
  return {
    OPENCLAUDE_DELEGATE_MCP_BUDGET_MS: String(
      Math.max(1, Math.min(TURN_MAX_MS, toolTimeoutMs) - DELEGATE_MCP_REPLY_MARGIN_MS),
    ),
  }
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
