export interface CoreMemoryDocument {
  path: string
  label: string
  size: number
  content: string
}

export interface CoreMemoryChunk {
  id: string
  path: string
  start: number
  text: string
}

export interface CoreMemorySemanticFile {
  path: string
  score: number
  start: number
}

export interface CoreMemoryRemoteRank {
  id: string
  score: number
}

export interface CoreMemorySemanticOptions {
  /** Interactive search cancellation. Deep searches keep native deadlines. */
  signal?: AbortSignal
  baseUrl?: string
  token?: string
  postImpl?: (
    url: string,
    token: string,
    body: string,
    signal?: AbortSignal,
  ) => Promise<{ statusCode: number; body: string }>
  /**
   * Personal-edition local rank timeout in ms. Master relay ignores this and
   * keeps its own 45s transport timeout. Local default is 3800ms (clamped
   * 200..5000) so a cold TLS handshake to DashScope can finish; this pass
   * only runs when BM25 strong hits are empty.
   */
  timeoutMs?: number
  /**
   * Test seam for local embedding rank. Production uses EMBEDDING_* only when
   * OPENCLAUDE_CORE_MEMORY_LOCAL_SEMANTIC is explicitly enabled.
   */
  localEmbed?: (texts: string[]) => Promise<ArrayLike<number>[]>
  /**
   * Test seam for local LLM rerank. Production uses OPENCLAUDE_CORE_MEMORY_LLM_*
   * only when OPENCLAUDE_CORE_MEMORY_LLM_RERANK is explicitly enabled.
   */
  localLlmRerank?: (
    query: string,
    documents: Array<{ id: string; text: string }>,
  ) => Promise<Array<{ id: string; score: number }>>
}

function hasCjk(query: string): boolean {
  return /[\u3400-\u9fff]/u.test(query)
}

/**
 * Calibrated q8 no-match gate. Margin is computed only after aggregation by
 * different files, so a single file or two overlapping chunks in one file do
 * not manufacture ambiguity.
 */
export function selectSemanticFiles(
  query: string,
  chunks: CoreMemoryChunk[],
  rankedChunks: CoreMemoryRemoteRank[],
): CoreMemorySemanticFile[] {
  const chunkById = new Map(chunks.map((chunk) => [chunk.id, chunk]))
  const byFile = new Map<string, CoreMemorySemanticFile>()
  for (const ranked of rankedChunks) {
    if (!Number.isFinite(ranked.score)) continue
    const chunk = chunkById.get(ranked.id)
    if (!chunk) continue
    const current = byFile.get(chunk.path)
    if (!current || ranked.score > current.score) {
      byFile.set(chunk.path, {
        path: chunk.path,
        score: ranked.score,
        start: chunk.start,
      })
    }
  }
  const files = [...byFile.values()].sort(
    (a, b) => b.score - a.score || a.path.localeCompare(b.path),
  )
  const top = files[0]
  if (!top) return []
  const second = files[1]
  const cjk = hasCjk(query)
  if (!second) return top.score >= (cjk ? 0.87 : 0.82) ? [top] : []

  const margin = top.score - second.score
  if (cjk) {
    // Very strong independent matches may legitimately span multiple Core
    // files. The lower calibrated band is accepted only when it clearly wins,
    // and returns just that winning file rather than adding weak neighbors.
    if (top.score >= 0.89) return files.filter((file) => file.score >= 0.89)
    return top.score >= 0.865 && margin >= 0.015 ? [top] : []
  }
  return top.score >= 0.82 && margin >= 0.015 ? [top] : []
}
