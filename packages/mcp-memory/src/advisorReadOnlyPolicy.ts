/** Gateway advertisements and MCP authorization consume the same safe tool list,
 * plus read-only `media_search` (never `media_index`). */
import {
  ADVISOR_READ_ONLY_MCP_TOOLS as PROTOCOL_ADVISOR_READ_ONLY_MCP_TOOLS,
  isAdvisorReadOnlyMcpTool as isProtocolAdvisorReadOnlyMcpTool,
} from '@openclaude/protocol'

export const ADVISOR_READ_ONLY_MCP_TOOLS = [
  ...PROTOCOL_ADVISOR_READ_ONLY_MCP_TOOLS,
  'media_search',
] as const

export function isAdvisorReadOnlyMcpTool(name: string): boolean {
  return name === 'media_search' || isProtocolAdvisorReadOnlyMcpTool(name)
}

export function filterAdvisorReadOnlyMcpTools<T extends { name: string }>(
  tools: readonly T[],
  readOnly: boolean,
): T[] {
  return tools.filter((tool) => !readOnly || isAdvisorReadOnlyMcpTool(tool.name))
}
