import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { MultimodalEmbeddingProvider } from '../embedding.js'

test('per-path media scope, withdrawal, original bytes and image queries share one content vector', async t => {
  const home = await mkdtemp(join(tmpdir(), 'oc-media-alias-'))
  process.env.OPENCLAUDE_HOME = home
  const {
    paths, closeSessionsDb, getSessionsDb, indexMediaFile, searchMediaByQuery,
    deleteMediaVectorsByPath, readMediaEvidence, existingMediaPaths,
  } = await import('../index.js')
  assert.equal(paths.home, home)
  t.after(async () => {
    await closeSessionsDb()
    await rm(home, { recursive: true, force: true })
  })
  const a = join(home, 'alpha.png')
  const b = join(home, 'beta.png')
  const data = Buffer.from('the original')
  await Promise.all([writeFile(a, data), writeFile(b, data)])
  const embeddings: string[] = []
  const provider: MultimodalEmbeddingProvider = {
    providerId: 'gemini', modelId: 'test-media', dimensions: 2, backendId: 'synthetic',
    async embed() { return [new Float32Array([1, 0])] },
    async embedMultimodal(inputs, kind) {
      embeddings.push(kind!)
      return inputs.map(input => {
        const part = input.parts.at(-1)
        assert.ok(part && 'inlineData' in part)
        return new Float32Array(part.inlineData.data === data.toString('base64') ? [1, 0] : [0, 1])
      })
    },
  }
  const first = await indexMediaFile(a, { provider })
  const digest = first.sha256!
  assert.equal(first.status, 'indexed')
  const candidates = new Map([[a, digest]])
  const db = await getSessionsDb()
  db.exec('DROP TABLE media_sources') // Fixture predates the source registry.
  assert.deepEqual([...(await existingMediaPaths(candidates, provider))], [a])
  const second = await indexMediaFile(b, { provider, expectedSha256: digest })
  assert.equal(second.status, 'deduped')
  assert.deepEqual(embeddings, ['document'])
  const both = new Map([[a, digest], [b, digest]])
  assert.deepEqual([...(await existingMediaPaths(both, provider))], [a, b])
  assert.deepEqual([...(await existingMediaPaths(both, { ...provider, dimensions: 3 }))], [])
  const opts = { provider, candidates, queryImage: { mimeType: 'image/png', data } }
  const { hits } = await searchMediaByQuery('', opts)
  assert.deepEqual(embeddings, ['document', 'query'])
  assert.deepEqual(hits.map(h => h.filePath), [a])
  assert.equal(hits[0]!.score, 1)
  assert.deepEqual((await readMediaEvidence(hits[0]!))?.data, data)
  assert.deepEqual((await searchMediaByQuery('', { ...opts, allowPath: path => path === b })).hits, [])
  assert.equal(await deleteMediaVectorsByPath(a, 'stale-digest'), 0)
  assert.equal(await deleteMediaVectorsByPath(a, digest), 1)
  assert.deepEqual((await searchMediaByQuery('pick', opts)).hits, [])
  assert.deepEqual([...(await existingMediaPaths(both, provider))], [b])
  assert.deepEqual((await searchMediaByQuery('pick', { ...opts, candidates: both })).hits.map(h => h.filePath), [b])
  await indexMediaFile(a, { provider })
  await writeFile(a, 'new original')
  assert.equal(await readMediaEvidence(hits[0]!), null)
  assert.equal((await indexMediaFile(a, { provider, expectedSha256: digest })).reason, 'digest_mismatch')
  assert.equal((await indexMediaFile(a, { provider })).status, 'indexed')
  assert.deepEqual([...(await existingMediaPaths(both, provider))], [b])
  assert.equal(await deleteMediaVectorsByPath(b, digest), 1)
  assert.equal(db.prepare('SELECT id FROM media_embeddings WHERE sha256=?').get(digest), undefined)
  assert.equal(db.prepare('SELECT id FROM media_vec WHERE id=?').get(digest), undefined)

  const pending = join(home, 'pending.png')
  await writeFile(pending, 'pending')
  const withdrawn = await indexMediaFile(pending, {
    provider: {
      ...provider,
      async embedMultimodal() {
        await deleteMediaVectorsByPath(pending)
        return [new Float32Array([1, 0])]
      },
    } as MultimodalEmbeddingProvider,
  })
  assert.equal(withdrawn.status, 'skipped')
  assert.equal(db.prepare('SELECT file_path FROM media_sources WHERE file_path=?').get(pending), undefined)
  assert.equal((await indexMediaFile(pending, { provider, stillAllowed: async () => false })).reason, 'cancelled')
  assert.equal((await indexMediaFile(pending, { provider, signal: AbortSignal.abort() })).reason, 'cancelled')

  const changed = join(home, 'racing.png')
  await writeFile(changed, 'old bytes')
  const raced = await indexMediaFile(changed, {
    provider: {
      ...provider,
      async embedMultimodal() {
        await writeFile(changed, 'different bytes')
        return [new Float32Array([1, 0])]
      },
    } as MultimodalEmbeddingProvider,
  })
  assert.equal(raced.status, 'skipped')
  assert.equal(db.prepare('SELECT file_path FROM media_sources WHERE file_path=?').get(changed), undefined)

  const sheet = join(home, 'workbook.xlsx')
  await writeFile(sheet, 'untrusted')
  assert.equal((await indexMediaFile(sheet, { provider })).reason, 'managed_source_required')
  assert.equal((await indexMediaFile(sheet, { provider, expectedSha256: digest,
    stillAllowed: async () => true })).reason, 'digest_mismatch')

  const clip = join(home, 'short.mp4')
  await writeFile(clip, 'simulated')
  const initial = await indexMediaFile(clip, { provider, videoDurationProbe: async () => 34.25 })
  const repeated = await indexMediaFile(clip, { provider })
  const result = await searchMediaByQuery('clip', { provider, candidates: new Map([[clip, initial.sha256!]]) })
  for (const records of [initial.records, repeated.records, result.hits]) {
    assert.deepEqual(records.map(row => [row.startSec, row.endSec]), [[0, 34.25]])
  }
})
