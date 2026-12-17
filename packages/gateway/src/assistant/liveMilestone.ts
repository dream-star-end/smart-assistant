/**
 * Translates raw delegate tool/plan events into safe, human-readable Chinese
 * progress milestones for Personal Assistant Mode (OCV5-1252 P0-2).
 *
 * Security / UX invariant:
 * - Never interpolate raw tool inputs, shell commands, env vars, tokens, or
 *   filesystem paths into `phase` or `liveHint`.
 */

export interface AssistantWorkerMilestone {
  readonly phase: string
  readonly liveHint: string
}

export interface RecordedAssistantWorkerMilestone extends AssistantWorkerMilestone {
  readonly updatedAt: number
}

export type AssistantMilestoneListener = (
  jobId: string,
  milestone: RecordedAssistantWorkerMilestone,
) => void

const MAX_TRACKED_MILESTONES = 512
const milestones = new Map<string, RecordedAssistantWorkerMilestone>()
let milestoneListener: AssistantMilestoneListener | null = null

export function setAssistantMilestoneListener(
  listener: AssistantMilestoneListener | null,
): () => void {
  milestoneListener = listener
  return () => {
    if (milestoneListener === listener) milestoneListener = null
  }
}

const MCP_PREFIX_RE = /^(?:mcp__[a-z0-9_-]+__|mcp_[a-z0-9_-]+_)/i
const BROWSER_TOOL_RE = /^(?:oc[_-]?browser|browser(?:_[a-z0-9_]+)?)$/i
const WEB_SEARCH_TOOL_RE = /^(?:WebSearch|WebFetch|search_web|web_search|web_fetch|oc[_-]?web|oc[_-]?lit|oc[_-]?cite)$/i
const READ_SEARCH_TOOL_RE =
  /^(?:Read|read_file|view_file|Grep|Glob|grep_search|find_by_name|oc_grep|oc_glob|project_search|media_search|skill_search|skill_view|skill_list|memory_[a-z0-9_]+)$/i
const WRITE_TOOL_RE =
  /^(?:Write|Edit|NotebookEdit|write_file|edit_file|write_to_file|replace_file_content|multi_replace_file_content)$/i
const SHELL_TOOL_RE = /^(?:Bash|oc_bash|run_command|shell|exec_command)$/i
const PLAN_TOOL_RE = /^(?:plan|update_plan|TodoWrite|update_steps)$/i

const SHELL_BROWSER_CMD_RE = /\boc-browser\b/i
const SHELL_WEB_CMD_RE = /\b(?:oc-web|oc-lit|oc-cite)\b/i
const SHELL_VERIFY_CMD_RE =
  /\b(?:test|vitest|jest|pytest|mocha|build|tsc|typecheck|lint|eslint|biome|check|verify)\b/i

function normalizeToolName(rawName: string): string {
  const trimmed = rawName.trim()
  if (!trimmed) return ''
  return trimmed.replace(MCP_PREFIX_RE, '')
}

function classifyShellMilestone(inputSummary?: string): AssistantWorkerMilestone {
  const summary = typeof inputSummary === 'string' ? inputSummary : ''
  if (SHELL_BROWSER_CMD_RE.test(summary)) {
    return { phase: '页面核验中', liveHint: '正在浏览器中实时操作与核验' }
  }
  if (SHELL_WEB_CMD_RE.test(summary)) {
    return { phase: '检索资料中', liveHint: '正在检索并核对外部资料' }
  }
  if (SHELL_VERIFY_CMD_RE.test(summary)) {
    return { phase: '自检核验中', liveHint: '正在运行测试与自检核验' }
  }
  return { phase: '执行处理中', liveHint: '正在执行后台处理步骤' }
}

export function translateToolEventToMilestone(
  toolName: string,
  inputSummary?: string,
): AssistantWorkerMilestone | null {
  const canonical = normalizeToolName(toolName)
  if (!canonical) return null

  if (BROWSER_TOOL_RE.test(canonical)) {
    return { phase: '页面核验中', liveHint: '正在浏览器中实时操作与核验' }
  }
  if (WEB_SEARCH_TOOL_RE.test(canonical)) {
    return { phase: '检索资料中', liveHint: '正在检索并核对外部资料' }
  }
  if (READ_SEARCH_TOOL_RE.test(canonical)) {
    return { phase: '分析内容中', liveHint: '正在阅读和分析现有资料' }
  }
  if (WRITE_TOOL_RE.test(canonical)) {
    return { phase: '整理产出中', liveHint: '正在撰写并整理产出文件' }
  }
  if (SHELL_TOOL_RE.test(canonical)) {
    return classifyShellMilestone(inputSummary)
  }
  if (PLAN_TOOL_RE.test(canonical)) {
    return { phase: '规划步骤中', liveHint: '正在梳理任务计划与执行步骤' }
  }
  return null
}

export function recordAssistantWorkerMilestone(
  jobId: string | undefined,
  milestone: AssistantWorkerMilestone | null,
  now = Date.now(),
): void {
  const key = jobId?.trim()
  if (!key || !milestone) return
  if (milestones.has(key)) {
    milestones.delete(key)
  } else if (milestones.size >= MAX_TRACKED_MILESTONES) {
    const oldest = milestones.keys().next().value
    if (oldest !== undefined) milestones.delete(oldest)
  }
  const recorded: RecordedAssistantWorkerMilestone = {
    phase: milestone.phase,
    liveHint: milestone.liveHint,
    updatedAt: now,
  }
  milestones.set(key, recorded)
  if (milestoneListener) {
    try {
      milestoneListener(key, recorded)
    } catch {
      // best-effort: the milestone was recorded before notifying the optional listener
    }
  }
}

export function getAssistantWorkerMilestone(
  jobId: string | undefined,
): RecordedAssistantWorkerMilestone | undefined {
  const key = jobId?.trim()
  if (!key) return undefined
  return milestones.get(key)
}

export function clearAssistantWorkerMilestone(jobId: string | undefined): void {
  const key = jobId?.trim()
  if (!key) return
  milestones.delete(key)
}
