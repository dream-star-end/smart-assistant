import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import {
  GEMINI_EMBEDDING_2_DIMENSIONS, GEMINI_EMBEDDING_2_MODEL, type MemoryGeminiProvider,
} from '@openclaude/storage'
import { MarkdownHybridIndex, type MarkdownHybridEmbedder, type MarkdownSourceDocument } from '../markdownHybridIndex.js'

const scope = 'core:coverage'
const query = 'illuminate'
const docs = Array.from({ length: 70 }, (_, i) => ({
  path: `note-${i}.md`, label: 'Log', content: i === 69 ? 'lantern' : `regular ${i}`,
}))
function vector(size: number, cosine: number) {
  const v = new Float32Array(size)
  v[0] = cosine
  v[1] = Math.sqrt(1 - cosine ** 2)
  return v
}

function fixture(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), 'md-coverage-'))
  const localDocs: string[] = []
  const cloudDocs: string[] = []
  const flags = { offline: false, failDocs: false, failQuery: false, crowd: false }
  const local: MarkdownHybridEmbedder = {
    modelId: 'local-onnx:multilingual-e5-small-q8:fixture', dimensions: 384,
    async embed(texts, kind) {
      if (kind === 'document') localDocs.push(...texts)
      if (kind === 'document' ? flags.failDocs : flags.failQuery) throw Error('local interruption')
      return texts.map(text => vector(384, kind === 'query' ? 1 : text.includes('lantern') ? 0.97 :
        flags.crowd && !/regular 6[4-8]/u.test(text) ? 1 : 0))
    },
  }
  const provider: MemoryGeminiProvider = {
    providerId: 'gemini', modelId: GEMINI_EMBEDDING_2_MODEL, dimensions: GEMINI_EMBEDDING_2_DIMENSIONS,
    backendId: 'generativelanguage.googleapis.com', maxBatchSize: 100,
    async embed(texts, kind) {
      if (flags.offline) throw Error('unavailable')
      if (kind === 'document') cloudDocs.push(...texts)
      return texts.map(text => vector(GEMINI_EMBEDDING_2_DIMENSIONS,
        kind === 'query' || text.includes('lantern') ? 1 : 0))
    },
    async embedMultimodal() { throw Error('unexpected') },
  }
  const index = new MarkdownHybridIndex({ dbPath: join(home, 'index.db'), embedder: local })
  t.after(() => { index.close(); rmSync(home, { recursive: true, force: true }) })
  const search = (sourceSnapshot: MarkdownSourceDocument[] = docs, key = scope) =>
    index.search(key, query, { limit: 1, sourceSnapshot, gemini: { provider, current: async () => true } })
  return { index, localDocs, cloudDocs, flags, search, provider }
}

test('a single cold file fills only uncovered chunks locally, keeping full offline recovery', async t => {
  const f = fixture(t)
  const source = [{ ...docs[0]!, content: docs.map((d, i) => `# Item ${i}\n${d.content}`).join('\n') }]
  await f.index.syncDocuments(scope, source, { enableVectors: false })
  const first = await f.search(source)
  assert.equal(first.cloudEmbedded, 64)
  assert.equal(first.hits[0]?.headingPath, 'Item 69')
  assert.equal(f.localDocs.length, 6)
  assert.ok(f.localDocs.every(s => s.includes('lantern') || /regular 6[4-8]/u.test(s)))
  assert.equal((await f.search(source)).cloudEmbedded, 6)
  assert.equal(f.localDocs.length, 6)
  f.flags.offline = true
  const offline = await f.search(source)
  assert.equal(offline.semanticBackend, 'local-onnx')
  assert.equal(offline.hits[0]?.headingPath, 'Item 69')
  assert.equal(f.localDocs.length, 70)
})

