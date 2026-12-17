/**
 * openclaude-memory 的 taskboard MCP 工具实现。
 *
 * 与 reminder 一样回环打本容器 gateway(`/api/board`),token 走 MCP 注入的
 * `OPENCLAUDE_GATEWAY_TOKEN` / `*_FILE`。
 *
 * 比 create_reminder 多做的一步:从 `OPENCLAUDE_SESSION_KEY` 写入
 * ticket.originSessionKey,让「对话里一句话建单」能点回原对话。
 * 不在 tool args 里收 userId / originSessionKey / identifier。
 */
import { readFileSync } from 'node:fs'
import {
  TASKBOARD_TICKET_PRIORITIES,
  TASKBOARD_TICKET_SEVERITIES,
  TASKBOARD_TICKET_STATUSES,
  TASKBOARD_TICKET_TYPES,
  type TaskboardTicketPriority,
  type TaskboardTicketSeverity,
  type TaskboardTicketType,
  normalizeTaskboardPriority,
  normalizeTaskboardSeverity,
  normalizeTaskboardStatusCsv,
  normalizeTaskboardType,
  normalizeTaskboardTypeCsv,
} from './taskboardEnums.js'
import {
  type BuildMcpToolErrorInput,
  classifyHttpStatusForTaskboard,
  formatMcpToolErrorResult,
} from './toolErrorFormat.js'

export type TaskToolResult = {
  content: Array<{ type: 'text'; text: string }>
  isError?: boolean
}

function toolOk(msg: string): TaskToolResult {
  return { content: [{ type: 'text', text: msg }] }
}
function toolStructuredError(input: BuildMcpToolErrorInput): TaskToolResult {
  return formatMcpToolErrorResult(input)
}

function readGatewayToken(env: NodeJS.ProcessEnv = process.env): string {
  const file = env.OPENCLAUDE_GATEWAY_TOKEN_FILE
  if (file) {
    try {
      return readFileSync(file, 'utf8').trim()
    } catch {
      // 与 index.ts readGatewayToken 一致:文件读失败回落 env,不崩。
    }
  }
  return env.OPENCLAUDE_GATEWAY_TOKEN || ''
}

