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

test('a model change in a different scope cannot evict warm vectors or mix embeddings', async () => {
  const dbPath = join(home, 'isolated-scopes.db')
  const core = new MarkdownHybridIndex({ dbPath, embedder: createRecordingEmbedder('model-a').embedder })
  const project = new MarkdownHybridIndex({ dbPath, embedder: createRecordingEmbedder('model-b').embedder })
  const docs = [{ path: '/memo/a.md', label: '交通', content: '锂电池充电站' }]
  try {
    await core.syncDocuments('core:a', docs)
    await project.syncDocuments('project:b', docs)
    const coldMismatch = await project.search('core:a', 'charging')
    assert.equal(coldMismatch.vecCount, 0)
    const warmCore = await core.syncAndSearch('core:a', docs, 'charging')
    assert.equal(warmCore.sync.embeddedChunks, 0)
    assert.equal(warmCore.search.vecCount, 1)
    const warmProject = await project.syncAndSearch('project:b', docs, 'charging')
    assert.equal(warmProject.sync.embeddedChunks, 0)
    assert.equal(warmProject.search.vecCount, 1)
    const changed = await project.syncAndSearch('core:a', docs, 'charging')
    assert.equal(changed.sync.embeddedChunks, 1)
    assert.equal(changed.search.vecCount, 1)
    assert.equal((await core.search('core:a', 'charging')).vecCount, 0)
  } finally {
    core.close()
    project.close()
  }
})

test('length bucketing reduces ONNX padding without losing or reassigning a chunk', async () => {
  let padded = 0
  const total = 48
  const docs = Array.from({ length: total }, (_, i) => ({
    path: `/memo/${i}.md`,
    label: 'memo',
    content: `key${i} ${'气'.repeat(i % 2 === 0 ? 4 : 360)}`,
  }))
  const index = new MarkdownHybridIndex({
    dbPath: join(home, 'bucket.db'),
    embedder: {
      modelId: 'mock:bucket',
      dimensions: DEFAULT_QMD_EMBEDDING_DIMENSIONS,
      async embed(texts, kind) {
        if (kind === 'document') padded += Math.max(...texts.map(t => t.length)) * texts.length
        return texts.map(t => makeUnitVec(Number(t.match(/key(\d+)/)?.[1])))
      },
    },
  })
  try {
    const sync = await index.syncDocuments('core:sort', docs)
    assert.equal(sync.embeddedChunks, total)
    for (const i of [0, 1, 23, 24, 47]) {
      const result = await index.search('core:sort', `key${i}`)
      assert.equal(result.hits.find(h => h.vecRank === 1)?.path, docs[i]?.path)
    }
    assert.ok(padded < total * 220, 'should not pad all short documents to the longest')
  } finally {
    index.close()
  }
})

test('embedding failure stays observable; BM25 is live and the next sync repairs missing vectors', async () => {
  const mock = createRecordingEmbedder()
  const index = new MarkdownHybridIndex({ dbPath: join(home, 'repair.db'), embedder: mock.embedder })
  const docs = [{ path: '/memo/a.md', label: '交通', content: '锂电池充电站' }]
  const original = mock.embedder.embed
  try {
    mock.embedder.embed = async () => { throw new Error('not safe to log') }
    const failed = await index.syncAndSearch('core:repair', docs, '充电站')
    assert.equal(failed.search.hits[0]?.path, docs[0]?.path)
    assert.equal(failed.search.fallbackReason, 'document_embedding_failed')
    mock.embedder.embed = original
    const repaired = await index.syncAndSearch('core:repair', docs, 'charging')
    assert.equal(repaired.search.fallbackReason, null)
    assert.equal(repaired.search.vecCount, 1)
    mock.embedder.embed = async () => { throw new Error('not safe to log') }
    const queryFailed = await index.syncAndSearch('core:repair', docs, '充电站')
    assert.equal(queryFailed.search.fallbackReason, 'vector_query_failed')
    assert.equal(queryFailed.search.hits[0]?.path, docs[0]?.path)
  } finally {
    index.close()
  }
})

