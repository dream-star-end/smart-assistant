import type { IncomingMessage } from 'node:http'
import { createLimitRegistry } from '@openclaude/kernel'
import { isSelfContainedRequest } from '../account-pool/policy/requestHandoff.js'

const limits = createLimitRegistry()
function budget(scope: string, value: number): number {
  const domain = 'commercial.codex_replay'
  const id = `${domain}.${scope}`
  limits.register({
    id, domain, value, unit: 'bytes', tier: 'L2_budget', onHit: 'backpressure',
    owner: 'commercial-http', rationale: `Bound retained Codex replay buffers per ${scope}; skip replay on pressure`,
  })
  return limits.resolve(id)
}
const perRequest = budget('request', 8 * 1024 * 1024)
const perProcess = budget('process', 64 * 1024 * 1024)
let reserved = 0

type Item = Record<string, unknown>
function object(value: unknown): value is Item {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function populated(value: unknown): boolean {
  return (typeof value === 'string' || Array.isArray(value)) && value.length > 0
}

// Only inspect protocol objects, not strings (tool output, arguments) or JSON
// schemas where e.g. a property named "file_id" is not a reference.
function inline(value: unknown): boolean {
  if (Array.isArray(value)) return value.every(inline)
  if (!object(value)) return true
  if (value.type === 'item_reference' || value.type === 'mcp' || value.type === 'file_search' ||
      value.file_id != null || value.file_ids != null || value.container != null || value.container_id != null ||
      value.vector_store_ids != null || value.previous_response_id != null || value.conversation != null) return false
  return Object.keys(value).every(key => key === 'parameters' || key === 'schema' || inline(value[key]))
}

function selfContained(body: unknown): boolean {
  if (!object(body) || body.prompt != null || body.background === true || !inline(body)) return false
  if (typeof body.input === 'string') return body.input.trim().length > 0
  if (!Array.isArray(body.input) || !body.input.length) return false
  const pending = new Map<string, string>()
  for (const item of body.input) {
    if (!object(item)) return false
    const { type, call_id: id } = item
    switch (type) {
      case undefined:
      case 'message':
        if (item.role === 'tool' || !populated(item.content)) return false
        break
      case 'reasoning':
      case 'compaction':
        if (![item.encrypted_content, item.content, item.summary].some(populated)) return false
        break
      case 'web_search_call':
        if (!item.action) return false
        break
      case 'function_call':
      case 'custom_tool_call':
      case 'local_shell_call':
      case 'tool_search_call':
        if (typeof id !== 'string' || !id || pending.has(id)) return false
        if (item.arguments == null && item.input == null && item.action == null) return false
        pending.set(id, type === 'local_shell_call' ? 'function_call_output'
          : type === 'tool_search_call' ? 'tool_search_output' : `${type}_output`)
        break
      case 'function_call_output':
      case 'custom_tool_call_output':
      case 'tool_search_output':
        if (typeof id !== 'string' || pending.get(id) !== type) return false
        if (item.output == null && item.tools == null) return false
        pending.delete(id)
        break
      default:
        return false
    }
  }
  return pending.size === 0
}

/** Side tap only. Never pause/drain the incoming stream. Parse only when a
 * replay is requested, and retain the allocation charge until dispose(). */
export function createCodexReplayBody(req: IncomingMessage, validate: (value: unknown) => boolean = selfContained) {
  const encoding = req.headers['content-encoding']
  const length = req.headers['content-length']
  const expected = length === undefined ? null : Number(length)
  let closed = (encoding !== undefined && encoding.trim().toLowerCase() !== 'identity') ||
    (expected !== null && (!Number.isSafeInteger(expected) || expected <= 0 || expected > perRequest))
  let bytes = Buffer.alloc(0)
  let size = 0
  let finished = false
  function dispose(): void {
    closed = true
    reserved -= bytes.length
    bytes = Buffer.alloc(0)
  }
  return {
    capture(chunk: Buffer): void {
      if (closed) return
      const end = size + chunk.length
      if (finished || end > (expected ?? perRequest)) return dispose()
      try {
        // Geometric growth bounds overhead even for one-byte chunks. Charge
        // capacity, not payload length, and don't trust a declared large size.
        if (end > bytes.length) {
          const capacity = Math.min(expected ?? perRequest, Math.max(end, bytes.length * 2))
          if (reserved + capacity > perProcess) return dispose()
          const next = Buffer.alloc(capacity)
          bytes.copy(next, 0, 0, size)
          reserved += capacity - bytes.length
          bytes = next
        }
        chunk.copy(bytes, size)
        size = end
      } catch { dispose() }
    },
    finish(): void {
      if (closed) return
      if (!size || (expected !== null && size !== expected)) return dispose()
      finished = true
    },
    take(expectedModel?: string): Buffer | null {
      if (closed) return null
      closed = true
      if (finished && !req.aborted && req.complete !== false) {
        try {
          const wire = bytes.subarray(0, size)
          const json = new TextDecoder('utf-8', { fatal: true }).decode(wire)
          const value = JSON.parse(json)
          // Native Codex puts its local correlation IDs in client_metadata.
          // They are not upstream session references. Never strip wire bytes.
          if (validate(value) && (expectedModel === undefined ||
              (value?.model === expectedModel && isSelfContainedRequest({ ...value, client_metadata: undefined })))) return wire
        } catch { /* Invalid or excessively nested JSON: keep the original response. */ }
      }
      dispose()
      return null
    },
    dispose,
  }
}
