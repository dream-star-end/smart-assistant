/**
 * Delegation / send_to_agent / consult_advisor / request_review handlers (OCV5-1153 P1-5b split of memoryServer.ts for the file-size ratchet).
 * Handlers take the per-connection `McpMemorySession`; they never read `process.env`.
 */
import { type FanoutTask, aggregateDelegateFanoutResults, normalizeFanoutTasks } from './delegateFanout.js'
import {
  type DelegateWorkspaceMode,
  normalizeDelegateAgentId,
  normalizeDelegateGoal,
  normalizeDelegateMemberName,
  normalizeDelegateModel,
  normalizeDelegateWorkspace,
  parseDelegateAllowSelf,
  rewriteSelfDelegateErrorForMcp,
} from './delegateArgs.js'
import { delegateResumeIdempotencyKey } from './delegateStartCli.js'
import {
  delegateLeaderResultBudget,
  formatDelegateFanoutRunning,
  resolveCursorFastWaitMs,
  runCursorDelegateFastPath,
  type FanoutCursorItem,
  type FormattedDelegateResult,
} from './delegateCursorFastPath.js'
import { formatSendToAgentStart } from './sendToAgent.js'
import { CONSULT_INVOCATION_HEADER, describeDelegateTransportError, gatewayDelegateHeaders, gatewayBaseUrl, postJsonToGateway } from './gatewayClient.js'
import { resolveConsultInvocationId } from './consultInvocation.js'
import { consultAdvisorUntilAdvice, formatConsultAdvisorToolPayload } from './consultAdvisorClient.js'
import { mcpDelegateWaitHttpTimeoutMs, runMcpDelegateWait } from './delegateWaitMcp.js'
import type { McpMemorySession } from './memoryServerSession.js'
import { toolError, toolOk } from './memoryServerSession.js'

// ─────────────────────────────────────────────────────────────
export async function handleSendToAgent(s: McpMemorySession, args: { agentId: string; message: string; model?: string }) {
  const agentNorm = normalizeDelegateAgentId(args.agentId)
  if (!agentNorm.ok) return toolError(agentNorm.error)
  const agentId = agentNorm.agentId
  if (!agentId) return toolError('agentId 必填')
  const modelNorm = normalizeDelegateModel(args.model)
  if (!modelNorm.ok) return toolError(modelNorm.error)
  const sourceAgent = s.ctx.env.OPENCLAUDE_AGENT_ID || 'unknown'
  const parentSessionKey = s.ctx.sessionKey
  const currentDepth = s.ctx.delegationDepth
  try {
    const res = await postJsonToGateway(
      `${gatewayBaseUrl(s.ctx.env)}/api/agents/${encodeURIComponent(agentId)}/delegate`,
      {
        headers: {
          ...gatewayDelegateHeaders(s.ctx.env),
          'x-delegation-depth': String(currentDepth),
        },
        body: JSON.stringify({
          goal: args.message,
          sourceAgent,
          async: true,
          callbackOnComplete: 'origin-inject',
          ...(modelNorm.model ? { model: modelNorm.model } : {}),
          ...(parentSessionKey ? { streamProgress: true, parentSessionKey } : {}),
        }),
        timeoutMs: 15_000,
      },
    )
    const started = formatSendToAgentStart(res.statusCode, res.body, agentId, {
      parentSessionKey: parentSessionKey || undefined,
    })
    if (typeof started !== 'string') return toolError(started.error)
    return toolOk(started)
  } catch (err: any) {
    return toolError(`发送失败: ${describeDelegateTransportError(err)}`)
  }
}

