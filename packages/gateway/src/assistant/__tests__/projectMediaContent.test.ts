import '../../__tests__/fixtures/isolatedGatewayHome.js'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { after, test } from 'node:test'
import {
  closeSessionsDb, indexMediaFile, paths, type MultimodalEmbeddingProvider, type ProjectAsset,
} from '@openclaude/storage'
import { locatePinnedMedia, requestedMedia } from '../projectMediaReference.js'

after(async () => { await closeSessionsDb() })

test('content-only references search the complete pinned set, never upload or substitute an original', async () => {
  const chat = '22222222-2222-4222-8222-222222222222'
  const vectors = (x: number, y: number) => {
    const vector = new Float32Array(1536)
    vector.set([x, y])
    return vector
  }
  const documents = [vectors(1, 0), vectors(0.9, 0.1), vectors(0, 1)]
  let afterQuery = () => {}
  let answer = vectors(1, 0)
  const queries: string[] = []
  const provider: MultimodalEmbeddingProvider = {
    modelId: 'gemini-embedding-2', dimensions: 1536, providerId: 'gemini',
    async embed(texts, kind, signal) {
      assert.equal(kind, 'query')
      assert.ok(signal && !signal.aborted)
      if (!queries.length) await new Promise(resolve => setTimeout(resolve, 1300))
      queries.push(...texts)
      afterQuery()
      return [answer]
    },
    async embedMultimodal() {
      const document = documents.shift()
      assert.ok(document, 'lookups must not embed original files')
      return [document]
    },
  }
  await mkdir(paths.generatedDir, { recursive: true })
  async function add(id: string): Promise<ProjectAsset> {
    const bytes = Buffer.from(id)
    const leaf = `${id}.png`
    const file = join(paths.generatedDir, leaf)
    await writeFile(file, bytes)
    assert.equal((await indexMediaFile(file, { provider })).status, 'indexed')
    return {
      id, projectId: chat, source: 'output', sessionId: null, name: leaf, url: null,
      containerPath: `/home/agent/.openclaude/generated/${leaf}`,
      mime: 'image/png', sizeBytes: bytes.length, digest: createHash('sha256').update(bytes).digest('hex'),
      pinned: true, excerpt: null, createdAt: 1, updatedAt: 1,
    }
  }
  await add('outside')
  const coast = await add('alpha')
  const hill = await add('beta')
  const proof = { pinnedAssets: [coast, hill], assetsRevision: 5 }
  let active = true
  let turn = new AbortController()
  const read = (text = '继续修改上次那张海边灯塔的照片') => {
    const request = requestedMedia(text)
    assert.ok(request)
    return locatePinnedMedia(request, chat, turn.signal, () => active, async () => proof, () => provider)
  }
  assert.match((await read('继续修改上次那张beta图片'))?.text ?? '', /beta\.png/)
  assert.equal(await read('继续修改上次那张海边灯塔v1图片'), undefined)
  coast.name = hill.name = '同名原件.png'
  assert.equal(await read('继续修改上次那张同名原件图片'), undefined)
  coast.name = 'alpha.png'
  hill.name = 'beta.png'
  assert.deepEqual(queries, [])
  let checks = 0
  const pointer = await locatePinnedMedia(requestedMedia('继续修改上次那张海边灯塔的照片')!, chat,
    turn.signal, () => active, async () => {
      if (!checks++) await new Promise(resolve => setTimeout(resolve, 200))
      return proof
    }, () => provider)
  assert.equal(checks, 2)
  assert.match(pointer?.text ?? '', /alpha\.png/)
  assert.doesNotMatch(pointer!.text, /outside|beta|海边灯塔|gemini/i)
  assert.deepEqual(queries, ['海边灯塔'])
  answer = vectors(0.9, 1)
  assert.equal(await read(), undefined, 'similar candidates do not break a tie')
  answer = vectors(1, 0)
  afterQuery = () => { active = false }
  assert.equal(await read(), undefined)
  active = true
  afterQuery = () => { proof.assetsRevision++ }
  assert.equal(await read(), undefined)
  afterQuery = () => { turn.abort() }
  assert.equal(await read(), undefined)
  turn = new AbortController()
  afterQuery = () => {}
  const count = queries.length
  assert.equal(count, 5)
  proof.pinnedAssets = [{ ...coast, projectId: 'other' }, hill]
  assert.equal(await read(), undefined)
  proof.pinnedAssets = [{ ...coast, digest: '0'.repeat(64) }, hill]
  assert.equal(await read(), undefined)
  assert.equal(queries.length, count)
  proof.pinnedAssets = [coast, hill]
  await writeFile(join(paths.generatedDir, 'alpha.png'), 'omega')
  answer = vectors(0, 1)
  assert.equal(await read(), undefined, 'same-size replacement invalidates the whole candidate page')
})
