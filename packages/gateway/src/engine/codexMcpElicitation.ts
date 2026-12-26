/**
 * Codex MCP one-shot approvals. Only the core tool-call approval has an
 * unambiguous "allow once" response. Arbitrary server forms, OAuth links and
 * persistent grants are not represented by the ordinary permission card.
 */
import { randomUUID } from 'node:crypto'
import { shouldOmitPlatformMcp } from '../codexLaunchOverrides.js'
import { parseOriginWebchatSessionKey } from '../contracts/originWebchatSession.js'
import { GATEWAY_PENDING_PERMISSION_TTL_MS } from '../contracts/permissionPrompt.js'
import { isRegisteredAssistantOrchestrator } from './assistantOrchestratorHook.js'
import type { CodexNotificationHost } from './codexAppServerNotifications.js'
import {
  asRecord,
  codexReverseRpcKey,
  jsonRpcResult,
  type PendingCodexUserInput,
  type RunnerMessage,
} from './codexAppServerProtocol.js'

export const MCP_DECLINED = { action: 'decline', content: null, _meta: null } as const

// A transport replay must not mint another human approval after settlement.
// The completer is distinct per attempt, even when the process is reused.
const seenByTurn = new WeakMap<object, Set<string>>()

function label(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_. -]{0,79}$/.test(value)
}

// Render the complete simple argument set, not a server-provided prompt or
// "display" override. Don't ask for blind consent when a target or payload
// would have to be truncated, contains secrets, or needs a richer form.
function safeParameters(value: unknown): string | null {
  if (value == null) return ''
  if (typeof value !== 'object' || Array.isArray(value)) return null
  const entries = Object.entries(value)
  if (!entries.length) return ''
  if (entries.length > 10) return null
  for (const [key, v] of entries) {
    if (!/^[a-zA-Z][a-zA-Z0-9_]{0,39}$/.test(key) ||
      /auth|token|secret|password|passwd|cookie|credential|api_?key|private|signature|bearer|url|uri/i.test(key)) return null
    if (typeof v === 'boolean' || Number.isSafeInteger(v)) continue
    if (typeof v !== 'string' || v.length > 120 ||
      !/^[\p{L}\p{N} ,._@\/+-]*$/u.test(v) ||
      /bearer |^(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-)|[a-zA-Z0-9_-]{36,}/i.test(v)) return null
  }
  const summary = JSON.stringify(value)
  return summary.length <= 180 ? summary : null
}

function approvalPrompt(params: Record<string, unknown>): string | null {
  const schema = asRecord(params.requestedSchema)
  const meta = asRecord(params._meta)
  if (
    params.mode !== 'form' || typeof params.message !== 'string' ||
    meta.codex_approval_kind !== 'mcp_tool_call' ||
    !label(params.serverName) || !label(meta.tool_name) ||
    (meta.connector_name != null && !label(meta.connector_name)) ||
    (params.serverName === 'codex_apps' && !meta.connector_name) ||
    schema.type !== 'object' || !schema.properties || typeof schema.properties !== 'object' ||
    Array.isArray(schema.properties) || Object.keys(schema.properties).length !== 0 ||
    (schema.required != null && (!Array.isArray(schema.required) || schema.required.length !== 0))
  ) return null
  const args = safeParameters(meta.tool_params)
  if (args === null) return null
  const source = meta.connector_name ? `${params.serverName} / ${meta.connector_name}` : params.serverName
  const prompt = `仅允许本次调用：${source} → ${meta.tool_name}${args ? `，参数：${args}` : ''}`
  return prompt.length <= 360 ? prompt : null
}

function interactive(host: CodexNotificationHost): boolean {
  const { opts } = host
  return !opts.remote && !opts.hermeticNoTools && !host.advisorReadOnly && !host.routeOrCatalogChanged() &&
    !opts.delegationDepth && !shouldOmitPlatformMcp(opts.agentId, opts.sessionKey) &&
    !isRegisteredAssistantOrchestrator(opts.sessionKey) &&
    parseOriginWebchatSessionKey(opts.sessionKey)?.agentId === opts.agentId
}

export function requestMcpApproval(host: CodexNotificationHost, id: number | string, raw: unknown): void {
  host.attemptHadToolOrPermission = true
  const { currentTurnCompleter: turn, threadId, activeTurnId: turnId, proc } = host
  const params = asRecord(raw)
  const prompt = approvalPrompt(params)
  // Unlike ordinary questions, approvals must never adopt an unbound turn.
  if (!turn || !threadId || !turnId || !proc || params.threadId !== threadId ||
      params.turnId !== turnId || !interactive(host) || !prompt) {
    host.writeRaw(jsonRpcResult(id, MCP_DECLINED))
    return
  }
  const key = codexReverseRpcKey(id)
  const seen = seenByTurn.get(turn) ?? new Set<string>()
  if (seen.has(key) || host.pendingUserInputIdsByRpc.has(key)) return
  if (seen.size >= 256) {
    host.writeRaw(jsonRpcResult(id, MCP_DECLINED))
    return
  }
  seen.add(key)
  seenByTurn.set(turn, seen)

  const itemId = randomUUID()
  const requestId = `codex-mcp:${itemId}`
  host.pendingUserInputs.set(requestId, {
    rpcId: id, rpcKey: key, turnId, itemId, questions: [],
    mcpApproval: {
      prompt,
      expiresAt: Date.now() + GATEWAY_PENDING_PERMISSION_TTL_MS,
      isCurrent: () => host.currentTurnCompleter === turn && host.threadId === threadId &&
        host.proc === proc && host.activeTurnId === turnId && interactive(host),
    },
  })
  host.pendingUserInputIdsByRpc.set(key, requestId)
  host.emitUserInputWaitStatus()
  // A normal tool permission (allow / deny), not AskUserQuestion. This uses
  // the browser-only decision path, short TTL and disconnect auto-denial.
  host.emit('message', {
    type: 'control_request',
    request_id: requestId,
    request: {
      subtype: 'can_use_tool',
      tool_name: 'MCP 一次性授权',
      tool_use_id: itemId,
      input: { prompt },
    },
  } as unknown as RunnerMessage)
}

export function mcpDecision(pending: PendingCodexUserInput, response: Record<string, unknown>) {
  const approval = pending.mcpApproval
  if (!approval || response.behavior !== 'allow' || response.toolUseID !== pending.itemId ||
      asRecord(response.updatedInput).prompt !== approval.prompt ||
      Date.now() >= approval.expiresAt || !approval.isCurrent()) return MCP_DECLINED
  // Do not reflect _meta.persist (session / always) or any supplied fields.
  return { action: 'accept', content: {}, _meta: null } as const
}
