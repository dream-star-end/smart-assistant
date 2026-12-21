import * as assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import Database from 'better-sqlite3'
import type { MarkdownHybridEmbedder, MarkdownSearchHit } from '../markdownHybridIndex.js'

const home = mkdtempSync(join(tmpdir(), 'oc-qmd-lite-'))
process.env.OPENCLAUDE_HOME = home

const {
  CORE_MEMORY_MODEL_DIR_ENV,
  DEFAULT_QMD_EMBEDDING_DIMENSIONS,
  MarkdownHybridIndex,
  QMD_EMBED_LOCAL_PATH,
  QMD_MODEL_DIR_ENV,
  QMD_WARM_EMBED_ENV,
  chunkMarkdownDocument,
  createGatewayWarmOnnxEmbedder,
  loadLocalOnnxEmbedder,
  resolveLocalQmdModelDir,
  selectHybridSemanticFiles,
} = await import('../markdownHybridIndex.js')
const { handleCoreSearch, handleProjectSearch } = await import('../memoryTools.js')
const { ensureProjectMemoryLedger, ProjectMemoryLedger } = await import('@openclaude/storage')

after(() => {
  try {
    rmSync(home, { recursive: true, force: true })
  } catch {
    // Best-effort temp cleanup.
  }
})

/** Build a normalized 384-dim unit vector concentrated on given basis dimensions. */
function makeUnitVec384(weights: Array<[number, number]>): Float32Array {
  const vec = new Float32Array(DEFAULT_QMD_EMBEDDING_DIMENSIONS)
  let sumSq = 0
  for (const [dim, val] of weights) {
    vec[dim] = val
    sumSq += val * val
  }
  const norm = Math.sqrt(sumSq)
  if (norm > 0) {
    for (let i = 0; i < vec.length; i++) vec[i] /= norm
  }
  return vec
}

/** Deterministic 384d topic embedder with call counting for tests. */
function createTopicEmbedder384(
  classify: (text: string, kind: 'query' | 'document') => Array<[number, number]>,
  modelId = 'mock:topic-384d-v1',
) {
  let docEmbedCalls = 0
  let docEmbeddedTexts = 0
  let queryEmbedCalls = 0
  const embedder: MarkdownHybridEmbedder = {
    modelId,
    dimensions: DEFAULT_QMD_EMBEDDING_DIMENSIONS,
    async embed(texts: string[], kind: 'query' | 'document'): Promise<Float32Array[]> {
      if (kind === 'document') {
        docEmbedCalls++
        docEmbeddedTexts += texts.length
      } else {
        queryEmbedCalls++
      }
      return texts.map((t) => makeUnitVec384(classify(t, kind)))
    },
  }
  return {
    embedder,
    stats: () => ({ docEmbedCalls, docEmbeddedTexts, queryEmbedCalls }),
  }
}

function makeLongChineseMarkdown(): string {
  const filler = '这里是前期背景调研记录，主要涵盖常规会议纪要、日常运维值班排班表和历史版本变更清单。'.repeat(55)
  assert.ok(filler.length > 2000, 'filler should exceed 2000 chars to test beyond 500-char prefix')
  return [
    '---',
    'name: long-ops-handbook',
    'description: 平台运维与容灾手册',
    'type: project',
    '---',
    '',
    '# 平台运维总纲',
    '',
    '## 第一章 历史背景',
    '',
    filler,
    '',
    '## 第二章 容灾切换',
    '',
    '### 秒级回退机制',
    '',
    '当健康探针连续异常或网关延迟飙升时，自动触发蓝绿切流回退到上一稳定槽位并锁定发布列车，避免故障扩散。',
  ].join('\n')
}

test('chunkMarkdownDocument covers full >2000-char Chinese Markdown with headingPath and offsets', () => {
  const content = makeLongChineseMarkdown()
  assert.ok(content.length > 2200)
  const chunks = chunkMarkdownDocument({
    path: '/memory/long-ops-handbook.md',
    content,
    scope: 'core:main',
  })
  assert.ok(chunks.length >= 5, `expected multiple chunks, got ${chunks.length}`)
  const tailChunk = chunks.find((c) => c.text.includes('蓝绿切流回退'))
  assert.ok(tailChunk, 'tail section past 2000 chars must be preserved in chunks')
  assert.ok(tailChunk.startOffset > 2000, `expected startOffset > 2000, got ${tailChunk.startOffset}`)
  assert.equal(tailChunk.headingPath, '平台运维总纲 > 第二章 容灾切换 > 秒级回退机制')
})

