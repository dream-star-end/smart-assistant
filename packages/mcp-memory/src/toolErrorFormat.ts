/**
 * Self-healing MCP tool error formatter backed by `@openclaude/protocol/toolErrorEnvelope`
 * (OCV5-1185 P1-4A).
 *
 * Ensures every parameter validation or upstream gateway failure in `mcp-memory` tools emits:
 *   1. Clear human-readable diagnostics (`missing_fields`, `invalid_fields`, `allowed_values`, `hint`)
 *      so LLM agents self-heal in 1 step without blind retries;
 *   2. Embedded `<oc_tool_error>{...}</oc_tool_error>` structured `ToolErrorEnvelope` so
 *      `toolFailureAudit` classifies errors deterministically by `code` & `errorClass`.
 */
import {
  type ToolErrorEnvelope,
  formatToolErrorEnvelopeText,
} from '@openclaude/protocol/toolErrorEnvelope'
import type { ToolFailureErrorClass } from '@openclaude/protocol'

export interface McpToolErrorResult {
  content: Array<{ type: 'text'; text: string }>
  isError: true
}

export interface BuildMcpToolErrorInput {
  readonly code: string
  readonly message: string
  readonly errorClass?: ToolFailureErrorClass
  readonly missing_fields?: readonly string[]
  readonly invalid_fields?: readonly string[]
  readonly allowed_values?: Readonly<Record<string, readonly string[]>>
  readonly hint?: string
}

export function buildMcpToolErrorEnvelope(input: BuildMcpToolErrorInput): ToolErrorEnvelope {
  return {
    code: input.code,
    message: input.message,
    errorClass: input.errorClass ?? 'validation_error',
    ...(input.missing_fields && input.missing_fields.length > 0
      ? { missing_fields: input.missing_fields }
      : {}),
    ...(input.invalid_fields && input.invalid_fields.length > 0
      ? { invalid_fields: input.invalid_fields }
      : {}),
    ...(input.allowed_values && Object.keys(input.allowed_values).length > 0
      ? { allowed_values: input.allowed_values }
      : {}),
    ...(input.hint ? { hint: input.hint } : {}),
  }
}

export function formatMcpToolErrorResult(input: BuildMcpToolErrorInput): McpToolErrorResult {
  const envelope = buildMcpToolErrorEnvelope(input)
  return {
    content: [{ type: 'text', text: formatToolErrorEnvelopeText(envelope) }],
    isError: true,
  }
}

export function classifyHttpStatusForTaskboard(
  op: 'create' | 'update' | 'comment' | 'list' | 'read' | 'approve',
  status: number,
): { code: string; errorClass: ToolFailureErrorClass } {
  if (status === 404) {
    return { code: `taskboard_${op}_not_found`, errorClass: 'validation_error' }
  }
  if (status === 409) {
    return { code: `taskboard_${op}_version_conflict_409`, errorClass: 'edit_conflict' }
  }
  if (status === 403 || status === 401) {
    return { code: `taskboard_${op}_forbidden`, errorClass: 'permission_denied' }
  }
  if (status === 400 || status === 422) {
    return { code: `taskboard_${op}_validation_400`, errorClass: 'validation_error' }
  }
  if (status === 429) {
    return { code: 'rate_limited', errorClass: 'rate_limited' }
  }
  if (status >= 500) {
    return { code: `taskboard_${op}_generic`, errorClass: 'service_unavailable' }
  }
  return { code: `taskboard_${op}_generic`, errorClass: 'other' }
}
