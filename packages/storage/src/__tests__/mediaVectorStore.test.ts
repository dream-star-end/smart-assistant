import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, afterEach, beforeEach, describe, it } from 'node:test'

import type {
  EmbeddingKind,
  EmbeddingProvider,
  MultimodalEmbeddingInput,
  MultimodalEmbeddingProvider,
} from '../index.js'

const ENV_KEYS = [
  'OPENCLAUDE_HOME',
  'OPENAI_API_KEY',
  'GEMINI_API_KEY',
  'EMBEDDING_PROVIDER',
  'EMBEDDING_MODEL',
  'EMBEDDING_DIMENSIONS',
  'EMBEDDING_BASE_URL',
  'EMBEDDING_API_KEY',
] as const

const savedEnv = new Map<string, string | undefined>(ENV_KEYS.map((k) => [k, process.env[k]]))
for (const k of ENV_KEYS) delete process.env[k]

// OPENCLAUDE_HOME must be set before importing ../index.js because paths.ts captures HOME at module load.
const isolatedHomeDir = mkdtempSync(join(tmpdir(), 'oc-media-vec-home-'))
process.env.OPENCLAUDE_HOME = isolatedHomeDir

const storage = await import('../index.js')
assert.equal(
  storage.paths.home,
  isolatedHomeDir,
  'mediaVectorStore.test.ts must use an isolated OPENCLAUDE_HOME',
)

const {
  MEDIA_DEFAULT_MAX_FILE_BYTES,
  MEDIA_PDF_MAX_PAGES_PER_CHUNK,
  MEDIA_VIDEO_MAX_DURATION_SEC,
  OpenAIEmbeddingProvider,
  closeSessionsDb,
  deleteMediaVectorsByPath,
  getSessionsDb,
  indexMediaFile,
  inferMediaMimeFromPath,
  initMediaVectorStore,
  isSupportedMediaMime,
  normalizeMediaMime,
  parseMp4DurationSeconds,
  resetEmbeddingProvider,
  resetMediaVectorStore,
  resetVectorStore,
  searchMediaByQuery,
} = storage

class FakeMultimodalProvider implements MultimodalEmbeddingProvider {
  readonly providerId: string
  readonly modelId: string
  readonly dimensions: number
  readonly backendId: string
  embedCalls = 0
  embedMultimodalCalls = 0
  lastMultimodalInputs: MultimodalEmbeddingInput[] = []

  constructor(
    private readonly opts: {
      providerId?: string
      modelId?: string
      backendId?: string
      dimensions: number
      onEmbed?: (texts: string[], kind?: EmbeddingKind) => Float32Array[]
      onEmbedMultimodal?: (
        inputs: MultimodalEmbeddingInput[],
        kind?: EmbeddingKind,
      ) => Float32Array[]
    },
  ) {
    this.providerId = opts.providerId ?? 'gemini'
    this.modelId = opts.modelId ?? 'gemini-embedding-2'
    this.backendId = opts.backendId ?? 'generativelanguage.googleapis.com'
    this.dimensions = opts.dimensions
  }

  async embed(texts: string[], kind?: EmbeddingKind): Promise<Float32Array[]> {
    this.embedCalls++
    if (this.opts.onEmbed) {
      return this.opts.onEmbed(texts, kind)
    }
    return texts.map(() => {
      const v = new Float32Array(this.dimensions)
      v[0] = 1
      return v
    })
  }

  async embedMultimodal(
    inputs: MultimodalEmbeddingInput[],
    kind?: EmbeddingKind,
  ): Promise<Float32Array[]> {
    this.embedMultimodalCalls++
    this.lastMultimodalInputs = inputs
    if (this.opts.onEmbedMultimodal) {
      return this.opts.onEmbedMultimodal(inputs, kind)
    }
    return inputs.map(() => {
      const v = new Float32Array(this.dimensions)
      v[0] = 1
      return v
    })
  }
}