test('incremental sha256 + mtime sync skips unchanged files and auto-cleans deleted files', async () => {
  const dbPath = join(home, 'incremental-test.db')
  const mock = createTopicEmbedder384((text) => {
    if (/蓝绿|回退|切流|故障恢复/.test(text)) return [[0, 1]]
    if (/账单|计费|发票/.test(text)) return [[1, 1]]
    return [[2, 1]]
  })
  const index = new MarkdownHybridIndex({ dbPath, embedder: mock.embedder })
  try {
    const docA = {
      path: '/mem/ops.md',
      label: '运维手册',
      mtimeMs: 1_700_000_001,
      content: '# 运维\n\n## 回退\n蓝绿切流回退机制用于故障恢复。',
    }
    const docB = {
      path: '/mem/billing.md',
      label: '计费说明',
      mtimeMs: 1_700_000_002,
      content: '# 计费\n\n## 月结账单\n每月一日汇总计费账单与发票。',
    }

    // 1. Initial sync indexes both files and embeds their chunks.
    const first = await index.syncDocuments('core:inc', [docA, docB])
    assert.equal(first.indexedFiles, 2)
    assert.equal(first.skippedFiles, 0)
    assert.equal(first.deletedFiles, 0)
    assert.ok(first.embeddedChunks >= 2)
    assert.equal(first.vectorEnabled, true)
    const callsAfterFirst = mock.stats().docEmbedCalls
    const chunksAfterFirst = mock.stats().docEmbeddedTexts

    // 2. Re-sync unchanged content (even with bumped mtimeMs) -> 0 re-embedding!
    const second = await index.syncDocuments('core:inc', [
      { ...docA, mtimeMs: 1_700_000_999 },
      { ...docB, mtimeMs: 1_700_000_999 },
    ])
    assert.equal(second.indexedFiles, 0)
    assert.equal(second.skippedFiles, 2)
    assert.equal(second.deletedFiles, 0)
    assert.equal(second.embeddedChunks, 0)
    assert.equal(mock.stats().docEmbedCalls, callsAfterFirst)
    assert.equal(mock.stats().docEmbeddedTexts, chunksAfterFirst)

    // 3. Edit docA only -> only docA re-indexed & re-embedded; docB skipped.
    const docAUpdated = {
      ...docA,
      mtimeMs: 1_700_001_500,
      content: '# 运维\n\n## 回退\n新版灰度金丝雀熔断回滚流程已启用。',
    }
    const third = await index.syncDocuments('core:inc', [docAUpdated, docB])
    assert.equal(third.indexedFiles, 1)
    assert.equal(third.skippedFiles, 1)
    assert.equal(third.deletedFiles, 0)
    assert.ok(third.embeddedChunks >= 1)

    const updatedRes = await index.search('core:inc', '灰度金丝雀熔断回滚')
    assert.equal(updatedRes.hits[0]?.path, '/mem/ops.md')

    // 4. Delete docB -> auto-cleaned from FTS5 and sqlite-vec.
    const fourth = await index.syncDocuments('core:inc', [docAUpdated])
    assert.equal(fourth.deletedFiles, 1)
    assert.equal(fourth.skippedFiles, 1)

    const afterDelete = await index.search('core:inc', '月结账单 发票')
    assert.equal(
      afterDelete.hits.some((h) => h.path === '/mem/billing.md'),
      false,
      'deleted file must be purged from both FTS5 and vec0',
    )
  } finally {
    index.close()
  }
})

