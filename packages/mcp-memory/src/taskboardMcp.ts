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

export type TaskToolResult = {
  content: Array<{ type: 'text'; text: string }>
  isError?: boolean
}

function toolOk(msg: string): TaskToolResult {
  return { content: [{ type: 'text', text: msg }] }
}
function toolError(msg: string): TaskToolResult {
  return { content: [{ type: 'text', text: `error: ${msg}` }], isError: true }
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
const ID_ALIAS_KEYS = ['identifier', 'ticketId', 'ticket_id', 'taskId', 'task_id', 'key'] as const
const EXPECTED_VERSION_HINT =
  'expectedVersion 缺失或非正整数（须传当前单据整数版本号，请先调用 task_get 获取最新 ticket.version）'

function asRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  return value as Record<string, unknown>
}

function asNonEmptyString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function findPassedIdAlias(args: unknown): { key: string; value: string } | null {
  const raw = asRecord(args)
  for (const key of ID_ALIAS_KEYS) {
    const value = asNonEmptyString(raw[key])
    if (value) return { key, value: value.replace(/\s+/g, ' ') }
  }
  return null
}

function describeMissingId(args: unknown): string {
  const alias = findPassedIdAlias(args)
  if (alias) {
    return `id 缺失（检测到你传入了 ${alias.key}="${alias.value}"，请改用参数名 id 传面板单号如 "OCV5-42"）`
  }
  return 'id 缺失（请传面板单号如 "OCV5-42" 或任务 UUID）'
}

function isValidExpectedVersion(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0
}

function validateIdAndExpectedVersion(args: unknown):
  | { readonly ok: true; readonly id: string; readonly expectedVersion: number }
  | { readonly ok: false; readonly error: TaskToolResult } {
  const raw = asRecord(args)
  const id = asNonEmptyString(raw.id)
  const hasValidVersion = isValidExpectedVersion(raw.expectedVersion)
  if (!id && !hasValidVersion) {
    return {
      ok: false,
      error: toolError(`缺少或无效的必填字段: 1) ${describeMissingId(raw)}；2) ${EXPECTED_VERSION_HINT}`),
    }
  }
  if (!id) {
    return {
      ok: false,
      error: toolError(`缺少必填字段: ${describeMissingId(raw)}；已收到: expectedVersion`),
    }
  }
  if (!hasValidVersion) {
    return {
      ok: false,
      error: toolError(`缺少或无效的必填字段: ${EXPECTED_VERSION_HINT}；已收到: id`),
    }
  }
  return { ok: true, id, expectedVersion: raw.expectedVersion as number }
}

function rejectClientAssignedTicketIds(args: unknown): TaskToolResult | null {
  const raw = asRecord(args)
  const hit = CLIENT_FORBIDDEN_CREATE_KEYS.filter((key) => key in raw)
  if (hit.length === 0) return null
  return toolError(
    `编号由服务端生成,不接受客户端指定 identifier / id / userId / version(本次含: ${hit.join(', ')})`,
  )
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
  const code = data?.code
  const msg = typeof err === 'string' ? err : (err?.message ?? data?.raw ?? res.statusText)
  return `${res.status}${code ? ` ${code}` : ''} ${msg}`
}