export function gatewayBoardBase(env: NodeJS.ProcessEnv = process.env): {
  base: string
  headers: Record<string, string>
} {
  const gatewayPort = env.OPENCLAUDE_GATEWAY_PORT || '18789'
  return {
    base: `http://127.0.0.1:${gatewayPort}/api/board`,
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${readGatewayToken(env)}`,
    },
  }
}

export function currentSessionKey(env: NodeJS.ProcessEnv = process.env): string {
  return (env.OPENCLAUDE_SESSION_KEY ?? '').trim()
}

export function currentAgentRef(env: NodeJS.ProcessEnv = process.env): string {
  const id = (env.OPENCLAUDE_AGENT_ID ?? env.OC_AGENT_ID ?? '').trim()
  if (id) return id.startsWith('agent:') ? id : `agent:${id}`
  return 'agent:unidentified'
}

export interface TaskCreateArgs {
  projectId: string
  type: TaskboardTicketType | (string & {})
  title: string
  body?: string
  priority?: TaskboardTicketPriority | (string & {})
  severity?: TaskboardTicketSeverity | (string & {})
  labels?: string[]
  assignee?: string
}

const CLIENT_FORBIDDEN_CREATE_KEYS = ['identifier', 'id', 'userId', 'version'] as const

function rejectClientAssignedTicketIds(args: object): TaskToolResult | null {
  const raw = args as Record<string, unknown>
  const hit = CLIENT_FORBIDDEN_CREATE_KEYS.filter((key) => key in raw)
  if (hit.length === 0) return null
  return toolStructuredError({
    code: 'taskboard_create_validation_400',
    message: `编号由服务端生成,不接受客户端指定 identifier / id / userId / version(本次含: ${hit.join(', ')})`,
    errorClass: 'validation_error',
    invalid_fields: [...hit],
    hint: `Remove [${hit.join(', ')}] from task_create arguments; the server assigns identifier, id, userId, and version automatically.`,
  })
}

/**
 * 建单 body。identifier / version / id / userId / originSessionKey 都不从 args 收:
 * identifier 服务端生成;originSessionKey 从 MCP 进程 env 注入。
 */
export function buildCreateTicketBody(
  args: TaskCreateArgs,
  env: NodeJS.ProcessEnv = process.env,
): Record<string, unknown> {
  const originSessionKey = currentSessionKey(env) || null
  return {
    projectId: args.projectId,
    type: args.type,
    title: args.title,
    body: args.body ?? '',
    priority: args.priority,
    severity: args.severity ?? null,
    labels: args.labels ?? [],
    assignee: args.assignee ?? null,
    reporter: currentAgentRef(env),
    source: 'chat',
    originSessionKey,
  }
}

async function readJson(res: Response): Promise<any> {
  const text = await res.text()
  try {
    return text ? JSON.parse(text) : {}
  } catch {
    return { raw: text }
  }
}

function formatApiError(res: Response, data: any): string {
  const err = data?.error
  const code = data?.code ?? (typeof err === 'object' ? err?.code : undefined) ?? data?.errorEnvelope?.code
  const msg =
    typeof err === 'string'
      ? err
      : (err?.message ?? data?.message ?? data?.raw ?? res.statusText)
  return `${res.status}${code ? ` ${code}` : ''} ${msg}`
}

function normalizeTaskCreateArgs(args: TaskCreateArgs):
  | { readonly ok: true; readonly args: TaskCreateArgs; readonly type: TaskboardTicketType; readonly normalizedFrom?: string }
  | { readonly ok: false; readonly error: TaskToolResult } {
  const safeArgs = (args ?? {}) as Partial<TaskCreateArgs>
  const forbidden = rejectClientAssignedTicketIds(safeArgs as object)
  if (forbidden) return { ok: false, error: forbidden }

  const missing: string[] = []
  if (typeof safeArgs.projectId !== 'string' || !safeArgs.projectId.trim()) missing.push('projectId')
  if (typeof safeArgs.type !== 'string' || !safeArgs.type.trim()) missing.push('type')
  if (typeof safeArgs.title !== 'string' || !safeArgs.title.trim()) missing.push('title')
  if (missing.length > 0) {
    return {
      ok: false,
      error: toolStructuredError({
        code: 'taskboard_create_validation_400',
        message: `projectId、type、title 必填 (缺少: ${missing.join(', ')})`,
        errorClass: 'validation_error',
        missing_fields: missing,
        ...(missing.includes('type')
          ? { allowed_values: { type: TASKBOARD_TICKET_TYPES } }
          : {}),
        hint: `Retry task_create with { projectId: "<project-key-or-id>", type: "bug" | "feature" | "spike" | "chore", title: "<ticket title>" } (alias "task" auto-normalizes to "chore").`,
      }),
    }
  }

  const typeNorm = normalizeTaskboardType(safeArgs.type!)
  if (!typeNorm.ok) {
    return {
      ok: false,
      error: toolStructuredError({
        code: 'taskboard_create_validation_400',
        message: typeNorm.message,
        errorClass: 'validation_error',
        invalid_fields: ['type'],
        allowed_values: { type: TASKBOARD_TICKET_TYPES },
        hint: 'Set type to one of "bug" | "feature" | "spike" | "chore" (note: "task" is accepted as an alias for "chore").',
      }),
    }
  }
  const priorityNorm = safeArgs.priority ? normalizeTaskboardPriority(safeArgs.priority) : null
  if (priorityNorm && !priorityNorm.ok) {
    return {
      ok: false,
      error: toolStructuredError({
        code: 'taskboard_create_validation_400',
        message: priorityNorm.message,
        errorClass: 'validation_error',
        invalid_fields: ['priority'],
        allowed_values: { priority: TASKBOARD_TICKET_PRIORITIES },
        hint: 'Set priority to one of "P0" | "P1" | "P2" | "P3", or omit priority to use default "P2".',
      }),
    }
  }
  const severityNorm = safeArgs.severity ? normalizeTaskboardSeverity(safeArgs.severity) : null
  if (severityNorm && !severityNorm.ok) {
    return {
      ok: false,
      error: toolStructuredError({
        code: 'taskboard_create_validation_400',
        message: severityNorm.message,
        errorClass: 'validation_error',
        invalid_fields: ['severity'],
        allowed_values: { severity: TASKBOARD_TICKET_SEVERITIES },
        hint: 'Set severity to one of "critical" | "major" | "minor" | "trivial", or omit severity.',
      }),
    }
  }
  return {
    ok: true,
    type: typeNorm.value,
    normalizedFrom: typeNorm.normalizedFrom,
    args: {
      ...(safeArgs as TaskCreateArgs),
      type: typeNorm.value,
      ...(priorityNorm ? { priority: priorityNorm.value } : {}),
      ...(severityNorm ? { severity: severityNorm.value } : {}),
    },
  }
}

export async function handleTaskCreate(
  args: TaskCreateArgs,
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch,
): Promise<TaskToolResult> {
  const validated = normalizeTaskCreateArgs(args)
  if (!validated.ok) return validated.error
  const { base, headers } = gatewayBoardBase(env)
  try {
    const res = await fetchImpl(`${base}/tickets`, {
      method: 'POST',
      headers,
      body: JSON.stringify(buildCreateTicketBody(validated.args, env)),
    })
    const data = await readJson(res)
    if (!res.ok) {
      const classified = classifyHttpStatusForTaskboard('create', res.status)
      return toolStructuredError({
        ...classified,
        message: `创建任务单失败: ${formatApiError(res, data)}`,
        hint:
          res.status === 404
            ? 'Verify projectId exists via task_list or check the board project key.'
            : undefined,
      })
    }
    const ticket = data.ticket ?? data
    const ident = ticket?.identifier ?? '?'
    const version = ticket?.version ?? '?'
    const lines = [
      `✅ 已建单 \`${ident}\` v${version}: "${args.title}"`,
      `status=\`${ticket?.status ?? 'backlog'}\` type=\`${validated.type}\``,
    ]
    if (validated.normalizedFrom) {
      lines.push(`提示: type 别名 "${validated.normalizedFrom}" 已自动归一为 "${validated.type}"。`)
    }
    if (ticket?.originSessionKey) lines.push(`会话: \`${ticket.originSessionKey}\``)
    lines.push('identifier 只用返回值,不要自己拼前缀。未批准(backlog)不许认领。')
    return toolOk(lines.join('\n'))
  } catch (err: any) {
    return toolStructuredError({
      code: 'network_error',
      errorClass: 'network_error',
      message: `创建任务单失败: ${err?.message ?? String(err)}`,
    })
  }
}