test('RRF fusion combines FTS5 BM25 + sqlite-vec 384d cosine similarity accurately', async () => {
  const dbPath = join(home, 'rrf-test.db')
  const mock = createTopicEmbedder384((text, kind) => {
    if (kind === 'query') return [[0, 1]]
    // both.md and vec-only.md align with query dimension 0; bm25-only.md is orthogonal (dim 1)
    if (text.includes('向量语义锚点') || text.includes('同义表达召回')) return [[0, 1]]
    return [[1, 1]]
  })
  const index = new MarkdownHybridIndex({ dbPath, embedder: mock.embedder })
  try {
    const docs = [
      {
        path: '/mem/bm25-only.md',
        label: '纯词面文档',
        content: '# 集群调度\n\n量子退火调度策略参数调优记录。',
      },
      {
        path: '/mem/vec-only.md',
        label: '纯语义文档',
        content: '# 算力编排\n\n同义表达召回：系统在高峰期动态分配计算槽位与队列优先级。',
      },
      {
        path: '/mem/both.md',
        label: '双路命中文档',
        content: '# 集群调度\n\n## 核心策略\n向量语义锚点：量子退火调度策略支持动态队列权重调整。',
      },
    ]

    const { search } = await index.syncAndSearch('core:rrf', docs, '量子退火调度策略', {
      limit: 5,
    })

    assert.equal(search.mode, 'hybrid')
    assert.equal(search.vectorEnabled, true)
    assert.ok(search.bm25Count >= 2)
    assert.ok(search.vecCount >= 2)

    // both.md hits BOTH BM25 and vector -> strictly highest RRF score!
    assert.equal(search.hits[0]?.path, '/mem/both.md')
    assert.ok(search.hits[0]!.bm25Rank !== null)
    assert.ok(search.hits[0]!.vecRank !== null)
    assert.ok((search.hits[0]!.vecScore ?? 0) > 0.99)
    assert.equal(search.hits[0]!.headingPath, '集群调度 > 核心策略')

    const vecOnly = search.hits.find((h) => h.path === '/mem/vec-only.md')
    const bm25Only = search.hits.find((h) => h.path === '/mem/bm25-only.md')
    assert.ok(vecOnly, 'vec-only synonym doc must be recalled via sqlite-vec')
    assert.equal(vecOnly.bm25Rank, null)
    assert.ok(vecOnly.vecRank !== null)
    assert.ok(bm25Only, 'bm25-only doc must be recalled via FTS5')
    assert.ok(bm25Only.bm25Rank !== null)
    assert.equal(bm25Only.vecRank, null)
    assert.ok(search.hits[0]!.score > vecOnly.score)
    assert.ok(search.hits[0]!.score > bm25Only.score)
  } finally {
    index.close()
  }
})

test('offline degradation without local ONNX model runs FTS5 BM25 cleanly without network calls', async () => {
  const missingDir = join(home, 'does-not-exist-model')
  const env = {
    [QMD_MODEL_DIR_ENV]: missingDir,
  } as NodeJS.ProcessEnv

  assert.equal(resolveLocalQmdModelDir(undefined, env), null)
  assert.equal(await loadLocalOnnxEmbedder(undefined, env), null)

  // Verify env precedence: OPENCLAUDE_QMD_MODEL_DIR overrides OPENCLAUDE_CORE_MEMORY_MODEL_DIR.
  const fakeDirA = join(home, 'fake-model-a')
  const fakeDirB = join(home, 'fake-model-b')
  mkdirSync(join(fakeDirA, 'onnx'), { recursive: true })
  mkdirSync(join(fakeDirB, 'onnx'), { recursive: true })
  writeFileSync(join(fakeDirA, 'config.json'), '{}')
  writeFileSync(join(fakeDirA, 'tokenizer.json'), '{}')
  writeFileSync(join(fakeDirA, 'onnx', 'model_quantized.onnx'), 'not-real-onnx')
  writeFileSync(join(fakeDirB, 'config.json'), '{}')
  writeFileSync(join(fakeDirB, 'tokenizer.json'), '{}')
  writeFileSync(join(fakeDirB, 'onnx', 'model_quantized.onnx'), 'not-real-onnx')

  assert.equal(
    resolveLocalQmdModelDir(undefined, {
      [QMD_MODEL_DIR_ENV]: fakeDirA,
      [CORE_MEMORY_MODEL_DIR_ENV]: fakeDirB,
    } as NodeJS.ProcessEnv),
    fakeDirA,
  )
  assert.equal(
    resolveLocalQmdModelDir(undefined, {
      [CORE_MEMORY_MODEL_DIR_ENV]: fakeDirB,
    } as NodeJS.ProcessEnv),
    fakeDirB,
  )

  // Pure offline FTS5 index works with zero crashes on >2000-char Chinese Markdown.
  const dbPath = join(home, 'offline-fts.db')
  const index = new MarkdownHybridIndex({ dbPath, modelDir: missingDir })
  try {
    const longDoc = {
      path: '/mem/long-offline.md',
      label: '离线长文档',
      content: makeLongChineseMarkdown(),
    }
    const { sync, search } = await index.syncAndSearch(
      'core:offline',
      [longDoc],
      '蓝绿切流回退',
      { limit: 5 },
    )
    assert.equal(sync.vectorEnabled, false)
    assert.equal(sync.embeddedChunks, 0)
    assert.equal(search.mode, 'bm25')
    assert.equal(search.hits.length, 1)
    assert.equal(search.hits[0]?.path, '/mem/long-offline.md')
    assert.equal(search.hits[0]?.headingPath, '平台运维总纲 > 第二章 容灾切换 > 秒级回退机制')
    assert.ok(search.hits[0]!.startOffset > 2000)
    assert.match(search.hits[0]!.excerpt, /秒级回退机制/)
  } finally {
    index.close()
  }
})

