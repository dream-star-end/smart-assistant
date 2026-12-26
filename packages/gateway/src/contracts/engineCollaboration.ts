import { isHiddenSystemAgentId } from '@openclaude/protocol'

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

/**
 * Whether a sessionKey belongs to a top-level interactive session rather than
 * an internal delegate, cron, inter-agent, or advisor consult sub-session.
 */
export function isTopLevelInteractiveSessionKey(sessionKey: unknown): boolean {
  if (typeof sessionKey !== 'string') return false
  const trimmed = sessionKey.trim()
  if (!trimmed) return false
  if (trimmed.startsWith('advisor:')) return false
  if (
    trimmed.includes(':delegate:') ||
    trimmed.includes(':cron:') ||
    trimmed.includes(':inter:')
  ) {
    return false
  }
  return true
}
