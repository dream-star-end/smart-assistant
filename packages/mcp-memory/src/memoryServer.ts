/**
 * openclaude-memory MCP server factory + request dispatch (OCV5-1153 / P1-5b).
 * Handlers take the per-connection `McpMemorySession`; they never read `process.env`.
 */
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { isAssistantOrchestratorMcpTool } from '@openclaude/protocol'
import { syncMarketplaceHub } from '@openclaude/storage'
import { resolveDelegateMcpBudgetMs } from './delegateCursorFastPath.js'
import { describeDelegateTransportError, postJsonToGateway, readGatewayToken } from './gatewayClient.js'
import { askUserHttpTimeoutMs, askUserToolPostedFallback, askUserToolResultFromGateway, remainingAskUserWaitMs } from './askUserClient.js'
import { handleProjectSearch, shouldListProjectSearch } from './projectFileSearch.js'
import { handleMediaIndex, handleMediaSearch } from './mediaTools.js'
import { handleOcBash, handleOcGlob, handleOcGrep, isLocalCliToolName } from './localCliTools.js'
import { extractMcpToolCallIdentity } from './toolBrokerClient.js'
import type { McpSessionContext } from './sessionContext.js'
import { filterSkillEvalTools, isSkillEvalBlockedTool } from './skillEvalToolPolicy.js'
import { filterAdvisorReadOnlyMcpTools, isAdvisorReadOnlyMcpTool } from './advisorReadOnlyPolicy.js'
import { handleTaskApprove, handleTaskComment, handleTaskCreate, handleTaskGet, handleTaskList, handleTaskUpdate } from './taskboardMcp.js'
import { ASSISTANT_MCP_TOOLS, SKILL_PROPOSE_TOOL, TASKBOARD_MCP_TOOLS, filterMemoryMcpTools, normalizeAskUserQuestions, REMOTE_SWARM_TOOLS, TOOLS } from './toolDefs.js'
import { handleRemoteSwarmTool, isRemoteSwarmEnabled, isRemoteSwarmToolName } from './remoteSwarmMcp.js'
import { handlePresentOptions } from './presentOptions.js'
import {
  isLocalCliToolEnabled, shouldListAskUser, shouldListPresentOptions, usesCursorQuestionBridge,
} from './toolEnginePolicy.js'
import { handleSystemProposal } from './systemProposal.js'
import { handlePresentTaskApproval, shouldListPresentTaskApproval } from './presentTaskApproval.js'
import { createMcpMemorySession, toolError, toolOk, type McpCallToolRequest, type McpMemorySession } from './memoryServerSession.js'
import { handleSkillDelete, handleSkillLearn, handleSkillList, handleSkillPropose, handleSkillSave, handleSkillSearch, handleSkillView } from './memoryServerSkills.js'
import { canOfferSkillLearn } from './skillWritePolicy.js'
import { handleConsultAdvisor, handleDelegateTask, handleDelegateTasks, handleDelegateWait, handleRequestReview, handleSendToAgent } from './memoryServerDelegate.js'
import { handleCreateReminder, handleDeleteReminder, handleListReminders, handleUpdateReminder } from './memoryServerReminders.js'
import { ASSISTANT_READONLY_MEMORY_TOOLS } from './assistantToolDefs.js'
import {
  createMemoryToolsContext,
  handleArchivalSearch,
  handleCoreSearch,
  handleSessionSearch,
} from './memoryTools.js'
import {
  dispatchAssistantToolCall,
  isAssistantToolName,
} from './memoryServerAssistant.js'

const ASSISTANT_READONLY_MEMORY_TOOL_SET = new Set<string>(
  ASSISTANT_READONLY_MEMORY_TOOLS.map((tool) => tool.name),
)

