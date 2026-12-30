import type { MultimodalEmbeddingInput, MultimodalEmbeddingProvider } from './embedding.js'
import type { MediaChunk } from './mediaChunker.js'
import type { MediaWrite } from './mediaIndexLease.js'

/** Bound aggregate request size, not just the size of an individual file.
 * A long recording must not become a single, oversized JSON payload. */
export async function embedChunks(
  provider: MultimodalEmbeddingProvider, chunks: MediaChunk[], lease: MediaWrite, signal?: AbortSignal,
) {
  const vectors: Float32Array[] = []
  for (let i = 0; i < chunks.length;) {
    const batch: MultimodalEmbeddingInput[] = []
    let size = 0
    do {
      const chunk = chunks[i]!
      if (batch.length && size + chunk.data.length > 12 * 1024 * 1024) break
      size += chunk.data.length
      batch.push({ parts: [{ inlineData: { mimeType: chunk.mimeType, data: chunk.data.toString('base64') } }] })
      i++
    } while (i < chunks.length && batch.length < 16)
    if (!await lease.allowed()) return null
    const outputs = await provider.embedMultimodal(batch, 'document', signal)
    if (outputs.length !== batch.length) return []
    vectors.push(...outputs)
  }
  return vectors
}

export async function embedMediaQuery(
  provider: MultimodalEmbeddingProvider, query: string, image?: { mimeType: string; data: Buffer }, signal?: AbortSignal,
) {
  if (!image) return provider.embed([query], 'query', signal)
  if (!['image/png', 'image/jpeg'].includes(image.mimeType) || !image.data.length ||
    image.data.length > 20 * 1024 * 1024) return []
  const inlineData = { mimeType: image.mimeType, data: image.data.toString('base64') }
  const parts = query ? [{ text: query }, { inlineData }] : [{ inlineData }]
  return provider.embedMultimodal([{ parts }], 'query', signal)
}
