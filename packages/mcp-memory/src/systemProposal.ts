/** Cross-engine system operation & proposal RPC. The model supplies only operation parameters.
 * Read the platform MCP caller once, before the first await; never retry a
 * potentially committed proposal/apply, forward arbitrary headers, or expose raw errors. */
import {
  formatSystemHelpInvalidFieldsHint,
  getSystemHelpSafeErrorTemplate,
  isSystemHelpSafeErrorCode,
  sanitizeSystemHelpInvalidFields,
} from '@openclaude/protocol'
import { DELEGATE_CONTEXT_HEADER, postJsonToGateway, readDelegateContextTokenFromFile } from './gatewayClient.js'
import { type McpMemorySession, toolError, toolOk } from './memoryServerSession.js'

const READ_ONLY_KINDS = new Set(['catalog', 'read', 'result', 'lookup-by-key'])
const ALL_KINDS = new Set(['catalog', 'read', 'prepare', 'apply', 'result', 'lookup-by-key'])

export async function handleSystemProposal(
  { ctx, disabledTools }: McpMemorySession,
  input?: Record<string, unknown> | null,
) {
  if (ctx.skillEvalMode || ctx.skillTrainRunId ||
      ctx.env.OPENCLAUDE_ASSISTANT_ORCHESTRATOR === '1' || disabledTools.has('system_proposal')) {
    return toolError('FORBIDDEN: 当前角色不可使用系统操作工具。')
  }
  if (!input || typeof input.kind !== 'string' || !ALL_KINDS.has(input.kind)) {
    return toolError('INVALID_INPUT: 仅支持查询、低风险直通和发起提议。')
  }
  const readOnlyRole = ctx.advisorReadOnly || ctx.delegationDepth !== 0
  if (readOnlyRole && !READ_ONLY_KINDS.has(input.kind)) {
    return toolError('FORBIDDEN: 当前只读/子会话角色仅支持只读查询（catalog/read/result/lookup-by-key），禁止发起写操作（prepare/apply）。')
  }
  const { turnRef, ...command } = input
  if (command.kind !== 'catalog' && typeof turnRef !== 'string') {
    return toolError('INVALID_INPUT: 请先调用 catalog 并带上本轮 turnRef。')
  }
  if (command.kind === 'prepare' || command.kind === 'apply' || command.kind === 'catalog') {
    command.clientProtocolVersion = 2
  }
  const port = ctx.env.OPENCLAUDE_GATEWAY_PORT ?? ''
  if (!/^[1-9][0-9]{0,4}$/.test(port) || Number(port) > 65535) return toolError('UNAVAILABLE')
  const caller = readDelegateContextTokenFromFile(ctx.env)
  if (!caller) return toolError('INVALID_CONTEXT')
  const isWriteKind = command.kind === 'prepare' || command.kind === 'apply'
  const uncertain = isWriteKind
    ? '操作状态待核对；用原 idempotencyKey 调用 lookup-by-key，不能换键重试。'
    : '本次查询未完成。'
  try {
    const body = JSON.stringify({ command, turnRef })
    if (Buffer.byteLength(body) > 4 * 1024 * 1024) return toolError('INVALID_INPUT')
    const response = await postJsonToGateway('http://127.0.0.1:' + port + '/api/internal/system-help', {
      headers: { 'content-type': 'application/json', [DELEGATE_CONTEXT_HEADER]: caller },
      body,
      timeoutMs: 50_000,
    })
    const result = JSON.parse(response.body)
    if (response.statusCode !== 200) {
      const code = result?.error?.code
      if (!isSystemHelpSafeErrorCode(code)) return toolError(uncertain)
      let msg = code + ': ' + getSystemHelpSafeErrorTemplate(code).message
      if (code === 'INVALID_INPUT') {
        const fields = sanitizeSystemHelpInvalidFields(result?.error?.fields)
        const hint = formatSystemHelpInvalidFieldsHint(fields)
        if (hint) msg += ' 字段提示: ' + hint
      }
      if (response.statusCode >= 500) msg += ' ' + uncertain
      return toolError(msg)
    }
    return toolOk(JSON.stringify(result))
  } catch {
    return toolError(uncertain)
  }
}
