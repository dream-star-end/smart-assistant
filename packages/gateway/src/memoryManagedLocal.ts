/**
 * Container-local managed Gemini Embedding 2 & Decision 2 proxy endpoints:
 *   - POST /internal/v3/memory-embed-local
 *   - POST /internal/v3/memory-decide-local
 *
 * OCV5-1729: Tool hosts, oc-memory CLI, and openclaude-memory MCP intentionally
 * do not receive plaintext `EMBEDDING_API_KEY`. The long-lived container gateway
 * holds the supervisor-assigned pooled Gemini key and proxies validated memory
 * embed/decision calls over loopback + raw gateway bearer token, without ever
 * exposing plaintext keys to model subprocesses or shell environments.
 *
 * Security posture matches `QMD_EMBED_LOCAL_PATH`:
 *   - Loopback-only (`isLoopbackRemoteAddress`)
 *   - Raw gateway bearer token required (`authorized`)
 *   - Not under `/api/*` so neither browser proxy nor external callers can reach it
 *   - Uses `directMemoryGeminiProvider()` / `directMemoryDecisionForEnv()` only,
 *     preventing any loopback self-recursion
 *   - Enforces `canEmbedMemoryText` on text inputs and never logs payloads or keys
 */
import { createLimitRegistry } from '@openclaude/kernel'
import { MEMORY_DECIDE_LOCAL_PATH, MEMORY_EMBED_LOCAL_PATH } from '@openclaude/protocol'
import {
  canEmbedMemoryText,
  directMemoryDecisionForEnv,
  directMemoryGeminiProvider,
  type EmbeddingKind,
  type MemoryDecision,
  type MemoryDecisionQuestion,
  type MemoryGeminiProvider,
  type MultimodalEmbeddingInput,
} from '@openclaude/storage'
import { isLoopbackRemoteAddress } from './v3CodexRelay.js'

export { MEMORY_DECIDE_LOCAL_PATH, MEMORY_EMBED_LOCAL_PATH }

const _lim = createLimitRegistry()
_lim.register({
  id: 'gateway.memory_managed_local.embed_max_body_bytes',
  domain: 'gateway.memory_managed_local',
  tier: 'L2_budget',
  unit: 'bytes',
  rationale: 'Bound loopback JSON payload size for managed Gemini text and multimodal media embedding requests (covers 20 MiB raw file Base64 overhead)',
  onHit: 'fail_loud',
  owner: 'gateway',
  value: 32 * 1024 * 1024,
})
_lim.register({
  id: 'gateway.memory_managed_local.decide_max_body_bytes',
  domain: 'gateway.memory_managed_local',
  tier: 'L2_budget',
  unit: 'bytes',
  rationale: 'Bound loopback JSON payload size for managed Gemini Decision 2 requests',
  onHit: 'fail_loud',
  owner: 'gateway',
  value: 256 * 1024,
})
_lim.register({
  id: 'gateway.memory_managed_local.embed_max_batch_size',
  domain: 'gateway.memory_managed_local',
  tier: 'L2_budget',
  unit: 'items',
  rationale: 'Match Gemini batchEmbedContents upper bound per loopback request',
  onHit: 'fail_loud',
  owner: 'gateway',
  value: 100,
})
_lim.register({
  id: 'gateway.memory_managed_local.embed_max_text_chars',
  domain: 'gateway.memory_managed_local',
  tier: 'L2_budget',
  unit: 'chars',
  rationale: 'Bound individual memory text length forwarded to managed Gemini embedding',
  onHit: 'fail_loud',
  owner: 'gateway',
  value: 16_384,
})

export const MEMORY_EMBED_LOCAL_MAX_BODY_BYTES = _lim.resolve(
  'gateway.memory_managed_local.embed_max_body_bytes',
)
export const MEMORY_DECIDE_LOCAL_MAX_BODY_BYTES = _lim.resolve(
  'gateway.memory_managed_local.decide_max_body_bytes',
)
const EMBED_MAX_BATCH_SIZE = _lim.resolve('gateway.memory_managed_local.embed_max_batch_size')
const EMBED_MAX_TEXT_CHARS = _lim.resolve('gateway.memory_managed_local.embed_max_text_chars')

