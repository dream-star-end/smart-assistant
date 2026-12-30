import { isRecord } from '@openclaude/kernel'
import { GEMINI_DECISION_2_MODEL, GEMINI_MEDIA_EVIDENCE_MODEL } from '@openclaude/protocol/engineModels'
import {
  GEMINI_EMBEDDING_2_DIMENSIONS, GEMINI_EMBEDDING_2_MODEL, GEMINI_EMBEDDING_BASE_URL,
  GEMINI_EMBEDDING_BATCH_SIZE, MEDIA_DEFAULT_MAX_FILE_BYTES,
  canEmbedMemoryText, mediaEvidenceRequest, memoryQuestions,
} from '@openclaude/storage'
import { sendMemoryJson } from '../transport/memoryGemini.js'
import { parseRetryAfterMs } from '../types/poolOutcome.js'
import { withMemoryGemini } from './memoryPool.js'

type Operation = 'embed' | 'batch' | 'decision' | 'evidence'
type Result = { status: number; body: unknown; retryAfterMs?: number }
const embedModel = `models/${GEMINI_EMBEDDING_2_MODEL}`

function inline(data: unknown): data is string {
  return typeof data === 'string' && data.length > 0 && data.length % 4 === 0 &&
    data.length <= Math.ceil(MEDIA_DEFAULT_MAX_FILE_BYTES / 3) * 4 && /^[A-Za-z0-9+/]+={0,2}$/.test(data)
}

// Accept only generated embedding parts, not URLs, tools or custom model paths.
function validPart(part: unknown) {
  if (!isRecord(part) || Object.keys(part).length !== 1) return false
  if (typeof part.text === 'string') return !!part.text.trim()
  const blob = part.inline_data
  return isRecord(blob) && Object.keys(blob).length === 2 && typeof blob.mime_type === 'string' &&
    /^(image\/(png|jpeg)|audio\/(mpeg|wav|ogg|mp4)|video\/(mp4|quicktime)|application\/pdf)$/.test(blob.mime_type) &&
    inline(blob.data)
}

function validEmbedding(row: unknown) {
  if (!isRecord(row) || Object.keys(row).length !== 3 || row.model !== embedModel ||
    row.output_dimensionality !== GEMINI_EMBEDDING_2_DIMENSIONS || !isRecord(row.content) ||
    Object.keys(row.content).length !== 1) return false
  const parts = row.content.parts
  return Array.isArray(parts) && parts.length > 0 && parts.length <= 16 && parts.every(validPart)
}

function operation(op: Operation, payload: unknown) {
  if (!isRecord(payload)) return
  switch (op) {
    case 'embed':
      if (validEmbedding(payload)) return { path: `${embedModel}:embedContent`, body: payload }
      return
    case 'batch': {
      const requests = payload.requests
      if (Object.keys(payload).length === 1 && Array.isArray(requests) && requests.length &&
        requests.length <= GEMINI_EMBEDDING_BATCH_SIZE && requests.every(validEmbedding))
        return { path: `${embedModel}:batchEmbedContents`, body: { requests } }
      return
    }
    case 'decision': {
      const input = payload.input
      if (Object.keys(payload).length !== 2 || typeof input !== 'string' ||
        input.length > 4096 || !canEmbedMemoryText(input)) return
      const questions = memoryQuestions(payload.questions)
      if (questions) return { path: 'decisions', body: { model: GEMINI_DECISION_2_MODEL, input, questions } }
      return
    }
    case 'evidence': {
      const { kind, mimeType, data } = payload
      if (Object.keys(payload).length !== 3 || typeof kind !== 'string' ||
        typeof mimeType !== 'string' || !inline(data)) return
      const body = mediaEvidenceRequest(kind, mimeType, data)
      if (body) return { path: `models/${GEMINI_MEDIA_EVIDENCE_MODEL}:generateContent`, body }
    }
  }
}

async function failure(response: Response): Promise<Result> {
  const { status } = response
  const delay = status === 429 ? parseRetryAfterMs(response.headers.get('retry-after'), new Date()) : null
  void response.body?.cancel().catch(() => undefined)
  return { status: status >= 400 && status <= 599 ? status : 502, body: null, retryAfterMs: delay ?? undefined }
}

export async function runMemoryRequest(
  userId: string, op: Operation, payload: unknown, signal: AbortSignal,
): Promise<Result> {
  const request = operation(op, payload)
  if (!request) return { status: 400, body: null }
  const target = `${GEMINI_EMBEDDING_BASE_URL}/${request.path}`
  const serialized = JSON.stringify(request.body)
  const response = await withMemoryGemini(userId, signal, key => sendMemoryJson(target, serialized, signal, key))
  if (!response.ok || signal.aborted) return failure(response)
  const raw: unknown = await response.json().catch(() => null)
  const field = { embed: 'embedding', batch: 'embeddings', decision: 'answers', evidence: 'candidates' }[op]
  if (!isRecord(raw) || !Object.hasOwn(raw, field)) return { status: 502, body: null }
  // The existing consumer still validates dimensions, answers and evidence.
  return { status: 200, body: { [field]: raw[field] } }
}