function normalizeTaskCreateArgs(args: TaskCreateArgs):
  | { readonly ok: true; readonly args: TaskCreateArgs; readonly type: TaskboardTicketType; readonly normalizedFrom?: string }
  | { readonly ok: false; readonly error: TaskToolResult } {
  const raw = asRecord(args)
  const forbidden = rejectClientAssignedTicketIds(raw)
  if (forbidden) return { ok: false, error: forbidden }

  const projectId = asNonEmptyString(raw.projectId)
  const title = asNonEmptyString(raw.title)
  const rawTypeValue = raw.type
  const rawType = asNonEmptyString(rawTypeValue)
  const typeEnumHint = TASKBOARD_TICKET_TYPES.join('|')
  const typeNorm = rawType ? normalizeTaskboardType(rawType) : null

  const missing: string[] = []
  const received: string[] = []
  let invalidTypeMsg: string | null = null

  if (projectId) received.push('projectId')
  else missing.push('projectId')

  if (rawType) {
    if (typeNorm?.ok) {
      received.push('type')
    } else {
      invalidTypeMsg = `非法 type="${rawType}" (可选值: ${typeEnumHint}；Allowed values: ${TASKBOARD_TICKET_TYPES.join(', ')}；alias: task -> chore)`
    }
  } else if (rawTypeValue !== undefined && rawTypeValue !== null && typeof rawTypeValue !== 'string') {
    invalidTypeMsg = `非法 type=${JSON.stringify(rawTypeValue)} (可选值: ${typeEnumHint}；Allowed values: ${TASKBOARD_TICKET_TYPES.join(', ')}；alias: task -> chore)`
  } else {
    missing.push(`type (可选值: ${typeEnumHint})`)
  }

  if (title) received.push('title')
  else missing.push('title')

  if (missing.length > 0 || invalidTypeMsg || !typeNorm?.ok) {
    const parts: string[] = []
    if (missing.length > 0) parts.push(`缺少必填字段: ${missing.join(', ')}`)
    if (invalidTypeMsg) parts.push(invalidTypeMsg)
    if (received.length > 0) parts.push(`已收到: ${received.join(', ')}`)
    return { ok: false, error: toolError(`创建任务单失败: 400 ${parts.join('；')}`) }
  }

  const priorityNorm = args.priority ? normalizeTaskboardPriority(args.priority) : null
  if (priorityNorm && !priorityNorm.ok) {
    return { ok: false, error: toolError(`创建任务单失败: 400 非法 ${priorityNorm.message}`) }
  }
  const severityNorm = args.severity ? normalizeTaskboardSeverity(args.severity) : null
  if (severityNorm && !severityNorm.ok) {
    return { ok: false, error: toolError(`创建任务单失败: 400 非法 ${severityNorm.message}`) }
  }
  return {
    ok: true,
    type: typeNorm.value,
    normalizedFrom: typeNorm.normalizedFrom,
    args: {
      ...args,
      projectId,
      title,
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
    if (!res.ok) return toolError(`创建任务单失败: ${formatApiError(res, data)}`)
    const ticket = data.ticket ?? data
    const ident = ticket?.identifier ?? '?'
    const version = ticket?.version ?? '?'
    const lines = [
      `✅ 已建单 \`${ident}\` v${version}: "${validated.args.title}"`,
      `status=\`${ticket?.status ?? 'backlog'}\` type=\`${validated.type}\``,
    ]
    if (validated.normalizedFrom) {
      lines.push(`提示: type 别名 "${validated.normalizedFrom}" 已自动归一为 "${validated.type}"。`)
    }
    if (ticket?.originSessionKey) lines.push(`会话: \`${ticket.originSessionKey}\``)
    lines.push('identifier 只用返回值,不要自己拼前缀。未批准(backlog)不许认领。')
    return toolOk(lines.join('\n'))
  } catch (err: any) {
    return toolError(`创建任务单失败: ${err?.message ?? String(err)}`)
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
  | { readonly ok: true; readonly id: string; readonly patch: Record<string, unknown> }
  | { readonly ok: false; readonly error: TaskToolResult } {
  const checked = validateIdAndExpectedVersion(args)
  if (!checked.ok) return checked
  const patch: Record<string, unknown> = { expectedVersion: checked.expectedVersion }
  if (args.title !== undefined) patch.title = args.title
  if (args.body !== undefined) patch.body = args.body
  if (args.priority !== undefined) {
    const priorityNorm = normalizeTaskboardPriority(args.priority)
    if (!priorityNorm.ok) return { ok: false, error: toolError(`更新任务单失败: 400 ${priorityNorm.message}`) }
    patch.priority = priorityNorm.value
  }
  if (args.severity !== undefined) {
    if (args.severity === null) {
      patch.severity = null
    } else {
      const severityNorm = normalizeTaskboardSeverity(args.severity)
      if (!severityNorm.ok) return { ok: false, error: toolError(`更新任务单失败: 400 ${severityNorm.message}`) }
      patch.severity = severityNorm.value
    }
  }
  if (args.labels !== undefined) patch.labels = args.labels
  if (args.assignee !== undefined) patch.assignee = args.assignee
  if (args.blockedReason !== undefined) patch.blockedReason = args.blockedReason
  if (Object.keys(patch).length <= 1) return { ok: false, error: toolError('没有要修改的字段') }
  return { ok: true, id: checked.id, patch }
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
    const res = await fetchImpl(`${base}/tickets/${encodeURIComponent(built.id)}`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify(patch),
    })
    const data = await readJson(res)
    if (res.status === 409) {
      return toolError(
        `版本冲突(409): ${formatApiError(res, data)}。请 task_get 重读后只重试一次,不要抢 lease。`,
      )
    }
    if (!res.ok) return toolError(`更新任务单失败: ${formatApiError(res, data)}`)
    const ticket = data.ticket ?? data
    return toolOk(`✅ 已更新 \`${ticket?.identifier ?? built.id}\` → v${ticket?.version ?? '?'}`)
  } catch (err: any) {
    return toolError(`更新任务单失败: ${err?.message ?? String(err)}`)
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
  const raw = asRecord(args)
  const id = asNonEmptyString(raw.id)
  const body = asNonEmptyString(raw.body)
  if (!id && !body) {
    return toolError(`缺少必填字段: 1) ${describeMissingId(raw)}；2) body 必填`)
  }
  if (!id) {
    return toolError(`缺少必填字段: ${describeMissingId(raw)}；已收到: body`)
  }
  if (!body) {
    return toolError('缺少必填字段: body 必填（已收到: id）')
  }
  const { base, headers } = gatewayBoardBase(env)
  try {
    const res = await fetchImpl(`${base}/tickets/${encodeURIComponent(id)}/comment`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        body: args.body,
        runId: args.runId ?? null,
        author: currentAgentRef(env),
      }),
    })
    const data = await readJson(res)
    if (!res.ok) return toolError(`写评论失败: ${formatApiError(res, data)}`)
    return toolOk(`✅ 已在 \`${id}\` 写下评论`)
  } catch (err: any) {
    return toolError(`写评论失败: ${err?.message ?? String(err)}`)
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
    if (!statusNorm.ok) return toolError(statusNorm.message)
    normalizedStatus = statusNorm.values.join(',')
  }
  let normalizedType: string | undefined
  if (args.type?.trim()) {
    const typeNorm = normalizeTaskboardTypeCsv(args.type)
    if (!typeNorm.ok) return toolError(typeNorm.message)
    normalizedType = typeNorm.values.join(',')
  }
  let normalizedPriority: string | undefined
  if (args.priority?.trim()) {
    const priorityNorm = normalizeTaskboardPriority(args.priority)
    if (!priorityNorm.ok) return toolError(priorityNorm.message)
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
    if (!res.ok) return toolError(`列出任务单失败: ${formatApiError(res, data)}`)
    const items = (data.items ?? []) as Array<Record<string, unknown>>
    const total = data.total ?? items.length
    if (items.length === 0) return toolOk('当前没有匹配的任务单。')
    const lines = items.map((t) => {
      const ident = t.identifier ?? t.id
      return `- \`${ident}\` [${t.status}] ${t.priority ?? ''} ${t.title ?? ''} v${t.version ?? '?'}`
    })
    return toolOk(`共 ${total} 张(本页 ${items.length}):\n${lines.join('\n')}`)
  } catch (err: any) {
    return toolError(`列出任务单失败: ${err?.message ?? String(err)}`)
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
  const raw = asRecord(args)
  const rawId = asNonEmptyString(raw.id)
  if (!rawId) return toolError(`缺少必填字段: ${describeMissingId(raw)}`)
  const { base, headers } = gatewayBoardBase(env)
  const id = encodeURIComponent(rawId)
  try {
    const [ticketRes, commentRes] = await Promise.all([
      fetchImpl(`${base}/tickets/${id}`, { headers }),
      fetchImpl(`${base}/tickets/${id}/comments`, { headers }),
    ])
    const ticketData = await readJson(ticketRes)
    if (!ticketRes.ok) return toolError(`读取任务单失败: ${formatApiError(ticketRes, ticketData)}`)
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
    return toolError(`读取任务单失败: ${err?.message ?? String(err)}`)
  }
}

