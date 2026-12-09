/**
 * Per-connection MCP session state + tool result helpers (OCV5-1153 P1-5b split of memoryServer.ts for the file-size ratchet).
 * Handlers take the per-connection `McpMemorySession`; they never read `process.env`.
 */
import { SkillDraftStore } from '@openclaude/storage'
import { buildMcpSkillStore } from './skillStoreContext.js'
import { createLocalCliSession, type LocalCliSession } from './localCliSession.js'
import { parseDisabledMemoryMcpTools } from './toolDefs.js'
import { createPresentOptionsCallBudget } from './presentOptions.js'
import type { McpSessionContext } from './sessionContext.js'

export type McpCallToolRequest = {
  params: { name: string; arguments?: Record<string, unknown>; _meta?: unknown }
  id?: unknown
}

/** All mutable / identity-bearing state of ONE MCP connection. */
export interface McpMemorySession {
  readonly ctx: McpSessionContext
  readonly skills: ReturnType<typeof buildMcpSkillStore>
  readonly drafts: SkillDraftStore
  readonly disabledTools: ReturnType<typeof parseDisabledMemoryMcpTools>
  readonly consumePresentOptionsCall: () => boolean
  readonly consumePresentTaskApprovalCall: () => boolean
  readonly localCli: LocalCliSession
}

export function createMcpMemorySession(ctx: McpSessionContext): McpMemorySession {
  return {
    ctx,
    skills: buildMcpSkillStore(ctx.env),
    drafts: new SkillDraftStore(),
    disabledTools: parseDisabledMemoryMcpTools(ctx.disabledToolsRaw),
    consumePresentOptionsCall: createPresentOptionsCallBudget(4),
    consumePresentTaskApprovalCall: createPresentOptionsCallBudget(4),
    localCli: createLocalCliSession(ctx.env, ctx.sessionKey || undefined),
  }
}


export function toolOk(msg: string) {
  return { content: [{ type: 'text', text: msg }] }
}
export function toolError(msg: string) {
  return { content: [{ type: 'text', text: `error: ${msg}` }], isError: true }
}
