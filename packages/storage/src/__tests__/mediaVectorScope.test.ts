import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { MultimodalEmbeddingProvider } from '../embedding.js'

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
})