function makeMp4MvhdV0(timescale: number, duration: number): Buffer {
  const ftyp = Buffer.alloc(16)
  ftyp.writeUInt32BE(16, 0)
  ftyp.write('ftyp', 4, 4, 'ascii')
  ftyp.write('isom', 8, 4, 'ascii')

  const mvhdPayload = Buffer.alloc(100)
  mvhdPayload.writeUInt8(0, 0)
  mvhdPayload.writeUInt32BE(timescale, 12)
  mvhdPayload.writeUInt32BE(duration, 16)

  const mvhdHeader = Buffer.alloc(8)
  mvhdHeader.writeUInt32BE(8 + mvhdPayload.byteLength, 0)
  mvhdHeader.write('mvhd', 4, 4, 'ascii')
  const mvhd = Buffer.concat([mvhdHeader, mvhdPayload])

  const moovHeader = Buffer.alloc(8)
  moovHeader.writeUInt32BE(8 + mvhd.byteLength, 0)
  moovHeader.write('moov', 4, 4, 'ascii')
  return Buffer.concat([ftyp, moovHeader, mvhd])
}

function buildMinimalPdf(pageCount: number): Buffer {
  const kids = Array.from({ length: pageCount }, (_, i) => `${i + 3} 0 R`).join(' ')
  const objects: string[] = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    `2 0 obj\n<< /Type /Pages /Kids [${kids}] /Count ${pageCount} >>\nendobj\n`,
  ]
  for (let i = 0; i < pageCount; i++) {
    objects.push(
      `${i + 3} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] >>\nendobj\n`,
    )
  }
  const parts: Buffer[] = [Buffer.from('%PDF-1.4\n', 'latin1')]
  const offsets: number[] = [0]
  let offset = parts[0].byteLength
  for (const obj of objects) {
    offsets.push(offset)
    const b = Buffer.from(obj, 'latin1')
    parts.push(b)
    offset += b.byteLength
  }
  const xrefOffset = offset
  const xref = [`xref\n0 ${offsets.length}\n`, '0000000000 65535 f \n']
  for (let i = 1; i < offsets.length; i++) {
    xref.push(`${String(offsets[i]).padStart(10, '0')} 00000 n \n`)
  }
  xref.push(`trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`)
  parts.push(Buffer.from(xref.join(''), 'latin1'))
  return Buffer.concat(parts)
}

async function createSyntheticPdf(filePath: string, pageCount: number): Promise<void> {
  await writeFile(filePath, buildMinimalPdf(pageCount))
}

async function resetIsolatedDb(): Promise<void> {
  resetEmbeddingProvider()
  resetVectorStore()
  resetMediaVectorStore()
  await closeSessionsDb()
  for (const suffix of ['', '-wal', '-shm']) {
    await rm(join(isolatedHomeDir, `sessions.db${suffix}`), { force: true })
  }
}

