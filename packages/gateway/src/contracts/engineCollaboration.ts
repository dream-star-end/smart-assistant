import { isHiddenSystemAgentId } from '@openclaude/protocol/portable'

/**
 * Whether an agent id is eligible to initiate top-level collaboration modes
 * (`advisor` / `team` / `swarm`). Allows `main` and all user-visible experts,
 * while strictly excluding empty ids and hidden system roles (`advisor`, `hidden-reviewer`).
 */
export function isTopLevelCollabAgent(agentId: unknown): agentId is string {
  if (typeof agentId !== 'string') return false
  const trimmed = agentId.trim()
  return trimmed.length > 0 && !isHiddenSystemAgentId(trimmed)
}

// Owned by protocol so the commercial, gateway and native paths agree.
export { isTopLevelInteractiveSessionKey } from '@openclaude/protocol/portable'