export interface TaskUpdateArgs {
  id: string
  expectedVersion: number
  title?: string
  body?: string
  priority?: TaskboardTicketPriority | (string & {})
  severity?: TaskboardTicketSeverity | (string & {}) | null
  labels?: string[]
  assignee?: string | null
  blockedReason?: string | null
}

function buildTaskUpdatePatch(args: TaskUpdateArgs):
  | { readonly ok: true; readonly patch: Record<string, unknown> }
  | { readonly ok: false; readonly error: TaskToolResult } {
  const safeArgs = (args ?? {}) as Partial<TaskUpdateArgs>
  if (typeof safeArgs.id !== 'string' || !safeArgs.id.trim()) {
    return {
      ok: false,
      error: toolStructuredError({
        code: 'taskboard_missing_id',
        message: 'id 必填(用面板返回的 identifier 或 uuid)',
        errorClass: 'validation_error',
        missing_fields: ['id'],
        hint: 'Pass id as the ticket identifier (e.g. "OCV5-42") or UUID returned by task_create / task_list.',
      }),
    }
  }
  if (!Number.isInteger(safeArgs.expectedVersion)) {
    const isMissing = safeArgs.expectedVersion === undefined || safeArgs.expectedVersion === null
    return {
      ok: false,
      error: toolStructuredError({
        code: 'taskboard_missing_expected_version',
        message: 'expectedVersion 必填(整数)',
        errorClass: 'validation_error',
        ...(isMissing
          ? { missing_fields: ['expectedVersion'] }
          : { invalid_fields: ['expectedVersion'] }),
        hint: `Call task_get({ id: "${safeArgs.id.trim()}" }) first to read the current integer version, then pass expectedVersion.`,
      }),
    }
  }
  const patch: Record<string, unknown> = { expectedVersion: safeArgs.expectedVersion }
  if (safeArgs.title !== undefined) patch.title = safeArgs.title
  if (safeArgs.body !== undefined) patch.body = safeArgs.body
  if (safeArgs.priority !== undefined) {
    const priorityNorm = normalizeTaskboardPriority(String(safeArgs.priority))
    if (!priorityNorm.ok) {
      return {
        ok: false,
        error: toolStructuredError({
          code: 'taskboard_update_validation_400',
          message: priorityNorm.message,
          errorClass: 'validation_error',
          invalid_fields: ['priority'],
          allowed_values: { priority: TASKBOARD_TICKET_PRIORITIES },
          hint: 'Set priority to one of "P0" | "P1" | "P2" | "P3".',
        }),
      }
    }
    patch.priority = priorityNorm.value
  }
  if (safeArgs.severity !== undefined) {
    if (safeArgs.severity === null) {
      patch.severity = null
    } else {
      const severityNorm = normalizeTaskboardSeverity(String(safeArgs.severity))
      if (!severityNorm.ok) {
        return {
          ok: false,
          error: toolStructuredError({
            code: 'taskboard_update_validation_400',
            message: severityNorm.message,
            errorClass: 'validation_error',
            invalid_fields: ['severity'],
            allowed_values: { severity: TASKBOARD_TICKET_SEVERITIES },
            hint: 'Set severity to one of "critical" | "major" | "minor" | "trivial", or null to clear.',
          }),
        }
      }
      patch.severity = severityNorm.value
    }
  }
  if (safeArgs.labels !== undefined) patch.labels = safeArgs.labels
  if (safeArgs.assignee !== undefined) patch.assignee = safeArgs.assignee
  if (safeArgs.blockedReason !== undefined) patch.blockedReason = safeArgs.blockedReason
  if (Object.keys(patch).length <= 1) {
    return {
      ok: false,
      error: toolStructuredError({
        code: 'taskboard_update_validation_400',
        message: '没有要修改的字段',
        errorClass: 'validation_error',
        hint: 'Provide at least one mutable field: title, body, priority, severity, labels, assignee, or blockedReason (status cannot be changed via task_update).',
      }),
    }
  }
  return { ok: true, patch }
}