test('interrupted vector backfill resumes at chunk granularity, even in one long file', async () => {
  const dbPath = join(home, 'resume.db')
  const docs = [{ path: '/memo/long.md', label: 'file', content:
    Array.from({ length: 27 }, (_, i) => `# Unit ${i}\n正文内容 ${i}`).join('\n') }]
  const { embedder, batchSizes } = createRecordingEmbedder()
  const original = embedder.embed
  let calls = 0
  embedder.embed = async (texts, kind) => {
    if (kind === 'document' && ++calls === 2) throw new Error('simulated interruption')
    return original(texts, kind)
  }
  const first = new MarkdownHybridIndex({ dbPath, embedder })
  try {
    const stats = await first.syncDocuments('core:resume', docs)
    assert.equal(stats.embeddedChunks, 24)
    assert.equal(stats.fallbackReason, 'document_embedding_failed')
  } finally {
    first.close()
  }
  const second = new MarkdownHybridIndex({ dbPath, embedder })
  try {
    const resumed = await second.syncAndSearch('core:resume', docs, 'unit')
    assert.equal(resumed.sync.embeddedChunks, 3)
    assert.equal(resumed.search.fallbackReason, null)
    assert.deepEqual(batchSizes, [24, 3])
    const updated = [{ ...docs[0]!, content: `${docs[0]!.content} 新增材料` }]
    await second.syncDocuments('core:resume', updated, { enableVectors: false })
    const edited = await second.syncAndSearch('core:resume', updated, '新增材料')
    assert.equal(edited.sync.embeddedChunks, 1)
    assert.equal(edited.search.hits[0]?.headingPath, 'Unit 26')
    assert.deepEqual(batchSizes, [24, 3, 1])
  } finally {
    second.close()
  }
})

test('a late embedding never replaces the already synced version of an edited document', async () => {
  const dbPath = join(home, 'concurrent.db')
  const { embedder } = createRecordingEmbedder()
  const other = new MarkdownHybridIndex({ dbPath, embedder })
  const doc = { path: '/memo/race.md', label: 'race', content: '过期材料' }
  const index = new MarkdownHybridIndex({
    dbPath,
    embedder: {
      ...embedder,
      async embed(inputs, kind) {
        if (kind === 'document') {
          await other.syncDocuments('core:race', [{ ...doc, content: '更新后的材料' }])
        }
        return inputs.map(() => makeUnitVec(17))
      },
    },
  })
  try {
    await index.syncDocuments('core:race', [doc])
    const result = await other.search('core:race', '更新后的材料')
    assert.equal(result.vecCount, 1)
    assert.equal(result.bm25Count, 1)
    assert.ok(!result.hits[0]?.excerpt.includes('过期'))
  } finally {
    other.close()
    index.close()
  }
})

test('old vectors cannot consume the KNN budget during a partial same-scope model switch', async () => {
  const dbPath = join(home, 'mixed-model.db')
  const scope = 'core:mixed'
  const docs = Array.from({ length: 56 }, (_, i) => ({
    path: `/memo/${i}.md`, label: 'memo', mtimeMs: 1,
    content: `充电站 ${String(i).padStart(2, '0')}`,
  }))
  const old = new MarkdownHybridIndex({
    dbPath,
    embedder: {
      ...createRecordingEmbedder('old').embedder,
      async embed(texts) { return texts.map(() => makeUnitVec(0)) },
    },
  })
  let interrupted = true
  let batches = 0
  const current = new MarkdownHybridIndex({
    dbPath,
    embedder: {
      ...createRecordingEmbedder('current').embedder,
      async embed(texts, kind) {
        if (kind === 'query') return [makeUnitVec(0)]
        if (interrupted && ++batches > 1) throw new Error('interrupted')
        return texts.map(text => {
          const vec = makeUnitVec(1)
          if (text.endsWith('00')) vec[0] = 2
          return vec
        })
      },
    },
  })
  try {
    assert.equal((await old.syncDocuments(scope, docs)).embeddedChunks, 56)
    await old.syncDocuments('project:other', docs.slice(0, 1))
    // k = 32: the 32 old vectors score 1, above the only valid new hit (2 / sqrt(5)).
    const opts = { limit: 1, minVecScore: 0.8 }
    const { sync, search } = await current.syncAndSearch(scope, docs, 'charging', opts)
    assert.equal(sync.embeddedChunks, 24)
    assert.equal(sync.fallbackReason, 'document_embedding_failed')
    assert.equal((await old.search(scope, 'charging', opts)).vecCount, 32)
    assert.equal(search.bm25Count, 0)
    assert.equal(search.vecCount, 1)
    assert.equal(search.hits[0]?.path, docs[0]?.path)
    assert.equal((await current.search(scope, 'charging', { ...opts, minVecScore: 0.95 })).vecCount, 0)
    // k = 60 fits both models. Discard mismatches even without a crowded pool.
    assert.equal((await current.search(scope, 'charging', { ...opts, limit: 10 })).vecCount, 1)
    assert.equal((await old.search(scope, 'charging', { ...opts, limit: 10 })).vecCount, 32)
    interrupted = false
    const resumed = await current.syncAndSearch(scope, docs, 'charging', opts)
    assert.equal(resumed.sync.embeddedChunks, 32)
    assert.equal(resumed.search.fallbackReason, null)
    assert.equal(resumed.search.hits[0]?.path, docs[0]?.path)
    assert.equal((await old.search(scope, 'charging', opts)).vecCount, 0)
    assert.equal((await old.search('project:other', 'charging', opts)).vecCount, 1)
  } finally {
    current.close()
    old.close()
  }
})