function parseOptionalBoundedInt(
  raw: unknown,
  field: string,
  min: number,
  max: number,
): { ok: true; value?: number } | { ok: false; error: string } {
  if (raw === undefined) return { ok: true }
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < min || raw > max) {
    return { ok: false, error: `${field} must be an integer between ${min} and ${max}` }
  }
  return { ok: true, value: raw }
}

function toMcpMemoryResult(res: { content: Array<{ type: 'text'; text: string }>; isError?: boolean }) {
  return { content: res.content, ...(res.isError ? { isError: true } : {}) }
}

async function callCoreMemorySearch(
  s: McpMemorySession,
  query: string,
  limit: number | undefined,
  args: Record<string, unknown> | undefined | null,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted()
  const offsetRes = parseOptionalBoundedInt(args?.offset, 'offset', 0, 10_000)
  if (!offsetRes.ok) return toolError(offsetRes.error)
  if (args?.deep !== undefined && typeof args.deep !== 'boolean') return toolError('deep must be a boolean')
  const res = await handleCoreSearch({
    sessionEnv: s.ctx.env,
    agentId: s.ctx.agentId,
    interactive: true,
    signal,
    query,
    deep: args?.deep === true,
    ...(limit !== undefined ? { limit } : {}),
    ...(offsetRes.value !== undefined ? { offset: offsetRes.value } : {}),
  })
  signal?.throwIfAborted()
  return toMcpMemoryResult(res)
}

async function callSessionMemorySearch(
  s: McpMemorySession,
  query: string,
  limit: number | undefined,
  args: Record<string, unknown> | undefined | null,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted()
  if (args?.agentId !== undefined && typeof args.agentId !== 'string') {
    return toolError('agentId must be a string')
  }
  if (args?.summarize !== undefined && typeof args.summarize !== 'boolean') {
    return toolError('summarize must be a boolean')
  }
  const agentId = typeof args?.agentId === 'string' && args.agentId.trim() ? args.agentId.trim() : undefined
  const memoryCtx = await createMemoryToolsContext(s.ctx.agentId, s.ctx.env)
  const res = await handleSessionSearch({ ...memoryCtx, sessionEnv: s.ctx.env, sessionSignal: signal }, {
    query,
    ...(limit !== undefined ? { limit } : {}),
    ...(agentId ? { agentId } : {}),
    ...(args?.summarize === true ? { summarize: true } : {}),
  })
  signal?.throwIfAborted()
  return toMcpMemoryResult(res)
}

async function handleAssistantReadOnlyMemoryTool(
  s: McpMemorySession,
  name: string,
  args: Record<string, unknown> | undefined | null,
  signal?: AbortSignal,
) {
  const query = typeof args?.query === 'string' ? args.query.trim() : ''
  if (!query) return toolError(`${name} requires a non-empty query string`)
  const limitRes = parseOptionalBoundedInt(args?.limit, 'limit', 1, 20)
  if (!limitRes.ok) return toolError(limitRes.error)

  if (name === 'memory_core_search') {
    return callCoreMemorySearch(s, query, limitRes.value, args, signal)
  }
  if (name === 'memory_session_search') {
    return callSessionMemorySearch(s, query, limitRes.value, args, signal)
  }
  signal?.throwIfAborted()
  const memoryCtx = await createMemoryToolsContext(s.ctx.agentId, s.ctx.env)
  memoryCtx.sessionSignal = signal
  return toMcpMemoryResult(
    await handleArchivalSearch(memoryCtx, {
      query,
      ...(limitRes.value !== undefined ? { limit: limitRes.value } : {}),
      signal,
    }),
  )
}

function localCliDeps(s: McpMemorySession, identity: ReturnType<typeof extractMcpToolCallIdentity>) {
  return { ...identity, env: s.ctx.env, cwd: s.ctx.cwd, localSession: s.localCli }
}


export interface McpMemoryServerHandle {
  readonly server: Server
  readonly session: McpMemorySession
  /** Reap this connection's oc_bash process groups. Idempotent. */
  dispose(): void
}