export async function handleDelegateTask(s: McpMemorySession, args: {
  agentId?: string
  model?: string
  goal: string
  context?: string
  effort?: string
  toolsets?: string[]
  resumeSessionKey?: string
  allowSelf?: unknown
  memberName?: unknown
  workspace?: unknown
}, deadlineAtMs?: number) {
  const goalNorm = normalizeDelegateGoal(args?.goal, args as Record<string, unknown>)
  if (!goalNorm.ok) return toolError(goalNorm.error)
  const agentNorm = normalizeDelegateAgentId(args.agentId)
  if (!agentNorm.ok) return toolError(agentNorm.error)
  const modelNorm = normalizeDelegateModel(args.model)
  if (!modelNorm.ok) return toolError(modelNorm.error)
  const memberNorm = normalizeDelegateMemberName(args.memberName)
  if (!memberNorm.ok) return toolError(memberNorm.error)
  const workspaceNorm = normalizeDelegateWorkspace(args.workspace)
  if (!workspaceNorm.ok) return toolError(workspaceNorm.error)
  const agentId = agentNorm.agentId || 'main'
  return handleDelegateTaskToAgent(s, agentId, {
    goal: goalNorm.goal,
    deadlineAtMs,
    context: args.context,
    effort: args.effort,
    toolsets: args.toolsets,
    resumeSessionKey: args.resumeSessionKey,
    model: modelNorm.model,
    label: memberNorm.memberName || agentNorm.agentId || 'main',
    allowSelf: parseDelegateAllowSelf(args.allowSelf),
    memberName: memberNorm.memberName,
    workspace: workspaceNorm.workspace,
  })
}

/**
 * fan-out 并行委派:一次派发多个**互相独立**的子任务,Promise.all 并发走既有
 * /delegate 端点(gateway 端零改动 —— per-parent 分桶 3 + 全局闸 5 + 有界排队本就
 * 为并发设计,超出的会排队而非硬拒)。单项失败经 handleDelegateTaskToAgent 的
 * try/catch 收敛成 toolError(从不 throw),故 Promise.all 不会因单项拒绝而整体失败,
 * 结果按输入顺序聚合、每项独立标注 ✅/❌。校验/聚合逻辑抽到纯函数 delegateFanout.ts
 * (可单测),本处只负责调用编排。
 */
export async function handleDelegateTasks(s: McpMemorySession, args: { tasks?: unknown }, deadlineAtMs?: number) {
  const normalized = normalizeFanoutTasks(args?.tasks)
  if (!normalized.ok) return toolError(normalized.error)
  return handleAsyncDelegateTasks(s, normalized.tasks, deadlineAtMs)
}

// (v5 ccb-only:handleAskGpt55Codex 已移除 —— 无 codex agent。)

/**
 * Delegate tools no longer use one long HTTP request: every engine starts an
 * async job and waits for terminal inside one tools/call, or hands callback
 * ownership to the gateway before its deadline. send_to_agent returns immediately and
 * lets the gateway inject the origin session when the child finishes.
 */

/**
 * 引擎交互提问桥(仅 Cursor,且仅 OC_ASK_USER_MCP=1 逃生开关):把选择题 POST
 * 给网关,在 55s 窗口内阻塞等回答。默认关闭 —— Cursor 已改走正文 ```options
 * 围栏,避免老提示词模型卡在 MCP 60s 硬超时上。开关打开时保持原行为。
 */
export async function handleConsultAdvisor(
  s: McpMemorySession,
  args: { question?: string; concern?: string },
  req: { params?: { _meta?: unknown }; id?: unknown },
) {
  const question = typeof args?.question === 'string' ? args.question.trim() : ''
  if (!question) return toolError('question 必填')
  const concern = typeof args?.concern === 'string' ? args.concern.trim() : ''
  const invocation = resolveConsultInvocationId({
    mcpMeta: req?.params?._meta,
    jsonRpcId: req?.id,
  })
  const headers = {
    ...gatewayDelegateHeaders(s.ctx.env),
  }
  if (invocation.ok) headers[CONSULT_INVOCATION_HEADER] = invocation.invocationId
  try {
    const result = await consultAdvisorUntilAdvice({
      post: () =>
        postJsonToGateway(`${gatewayBaseUrl(s.ctx.env)}/api/agents/advisor/consult`, {
          headers,
          body: JSON.stringify({ question, ...(concern ? { concern } : {}) }),
          timeoutMs: 10 * 60_000,
        }),
    })
    const payload = formatConsultAdvisorToolPayload({
      ok: result.ok,
      text: result.text,
      parsed: result.parsed,
    })
    return result.ok ? toolOk(payload) : toolError(payload)
  } catch (err: unknown) {
    return toolError(`consult_advisor transport: ${describeDelegateTransportError(err)}`)
  }
}

