import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, test } from 'node:test'
import {
  DEFAULT_QMD_EMBEDDING_DIMENSIONS,
  MarkdownHybridIndex,
  type MarkdownHybridEmbedder,
} from '../markdownHybridIndex.js'

const home = mkdtempSync(join(tmpdir(), 'oc-p0-qmd-'))
process.env.OPENCLAUDE_HOME = home

after(() => {
  try {
    rmSync(home, { recursive: true, force: true })
  } catch {
    // Best-effort cleanup.
  }
})

function makeUnitVec(seed: number): Float32Array {
  const vec = new Float32Array(DEFAULT_QMD_EMBEDDING_DIMENSIONS)
  vec[seed % DEFAULT_QMD_EMBEDDING_DIMENSIONS] = 1
  return vec
}

function createRecordingEmbedder(modelId = 'mock:batch-384d-v1') {
  const batchSizes: number[] = []
  const embedder: MarkdownHybridEmbedder = {
    modelId,
    dimensions: DEFAULT_QMD_EMBEDDING_DIMENSIONS,
    async embed(texts: string[], kind: 'query' | 'document'): Promise<Float32Array[]> {
      if (kind === 'document') {
        batchSizes.push(texts.length)
      }
      return texts.map((_t, i) => makeUnitVec(i))
    },
  }
  return { embedder, batchSizes }
}

describe('P0 QMD hardening: bm25 weights and vector backfill batching', () => {
  test('bm25 uses 5-column weights so heading_path (2.0) outranks content (1.0)', async () => {
    const dbPath = join(home, 'bm25-weights.db')
    const index = new MarkdownHybridIndex({ dbPath })
    try {
      await index.syncDocuments(
        'core:bm25',
        [
          {
            path: '/mem/body-match.md',
            label: 'doc-a',
            mtimeMs: 1,
            content: '# 常规背景\n\n这里记录日常运维与蓝鲸协议说明文字。',
          },
          {
            path: '/mem/heading-match.md',
            label: 'doc-b',
            mtimeMs: 1,
            content: '# 蓝鲸协议\n\n这里记录日常运维与常规背景说明文字。',
          },
        ],
        { enableVectors: false },
      )

      const res = await index.search('core:bm25', '蓝鲸协议', { enableVectors: false })
      assert.equal(res.hits.length, 2)
      assert.equal(res.hits[0]?.path, '/mem/heading-match.md')
      assert.equal(res.hits[1]?.path, '/mem/body-match.md')
      assert.ok(
        (res.hits[0]?.bm25Score ?? 0) > (res.hits[1]?.bm25Score ?? 0),
        `expected heading bm25Score (${res.hits[0]?.bm25Score}) > body bm25Score (${res.hits[1]?.bm25Score})`,
      )
    } finally {
      index.close()
    }
  })

  test('syncDocuments checks vector backfill with one GROUP BY query instead of N+1', async () => {
    const dbPath = join(home, 'backfill-nplus1.db')
    const docs = Array.from({ length: 5 }, (_, i) => ({
      path: `/mem/doc-${i}.md`,
      label: `文档${i}`,
      mtimeMs: 100 + i,
      content: `# 标题${i}\n\n正文内容第${i}篇。`,
    }))

    const ftsOnlyIndex = new MarkdownHybridIndex({ dbPath })
    await ftsOnlyIndex.syncDocuments('core:bf', docs, { enableVectors: false })
    ftsOnlyIndex.close()

    const mock = createRecordingEmbedder('mock:bf-384d-v1')
    const index = new MarkdownHybridIndex({ dbPath, embedder: mock.embedder })
    try {
      const db = (index as unknown as { db: { prepare: (sql: string) => unknown } }).db
      const origPrepare = db.prepare.bind(db)
      const preparedSqls: string[] = []
      db.prepare = (sql: string) => {
        preparedSqls.push(sql)
        return origPrepare(sql)
      }

      const first = await index.syncDocuments('core:bf', docs)
      const backfillSqls = preparedSqls.filter((s) => s.includes('embedded_model !='))
      assert.equal(backfillSqls.length, 1, 'expected exactly 1 aggregated backfill query')
      assert.match(backfillSqls[0]!, /GROUP BY path/i)
      assert.equal(first.indexedFiles, 5)
      assert.equal(first.embeddedChunks, 5)

      preparedSqls.length = 0
      mock.batchSizes.length = 0
      const second = await index.syncDocuments('core:bf', docs)
      assert.equal(
        preparedSqls.filter((s) => s.includes('embedded_model !=')).length,
        1,
      )
      assert.equal(second.skippedFiles, 5)
      assert.equal(second.embeddedChunks, 0)
      assert.deepEqual(mock.batchSizes, [])
    } finally {
      index.close()
    }
  })

  test('syncDocuments batches chunks across multiple pending files by EMBED_BATCH_SIZE (24)', async () => {
    const dbPath = join(home, 'batch-embed.db')
    const mock = createRecordingEmbedder('mock:batch-384d-v2')
    const index = new MarkdownHybridIndex({ dbPath, embedder: mock.embedder })
    try {
      const fiveDocs = Array.from({ length: 5 }, (_, i) => ({
        path: `/mem/small-${i}.md`,
        label: `小文件${i}`,
        mtimeMs: 1,
        content: `# 章节${i}\n\n简短记录${i}。`,
      }))
      const r1 = await index.syncDocuments('core:batch', fiveDocs)
      assert.equal(r1.indexedFiles, 5)
      assert.equal(r1.embeddedChunks, 5)
      assert.deepEqual(mock.batchSizes, [5])

      mock.batchSizes.length = 0
      const thirtyDocs = Array.from({ length: 30 }, (_, i) => ({
        path: `/mem/bulk-${i}.md`,
        label: `批量${i}`,
        mtimeMs: 2,
        content: `# 批量${i}\n\n内容${i}。`,
      }))
      const r2 = await index.syncDocuments('core:batch2', thirtyDocs)
      assert.equal(r2.indexedFiles, 30)
      assert.equal(r2.embeddedChunks, 30)
      assert.deepEqual(mock.batchSizes, [24, 6])
    } finally {
      index.close()
    }
  })
})