export interface TaskApproveArgs {
  id: string
  expectedVersion: number
}

export async function handleTaskApprove(
  args: TaskApproveArgs,
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch,
): Promise<TaskToolResult> {
  const checked = validateIdAndExpectedVersion(args)
  if (!checked.ok) return checked.error
  const { base, headers } = gatewayBoardBase(env)
  try {
    const res = await fetchImpl(`${base}/tickets/${encodeURIComponent(checked.id)}/approve`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        expectedVersion: checked.expectedVersion,
        owner: currentAgentRef(env),
      }),
    })
    const data = await readJson(res)
    if (res.status === 409) {
      return toolError(
        `版本冲突(409): ${formatApiError(res, data)}。请 task_get 重读后只重试一次,不要抢 lease。`,
      )
    }
    if (!res.ok) return toolError(`批准任务单失败: ${formatApiError(res, data)}`)
    const ticket = data.ticket ?? data
    return toolOk(
      `✅ 已批准 \`${ticket?.identifier ?? checked.id}\` → status=\`${ticket?.status ?? 'ready'}\` v${ticket?.version ?? '?'} 批准人=${ticket?.approvedBy ?? currentAgentRef(env)}`,
    )
  } catch (err: any) {
    return toolError(`批准任务单失败: ${err?.message ?? String(err)}`)
  }
}