export function createMcpMemoryServer(ctx: McpSessionContext): McpMemoryServerHandle {
  const session = createMcpMemorySession(ctx)
  const server = new Server(
    { name: 'openclaude-memory', version: '0.1.0' },
    { capabilities: { tools: {} } },
  )
  server.setRequestHandler(ListToolsRequestSchema, () => handleListTools(session))
  server.setRequestHandler(CallToolRequestSchema, (req, extra) =>
    handleCallTool(session, req as McpCallToolRequest, extra),
  )
  let disposed = false
  return {
    server,
    session,
    dispose() {
      if (disposed) return
      disposed = true
      session.localCli.shutdown()
    },
  }
}

/**
 * Reconcile installed marketplace skills into the hub layer (v3 only; no-op
 * otherwise). Fire-and-forget + fail-soft so it never delays mcp readiness.
 * Process-global by nature: call once per process (entry / daemon), not per session.
 */
export function startMarketplaceHubSync(): void {
  void syncMarketplaceHub()
}

// NOTE: session_search / archival_* moved to the oc-memory CLI; the Core `memory`
// tool is retired (memdir). This server no longer touches memory state.

async function handleListTools(s: McpMemorySession) {
  // Training session REMOVES authoritative-write tools (only skill_propose drafts).
  let base: Array<{ name: string; description: string; inputSchema: Record<string, unknown> }> = s.ctx.skillTrainRunId
    ? [
        ...TOOLS.filter((t) => t.name !== 'skill_save' && t.name !== 'skill_delete'),
        SKILL_PROPOSE_TOOL,
      ]
    : [...TOOLS]
  if (!canOfferSkillLearn(s)) base = base.filter((tool) => tool.name !== 'skill_learn')
  const assistantOrchestrator = s.ctx.env.OPENCLAUDE_ASSISTANT_ORCHESTRATOR === '1'
  if (assistantOrchestrator || s.ctx.skillTrainRunId) {
    base = base.filter((tool) => tool.name !== 'system_proposal')
  }
  // ask_user 默认不暴露(Cursor 已改走正文 ```options 围栏)。仅当
  // OC_ASK_USER_MCP=1 且本进程是 Cursor 主会话时才恢复暴露。
  // discovery 过滤不是授权边界,CallTool 侧还有短路兜底。
  if (!shouldListAskUser(s.ctx.engineId, s.ctx.delegationDepth, s.ctx.askUserMcpEscape)) {
    base = base.filter((t) => t.name !== 'ask_user')
  }
  // present_options 默认对 Cursor 主会话暴露(不看 OC_ASK_USER_MCP)。
  // 子 agent / 非 Cursor 引擎不列出;CallTool 侧还有短路兜底。
  if (!shouldListPresentOptions(s.ctx.engineId, s.ctx.delegationDepth)) {
    base = base.filter((t) => t.name !== 'present_options')
  }
  if (!shouldListPresentTaskApproval(s.ctx.delegationDepth)) {
    base = base.filter((t) => t.name !== 'present_task_approval')
  }
  // P5a: project_search only when OC_P5_PROJECT_SEARCH + OC_PROJECT_CONTEXT are on.
  if (!shouldListProjectSearch(s.ctx.env)) {
    base = base.filter((t) => t.name !== 'project_search')
  }
  // Only Antigravity gets this MCP shell. Restricted advisor parents also
  // need safe argv-based grep/glob when native execution tools are removed.
  // CallTool repeats the check; oc_bash never passes the read-only allowlist.
  if (!isLocalCliToolEnabled(s.ctx.engineId)) {
    base = base.filter((t) => !isLocalCliToolName(t.name) || (s.ctx.advisorReadOnly && isAdvisorReadOnlyMcpTool(t.name)))
  }
  if (isRemoteSwarmEnabled(s.ctx.env) && !s.ctx.advisorReadOnly && !s.ctx.skillEvalMode && !assistantOrchestrator) {
    base = [...base, ...REMOTE_SWARM_TOOLS]
  }
  const commercialNonOrchestrator =
    !assistantOrchestrator &&
    Boolean(s.ctx.env.OPENCLAUDE_V3_MASTER_BASE_URL?.trim()) &&
    s.ctx.env.OC_SELFHOST_ENGINE_LOCAL_TURNS !== '1'
  if (
    s.ctx.delegationDepth === 0 &&
    !s.ctx.advisorReadOnly &&
    !s.ctx.skillEvalMode &&
    !commercialNonOrchestrator
  ) {
    base = [...base, ...ASSISTANT_MCP_TOOLS]
    if (assistantOrchestrator) {
      base = [...base, ...ASSISTANT_READONLY_MEMORY_TOOLS]
    }
  }
  // delegate_wait was only ever exposed for the retired Cursor MCP engine.
  const listed = base.filter((t) => t.name !== 'delegate_wait')
  const evalFiltered = filterSkillEvalTools(listed, s.ctx.skillEvalMode)
  const advisorReadOnlyAllowed = s.ctx.advisorReadOnly
    ? new Set(filterAdvisorReadOnlyMcpTools(evalFiltered, true).map((tool) => tool.name))
    : undefined
  const policyFiltered = advisorReadOnlyAllowed
    ? evalFiltered.filter((tool) => advisorReadOnlyAllowed.has(tool.name) || tool.name === 'system_proposal')
    : evalFiltered
  const tools = filterMemoryMcpTools(policyFiltered, {
    disabledNames: s.disabledTools,
    delegationDepth: s.ctx.delegationDepth,
    advisorReadOnly: s.ctx.advisorReadOnly,
    skillEvalMode: s.ctx.skillEvalMode,
    taskboardDisabled: s.ctx.env.OC_TASKBOARD_ENABLED === '0',
  })
  const scopedTools = assistantOrchestrator
    ? tools.filter((tool) => isAssistantOrchestratorMcpTool(tool.name))
    : tools
  return {
    tools: s.ctx.advisorReadOnly
      ? scopedTools.map((tool) => ({
          ...tool,
          annotations: {
            ...(tool as { annotations?: Record<string, unknown> }).annotations,
            readOnlyHint: true,
            destructiveHint: false,
          },
        }))
      : scopedTools,
  }
}