export async function handleTaskUpdate(
  args: TaskUpdateArgs,
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch,
): Promise<TaskToolResult> {
  const built = buildTaskUpdatePatch(args)
  if (!built.ok) return built.error
  const patch = built.patch
  const { base, headers } = gatewayBoardBase(env)
  try {
    const res = await fetchImpl(`${base}/tickets/${encodeURIComponent(args.id)}`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify(patch),
    })
    const data = await readJson(res)
    if (res.status === 409) {
      return toolStructuredError({
        code: 'taskboard_version_conflict_409',
        errorClass: 'edit_conflict',
        message: `版本冲突(409): ${formatApiError(res, data)}。请 task_get 重读后只重试一次,不要抢 lease。`,
        hint: `Call task_get({ id: "${args.id}" }) to read the latest version and retry task_update once.`,
      })
    }
    if (!res.ok) {
      const classified = classifyHttpStatusForTaskboard('update', res.status)
      return toolStructuredError({
        ...classified,
        message: `更新任务单失败: ${formatApiError(res, data)}`,
      })
    }
    const ticket = data.ticket ?? data
    return toolOk(`✅ 已更新 \`${ticket?.identifier ?? args.id}\` → v${ticket?.version ?? '?'}`)
  } catch (err: any) {
    return toolStructuredError({
      code: 'network_error',
      errorClass: 'network_error',
      message: `更新任务单失败: ${err?.message ?? String(err)}`,
    })
  }
}