test('warm E5 rows already scored by Gemini must not crowd the uncovered tail out of KNN', async t => {
  const f = fixture(t)
  f.flags.crowd = true
  await f.index.syncDocuments(scope, docs)
  const first = await f.search()
  assert.equal(first.hits[0]?.path, docs[69]!.path)
  assert.equal(f.localDocs.length, 70)
  assert.equal(first.fallbackReason, null)
})

test('a local supplement cannot recreate or prune files changed during the cloud lookup', async t => {
  const f = fixture(t)
  const replacement = [{ path: 'replacement.md', label: 'Log', content: 'newauthoritative' }]
  await f.index.syncDocuments(scope, docs, { enableVectors: false })
  const embed = f.provider.embed.bind(f.provider)
  f.provider.embed = async (texts, kind, signal) => {
    if (kind === 'query') await f.index.syncDocuments(scope, replacement, { enableVectors: false })
    return embed(texts, kind, signal)
  }
  await f.search()
  const current = await f.index.search(scope, 'newauthoritative', { enableVectors: false })
  assert.equal(current.hits[0]?.path, 'replacement.md')
  assert.equal(f.localDocs.length, 0)
})

test('explicitly disabled vectors never trigger document preparation even with a configured provider', async t => {
  const f = fixture(t)
  await f.index.syncDocuments(scope, docs, { enableVectors: false })
  const result = await f.index.search(scope, 'lantern', {
    enableVectors: false, sourceSnapshot: docs, gemini: { provider: f.provider, current: async () => true },
  })
  assert.equal(result.hits[0]?.path, 'note-69.md')
  assert.equal(result.vectorEnabled, false)
  assert.equal(f.cloudDocs.length, 0)
  assert.equal(f.localDocs.length, 0)
})

for (const failure of ['failDocs', 'failQuery'] as const) {
  test(`a cold supplement error (${failure}) must not masquerade as a complete cloud search`, async t => {
    const f = fixture(t)
    f.flags[failure] = true
    await f.index.syncDocuments(scope, docs, { enableVectors: false })
    const first = await f.search()
    assert.equal(first.cloudEmbedded, 64)
    assert.equal(first.fallbackReason, failure === 'failDocs' ? 'document_embedding_failed' : 'vector_query_failed')
    f.flags[failure] = false
    const next = await f.search()
    assert.equal(next.fallbackReason, null)
    assert.equal(next.hits[0]?.path, docs[69]!.path)
  })
}

test('an unchanged cloud section survives a shifted heading, never a scope, label, path or eligibility change', async t => {
  const f = fixture(t)
  const note = { path: 'album.md', label: 'Album', content: '# Page\nfirst\n# Beacon\nlantern' }
  const change = async (doc: MarkdownSourceDocument, key = scope) => {
    await f.index.syncDocuments(key, [doc], { enableVectors: false })
    f.cloudDocs.length = 0
    return f.search([doc], key)
  }
  assert.equal((await change(note)).cloudEmbedded, 2)
  const shifted = { ...note, content: '# Cover\nintro\n# Page\nsecond\n# Beacon\nlantern' }
  const next = await change(shifted)
  assert.equal(next.cloudEmbedded, 2)
  assert.ok(f.cloudDocs.every(text => !text.includes('lantern')))
  assert.equal(next.hits[0]?.headingPath, 'Beacon')
  assert.equal((await change(shifted, 'project:other')).cloudEmbedded, 3)
  assert.equal((await change({ ...shifted, label: 'Renamed' })).cloudEmbedded, 3)
  assert.equal((await change({ ...shifted, path: 'different.md' })).cloudEmbedded, 3)
  assert.equal((await change(note)).cloudEmbedded, 2)
  const retired = { ...note, content: `---\nstatus: superseded\n---\n${note.content}` }
  await f.index.syncDocuments(scope, [retired], { enableVectors: false })
  assert.equal((await change(note)).cloudEmbedded, 2)
  await f.index.syncDocuments(scope, [], { enableVectors: false })
  assert.equal((await change(note)).cloudEmbedded, 2)
  assert.equal((await change(shifted, 'project:other')).cloudEmbedded, 0)
})