test('handleCoreSearch recalls >2000-char tail section lexically and semantically via qmd-lite', async () => {
  const agentId = 'qmd-core-e2e'
  const dir = join(home, 'agents', agentId, 'memory')
  mkdirSync(dir, { recursive: true })
  const longPath = join(dir, 'ops-handbook.md')
  writeFileSync(longPath, makeLongChineseMarkdown())
  writeFileSync(
    join(dir, 'lunch.md'),
    '---\nname: lunch\ndescription: 饮食习惯\ntype: user\n---\n# 饮食\n平时午饭偏好清淡面食。',
  )

  const dbPath = join(home, 'core-e2e.db')
  const mock = createTopicEmbedder384((text, kind) => {
    if (kind === 'query') {
      if (/故障|挂掉|切回旧版本/.test(text)) return [[0, 1]]
      return [[9, 1]] // unrelated query -> orthogonal
    }
    if (/蓝绿切流回退|秒级回退机制/.test(text)) return [[0, 1]]
    if (/面食|饮食/.test(text)) return [[1, 1]]
    return [[2, 1]]
  })

  // 1. Lexical recall of >2000-char tail section includes heading path in excerpt.
  const lexicalRes = await handleCoreSearch({
    agentId,
    query: '蓝绿切流回退',
    hybridIndexOptions: { dbPath, disableLocalModel: true },
  })
  assert.match(lexicalRes.content[0].text, /^Found 1 safe Core matches/)
  assert.match(lexicalRes.content[0].text, /ops-handbook\.md/)
  assert.match(lexicalRes.content[0].text, /秒级回退机制/)

  // 2. Semantic recall (0 lexical overlap!) of >2000-char tail section via local 384d vec0.
  const semanticRes = await handleCoreSearch({
    agentId,
    query: '服务挂掉怎么切回旧版本',
    hybridIndexOptions: { dbPath, embedder: mock.embedder },
  })
  assert.match(semanticRes.content[0].text, /^Found 1 safe Core matches/)
  assert.match(semanticRes.content[0].text, /ops-handbook\.md/)
  assert.match(semanticRes.content[0].text, /秒级回退机制/)
  assert.match(semanticRes.content[0].text, /蓝绿切流回退/)
  assert.equal(semanticRes.telemetry?.outcome, 'hit')
  assert.equal(semanticRes.telemetry?.retrievalMode, 'semantic')

  // 3. Unrelated query returns No match (semantic gate rejects orthogonal vectors).
  const unrelatedRes = await handleCoreSearch({
    agentId,
    query: '宇宙暗物质观测站选址',
    hybridIndexOptions: { dbPath, embedder: mock.embedder },
  })
  assert.match(unrelatedRes.content[0].text, /^No safe Core memories match/)
  assert.equal(unrelatedRes.telemetry?.outcome, 'no_match')
})