function blockedDuringEvaluation(name: string) {
  return isSkillEvalBlockedTool(name) || isRemoteSwarmToolName(name) ||
    isAssistantToolName(name) || ASSISTANT_READONLY_MEMORY_TOOL_SET.has(name)
}

// Tool handlers
async function handleCallTool(
  s: McpMemorySession,
  req: McpCallToolRequest,
  extra?: { readonly requestId?: string | number; readonly signal?: AbortSignal } | null,
) {
  const { name, arguments: args } = req.params
  const toolCallIdentity = extractMcpToolCallIdentity(req.params, extra, s.ctx.env)
  const delegateDeadlineAtMs = Date.now() + resolveDelegateMcpBudgetMs(s.ctx.env)
  try {
    // Reject unknown names as well as known mutators before handler dispatch,
    // gateway admission, billing, or local persistence can occur.
    if (s.ctx.advisorReadOnly && !isAdvisorReadOnlyMcpTool(name) && name !== 'system_proposal') {
      return toolError(`advisor_read_only: tool "${name}" is unavailable this turn`)
    }
    if (s.ctx.env.OPENCLAUDE_ASSISTANT_ORCHESTRATOR === '1' && !isAssistantOrchestratorMcpTool(name)) {
      return toolError(
        `ASSISTANT_ORCHESTRATOR_TOOL_FORBIDDEN: tool "${name}" is unavailable in assistant orchestrator mode`,
      )
    }
    // Discovery filtering is not an authorization boundary: an MCP client can
    // still call a hidden tool by name. Reject before any gateway request,
    // persistent write, or delegation starts.
    if (s.ctx.skillEvalMode && blockedDuringEvaluation(name)) {
      return toolError(`tool "${name}" is disabled in eval sessions`)
    }
    if (ASSISTANT_READONLY_MEMORY_TOOL_SET.has(name)) {
      return await handleAssistantReadOnlyMemoryTool(s, name, args, extra?.signal)
    }
    if (isAssistantToolName(name)) {
      return await dispatchAssistantToolCall(s, name, args)
    }
    if (s.ctx.env.OC_TASKBOARD_ENABLED === '0' && TASKBOARD_MCP_TOOLS.has(name)) {
      return toolError(
        `status=disabled tool=${name}\n任务看板在当前环境已关闭 (OC_TASKBOARD_ENABLED=0)，工具 "${name}" 不可用`,
      )
    }
    if (name === 'delegate_wait') {
      return toolError('status=disabled tool=delegate_wait\ndelegate_wait 已随 Cursor MCP 退役。请用 Bash: oc-memory delegate-wait <jobId>')
    }
    if (isLocalCliToolName(name) && !isLocalCliToolEnabled(s.ctx.engineId) && !(s.ctx.advisorReadOnly && isAdvisorReadOnlyMcpTool(name))) {
      return {
        content: [{ type: 'text', text: `${name} 仅在 Antigravity 引擎可用` }],
        isError: true,
      }
    }
    switch (name) {
      case 'system_proposal':
        return await handleSystemProposal(s, args)
      case 'skill_list':
        return await handleSkillList(s)
      case 'skill_search':
        return await handleSkillSearch(s, args as any)
      case 'skill_view':
        return await handleSkillView(s, args as any)
      case 'skill_save':
        return await handleSkillSave(s, args as any)
      case 'skill_learn':
        return await handleSkillLearn(s, args, extra?.signal)
      case 'skill_delete':
        return await handleSkillDelete(s, args as any)
      case 'skill_propose':
        return await handleSkillPropose(s, args as any)
      case 'create_reminder':
        return await handleCreateReminder(s, args as any)
      case 'list_reminders':
        return await handleListReminders(s)
      case 'update_reminder':
        return await handleUpdateReminder(s, args as any)
      case 'delete_reminder':
        return await handleDeleteReminder(s, args as any)
      case 'send_to_agent':
        return await handleSendToAgent(s, args as any)
      case 'delegate_task':
        return await handleDelegateTask(s, args as any, delegateDeadlineAtMs)
      case 'delegate_tasks':
        return await handleDelegateTasks(s, args as any, delegateDeadlineAtMs)
      case 'delegate_wait':
        return await handleDelegateWait(s, args as any)
      case 'request_review':
        return await handleRequestReview(s, args as any, delegateDeadlineAtMs)
      case 'consult_advisor':
        return await handleConsultAdvisor(s, args as any, req)
      case 'task_create':
        return await handleTaskCreate(args as any, s.ctx.env)
      case 'task_update':
        return await handleTaskUpdate(args as any, s.ctx.env)
      case 'task_comment':
        return await handleTaskComment(args as any, s.ctx.env)
      case 'task_list':
        return await handleTaskList(args as any, s.ctx.env)
      case 'task_get':
        return await handleTaskGet(args as any, s.ctx.env)
      case 'task_approve':
        return await handleTaskApprove(args as any, s.ctx.env)
      case 'project_search':
        return await handleProjectSearch(args as any, s.ctx.env, undefined, extra?.signal)
      case 'media_index':
        return await handleMediaIndex(args, { cwd: s.ctx.cwd, env: s.ctx.env })
      case 'media_search':
        return await handleMediaSearch(args, { env: s.ctx.env })
      case 'oc_bash':
        return await handleOcBash(args, localCliDeps(s, toolCallIdentity))
      case 'oc_grep':
        return await handleOcGrep(args, localCliDeps(s, toolCallIdentity))
      case 'oc_glob':
        return await handleOcGlob(args, localCliDeps(s, toolCallIdentity))
      case 'swarm':
      case 'post_message':
      case 'read_board':
      case 'swarm_wait':
        return await handleRemoteSwarmTool(name, args as Record<string, unknown> | undefined, s.ctx.env)
      case 'ask_user':
        return await handleAskUser(s, args as any)
      case 'present_options': {
        if (!s.consumePresentOptionsCall()) {
          return toolError('present_options 每回合最多调用 4 次')
        }
        const result = handlePresentOptions(args, {
          engineId: s.ctx.engineId,
          delegationDepth: s.ctx.delegationDepth,
        })
        return result.ok ? toolOk(result.message) : toolError(result.message)
      }
      case 'present_task_approval': {
        if (!s.consumePresentTaskApprovalCall()) {
          return toolError('present_task_approval 每回合最多调用 4 次')
        }
        return await handlePresentTaskApproval(
          args,
          { delegationDepth: s.ctx.delegationDepth },
          s.ctx.env,
        )
      }
      default:
        return { content: [{ type: 'text', text: `unknown tool: ${name}` }], isError: true }
    }
  } catch (err: unknown) {
    return toolCallFailure(name, err, extra?.signal)
  }
}

