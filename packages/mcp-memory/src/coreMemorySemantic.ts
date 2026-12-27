import {
  localSemanticEnabled,
  localRerankEnabled,
  semanticMasterBase,
  readContainerToken,
} from './memoryRuntimeSettings.js'
import { postSemanticBatch } from './transport/memoryHttp.js'
import {
  type CoreMemoryChunk,
  type CoreMemoryDocument,
  type CoreMemoryRemoteRank,
  type CoreMemorySemanticFile,
  type CoreMemorySemanticOptions,
  selectSemanticFiles,
} from './coreMemorySemanticShared.js'

export {
  type CoreMemoryChunk,
  type CoreMemoryDocument,
  type CoreMemorySemanticFile,
  type CoreMemorySemanticOptions,
  selectSemanticFiles,
}

type RemoteRank = CoreMemoryRemoteRank

const CHUNK_LENGTH = 320
const CHUNK_OVERLAP = 48
const LABEL_LENGTH = 120
const BATCH_SIZE = 48
const REQUEST_TIMEOUT_MS = 45_000

function endAtNaturalBoundary(content: string, start: number): number {
  const hardEnd = Math.min(content.length, start + CHUNK_LENGTH)
  if (hardEnd === content.length) return hardEnd
  const minEnd = start + Math.floor(CHUNK_LENGTH * 0.55)
  const window = content.slice(minEnd, hardEnd)
  let relative = -1
  for (const boundary of ['\n\n', '\n', '。', '！', '？', '. ', '! ', '? ']) {
    relative = Math.max(relative, window.lastIndexOf(boundary))
  }
  let end = relative >= 0 ? minEnd + relative + 1 : hardEnd
  if (end > start && /[\uD800-\uDBFF]/u.test(content[end - 1] ?? '')) end--
  return end
}

/** Natural-boundary overlapping chunks, without a total file/chunk cap. */
export function chunkCoreMemoryDocuments(documents: CoreMemoryDocument[]): CoreMemoryChunk[] {
  const chunks: CoreMemoryChunk[] = []
  for (const document of documents) {
    if (!document.content.trim()) continue
    let start = 0
    while (start < document.content.length) {
      const end = endAtNaturalBoundary(document.content, start)
      const body = document.content.slice(start, end).trim()
      if (body) {
        chunks.push({
          id: String(chunks.length),
          path: document.path,
          start,
          text: `${document.label.slice(0, LABEL_LENGTH)}\n${body}`,
        })
      }
      if (end >= document.content.length) break
      start = Math.max(start + 1, end - CHUNK_OVERLAP)
    }
  }
  return chunks
}

function postJson(url: string, token: string, body: string, signal?: AbortSignal) {
  return postSemanticBatch(url, token, body, REQUEST_TIMEOUT_MS, signal)
}

async function rankViaMasterRelay(
  query: string,
  documents: CoreMemoryDocument[],
  base: string,
  token: string,
  post: typeof postJson,
  signal?: AbortSignal,
): Promise<CoreMemorySemanticFile[] | null> {
  const chunks = chunkCoreMemoryDocuments(documents)
  if (chunks.length === 0) return []
  const rankedChunks: RemoteRank[] = []
  try {
    for (let at = 0; at < chunks.length; at += BATCH_SIZE) {
      signal?.throwIfAborted()
      const batch = chunks.slice(at, at + BATCH_SIZE)
      const response = await post(
        `${base.replace(/\/+$/, '')}/internal/v3/core-memory-rank`,
        token,
        JSON.stringify({
          query,
          documents: batch.map((chunk) => ({ id: chunk.id, text: chunk.text })),
        }),
        signal,
      )
      if (response.statusCode < 200 || response.statusCode >= 300) return null
      const parsed = JSON.parse(response.body) as {
        ok?: boolean
        ranked?: unknown
      }
      if (!parsed.ok || !Array.isArray(parsed.ranked) || parsed.ranked.length !== batch.length) {
        return null
      }
      const expected = new Set(batch.map((chunk) => chunk.id))
      for (const raw of parsed.ranked) {
        if (!raw || typeof raw !== 'object') return null
        const item = raw as Record<string, unknown>
        if (
          typeof item.id !== 'string' ||
          typeof item.score !== 'number' ||
          !Number.isFinite(item.score) ||
          !expected.delete(item.id)
        ) {
          return null
        }
        rankedChunks.push({ id: item.id, score: item.score })
      }
      if (expected.size !== 0) return null
    }
    return selectSemanticFiles(query, chunks, rankedChunks)
  } catch {
    return null
  }
}

function localSemanticRequested(options: CoreMemorySemanticOptions): boolean {
  if (options.localEmbed || options.localLlmRerank) return true
  return (
    localSemanticEnabled() ||
    localRerankEnabled()
  )
}

/**
 * Rank every current safe chunk through the first-party master. Any failed or
 * malformed batch discards the whole semantic pass so callers use keyword-only
 * results rather than a misleading partial ranking.
 *
 * When master is not configured, an explicit personal-edition local embedding
 * or LLM rerank may run instead. That path is opt-in and fail-closed (null).
 */
export async function rankCoreMemorySemantically(
  query: string,
  documents: CoreMemoryDocument[],
  options: CoreMemorySemanticOptions = {},
): Promise<CoreMemorySemanticFile[] | null> {
  const base = (options.baseUrl ?? semanticMasterBase())?.trim()
  const token = options.token ?? readContainerToken()
  if (base && token) {
    return rankViaMasterRelay(query, documents, base, token, options.postImpl ?? postJson, options.signal)
  }
  if (!localSemanticRequested(options)) return null
  try {
    const { rankCoreMemoryLocally } = await import('./coreMemoryLocalSemantic.js')
    options.signal?.throwIfAborted()
    return await rankCoreMemoryLocally(query, documents, options)
  } catch {
    return null
  }
}