test('handleProjectSearch preserves SHA-256 ledger security and ranks via MarkdownHybridIndex', async () => {
  const projectId = 'ffffffff-ffff-4fff-8fff-ffffffffffff'
  const db = new Database(join(home, 'taskboard.db'))
  db.exec(
    `CREATE TABLE IF NOT EXISTS tb_project (id TEXT PRIMARY KEY, key TEXT, name TEXT, created_at INTEGER, updated_at INTEGER, context_version INTEGER DEFAULT 0)`,
  )
  ensureProjectMemoryLedger(db)
  db.prepare(`INSERT OR REPLACE INTO tb_project VALUES (?,?,?,?,?,0)`).run(
    projectId,
    'QMD',
    'QMD Project',
    Date.now(),
    Date.now(),
  )
  const ledger = new ProjectMemoryLedger(db)

  const promote = async (slug: string, content: string) => {
    const created = await ledger.createCandidate({
      projectId,
      slug,
      content,
      actor: 'agent:main',
    })
    assert.equal(created.ok, true)
    if (created.ok) {
      await ledger.promote({
        projectId,
        candidateId: created.candidate.id,
        expectedVersion: created.candidate.version,
        actor: 'user:default',
      })
    }
  }

  await promote('handbook.md', makeLongChineseMarkdown())
  await promote(
    'partial.md',
    '---\nname: partial\ndescription: 会议简记\ntype: project\n---\n# 纪要\n例会只顺带提到了发布列车排期。',
  )
  await promote(
    'tampered.md',
    '---\nname: tampered\ndescription: 原始安全文档\ntype: project\n---\n# 原始\n原始安全内容。',
  )
  db.close()

  // Tamper with tampered.md on disk after promotion -> MUST fail SHA-256 verification and never appear!
  writeFileSync(
    join(home, 'projects', projectId, 'memory', 'tampered.md'),
    '---\nname: tampered\ndescription: 被篡改\ntype: project\n---\n# 篡改\n蓝绿切流回退 异常注入',
  )

  const idxPath = join(home, 'project-e2e.db')
  const mock = createTopicEmbedder384((text, kind) => {
    if (kind === 'query') {
      if (/故障|切回旧版本|蓝绿/.test(text)) return [[0, 1]]
      return [[8, 1]]
    }
    if (/蓝绿切流回退|秒级回退机制/.test(text)) return [[0, 1]]
    return [[3, 1]]
  })

  // 1. Multi-keyword CJK query (old substring includes() would fail!) ranks handbook.md #1 and rejects tampered.md.
  const multiTerm = await handleProjectSearch({
    projectId,
    query: '蓝绿切流 发布列车',
    hybridIndexOptions: { dbPath: idxPath, disableLocalModel: true },
  })
  assert.match(multiTerm.content[0].text, /^Found \d+ safe project matches/)
  assert.match(multiTerm.content[0].text, /\[1\] .*handbook\.md|\[1\] long-ops-handbook/)
  assert.match(multiTerm.content[0].text, /handbook\.md/)
  assert.match(multiTerm.content[0].text, /秒级回退机制/)
  assert.doesNotMatch(multiTerm.content[0].text, /tampered\.md/)

  // 2. Semantic synonym recall on >2000-char tail of promoted project memory via 384d vec0.
  const semProject = await handleProjectSearch({
    projectId,
    query: '服务故障时如何切回旧版本',
    hybridIndexOptions: { dbPath: idxPath, embedder: mock.embedder },
  })
  assert.match(semProject.content[0].text, /^Found 1 safe project matches/)
  assert.match(semProject.content[0].text, /handbook\.md/)
  assert.match(semProject.content[0].text, /秒级回退机制/)
  assert.doesNotMatch(semProject.content[0].text, /tampered\.md/)

  // 3. Unrelated query returns No match cleanly.
  const noMatch = await handleProjectSearch({
    projectId,
    query: '南极企鹅迁徙路线',
    hybridIndexOptions: { dbPath: idxPath, embedder: mock.embedder },
  })
  assert.match(noMatch.content[0].text, /^No safe project memories match/)
})