/**
 * 团队质量审查(队长自主送审):草稿经 gateway 委派给隐藏审查员 hidden-reviewer。
 * gateway 侧按目标身份派生审查语义(资源闸保留槽/回传不封顶/结构化 verdict),并做
 * 团队门(非团队 turn 409 拒绝)与审查任务书包装(用户原始需求取服务端权威快照)。
 * 熔断:hidden guard ≤3 次/turn,超限 429 —— 直接把结构化错误回给队长收敛。
 */
export async function handleRequestReview(s: McpMemorySession, args: {
  draft?: string
  revisionNote?: string
  resumeSessionKey?: string
  mode?: string
}, deadlineAtMs?: number) {
  const draft = typeof args?.draft === 'string' ? args.draft.trim() : ''
  if (!draft) {
    return toolError('draft 必填:请把准备提交给用户的完整答复草稿放进 draft 参数')
  }
  const note =
    typeof args?.revisionNote === 'string' && args.revisionNote.trim()
      ? `\n\n【队长修订说明】\n${args.revisionNote.trim().slice(0, 4000)}`
      : ''
  // 2026-09-04 团队模式两策略:mode 只选审查任务书模板(gateway 侧 teamMode.ts),
  // 非法值 gateway 回落 execution。草稿截断由 gateway 显式标注,这里不再静默 slice。
  const reviewMode = args?.mode === 'deliberation' ? 'deliberation' : 'execution'
  return handleDelegateTaskToAgent(s, 'hidden-reviewer', {
    goal:
      reviewMode === 'deliberation'
        ? '作为 analyst 对比 panel 各成员回答(共识/矛盾/部分覆盖/独有洞见/盲点),并核对队长草稿,给出结构化裁决。'
        : '对队长准备提交给用户的最终答复草稿做独立质量验收(对照成员证据),给出结构化裁决。',
    context: draft + note,
    label: '质量审查',
    deadlineAtMs,
    reviewMode,
    resumeSessionKey:
      typeof args.resumeSessionKey === 'string' ? args.resumeSessionKey : undefined,
  })
}

async function handleAsyncDelegateTasks(s: McpMemorySession, tasks: FanoutTask[], deadlineAtMs?: number) {
  const resultMaxChars = delegateLeaderResultBudget(tasks.length)
  const items = await Promise.all(
    tasks.map(async (t): Promise<FanoutCursorItem> => {
      const targetAgent = t.agentId || 'main'
      const label = t.memberName || t.agentId || 'main'
      try {
        const r = await runAsyncDelegateToAgent(s, targetAgent, {
          goal: t.goal,
          resultMaxChars,
          deadlineAtMs,
          context: t.context,
          effort: t.effort,
          toolsets: t.toolsets,
          resumeSessionKey: t.resumeSessionKey,
          model: t.model,
          label,
          allowSelf: t.allowSelf,
          memberName: t.memberName,
          workspace: t.workspace,
        })
        if (r.kind === 'running' || r.kind === 'deferred') {
          return {
            label,
            goal: t.goal,
            isError: false,
            text: r.text,
            running: true,
            deferred: r.kind === 'deferred',
            jobId: r.jobId,
          }
        }
        return {
          label,
          goal: t.goal,
          isError: r.kind === 'error',
          text: r.kind === 'error' ? `error: ${rewriteSelfDelegateErrorForMcp(r.text)}` : r.text,
        }
      } catch (err: any) {
        return {
          label,
          goal: t.goal,
          isError: true,
          text: `委派失败: ${describeDelegateTransportError(err)}`,
        }
      }
    }),
  )
  if (items.some((it) => it.running)) return toolOk(formatDelegateFanoutRunning(items))
  return toolOk(
    aggregateDelegateFanoutResults(
      items.map((it) => ({
        label: it.label,
        goal: it.goal,
        isError: it.isError,
        text: it.text,
      })),
    ),
  )
}