function toolCallFailure(name: string, err: unknown, signal?: AbortSignal) {
  if (
    name === 'memory_core_search' ||
    name === 'memory_session_search' ||
    name === 'memory_archival_search' ||
    name === 'project_search'
  ) signal?.throwIfAborted()
  const message = err && typeof err === 'object' && 'message' in err ? err.message ?? String(err) : String(err)
  return { content: [{ type: 'text', text: `error: ${message}` }], isError: true }
}


async function handleAskUser(s: McpMemorySession, args: { questions?: unknown } | undefined | null) {
  if (!s.ctx.askUserMcpEscape) {
    return toolOk(
      'Cursor 引擎已改为在正文输出 ```options 围栏选项卡提问，请改用该方式并立刻结束本回合',
    )
  }
  const questions = normalizeAskUserQuestions(args?.questions)
  if (!questions) {
    return toolError(
      'ask_user 参数无效:questions 必须是 1-4 个 {question, options:[{label,(description)}], (header),(multiSelect)}',
    )
  }
  if (s.ctx.delegationDepth > 0) {
    return toolOk(
      JSON.stringify({
        status: 'skipped',
        reason:
          'subagent has no interactive user — decide yourself, or list numbered options in your final report',
      }),
    )
  }
  if (!usesCursorQuestionBridge(s.ctx.engineId)) {
    return toolError(
      'ask_user is only available on the Cursor engine; use the engine-native question tool',
    )
  }
  const sessionKey = s.ctx.sessionKey
  if (!sessionKey) return toolError('ask_user unavailable: no session key in environment')
  const startedAt = Date.now()
  const waitMs = remainingAskUserWaitMs(startedAt)
  const gatewayPort = s.ctx.gatewayPort
  const gatewayToken = readGatewayToken(s.ctx.env)
  try {
    const res = await postJsonToGateway(
      `http://127.0.0.1:${gatewayPort}/api/agents/${encodeURIComponent(s.ctx.agentId)}/ask-user`,
      {
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${gatewayToken}`,
          'x-delegation-depth': String(s.ctx.delegationDepth),
        },
        body: JSON.stringify({ sessionKey, questions, waitMs }),
        timeoutMs: askUserHttpTimeoutMs(waitMs),
      },
    )
    return askUserToolResultFromGateway(res)
  } catch (err: any) {
    process.stderr.write(
      `[mcp-memory] ask_user gateway call failed: ${describeDelegateTransportError(err)}\n`,
    )
    return askUserToolPostedFallback()
  }
}