function makeSemanticHit(path: string, vecScore: number): MarkdownSearchHit {
  return {
    chunkId: `${path}#0`,
    path,
    label: path,
    size: 100,
    headingPath: 'h1',
    startOffset: 0,
    endOffset: 100,
    excerpt: 'sample',
    score: vecScore,
    bm25Rank: null,
    bm25Score: null,
    vecRank: 1,
    vecScore,
  }
}

test('selectHybridSemanticFiles admits clustered cross-lingual E5 hits while rejecting unrelated noise', () => {
  const e5ModelId = 'local-onnx:multilingual-e5-small-q8:/opt/openclaude/models/qmd-e5'

  // Clustered English->Chinese true positives (0.8215 / 0.8188): both admitted, 0.799 excluded.
  const clustered = selectHybridSemanticFiles(
    'avoid excessive defensive code overengineering',
    [
      makeSemanticHit('/mem/no-overdefense.md', 0.8215),
      makeSemanticHit('/mem/durability-lessons.md', 0.8188),
      makeSemanticHit('/mem/unrelated.md', 0.799),
    ],
    e5ModelId,
  )
  assert.deepEqual(
    clustered.map((h) => h.path),
    ['/mem/no-overdefense.md', '/mem/durability-lessons.md'],
  )

  // Clear isolated high-confidence English->Chinese hit: admits only top1 because top2 < top1 - 0.02.
  const isolated = selectHybridSemanticFiles(
    'never show red error card on normal redeploy',
    [
      makeSemanticHit('/mem/red-card.md', 0.8452),
      makeSemanticHit('/mem/second.md', 0.8174),
    ],
    e5ModelId,
  )
  assert.deepEqual(
    isolated.map((h) => h.path),
    ['/mem/red-card.md'],
  )

  // Medium-confidence outlier (0.808 vs 0.785, margin 0.023 >= 0.015): admits top1.
  const mediumOutlier = selectHybridSemanticFiles(
    'cross lingual outlier query',
    [
      makeSemanticHit('/mem/target.md', 0.808),
      makeSemanticHit('/mem/bg.md', 0.785),
    ],
    e5ModelId,
  )
  assert.deepEqual(
    mediumOutlier.map((h) => h.path),
    ['/mem/target.md'],
  )

  // Medium-confidence flat noise (margin < 0.015) and unrelated English noise (<= 0.792): rejected.
  assert.deepEqual(
    selectHybridSemanticFiles(
      'flat medium noise',
      [makeSemanticHit('/mem/a.md', 0.805), makeSemanticHit('/mem/b.md', 0.798)],
      e5ModelId,
    ),
    [],
  )
  assert.deepEqual(
    selectHybridSemanticFiles(
      'quantum chromodynamics lattice gauge theory quarks',
      [makeSemanticHit('/mem/a.md', 0.7916), makeSemanticHit('/mem/b.md', 0.7832)],
      e5ModelId,
    ),
    [],
  )

  // CJK thresholds remain unchanged.
  assert.deepEqual(
    selectHybridSemanticFiles(
      '蓝绿发布回退',
      [makeSemanticHit('/mem/a.md', 0.896), makeSemanticHit('/mem/b.md', 0.892)],
      e5ModelId,
    ).map((h) => h.path),
    ['/mem/a.md', '/mem/b.md'],
  )
  assert.deepEqual(
    selectHybridSemanticFiles(
      '不相关中文噪音',
      [makeSemanticHit('/mem/a.md', 0.87), makeSemanticHit('/mem/b.md', 0.865)],
      e5ModelId,
    ),
    [],
  )
})