async function runAsyncDelegateToAgent(
  s: McpMemorySession,
  targetAgent: string,
  args: {
    goal: string
    resultMaxChars?: number
    deadlineAtMs?: number
    context?: string
    effort?: string
    toolsets?: string[]
    resumeSessionKey?: string
    model?: string
    reviewMode?: string
    label: string
    allowSelf?: boolean
    memberName?: string
    workspace?: DelegateWorkspaceMode
  },
): Promise<FormattedDelegateResult> {
  const sourceAgent = s.ctx.env.OPENCLAUDE_AGENT_ID || 'unknown'
  const parentSessionKey = s.ctx.sessionKey
  const currentDepth = s.ctx.delegationDepth
  const headers = {
    ...gatewayDelegateHeaders(s.ctx.env),
    'x-delegation-depth': String(currentDepth),
  }
  const base = gatewayBaseUrl(s.ctx.env)
  const body = JSON.stringify({
    goal: args.goal,
    context: args.context,
    ...(args.effort ? { effort: args.effort } : {}),
    ...(args.model ? { model: args.model } : {}),
    ...(args.reviewMode ? { reviewMode: args.reviewMode } : {}),
    sourceAgent,
    toolsets: args.toolsets,
    async: true,
    ...(args.allowSelf ? { allowSelf: true } : {}),
    ...(args.memberName ? { memberName: args.memberName } : {}),
    ...(args.workspace ? { workspace: args.workspace } : {}),
    ...(args.resumeSessionKey ? { resumeSessionKey: args.resumeSessionKey } : {}),
    ...(args.resumeSessionKey
      ? {
          idempotencyKey: delegateResumeIdempotencyKey({
            resumeSessionKey: args.resumeSessionKey,
          }),
        }
      : {}),
    ...(parentSessionKey ? { streamProgress: true, parentSessionKey } : {}),
  })
  const fastWaitMs = resolveCursorFastWaitMs(s.ctx.env)
  return runCursorDelegateFastPath({
    fastWaitMs,
    resultMaxChars: args.resultMaxChars,
    deadlineAtMs: args.deadlineAtMs,
    label: args.label,
    goal: args.goal,
    transport: {
      start: () =>
        postJsonToGateway(`${base}/api/agents/${encodeURIComponent(targetAgent)}/delegate`, {
          headers,
          body,
          timeoutMs: 15_000,
        }),
      wait: (jobId, waitMs) =>
        postJsonToGateway(`${base}/api/delegate/wait`, {
          headers,
          body: JSON.stringify({ jobId, waitMs }),
          timeoutMs: waitMs + 3_000,
        }),
    },
  })
}

export async function handleDelegateWait(s: McpMemorySession, args: { jobId?: unknown; waitMs?: unknown }) {
  const jobId = typeof args?.jobId === 'string' ? args.jobId : ''
  try {
    const r = await runMcpDelegateWait({
      jobId,
      waitMs: args?.waitMs,
      waitOnce: (id, waitMs) =>
        postJsonToGateway(`${gatewayBaseUrl(s.ctx.env)}/api/delegate/wait`, {
          headers: gatewayDelegateHeaders(s.ctx.env),
          body: JSON.stringify({ jobId: id, waitMs }),
          timeoutMs: mcpDelegateWaitHttpTimeoutMs(waitMs),
        }),
    })
    return r.isError ? toolError(r.text) : toolOk(r.text)
  } catch (err: any) {
    return toolError(`等待委派结果失败: ${describeDelegateTransportError(err)}`)
  }
}

async function handleDelegateTaskToAgent(
  s: McpMemorySession,
  targetAgent: string,
  args: {
    goal: string
    deadlineAtMs?: number
    context?: string
    effort?: string
    toolsets?: string[]
    resumeSessionKey?: string
    model?: string
    reviewMode?: string
    label: string
    allowSelf?: boolean
    memberName?: string
    workspace?: DelegateWorkspaceMode
  },
) {
  try {
    const r = await runAsyncDelegateToAgent(s, targetAgent, args)
    // 网关的自委派拒绝文案指向 CLI 旗标 --allow-self;MCP 调用方要的是 allowSelf 参数。
    if (r.kind === 'error') return toolError(rewriteSelfDelegateErrorForMcp(r.text))
    return toolOk(r.text)
  } catch (err: any) {
    return toolError(`委派失败: ${describeDelegateTransportError(err)}`)
  }
}

