// 隐藏系统 agent 可见性 —— 权威源已上移到 @openclaude/protocol(agentVisibility 模块),
// 供 gateway 与 commercial 容器 entrypoint 编译期共享单一权威。本文件仅 re-export,
// 保持仓内既有 `./agentVisibility.js` import 路径全部不破。
//
// 判定/授权/执行面用 isHiddenSystemAgentId 看全量;枚举/展示面用投影 helper
// (filterUserVisibleAgentsForManagement / filterUserVisibleRoutesForManagement /
//  filterUserVisibleByAgentField / userVisibleDefaultAgentId)—— 语义见 protocol 模块注释。
import { isHiddenSystemAgentId } from '@openclaude/protocol'

export {
  HIDDEN_SYSTEM_AGENT_IDS,
  isHiddenSystemAgentId,
  isTeamReviewExecution,
  filterUserVisibleAgentsForManagement,
  filterUserVisibleByAgentField,
  filterUserVisibleRoutesForManagement,
  userVisibleDefaultAgentId,
} from '@openclaude/protocol'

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
