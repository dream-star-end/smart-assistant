import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { MultimodalEmbeddingProvider } from '../embedding.js'
import { closestMediaChunks } from '../mediaVectorScope.js'

test('pinned cross-modal search never queries on incomplete or mismatched indexes, even with an unrelated global hit', async t => {
  const home = await mkdtemp(join(tmpdir(), 'oc-media-scope-'))
  process.env.OPENCLAUDE_HOME = home
  const { indexMediaFile, searchMediaByQuery, closeSessionsDb, paths } = await import('../index.js')
  assert.equal(paths.home, home)
  t.after(async () => {
    await closeSessionsDb()
    await rm(home, { recursive: true, force: true })
  })
  const vectors = [new Float32Array([1, 0]), new Float32Array([0.8, 0.6])]
  let searches = 0
  const provider: MultimodalEmbeddingProvider = {
    providerId: 'gemini', modelId: 'test-model', dimensions: 2, backendId: 'synthetic',
    async embed() {
      searches++
      return [new Float32Array([1, 0])]
    },
    async embedMultimodal() { return [vectors.shift()!] },
  }
  const unrelated = join(home, 'unrelated.png')
  const local = join(home, 'local.png')
  await writeFile(unrelated, 'outside')
  await writeFile(local, 'allowed')
  await indexMediaFile(unrelated, { provider })
  const entry = await indexMediaFile(local, { provider })
  assert.equal(entry.status, 'indexed')
  const candidates = new Map([[local, entry.sha256!]])
  const options = { candidates, topK: 1, provider }
  for (const extra of [
    { candidates: new Map<string, string>() },
    { mimePrefix: 'video/' }, { signal: AbortSignal.abort() }, { allowPath: () => false },
    { provider: { ...provider, backendId: 'different' } },
    { provider: { ...provider, modelId: 'different' } },
    { stillAllowed: async () => false },
  ]) {
    assert.deepEqual((await searchMediaByQuery('ocean', { ...options, ...extra })).hits, [])
  }
  assert.equal(searches, 0)
  // An unindexed sibling in candidates is skipped rather than aborting the whole search.
  const partial = await searchMediaByQuery('ocean', {
    ...options,
    candidates: new Map([...candidates, [join(home, 'absent.png'), entry.sha256!]]),
  })
  assert.deepEqual(partial.hits.map(x => x.filePath), [local])
  const { hits } = await searchMediaByQuery('ocean', options)
  assert.deepEqual(hits.map(x => x.filePath), [local])
  assert.ok(Math.abs(hits[0]!.score - 0.8) < 1e-5)
  assert.equal(searches, 2)
  const global = await searchMediaByQuery('ocean', { provider, topK: 1 })
  assert.equal(global.hits[0]?.filePath, unrelated)

  // Scoped retrieval must forward the query's explicit address. The global
  // text tool keeps its original chunk-by-similarity contract.
  const doc = join(home, 'report.pdf')
  await writeFile(doc, 'two synthetic excerpts')
  const report = await indexMediaFile(doc, {
    provider: {
      ...provider,
      async embedMultimodal() { return [new Float32Array([1, 0]), new Float32Array([0, 1])] },
    } as MultimodalEmbeddingProvider,
    pdfSplitter: async () => ({
      totalPages: 12,
      chunks: [1, 7].map(pageStart => ({ pageStart, pageEnd: pageStart + 5,
        data: Buffer.from('excerpt'), mimeType: 'application/pdf' })),
    }),
  })
  const scoped = { ...options, candidates: new Map([[doc, report.sha256!]]) }
  for (const query of ['第 7 页', '第１２页', '第十一页', 'page 8']) {
    const [hit] = (await searchMediaByQuery(query, scoped)).hits
    assert.equal(hit?.pageStart, 7)
    assert.equal(hit?.score, 1)
  }
  assert.deepEqual((await searchMediaByQuery('第13页', scoped)).hits, [])
  assert.equal((await searchMediaByQuery('第8页', { provider, mimePrefix: 'application/pdf', topK: 1 })).hits[0]?.pageStart, 1)
})

test('a timestamp addresses a half-open clip without reordering files or accepting unknown ranges', () => {
  const query = new Float32Array([1, 0])
  const clip = (id: string, file: string, x: number) => ({
    id, file_path: file, mtime_ms: 1, mime_type: file === 'a' ? 'audio/wav' : 'video/mp4',
    page_start: null, page_end: null,
    embedding: Buffer.from(new Float32Array([x, Math.sqrt(1 - x*x)]).buffer),
  })
  const files = [
    [clip('a:t0_60', 'a', 1), clip('a:t60_120', 'a', 0)],
    [clip('b:t0_60', 'b', 0.4), clip('b:t60_120', 'b', 0.8)],
    [clip('legacy', 'legacy', 0.1)],
  ]
  const plain = closestMediaChunks(files, query)
  assert.equal(plain[0]?.id, 'a:t0_60')
  for (const text of ['第 60 秒', '视频：01:05', '00:01:59.5', '第六十一秒']) {
    const result = closestMediaChunks(files, query, text)
    assert.deepEqual(result.map(hit => hit.id), ['a:t60_120', 'b:t60_120'])
    assert.deepEqual(result.map(hit => hit.distance), plain.slice(0, 2).map(hit => hit.distance))
  }
  for (const text of ['第120秒', '02:00', '00:64']) assert.deepEqual(closestMediaChunks(files, query, text), [])
  assert.deepEqual(closestMediaChunks(files, query, '第7页'), plain)
})