export interface MemoryManagedLocalRequest {
  method: string
  remoteAddress: string | null | undefined
  /** Gateway token check performed by pre-auth dispatcher. */
  authorized: boolean
  signal?: AbortSignal
  readBody: () => Promise<string>
}

export interface MemoryManagedLocalResult {
  status: number
  retryAfterMs?: number
  body: Record<string, unknown>
}

export interface MemoryEmbedLocalDeps {
  getProvider?: () => MemoryGeminiProvider | null
}

export interface MemoryDecideLocalDeps {
  getDecision?: () => MemoryDecision | null
}

function err(status: number, code: string, message: string): MemoryManagedLocalResult {
  return { status, body: { error: { code, message } } }
}

function embedFailure(cause: unknown, message: string): MemoryManagedLocalResult {
  const failure = cause as { status?: unknown; retryAfterMs?: unknown } | null
  if (failure?.status !== 429) return err(502, 'EMBED_FAILED', message)
  const { retryAfterMs } = failure
  const valid = typeof retryAfterMs === 'number' && Number.isSafeInteger(retryAfterMs) && retryAfterMs > 0
  return { status: 429, body: {}, ...(valid ? { retryAfterMs } : {}) }
}

function checkGate(req: MemoryManagedLocalRequest): MemoryManagedLocalResult | null {
  if (req.method !== 'POST') return err(405, 'METHOD_NOT_ALLOWED', 'POST required')
  if (!isLoopbackRemoteAddress(req.remoteAddress)) {
    return err(403, 'FORBIDDEN', 'managed memory endpoint is loopback-only')
  }
  if (!req.authorized) return err(401, 'UNAUTHORIZED', 'gateway token required')
  return null
}

async function parseJsonObject(
  readBody: () => Promise<string>,
): Promise<{ ok: true; body: Record<string, unknown> } | { ok: false; result: MemoryManagedLocalResult }> {
  let raw: string
  try {
    raw = await readBody()
  } catch (readErr: unknown) {
    const msg = readErr instanceof Error ? readErr.message : String(readErr)
    const status = msg.includes('too large') ? 413 : 400
    return { ok: false, result: err(status, 'INVALID_BODY', 'request body invalid or too large') }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return { ok: false, result: err(400, 'INVALID_JSON', 'request body must be valid JSON') }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, result: err(400, 'INVALID_BODY', 'request body must be a JSON object') }
  }
  return { ok: true, body: parsed as Record<string, unknown> }
}

function parseKind(raw: unknown): EmbeddingKind | null {
  if (raw === undefined || raw === 'document') return 'document'
  if (raw === 'query') return 'query'
  return null
}

function parseMultimodalInputs(raw: unknown): MultimodalEmbeddingInput[] | null {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > EMBED_MAX_BATCH_SIZE) return null
  const out: MultimodalEmbeddingInput[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return null
    const row = item as Record<string, unknown>
    if (row.title !== undefined && (typeof row.title !== 'string' || row.title.length > 512)) return null
    if (!Array.isArray(row.parts) || row.parts.length === 0 || row.parts.length > 16) return null
    const parts: MultimodalEmbeddingInput['parts'] = []
    let hasInlineData = false
    for (const part of row.parts) {
      if (!part || typeof part !== 'object' || Array.isArray(part)) return null
      const p = part as Record<string, unknown>
      if (typeof p.text === 'string') {
        if (p.text.length === 0 || p.text.length > EMBED_MAX_TEXT_CHARS) return null
        parts.push({ text: p.text })
      } else if (p.inlineData && typeof p.inlineData === 'object' && !Array.isArray(p.inlineData)) {
        const inline = p.inlineData as Record<string, unknown>
        if (
          typeof inline.mimeType !== 'string' ||
          !inline.mimeType.trim() ||
          inline.mimeType.length > 128 ||
          typeof inline.data !== 'string' ||
          !inline.data.length
        ) {
          return null
        }
        hasInlineData = true
        parts.push({ inlineData: { mimeType: inline.mimeType, data: inline.data } })
      } else {
        return null
      }
    }
    if (!hasInlineData) {
      for (const part of parts) {
        if ('text' in part && !canEmbedMemoryText(part.text)) return null
      }
    }
    out.push({ parts, ...(typeof row.title === 'string' ? { title: row.title } : {}) })
  }
  return out
}