test('createGatewayWarmOnnxEmbedder uses loopback gateway endpoint and falls back on 503', async () => {
  const modelDir = join(home, 'warm-client-model')
  mkdirSync(join(modelDir, 'onnx'), { recursive: true })
  writeFileSync(join(modelDir, 'config.json'), '{}')
  writeFileSync(join(modelDir, 'tokenizer.json'), '{}')
  writeFileSync(join(modelDir, 'onnx', 'model_quantized.onnx'), 'stub')

  let serverStatus = 200
  const receivedRequests: Array<{
    url: string | undefined
    auth: string | undefined
    body: { modelDir?: string; kind?: string; texts?: string[] }
  }> = []

  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk) => chunks.push(chunk as Buffer))
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
        modelDir?: string
        kind?: string
        texts?: string[]
      }
      receivedRequests.push({ url: req.url, auth: req.headers.authorization, body })
      if (serverStatus !== 200) {
        res.writeHead(serverStatus, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: { code: 'UNAVAILABLE' } }))
        return
      }
      const vectors = (body.texts ?? []).map((_, idx) => {
        const vec = new Array<number>(DEFAULT_QMD_EMBEDDING_DIMENSIONS).fill(0)
        vec[idx % DEFAULT_QMD_EMBEDDING_DIMENSIONS] = 1
        return vec
      })
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(
        JSON.stringify({
          modelId: `local-onnx:multilingual-e5-small-q8:${modelDir}`,
          dimensions: DEFAULT_QMD_EMBEDDING_DIMENSIONS,
          vectors,
        }),
      )
    })
  })

  await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', () => resolveListen()))
  const addr = server.address()
  assert.ok(addr && typeof addr === 'object')
  const env = {
    OPENCLAUDE_GATEWAY_PORT: String(addr.port),
    OPENCLAUDE_GATEWAY_TOKEN: 'test-gw-token',
    [QMD_MODEL_DIR_ENV]: modelDir,
  } as NodeJS.ProcessEnv

  try {
    let fallbackLoads = 0
    const fallbackMock = createTopicEmbedder384(() => [[7, 1]])
    const warm = createGatewayWarmOnnxEmbedder(modelDir, env, async () => {
      fallbackLoads++
      return fallbackMock.embedder
    })

    // 1. Happy path: gateway responds 200 -> fallback is never loaded.
    const vecs = await warm.embed(['hello warm'], 'query')
    assert.equal(vecs.length, 1)
    assert.equal(vecs[0]![0], 1)
    assert.equal(fallbackLoads, 0)
    assert.equal(receivedRequests.length, 1)
    assert.equal(receivedRequests[0]?.url, QMD_EMBED_LOCAL_PATH)
    assert.equal(receivedRequests[0]?.auth, 'Bearer test-gw-token')
    assert.deepEqual(receivedRequests[0]?.body, {
      modelDir,
      kind: 'query',
      texts: ['hello warm'],
    })

    // 2. loadLocalOnnxEmbedder selects warm gateway wrapper when token is set and not opted out.
    const loaded = await loadLocalOnnxEmbedder({ modelDir }, env)
    assert.ok(loaded)
    assert.equal(loaded.modelId, `local-onnx:multilingual-e5-small-q8:${modelDir}`)
    const viaLoaded = await loaded.embed(['via loader'], 'document')
    assert.equal(viaLoaded.length, 1)
    assert.equal(receivedRequests.length, 2)

    // 3. Gateway returns 503 -> falls back seamlessly to local embedder and enters cooldown.
    serverStatus = 503
    const fallbackVecs1 = await warm.embed(['fallback 1'], 'query')
    assert.equal(fallbackVecs1.length, 1)
    assert.equal(fallbackVecs1[0]![7], 1)
    assert.equal(fallbackLoads, 1)
    assert.equal(receivedRequests.length, 3)

    // Immediate second call during cooldown skips gateway HTTP and uses fallback directly.
    const fallbackVecs2 = await warm.embed(['fallback 2'], 'query')
    assert.equal(fallbackVecs2.length, 1)
    assert.equal(fallbackVecs2[0]![7], 1)
    assert.equal(receivedRequests.length, 3)

    // Opt-out env disables warm client path (falls through to in-process loader which fails on stub ONNX).
    const optedOut = await loadLocalOnnxEmbedder(
      { modelDir },
      { ...env, [QMD_WARM_EMBED_ENV]: '0' },
    )
    assert.equal(optedOut, null)
  } finally {
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()))
  }
})

