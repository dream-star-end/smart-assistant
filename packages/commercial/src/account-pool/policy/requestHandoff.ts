/** A rejected HTTP request is the ONLY retry unit. Not a turn, tool or stream.
 * A cooling decision alone is not evidence: even a long Retry-After can mean
 * burst limiting. Callers must additionally prove a compatible, distinct
 * authorized member and a complete standalone request on their own protocol. */
import { Readable } from 'node:stream'
import { createLimitRegistry } from '@openclaude/kernel'

const limits = createLimitRegistry()
const previewId = 'commercial.request_handoff.quota_preview'
limits.register({
  id: previewId, domain: 'commercial.request_handoff', tier: 'L2_budget', unit: 'bytes',
  value: 64 * 1024, owner: 'commercial-http', onHit: 'backpressure',
  rationale: 'Reject oversized quota evidence, preserve the primary response',
})
const MAX_PREVIEW = limits.resolve(previewId)

interface HandoffCheck {
  status: number
  headers: Headers
  body: string | Buffer
  signal?: AbortSignal
  attempt: number
  committed: boolean
  /** A provider-specific definitive exhaustion signal, never a timeout,
   * cooldown duration, raw HTTP status or free-text substring. */
  explicitQuota?: boolean
}

const exhausted = new Set([
  'usage_limit_reached', 'usage_limit_exceeded', 'quota_exhausted', 'insufficient_quota',
  'billing_quota_exceeded', 'billing_hard_limit_reached', 'credits_exhausted',
  'insufficient_balance', 'insufficient_credits', 'gousagelimiterror',
])
function record(o: unknown): o is Record<string, unknown> {
  return !!o && typeof o === 'object' && !Array.isArray(o)
}
function quotaCode(o: unknown): boolean {
  if (!record(o)) return false
  return [o.type, o.code, o.reason, o.name].some(v => typeof v === 'string' && exhausted.has(v.toLowerCase()))
}
export function canHandoffRequest(input: HandoffCheck): boolean {
  return input.attempt === 0 && !input.committed && !input.signal?.aborted && isQuotaRefusal(input)
}

export function isQuotaRefusal(input: Pick<HandoffCheck, 'status' | 'headers' | 'explicitQuota' | 'body'>): boolean {
  const { status, headers, explicitQuota, body } = input
  if (status !== 429 && status !== 402 && !(status === 403 && explicitQuota)) return false
  if (headers.get('content-type')?.toLowerCase().includes('text/event-stream')) return false
  if (Buffer.byteLength(body) > MAX_PREVIEW) return false
  const text = body.toString()
  if (/^\s*(?:event|data):/m.test(text)) return false
  let root: unknown
  try {
    root = JSON.parse(text)
  } catch {
    // A provider can independently prove exhaustion via authoritative
    // window headers. Never treat broken/concatenated JSON as a refusal.
    return explicitQuota === true && !/^\s*[[{]/.test(text)
  }
  if (!record(root)) return false
  const err = record(root.error) ? root.error : root
  for (const field of ['usage','usageMetadata','response','output','choices','candidates','delta','tool_calls','content']) {
    if (root[field] != null || err[field] != null) return false
  }
  return explicitQuota === true || quotaCode(err) || quotaCode(root.detail) ||
    (Array.isArray(err.details) && err.details.some(quotaCode))
}

/** Check structured resource references, not free-form prompts/schema names.
 * Protocol adapters may have stricter gates (e.g. matched call ids). */
export function isSelfContainedRequest(body: unknown): boolean {
  if (!record(body) || body.background === true || record(body.prompt)) return false
  const visit = (x: unknown, depth: number): boolean => {
    if (depth > 64) return false
    if (Array.isArray(x)) return x.every(v => visit(v, depth + 1))
    if (!record(x)) return true
    if (x.type === 'item_reference' || x.type === 'file_search' || x.type === 'mcp' ||
        x.type === 'mcp_toolset' || x.type === 'mcp_tool_use' || x.type === 'mcp_tool_result' ||
        x.type === 'server_tool_use' || x.type === 'redacted_thinking' ||
        (x.type === 'thinking' && x.signature != null)) return false
    for (const [name, value] of Object.entries(x)) {
      if (value == null) continue
      if (/^(previous_response_id|previousResponseId|conversation|conversation_id|container|container_id|file_id|file_ids|fileData|file_data|fileUri|file_uri|vector_store_ids|cachedContent|cached_content|mcp_servers|computer_id|session_id|sessionId)$/.test(name)) return false
      if (!['parameters','schema','input_schema','inputSchema','metadata'].includes(name) && !visit(value, depth + 1)) return false
    }
    return true
  }
  return visit(body, 0)
}

/** Read a bounded copy only on a refusal. The caller still owns the original.
 * Do not await cancel on a tee: it can wait for consumption of the other leg. */
export async function readHandoffPreview(response: Response): Promise<string> {
  if (!response.body || Number(response.headers.get('content-length')) > MAX_PREVIEW) return ''
  try {
    const reader = response.clone().body!.getReader()
    const chunks: Buffer[] = []
    let total = 0
    for (;;) {
      const { done, value } = await reader.read()
      if (done) return Buffer.concat(chunks, total).toString()
      total += value.byteLength
      if (total > MAX_PREVIEW) {
        void reader.cancel().catch(() => {})
        return ''
      }
      chunks.push(Buffer.from(value))
    }
  } catch { return '' }
}

/** Undici request() has no clone: put the prefix back before returning,
 * including a chunk crossing the limit. Never consume the original twice. */
export async function readHandoffError(body: Readable): Promise<{ preview: string; body: Readable }> {
  const seen: Buffer[] = []
  let total = 0
  const it = body[Symbol.asyncIterator]()
  for (;;) {
    const part = await it.next()
    if (part.done) {
      const bytes = Buffer.concat(seen, total)
      return { preview: bytes.toString(), body: Readable.from([bytes]) }
    }
    const buf = Buffer.isBuffer(part.value) ? part.value : Buffer.from(part.value)
    seen.push(buf)
    total += buf.length
    if (total > MAX_PREVIEW) {
      const restored = Readable.from((async function* () {
        try {
          yield* seen
          for (;;) {
            const tail = await it.next()
            if (tail.done) break
            yield tail.value
          }
        } finally { body.destroy() }
      })())
      restored.once('close', () => body.destroy())
      return { preview: '', body: restored }
    }
  }
}
