import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, it } from 'node:test'
import {
  GEMINI_EMBEDDING_2_DIMENSIONS,
  GEMINI_EMBEDDING_2_MODEL,
  type MemoryGeminiProvider,
} from '@openclaude/storage'
import {
  MarkdownHybridIndex,
  type MarkdownHybridEmbedder,
  type MarkdownSourceDocument,
} from '../markdownHybridIndex.js'

const tempDir = mkdtempSync(join(tmpdir(), 'oc-md-e5-fallback-'))
after(() => rmSync(tempDir, { recursive: true, force: true }))

function unitVec(dim: number, index: number): Float32Array {
  const vec = new Float32Array(dim)
  vec[index % dim] = 1
  return vec
}

describe('MarkdownHybridIndex lazy E5 fallback & cold-start coverage (OCV5-1729)', () => {
  it('falls back to local E5 instead of pure BM25 when Gemini fails, and skips E5 when Gemini covers all chunks', async () => {
    const dbPath = join(tempDir, 'fallback.db')
    let e5QueryCalls = 0
    const localE5: MarkdownHybridEmbedder = {
      modelId: 'local-onnx:multilingual-e5-small-q8:fixture',
      dimensions: 384,
      async embed(texts, kind) {
        if (kind === 'query') e5QueryCalls++
        return texts.map((text) => unitVec(384, text.includes('azure-beacon') || kind === 'query' ? 0 : 1))
      },
    }

    const index = new MarkdownHybridIndex({ dbPath, embedder: localE5 })
    try {
      const docs: MarkdownSourceDocument[] = [
        { path: 'alpha.md', label: 'Harbor', content: 'The azure-beacon guides ships safely.' },
        { path: 'beta.md', label: 'Orchard', content: 'Fresh orchard fruit harvest notes.' },
      ]
      await index.syncDocuments('core', docs)

      let failCloud = true
      const cloudProvider: MemoryGeminiProvider = {
        providerId: 'gemini',
        modelId: GEMINI_EMBEDDING_2_MODEL,
        dimensions: GEMINI_EMBEDDING_2_DIMENSIONS,
        backendId: 'generativelanguage.googleapis.com',
        maxBatchSize: 100,
        async embed(texts) {
          if (failCloud) throw new Error('simulated 429')
          return texts.map((text) =>
            unitVec(GEMINI_EMBEDDING_2_DIMENSIONS, text.includes('azure-beacon') || text.includes('sea tower') ? 0 : 1),
          )
        },
        async embedMultimodal() {
          throw new Error('not used')
        },
      }

      // Paraphrase query with ZERO BM25 token overlap with "azure-beacon":
      // only vector recall can find alpha.md!
      const fallbackRes = await index.search('core', 'sea tower', {
        sourceSnapshot: docs,
        gemini: { provider: cloudProvider, current: async () => true },
      })
      assert.equal(e5QueryCalls, 1, 'local E5 must be lazily invoked when Gemini fails')
      assert.equal(fallbackRes.vectorEnabled, true)
      assert.equal(fallbackRes.semanticBackend, 'local-onnx')
      assert.equal(fallbackRes.fallbackReason, null)
      assert.equal(fallbackRes.hits[0]?.path, 'alpha.md')

      // Once Gemini recovers and embeds all 2 chunks (incomplete=false), E5 must NOT be called.
      failCloud = false
      const cloudRes = await index.search('core', 'sea tower', {
        sourceSnapshot: docs,
        gemini: { provider: cloudProvider, current: async () => true },
      })
      assert.equal(e5QueryCalls, 1, 'local E5 must stay idle when Gemini covers 100% of chunks')
      assert.equal(cloudRes.semanticBackend, GEMINI_EMBEDDING_2_MODEL)
      assert.equal(cloudRes.cloudEmbedded, 2)
      assert.equal(cloudRes.hits[0]?.path, 'alpha.md')
    } finally {
      index.close()
    }
  })

  it('does not mask unindexed tail chunks during cold start when corpus exceeds one Gemini page', async () => {
    const dbPath = join(tempDir, 'cold-start.db')
    let e5QueryCalls = 0
    const localE5: MarkdownHybridEmbedder = {
      modelId: 'local-onnx:multilingual-e5-small-q8:fixture',
      dimensions: 384,
      async embed(texts, kind) {
        if (kind === 'query') e5QueryCalls++
        return texts.map((text) => unitVec(384, text.includes('tail-secret-lantern') || kind === 'query' ? 0 : 1))
      },
    }

    const index = new MarkdownHybridIndex({ dbPath, embedder: localE5 })
    try {
      const docs: MarkdownSourceDocument[] = []
      for (let i = 0; i < 70; i++) {
        docs.push({
          path: `note-${String(i).padStart(3, '0')}.md`,
          label: `Note ${i}`,
          content: i === 69 ? 'The tail-secret-lantern shines at midnight.' : `Routine filler entry number ${i}.`,
        })
      }
      await index.syncDocuments('core', docs)

      const cloudProvider: MemoryGeminiProvider = {
        providerId: 'gemini',
        modelId: GEMINI_EMBEDDING_2_MODEL,
        dimensions: GEMINI_EMBEDDING_2_DIMENSIONS,
        backendId: 'generativelanguage.googleapis.com',
        maxBatchSize: 100,
        async embed(texts, kind) {
          return texts.map((text) =>
            unitVec(GEMINI_EMBEDDING_2_DIMENSIONS, kind === 'query' || text.includes('tail-secret-lantern') ? 0 : 2),
          )
        },
        async embedMultimodal() {
          throw new Error('not used')
        },
      }

      // First cold search embeds the first 64 chunks in Gemini (note-069 is uncovered),
      // yet E5 supplementation must still recall note-069.md on the very first search!
      const first = await index.search('core', 'midnight light', {
        sourceSnapshot: docs,
        gemini: { provider: cloudProvider, current: async () => true },
      })
      assert.equal(first.cloudEmbedded, 64)
      assert.equal(e5QueryCalls, 1)
      assert.equal(first.hits[0]?.path, 'note-069.md')

      // Second search embeds the remaining 6 chunks -> 100% covered -> E5 not called!
      const second = await index.search('core', 'midnight light', {
        sourceSnapshot: docs,
        gemini: { provider: cloudProvider, current: async () => true },
      })
      assert.equal(second.cloudEmbedded, 6)
      assert.equal(e5QueryCalls, 1)
      assert.equal(second.hits[0]?.path, 'note-069.md')
    } finally {
      index.close()
    }
  })

  it('backfills empty local E5 vectors on cold search and calibrates E5 vs Gemini lanes independently', async () => {
    const { selectHybridSemanticFiles } = await import('../markdownHybridIndex.js')
    const dbPath = join(tempDir, 'cold-backfill-and-calibration.db')
    const e5Vec = (cos: number): Float32Array => {
      const v = new Float32Array(384)
      v[0] = cos
      v[1] = Math.sqrt(Math.max(0, 1 - cos * cos))
      return v
    }
    const localE5: MarkdownHybridEmbedder = {
      modelId: 'local-onnx:multilingual-e5-small-q8:fixture',
      dimensions: 384,
      async embed(texts, kind) {
        if (kind === 'query') return texts.map(() => e5Vec(1))
        return texts.map((text) => {
          if (text.includes('tail-true-match')) return e5Vec(0.92)
          if (text.includes('tail-e5-noise')) return e5Vec(0.78)
          return e5Vec(0.2)
        })
      },
    }

    const index = new MarkdownHybridIndex({ dbPath, embedder: localE5 })
    try {
      const docs: MarkdownSourceDocument[] = []
      for (let i = 0; i < 66; i++) {
        docs.push({
          path: `doc-${String(i).padStart(3, '0')}.md`,
          label: `Doc ${i}`,
          content:
            i === 64
              ? 'Unrelated filler tail-e5-noise entry.'
              : i === 65
                ? 'Important preference tail-true-match entry.'
                : `Routine filler entry ${i}.`,
        })
      }
      // Sync with enableVectors=false first so md_chunks_vec starts completely empty!
      await index.syncDocuments('core', docs, { enableVectors: false })

      const cloudProvider: MemoryGeminiProvider = {
        providerId: 'gemini',
        modelId: GEMINI_EMBEDDING_2_MODEL,
        dimensions: GEMINI_EMBEDDING_2_DIMENSIONS,
        backendId: 'generativelanguage.googleapis.com',
        maxBatchSize: 100,
        async embed(texts, kind) {
          return texts.map(() => unitVec(GEMINI_EMBEDDING_2_DIMENSIONS, kind === 'query' ? 0 : 2))
        },
        async embedMultimodal() {
          throw new Error('not used')
        },
      }

      // Cold search must lazily backfill E5 vectors from sourceSnapshot and find doc-065.md (0.92)
      // while NEVER admitting doc-064.md (E5 0.78 noise) under Gemini's 0.60 floor!
      const res = await index.search('core', '中文偏好查询', {
        sourceSnapshot: docs,
        gemini: { provider: cloudProvider, current: async () => true },
      })
      assert.equal(res.hits[0]?.path, 'doc-065.md')
      assert.equal(res.hits[0]?.vecModelId, localE5.modelId)
      const admitted = selectHybridSemanticFiles('中文偏好查询', res.hits, res.modelId)
      assert.deepEqual(
        admitted.map((h) => h.path),
        ['doc-065.md'],
      )
      assert.ok(!admitted.some((h) => h.path === 'doc-064.md'), '0.78 E5 noise must not pass Gemini 0.60 floor')
    } finally {
      index.close()
    }
  })
})
