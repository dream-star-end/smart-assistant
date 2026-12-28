import '../../__tests__/fixtures/isolatedGatewayHome.js'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { after, test } from 'node:test'
import {
  closeSessionsDb, indexMediaFile, paths, type MemoryDecision, type MultimodalEmbeddingProvider, type ProjectAsset,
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
  // Descriptive cues containing version/ordinal words can still locate via visual search.
  assert.match((await read('继续修改上次那张海边灯塔v1图片'))?.text ?? '', /alpha\.png/)
  coast.name = hill.name = '同名原件.png'
  assert.equal(await read('继续修改上次那张同名原件图片'), undefined)
  coast.name = 'alpha.png'
  hill.name = 'beta.png'
  queries.length = 0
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
  afterQuery = () => { proof.pinnedAssets = [hill] }
  assert.equal(await read(), undefined, 'unpinning the matched asset aborts delivery')
  proof.pinnedAssets = [coast, hill]
  afterQuery = () => { turn.abort() }
  assert.equal(await read(), undefined)
  turn = new AbortController()
  afterQuery = () => {}
  // An unrelated sibling with invalid metadata or missing index does not break a valid indexed hit.
  proof.pinnedAssets = [{ ...coast, projectId: 'other' }, hill]
  answer = vectors(0, 1)
  assert.match((await read())?.text ?? '', /beta\.png/)
  proof.pinnedAssets = [{ ...coast, digest: '0'.repeat(64) }, hill]
  assert.match((await read())?.text ?? '', /beta\.png/)
  proof.pinnedAssets = [coast, hill]
  // Replacing the matched file with different bytes still fails its digest check.
  await writeFile(join(paths.generatedDir, 'alpha.png'), 'omega')
  answer = vectors(1, 0)
  assert.equal(await read(), undefined, 'tampered matched original fails digest check')
})

test('a close indexed sibling needs an independent, revocable reading of the requested variant', async () => {
  const chat = '22222222-2222-4222-8222-222222222222'
  const vector = (x: number, y: number) => {
    const out = new Float32Array(1536)
    out.set([x, y])
    return out
  }
  const docs = [vector(1, 0), vector(0, 1)]
  let query = vector(1, 0.98)
  const provider: MultimodalEmbeddingProvider = {
    modelId: 'gemini-embedding-2', dimensions: 1536, providerId: 'gemini',
    async embed() { return [query] },
    async embedMultimodal() {
      const doc = docs.shift()
      assert.ok(doc, 'must not send a file to decide')
      return [doc]
    },
  }
  await mkdir(paths.generatedDir, { recursive: true })
  async function add(id: string, name: string): Promise<ProjectAsset> {
    const data = Buffer.from(`private-bytes-${id}`)
    const filename = join(paths.generatedDir, `${id}.png`)
    await writeFile(filename, data)
    assert.equal((await indexMediaFile(filename, { provider })).status, 'indexed')
    return {
      id, projectId: chat, sessionId: 'private-session', source: 'output', name, url: null,
      mime: 'image/png', pinned: true, sizeBytes: data.length, excerpt: 'private-excerpt',
      digest: createHash('sha256').update(data).digest('hex'), createdAt: 1, updatedAt: 1,
      containerPath: `/home/agent/.openclaude/generated/${id}.png`,
    }
  }
  const mobile = await add('private-mobile', '未公开项目-移动端.png')
  const desktop = await add('private-desktop', '未公开项目-桌面端.png')
  const proof = { pinnedAssets: [desktop, mobile], assetsRevision: 6 }
  const subject = '适合手机看的结算页'
  const sent: string[] = []
  let current = true
  let turn = new AbortController()
  let pick = 'first'
  let confidence = 0.98
  let duringDecision = () => {}
  const decide: MemoryDecision = async (input, questions, signal) => {
    assert.ok(signal && !signal.aborted)
    assert.equal(input, subject)
    sent.push(JSON.stringify({ input, questions }))
    duringDecision()
    return { variant: {
      type: 'choice', choice: pick, confidence,
      probabilities: { first: pick === 'first' ? 0.98 : 0.01, second: pick === 'second' ? 0.98 : 0.01, none: pick === 'none' ? 0.98 : 0.01 },
    } }
  }
  const read = (text = subject, classify = decide) => locatePinnedMedia(
    requestedMedia(`继续修改之前那张${text}截图`)!, chat, turn.signal, () => current,
    async () => proof, () => provider, classify,
  )
  assert.match((await read())?.text ?? '', /private-mobile\.png/)
  assert.equal(sent.length, 1)
  assert.match(sent[0]!, /移动端/)
  assert.doesNotMatch(sent[0]!, /private|未公开项目|\.png|22222222|[a-f0-9]{64}/)
  for (pick of ['none', 'second']) assert.equal(await read(), undefined)
  pick = 'first'
  confidence = 0.58
  assert.equal(await read(), undefined)
  confidence = 0.98
  assert.equal(await read(subject, async () => null), undefined)
  const count = sent.length
  assert.equal(await read('结算页'), undefined)
  assert.equal(await read('手机和电脑上的结算页'), undefined)
  assert.equal(await read('电脑上的结算页'), undefined, 'the variant would contradict the first hit')
  assert.match((await read('未公开项目-移动端'))?.text ?? '', /private-mobile\.png/)
  query = vector(1, 1)
  assert.equal(await read(), undefined, 'an exact content tie has no primary winner')
  query = vector(1, 0.98)
  desktop.name = '不同项目-桌面端.png'
  assert.equal(await read(), undefined, 'only true sibling assets qualify')
  desktop.name = '未公开项目-桌面端.png'
  assert.equal(sent.length, count, 'clear or indistinguishable requests do not spend a decision')
  query = vector(0.98, 1)
  const desktopMatch = await read('适合电脑看的结算页', async () => ({ variant: {
    type: 'choice', choice: 'second', confidence: 0.97, probabilities: { first: 0.01, second: 0.98, none: 0.01 },
  } }))
  assert.match(desktopMatch?.text ?? '', /private-desktop\.png/)
  query = vector(1, 0.98)
  duringDecision = () => { current = false }
  assert.equal(await read(), undefined)
  current = true
  duringDecision = () => { turn.abort() }
  assert.equal(await read(), undefined)
  turn = new AbortController()
  duringDecision = () => { mobile.name = '未公开项目-桌面端.png' }
  assert.equal(await read(), undefined, 'renaming while deciding invalidates the proof even if the path stays')
})