describe('mediaVectorStore', () => {
  let mediaDir = ''

  beforeEach(async () => {
    for (const k of ENV_KEYS) {
      if (k !== 'OPENCLAUDE_HOME') delete process.env[k]
    }
    await resetIsolatedDb()
    mediaDir = await mkdtemp(join(tmpdir(), 'oc-media-vec-files-'))
  })

  afterEach(async () => {
    await resetIsolatedDb()
    await rm(mediaDir, { recursive: true, force: true })
  })

  after(async () => {
    await resetIsolatedDb()
    for (const k of ENV_KEYS) {
      const prev = savedEnv.get(k)
      if (prev === undefined) delete process.env[k]
      else process.env[k] = prev
    }
    await rm(isolatedHomeDir, { recursive: true, force: true })
  })

  it('re-exports the complete public contract from packages/storage/src/index.ts', () => {
    assert.equal(MEDIA_PDF_MAX_PAGES_PER_CHUNK, 6)
    assert.equal(MEDIA_VIDEO_MAX_DURATION_SEC, 120)
    assert.equal(MEDIA_DEFAULT_MAX_FILE_BYTES, 20 * 1024 * 1024)
    assert.equal(typeof normalizeMediaMime, 'function')
    assert.equal(typeof isSupportedMediaMime, 'function')
    assert.equal(typeof inferMediaMimeFromPath, 'function')
    assert.equal(typeof parseMp4DurationSeconds, 'function')
    assert.equal(typeof initMediaVectorStore, 'function')
    assert.equal(typeof resetMediaVectorStore, 'function')
    assert.equal(typeof indexMediaFile, 'function')
    assert.equal(typeof searchMediaByQuery, 'function')
    assert.equal(typeof deleteMediaVectorsByPath, 'function')
  })

  it('existing media search skips absent, mismatched, filtered and revoked indexes without embedding or rebuilding', async () => {
    const provider = new FakeMultimodalProvider({ dimensions: 4 })
    const options = { provider, existingIndexOnly: true }
    assert.deepEqual((await searchMediaByQuery('photo', options)).hits, [])
    const photo = join(mediaDir, 'existing.png')
    await writeFile(photo, 'synthetic')
    await indexMediaFile(photo, { provider })
    resetMediaVectorStore()
    resetVectorStore()
    await closeSessionsDb() // CLI/MCP may open the index from a different process.
    const other = new FakeMultimodalProvider({ dimensions: 4, modelId: 'other' })
    for (const extra of [
      { mimePrefix: 'audio/' }, { provider: other }, { stillAllowed: async () => false },
    ]) {
      assert.deepEqual((await searchMediaByQuery('photo', { ...options, ...extra })).hits, [])
    }
    assert.equal(provider.embedCalls + other.embedCalls + other.embedMultimodalCalls, 0)
    assert.equal((await searchMediaByQuery('photo', options)).hits[0]?.filePath, photo)
    assert.equal(provider.embedCalls, 1)
    assert.equal(provider.embedMultimodalCalls, 1)
    let checks = 0
    const revoked = await searchMediaByQuery('photo', { ...options, stillAllowed: async () => ++checks === 1 })
    assert.deepEqual(revoked.hits, [])
    assert.equal(checks, 2)
  })

  it('existing media search skips deleted, replaced and disallowed files, refilling topK with valid PDF pages', async () => {
    let rank = 0
    const provider = new FakeMultimodalProvider({
      dimensions: 4,
      onEmbedMultimodal: inputs => inputs.map(() => new Float32Array([1, rank++, 0, 0])),
    })
    const [gone, changed, alias, hidden, target] =
      ['gone.png', 'changed.png', 'alias.png', 'hidden.png', 'target.png'].map(n => join(mediaDir, n))
    for (const file of [gone, changed, alias, hidden]) {
      await writeFile(file, file)
      await indexMediaFile(file, { provider })
    }
    await rm(gone)
    await writeFile(changed, 'x'.repeat(Buffer.byteLength(changed)))
    await rm(alias)
    await writeFile(target, alias)
    await symlink(target, alias)
    const pdf = join(mediaDir, 'manual.pdf')
    await createSyntheticPdf(pdf, 7)
    await indexMediaFile(pdf, { provider })
    const result = await searchMediaByQuery('manual', {
      provider, existingIndexOnly: true, topK: 1,
      allowPath: path => ![hidden, target].includes(path),
    })
    assert.deepEqual(result.hits.map(h => [h.filePath, h.pageStart, h.pageEnd]), [[pdf, 1, 6]])
    assert.equal(provider.embedCalls, 1)
  })

  it('indexes images + 13-page PDF, deduplicates by sha256, and ranks cross-modal search with mimePrefix filter', async () => {
    const catImg = join(mediaDir, 'cat.png')
    const dogImg = join(mediaDir, 'dog.jpg')
    const pdfPath = join(mediaDir, 'handbook.pdf')
    await writeFile(catImg, Buffer.from('PNG_CAT_IMAGE_BYTES'))
    await writeFile(dogImg, Buffer.from('JPG_DOG_IMAGE_BYTES'))
    await createSyntheticPdf(pdfPath, 13)

    const catB64 = Buffer.from('PNG_CAT_IMAGE_BYTES').toString('base64')
    const dogB64 = Buffer.from('JPG_DOG_IMAGE_BYTES').toString('base64')

    const provider = new FakeMultimodalProvider({
      dimensions: 4,
      onEmbed: (texts) => {
        const q = texts[0] ?? ''
        // Return unnormalized vectors to prove L2 normalization happens before cosine KNN
        if (q.includes('cat')) return [new Float32Array([5, 0, 0, 0])]
        if (q.includes('pdf')) return [new Float32Array([0, 0, 8, 0])]
        return [new Float32Array([0, 4, 0, 0])]
      },
      onEmbedMultimodal: (inputs) =>
        inputs.map((input, idx) => {
          const part = input.parts[0]
          assert.ok(part && 'inlineData' in part)
          if (part.inlineData.data === catB64) {
            return new Float32Array([10, 0, 0, 0]) // cos with cat query = 1.0
          }
          if (part.inlineData.data === dogB64) {
            return new Float32Array([0, 10, 0, 0]) // cos with cat query = 0.0
          }
          // 13-page PDF splits into 3 chunks:
          // chunk 0 (p1-6): aligned with pdf query [0, 0, 5, 0]
          // chunk 1 (p7-12): partially aligned with cat [3, 4, 0, 0] -> cos = 0.6
          // chunk 2 (p13-13): [0, 0, 0, 5] -> cos = 0.0
          if (idx === 0) return new Float32Array([0, 0, 5, 0])
          if (idx === 1) return new Float32Array([3, 4, 0, 0])
          return new Float32Array([0, 0, 0, 5])
        }),
    })

    const rCat = await indexMediaFile(catImg, { provider })
    assert.equal(rCat.status, 'indexed')
    assert.equal(rCat.mimeType, 'image/png')
    assert.equal(rCat.chunksIndexed, 1)
    assert.equal(rCat.chunksTotal, 1)
    assert.equal(rCat.records.length, 1)
    assert.equal(rCat.records[0].pageStart, null)
    assert.equal(rCat.records[0].pageEnd, null)
    assert.equal(provider.embedMultimodalCalls, 1)

    // Second call with identical file deduplicates via sha256 without invoking embedMultimodal
    const rCatDup = await indexMediaFile(catImg, { provider })
    assert.equal(rCatDup.status, 'deduped')
    assert.equal(rCatDup.chunksIndexed, 0)
    assert.equal(rCatDup.chunksTotal, 1)
    assert.equal(rCatDup.sha256, rCat.sha256)
    assert.equal(provider.embedMultimodalCalls, 1)

    // Copy identical bytes to a second path -> deduped & updates filePath without re-embedding
    const catCopy = join(mediaDir, 'cat-renamed.png')
    await writeFile(catCopy, Buffer.from('PNG_CAT_IMAGE_BYTES'))
    const rCatCopy = await indexMediaFile(catCopy, { provider })
    assert.equal(rCatCopy.status, 'deduped')
    assert.equal(rCatCopy.filePath, catCopy)
    assert.equal(rCatCopy.records[0].filePath, catCopy)
    assert.equal(provider.embedMultimodalCalls, 1)

    const rDog = await indexMediaFile(dogImg, { provider })
    assert.equal(rDog.status, 'indexed')
    assert.equal(rDog.mimeType, 'image/jpeg')

    const rPdf = await indexMediaFile(pdfPath, { provider })
    assert.equal(rPdf.status, 'indexed')
    assert.equal(rPdf.mimeType, 'application/pdf')
    assert.equal(rPdf.chunksIndexed, 3)
    assert.equal(rPdf.chunksTotal, 3)
    assert.deepEqual(
      rPdf.records.map((rec) => [rec.pageStart, rec.pageEnd]),
      [
        [1, 6],
        [7, 12],
        [13, 13],
      ],
    )

    // Cross-modal search for "cat": catCopy (1.0) > pdf p7-12 (0.6) > orthogonal (~0.0)
    const searchAll = await searchMediaByQuery('fluffy cat', { provider, topK: 5 })
    assert.equal(searchAll.status, 'ok')
    assert.equal(searchAll.hits.length, 5)
    assert.equal(searchAll.hits[0].filePath, catCopy)
    assert.ok(Math.abs(searchAll.hits[0].score - 1.0) < 1e-4)
    assert.equal(searchAll.hits[1].filePath, pdfPath)
    assert.equal(searchAll.hits[1].pageStart, 7)
    assert.equal(searchAll.hits[1].pageEnd, 12)
    assert.ok(Math.abs(searchAll.hits[1].score - 0.6) < 1e-4)
    for (let i = 1; i < searchAll.hits.length; i++) {
      assert.ok(
        searchAll.hits[i - 1].score >= searchAll.hits[i].score - 1e-6,
        'hits must be sorted descending by score',
      )
    }

    // Filter with mimePrefix: 'image/'
    const imageOnly = await searchMediaByQuery('fluffy cat', {
      provider,
      topK: 5,
      mimePrefix: 'image/',
    })
    assert.equal(imageOnly.status, 'ok')
    assert.equal(imageOnly.hits.length, 2)
    assert.ok(imageOnly.hits.every((h) => h.mimeType.startsWith('image/')))
    assert.equal(imageOnly.hits[0].filePath, catCopy)

    // Filter with mimePrefix: 'application/pdf' even when images score higher for the query
    const pdfOnly = await searchMediaByQuery('fluffy cat', {
      provider,
      topK: 1,
      mimePrefix: 'application/pdf',
    })
    assert.equal(pdfOnly.status, 'ok')
    assert.equal(pdfOnly.hits.length, 1)
    assert.equal(pdfOnly.hits[0].filePath, pdfPath)
    assert.equal(pdfOnly.hits[0].pageStart, 7)
    assert.equal(pdfOnly.hits[0].pageEnd, 12)
  })

  it('enforces <=120s video duration, maxFileBytes, unsupported MIME, and fail-soft PDF split skip', async () => {
    const provider = new FakeMultimodalProvider({ dimensions: 4 })

    // Short video (60s) -> indexed
    const shortMp4 = join(mediaDir, 'short.mp4')
    await writeFile(shortMp4, makeMp4MvhdV0(1000, 60_000))
    const rShort = await indexMediaFile(shortMp4, { provider })
    assert.equal(rShort.status, 'indexed')
    assert.equal(rShort.mimeType, 'video/mp4')
    assert.equal(provider.embedMultimodalCalls, 1)

    // Long video (125s via real mvhd) -> skipped without embedding
    const longMp4 = join(mediaDir, 'long.mp4')
    await writeFile(longMp4, makeMp4MvhdV0(1000, 125_000))
    const rLong = await indexMediaFile(longMp4, { provider })
    assert.equal(rLong.status, 'skipped')
    assert.equal(rLong.reason, 'video_duration_exceeded')
    assert.equal(provider.embedMultimodalCalls, 1)

    // Injected videoDurationProbe > 120s -> skipped
    const movPath = join(mediaDir, 'clip.mov')
    await writeFile(movPath, Buffer.from('opaque-mov-bytes'))
    const rProbe = await indexMediaFile(movPath, {
      provider,
      videoDurationProbe: async () => 180,
    })
    assert.equal(rProbe.status, 'skipped')
    assert.equal(rProbe.reason, 'video_duration_exceeded')

    // Unsupported MIME -> skipped
    const txtPath = join(mediaDir, 'note.txt')
    await writeFile(txtPath, 'hello')
    const rTxt = await indexMediaFile(txtPath, { provider })
    assert.equal(rTxt.status, 'skipped')
    assert.equal(rTxt.reason, 'unsupported_mime')

    // Oversized file -> skipped
    const bigPng = join(mediaDir, 'big.png')
    await writeFile(bigPng, Buffer.alloc(2048, 0xab))
    const rBig = await indexMediaFile(bigPng, { provider, maxFileBytes: 1024 })
    assert.equal(rBig.status, 'skipped')
    assert.equal(rBig.reason, 'file_too_large')

    // PDF splitter unavailable -> skipped fail-soft
    const pdfPath = join(mediaDir, 'unsplit.pdf')
    await writeFile(pdfPath, Buffer.from('%PDF-1.4\n%%EOF\n'))
    const rPdf = await indexMediaFile(pdfPath, {
      provider,
      pdfSplitter: async () => null,
    })
    assert.equal(rPdf.status, 'skipped')
    assert.equal(rPdf.reason, 'pdf_split_unavailable')
  })

  it('degrades gracefully when provider is unavailable or non-multimodal (e.g. OpenAI)', async () => {
    const imgPath = join(mediaDir, 'sample.png')
    await writeFile(imgPath, Buffer.from('PNG_SAMPLE'))

    // No env / no provider
    const skipNoEnv = await indexMediaFile(imgPath)
    assert.equal(skipNoEnv.status, 'skipped')
    assert.equal(skipNoEnv.reason, 'multimodal_provider_unavailable')

    const degNoEnv = await searchMediaByQuery('sample')
    assert.equal(degNoEnv.status, 'degraded')
    assert.equal(degNoEnv.reason, 'multimodal_provider_unavailable')
    assert.deepEqual(degNoEnv.hits, [])

    // Non-multimodal OpenAI provider
    const openAiProvider: EmbeddingProvider = new OpenAIEmbeddingProvider({
      apiKey: 'sk-fake-openai-key',
      dimensions: 8,
    })
    const skipOpenAi = await indexMediaFile(imgPath, { provider: openAiProvider })
    assert.equal(skipOpenAi.status, 'skipped')
    assert.equal(skipOpenAi.reason, 'multimodal_provider_unavailable')

    const degOpenAi = await searchMediaByQuery('sample', { provider: openAiProvider })
    assert.equal(degOpenAi.status, 'degraded')
    assert.equal(degOpenAi.reason, 'multimodal_provider_unavailable')
    assert.deepEqual(degOpenAi.hits, [])
  })

  it('clears and rebuilds media_vec + media_embeddings on embedding model or dimension switch', async () => {
    const img1 = join(mediaDir, 'img1.png')
    const img2 = join(mediaDir, 'img2.png')
    await writeFile(img1, Buffer.from('IMAGE_ONE'))
    await writeFile(img2, Buffer.from('IMAGE_TWO'))

    const providerA = new FakeMultimodalProvider({
      modelId: 'gemini-embedding-2-alpha',
      dimensions: 4,
      onEmbedMultimodal: () => [new Float32Array([1, 0, 0, 0])],
      onEmbed: () => [new Float32Array([1, 0, 0, 0])],
    })

    const r1 = await indexMediaFile(img1, { provider: providerA })
    assert.equal(r1.status, 'indexed')
    const s1 = await searchMediaByQuery('img1', { provider: providerA })
    assert.equal(s1.status, 'ok')
    assert.equal(s1.hits.length, 1)
    assert.equal(s1.hits[0].filePath, img1)

    // Switch to different dimensions (4 -> 8) and model -> old media_vec & media_embeddings cleared
    const providerB = new FakeMultimodalProvider({
      modelId: 'gemini-embedding-2-beta',
      dimensions: 8,
      onEmbedMultimodal: () => [new Float32Array([0, 1, 0, 0, 0, 0, 0, 0])],
      onEmbed: () => [new Float32Array([0, 1, 0, 0, 0, 0, 0, 0])],
    })

    const sAfterDimSwitch = await searchMediaByQuery('img1', { provider: providerB })
    assert.equal(sAfterDimSwitch.status, 'ok')
    assert.deepEqual(sAfterDimSwitch.hits, [])

    const db = await getSessionsDb()
    const countAfterSwitch = (
      db.prepare('SELECT COUNT(*) AS n FROM media_embeddings').get() as { n: number }
    ).n
    assert.equal(countAfterSwitch, 0)

    const r2 = await indexMediaFile(img2, { provider: providerB })
    assert.equal(r2.status, 'indexed')
    const s2 = await searchMediaByQuery('img2', { provider: providerB })
    assert.equal(s2.status, 'ok')
    assert.equal(s2.hits.length, 1)
    assert.equal(s2.hits[0].filePath, img2)

    // Switch model with SAME dimensions (8 -> 8) -> old media rows also cleared
    const providerC = new FakeMultimodalProvider({
      modelId: 'gemini-embedding-2-gamma',
      dimensions: 8,
      onEmbedMultimodal: () => [new Float32Array([0, 0, 1, 0, 0, 0, 0, 0])],
      onEmbed: () => [new Float32Array([0, 0, 1, 0, 0, 0, 0, 0])],
    })
    const sAfterModelSwitch = await searchMediaByQuery('img2', { provider: providerC })
    assert.equal(sAfterModelSwitch.status, 'ok')
    assert.deepEqual(sAfterModelSwitch.hits, [])
  })

  it('deletes all chunk vectors and metadata rows via deleteMediaVectorsByPath (including cold DB handle)', async () => {
    const pdfPath = join(mediaDir, 'to-delete.pdf')
    const keepImg = join(mediaDir, 'keep.png')
    await createSyntheticPdf(pdfPath, 13)
    await writeFile(keepImg, Buffer.from('KEEP_IMAGE'))

    const provider = new FakeMultimodalProvider({
      dimensions: 4,
      onEmbedMultimodal: (inputs) => inputs.map(() => new Float32Array([1, 0, 0, 0])),
      onEmbed: () => [new Float32Array([1, 0, 0, 0])],
    })

    const rPdf = await indexMediaFile(pdfPath, { provider })
    assert.equal(rPdf.status, 'indexed')
    assert.equal(rPdf.chunksIndexed, 3)

    const rKeep = await indexMediaFile(keepImg, { provider })
    assert.equal(rKeep.status, 'indexed')

    // Simulate cold restart before deleteMediaVectorsByPath
    resetMediaVectorStore()
    resetVectorStore()
    await closeSessionsDb()

    const deleted = await deleteMediaVectorsByPath(pdfPath)
    assert.equal(deleted, 3)
    assert.equal(await deleteMediaVectorsByPath(pdfPath), 0)

    const remaining = await searchMediaByQuery('anything', { provider, topK: 10 })
    assert.equal(remaining.status, 'ok')
    assert.equal(remaining.hits.length, 1)
    assert.equal(remaining.hits[0].filePath, keepImg)
  })
})