export interface TaskCommentArgs {
  id: string
  body: string
  runId?: string
}

export async function handleTaskComment(
  args: TaskCommentArgs,
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch,
): Promise<TaskToolResult> {
  const safeArgs = (args ?? {}) as Partial<TaskCommentArgs>
  if (typeof safeArgs.id !== 'string' || !safeArgs.id.trim()) {
    return toolStructuredError({
      code: 'taskboard_missing_id',
      message: 'id 必填(用面板返回的 identifier 或 uuid)',
      errorClass: 'validation_error',
      missing_fields: ['id'],
      hint: 'Pass id as the ticket identifier (e.g. "OCV5-42") or UUID.',
    })
  }
  if (typeof safeArgs.body !== 'string' || !safeArgs.body.trim()) {
    return toolStructuredError({
      code: 'taskboard_comment_validation_400',
      message: 'body 必填',
      errorClass: 'validation_error',
      missing_fields: ['body'],
      hint: 'Pass non-empty comment text in body.',
    })
  }
  const { base, headers } = gatewayBoardBase(env)
  try {
    const res = await fetchImpl(`${base}/tickets/${encodeURIComponent(safeArgs.id)}/comment`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        body: safeArgs.body,
        runId: safeArgs.runId ?? null,
        author: currentAgentRef(env),
      }),
    })
    const data = await readJson(res)
    if (!res.ok) {
      const classified = classifyHttpStatusForTaskboard('comment', res.status)
      return toolStructuredError({
        ...classified,
        message: `写评论失败: ${formatApiError(res, data)}`,
      })
    }
    return toolOk(`✅ 已在 \`${safeArgs.id}\` 写下评论`)
  } catch (err: any) {
    return toolStructuredError({
      code: 'network_error',
      errorClass: 'network_error',
      message: `写评论失败: ${err?.message ?? String(err)}`,
    })
  }
}

export interface TaskListArgs {
  projectId?: string
  status?: string
  type?: string
  priority?: string
  assignee?: string
  q?: string
  limit?: number
  offset?: number
}

