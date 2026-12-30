import type { MemoryMcpToolName } from './toolNames.js'

/**
 * Skill-eval turns may inspect platform state, but must not persist control-plane
 * changes or escape into another agent session that lacks the eval fence.
 */
export const SKILL_EVAL_BLOCKED_TOOL_NAMES = [
  'skill_save',
  'skill_learn',
  'skill_delete',
  'create_reminder',
  'update_reminder',
  'delete_reminder',
  'send_to_agent',
  'delegate_task',
  'delegate_tasks',
  'delegate_wait',
  'request_review',
  'consult_advisor',
  'task_create',
  'task_update',
  'task_comment',
  'task_list',
  'task_get',
  'task_approve',
  'present_task_approval',
  'system_proposal',
  'ask_user',
  'present_options',
  'project_search',
  'media_index',
  'media_search',
  // Antigravity host tools run commands or read the workspace outside the eval fence.
  'oc_bash',
  'oc_grep',
  'oc_glob',
] as const satisfies readonly MemoryMcpToolName[]

const blocked = new Set<string>(SKILL_EVAL_BLOCKED_TOOL_NAMES)

export function isSkillEvalBlockedTool(name: string): boolean {
  return blocked.has(name)
}

export function filterSkillEvalTools<T extends { name: string }>(
  tools: readonly T[],
  skillEvalMode: boolean,
): T[] {
  return skillEvalMode ? tools.filter((tool) => !isSkillEvalBlockedTool(tool.name)) : [...tools]
}