export async function handleMemoryEmbedLocal(
  req: MemoryManagedLocalRequest,
  deps: MemoryEmbedLocalDeps = {},
): Promise<MemoryManagedLocalResult> {
  const denied = checkGate(req)
  if (denied) return denied

  const parsed = await parseJsonObject(req.readBody)
  if (!parsed.ok) return parsed.result
  req.signal?.throwIfAborted()
  const { body } = parsed

  const kind = parseKind(body.kind)
  if (!kind) return err(400, 'INVALID_KIND', 'kind must be "query" or "document"')

  const provider = (deps.getProvider ?? directMemoryGeminiProvider)()
  if (!provider) {
    return err(503, 'PROVIDER_UNAVAILABLE', 'managed memory embedder unavailable')
  }

  const hasTexts = body.texts !== undefined
  const hasInputs = body.inputs !== undefined
  if (hasTexts === hasInputs) {
    return err(400, 'INVALID_PAYLOAD', 'provide exactly one of "texts" or "inputs"')
  }

  if (hasTexts) {
    if (!Array.isArray(body.texts) || body.texts.length === 0 || body.texts.length > EMBED_MAX_BATCH_SIZE) {
      return err(400, 'INVALID_TEXTS', `texts must be a non-empty array of at most ${EMBED_MAX_BATCH_SIZE} strings`)
    }
    const texts: string[] = []
    for (const item of body.texts) {
      if (typeof item !== 'string' || item.length === 0 || item.length > EMBED_MAX_TEXT_CHARS) {
        return err(400, 'INVALID_TEXT', `each text must be 1..${EMBED_MAX_TEXT_CHARS} chars`)
      }
      if (!canEmbedMemoryText(item)) {
        return err(400, 'SENSITIVE_TEXT_REJECTED', 'text rejected by memory embedding policy')
      }
      texts.push(item)
    }
    try {
      const vectors = await provider.embed(texts, kind, req.signal)
      return {
        status: 200,
        body: {
          modelId: provider.modelId,
          dimensions: provider.dimensions,
          backendId: provider.backendId,
          vectors: vectors.map((v) => Array.from(v)),
        },
      }
    } catch (cause) {
      return embedFailure(cause, 'managed memory embedding upstream failed')
    }
  }

  const inputs = parseMultimodalInputs(body.inputs)
  if (!inputs) {
    return err(400, 'INVALID_INPUTS', 'multimodal inputs invalid or rejected by policy')
  }
  try {
    const vectors = await provider.embedMultimodal(inputs, kind, req.signal)
    return {
      status: 200,
      body: {
        modelId: provider.modelId,
        dimensions: provider.dimensions,
        backendId: provider.backendId,
        vectors: vectors.map((v) => Array.from(v)),
      },
    }
  } catch (cause) {
    return embedFailure(cause, 'managed memory multimodal embedding upstream failed')
  }
}

export async function handleMemoryDecideLocal(
  req: MemoryManagedLocalRequest,
  deps: MemoryDecideLocalDeps = {},
): Promise<MemoryManagedLocalResult> {
  const denied = checkGate(req)
  if (denied) return denied

  const parsed = await parseJsonObject(req.readBody)
  if (!parsed.ok) return parsed.result
  req.signal?.throwIfAborted()
  const { body } = parsed

  if (
    typeof body.input !== 'string' ||
    !body.questions ||
    typeof body.questions !== 'object' ||
    Array.isArray(body.questions)
  ) {
    return err(400, 'INVALID_PAYLOAD', 'input string and questions object required')
  }

  const decide = (deps.getDecision ?? directMemoryDecisionForEnv)()
  if (!decide) {
    return err(503, 'PROVIDER_UNAVAILABLE', 'managed memory decision unavailable')
  }

  const answers = await decide(
    body.input,
    body.questions as Record<string, MemoryDecisionQuestion>,
    req.signal,
  )
  return {
    status: 200,
    body: { answers },
  }
}