export async function handleTaskList(
  args: TaskListArgs = {},
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch,
): Promise<TaskToolResult> {
  let normalizedStatus: string | undefined
  if (args.status?.trim()) {
    const statusNorm = normalizeTaskboardStatusCsv(args.status)
    if (!statusNorm.ok) {
      return toolStructuredError({
        code: 'taskboard_list_validation_400',
        message: statusNorm.message,
        errorClass: 'validation_error',
        invalid_fields: ['status'],
        allowed_values: { status: TASKBOARD_TICKET_STATUSES },
        hint: 'Pass comma-separated status values from: backlog, ready, running, waiting_human, blocked, done, canceled.',
      })
    }
    normalizedStatus = statusNorm.values.join(',')
  }
  let normalizedType: string | undefined
  if (args.type?.trim()) {
    const typeNorm = normalizeTaskboardTypeCsv(args.type)
    if (!typeNorm.ok) {
      return toolStructuredError({
        code: 'taskboard_list_validation_400',
        message: typeNorm.message,
        errorClass: 'validation_error',
        invalid_fields: ['type'],
        allowed_values: { type: TASKBOARD_TICKET_TYPES },
        hint: 'Pass comma-separated type values from: bug, feature, spike, chore.',
      })
    }
    normalizedType = typeNorm.values.join(',')
  }
  let normalizedPriority: string | undefined
  if (args.priority?.trim()) {
    const priorityNorm = normalizeTaskboardPriority(args.priority)
    if (!priorityNorm.ok) {
      return toolStructuredError({
        code: 'taskboard_list_validation_400',
        message: priorityNorm.message,
        errorClass: 'validation_error',
        invalid_fields: ['priority'],
        allowed_values: { priority: TASKBOARD_TICKET_PRIORITIES },
        hint: 'Set priority filter to one of "P0" | "P1" | "P2" | "P3".',
      })
    }
    normalizedPriority = priorityNorm.value
  }
  const { base, headers } = gatewayBoardBase(env)
  const url = new URL(`${base}/tickets`)
  for (const [k, v] of Object.entries({
    projectId: args.projectId,
    status: normalizedStatus,
    type: normalizedType,
    priority: normalizedPriority,
    assignee: args.assignee,
    q: args.q,
    limit: args.limit != null ? String(args.limit) : undefined,
    offset: args.offset != null ? String(args.offset) : undefined,
  })) {
    if (v) url.searchParams.set(k, v)
  }
  try {
    const res = await fetchImpl(url.toString(), { headers })
    const data = await readJson(res)
    if (!res.ok) {
      const classified = classifyHttpStatusForTaskboard('list', res.status)
      return toolStructuredError({
        ...classified,
        message: `列出任务单失败: ${formatApiError(res, data)}`,
      })
    }
    const items = (data.items ?? []) as Array<Record<string, unknown>>
    const total = data.total ?? items.length
    if (items.length === 0) return toolOk('当前没有匹配的任务单。')
    const lines = items.map((t) => {
      const ident = t.identifier ?? t.id
      return `- \`${ident}\` [${t.status}] ${t.priority ?? ''} ${t.title ?? ''} v${t.version ?? '?'}`
    })
    return toolOk(`共 ${total} 张(本页 ${items.length}):\n${lines.join('\n')}`)
  } catch (err: any) {
    return toolStructuredError({
      code: 'network_error',
      errorClass: 'network_error',
      message: `列出任务单失败: ${err?.message ?? String(err)}`,
    })
  }
}

export interface TaskGetArgs {
  id: string
}

export async function handleTaskGet(
  args: TaskGetArgs,
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch,
): Promise<TaskToolResult> {
  const safeArgs = (args ?? {}) as Partial<TaskGetArgs>
  if (typeof safeArgs.id !== 'string' || !safeArgs.id.trim()) {
    return toolStructuredError({
      code: 'taskboard_missing_id',
      message: 'id 必填(用面板返回的 identifier 或 uuid)',
      errorClass: 'validation_error',
      missing_fields: ['id'],
      hint: 'Pass id as the ticket identifier (e.g. "OCV5-42") or UUID.',
    })
  }
  const { base, headers } = gatewayBoardBase(env)
  const id = encodeURIComponent(safeArgs.id)
  try {
    const [ticketRes, commentRes] = await Promise.all([
      fetchImpl(`${base}/tickets/${id}`, { headers }),
      fetchImpl(`${base}/tickets/${id}/comments`, { headers }),
    ])
    const ticketData = await readJson(ticketRes)
    if (!ticketRes.ok) {
      const classified = classifyHttpStatusForTaskboard('read', ticketRes.status)
      return toolStructuredError({
        ...classified,
        message: `读取任务单失败: ${formatApiError(ticketRes, ticketData)}`,
      })
    }
    const ticket = ticketData.ticket ?? ticketData
    let comments: Array<Record<string, unknown>> = []
    if (commentRes.ok) {
      const c = await readJson(commentRes)
      comments = c.items ?? []
    }
    const commentBlock =
      comments.length === 0
        ? '(无评论)'
        : comments
            .map((c) => `- ${c.authorKind}/${c.author}: ${String(c.body ?? '').slice(0, 400)}`)
            .join('\n')
    return toolOk(
      [
        `identifier: \`${ticket.identifier}\``,
        `version: ${ticket.version}`,
        `status: ${ticket.status}`,
        `type: ${ticket.type}  priority: ${ticket.priority}`,
        `title: ${ticket.title}`,
        `assignee: ${ticket.assignee ?? '—'}`,
        `originSessionKey: ${ticket.originSessionKey ?? '—'}`,
        `body:\n${ticket.body ?? ''}`,
        `comments:\n${commentBlock}`,
        ticket.status === 'backlog'
          ? '⚠ backlog 未批准,不许认领。当前要做这张单时用 task_approve 显式批准,不要批量自动批准。'
          : '',
      ]
        .filter(Boolean)
        .join('\n'),
    )
  } catch (err: any) {
    return toolStructuredError({
      code: 'network_error',
      errorClass: 'network_error',
      message: `读取任务单失败: ${err?.message ?? String(err)}`,
    })
  }
}

