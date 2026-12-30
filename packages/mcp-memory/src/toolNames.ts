// openclaude-memory MCP server 对模型暴露的工具名单一权威表。
// 零依赖纯数据:index.ts 的 TOOLS 声明与 web-react 的 MCP_OP_META 锁步测试都从这里取名,
// 新增工具漏改任何一侧都会被测试拦下(前端漏登记会渲染成「记忆: <英文>」兜底标签)。
import { ASSISTANT_ORCHESTRATOR_MCP_TOOL_NAMES } from '@openclaude/protocol'

/** 常规会话注册的工具(index.ts TOOLS 声明顺序)。 */
export const MEMORY_MCP_TOOL_NAMES = [
  'skill_list',
  'skill_search',
  'skill_view',
  'skill_save',
  'skill_learn',
  'skill_delete',
  'create_reminder',
  'list_reminders',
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
  'oc_bash',
  'oc_grep',
  'oc_glob',
] as const

/** 技能训练会话(OPENCLAUDE_SKILL_TRAIN_RUN_ID)条件注册,替换 skill_save/skill_learn/skill_delete。 */
export const MEMORY_MCP_TRAIN_ONLY_TOOL_NAMES = ['skill_propose'] as const

/** 远端 Antigravity 蜂群模式(OPENCLAUDE_REMOTE_SWARM_ENABLED=1)条件注册。 */
export const MEMORY_MCP_REMOTE_SWARM_TOOL_NAMES = [
  'swarm',
  'post_message',
  'read_board',
  'swarm_wait',
] as const

/** 个人助理总管模式(delegationDepth === 0)条件注册的瞬时受限编排工具。 */
export const MEMORY_MCP_ASSISTANT_TOOL_NAMES = ASSISTANT_ORCHESTRATOR_MCP_TOOL_NAMES

export type MemoryMcpToolName =
  | (typeof MEMORY_MCP_TOOL_NAMES)[number]
  | (typeof MEMORY_MCP_TRAIN_ONLY_TOOL_NAMES)[number]
  | (typeof MEMORY_MCP_REMOTE_SWARM_TOOL_NAMES)[number]
  | (typeof MEMORY_MCP_ASSISTANT_TOOL_NAMES)[number]