export interface TaskApproveArgs {
  id: string
  expectedVersion: number
  close?: boolean
  reason?: string
  evidence?: string
}

export async function handleTaskApprove(
  args: TaskApproveArgs,
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch,
): Promise<TaskToolResult> {
  const safeArgs = (args ?? {}) as Partial<TaskApproveArgs>
  if (typeof safeArgs.id !== 'string' || !safeArgs.id.trim()) {
    return toolStructuredError({
      code: 'taskboard_missing_id',
      message: 'id 必填(用面板返回的 identifier 或 uuid)',
      errorClass: 'validation_error',
      missing_fields: ['id'],
      hint: 'Pass id as the ticket identifier (e.g. "OCV5-42") or UUID.',
    })
  }
  if (!Number.isInteger(safeArgs.expectedVersion)) {
    const isMissing = safeArgs.expectedVersion === undefined || safeArgs.expectedVersion === null
    return toolStructuredError({
      code: 'taskboard_missing_expected_version',
      message: 'expectedVersion 必填(整数)',
      errorClass: 'validation_error',
      ...(isMissing
        ? { missing_fields: ['expectedVersion'] }
        : { invalid_fields: ['expectedVersion'] }),
      hint: `Call task_get({ id: "${safeArgs.id.trim()}" }) first to read the current integer version, then pass expectedVersion.`,
    })
  }
  const { base, headers } = gatewayBoardBase(env)
  const reason = typeof safeArgs.reason === 'string' && safeArgs.reason.trim() ? safeArgs.reason.trim() : undefined
  const explicitEvidence =
    typeof safeArgs.evidence === 'string' && safeArgs.evidence.trim() ? safeArgs.evidence.trim() : undefined
  const sessionKey = currentSessionKey(env)
  const evidence = explicitEvidence ?? (reason && sessionKey ? `session:${sessionKey}` : undefined)
  try {
    const res = await fetchImpl(`${base}/tickets/${encodeURIComponent(safeArgs.id)}/approve`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        expectedVersion: safeArgs.expectedVersion,
        owner: currentAgentRef(env),
        ...(typeof safeArgs.close === 'boolean' ? { close: safeArgs.close } : {}),
        ...(reason ? { reason } : {}),
        ...(evidence ? { evidence } : {}),
      }),
    })
    const data = await readJson(res)
    if (res.status === 409) {
      return toolStructuredError({
        code: 'taskboard_version_conflict_409',
        errorClass: 'edit_conflict',
        message: `版本冲突(409): ${formatApiError(res, data)}。请 task_get 重读后只重试一次,不要抢 lease。`,
        hint: `Call task_get({ id: "${safeArgs.id}" }) to read the latest version and retry task_approve once.`,
      })
    }
    if (!res.ok) {
      const classified = classifyHttpStatusForTaskboard('approve', res.status)
      return toolStructuredError({
        ...classified,
        message: `批准任务单失败: ${formatApiError(res, data)}`,
      })
    }
    const ticket = data.ticket ?? data
    return toolOk(
      `✅ 已批准 \`${ticket?.identifier ?? safeArgs.id}\` → status=\`${ticket?.status ?? 'ready'}\` v${ticket?.version ?? '?'} 批准人=${ticket?.approvedBy ?? currentAgentRef(env)}`,
    )
  } catch (err: any) {
    return toolStructuredError({
      code: 'network_error',
      errorClass: 'network_error',
      message: `批准任务单失败: ${err?.message ?? String(err)}`,
    })
  }
}
