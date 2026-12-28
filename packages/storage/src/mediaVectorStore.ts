/**
 * Multimodal Media Vector Store (OCV5-1225 Phase 1.2)
 *
 * Stores cross-modal embeddings (images, <=6-page PDF chunks, audio, <=120s short video)
 * inside sessions.db using sqlite-vec (`media_vec`) + metadata table (`media_embeddings`).
 *
 * Shares the embedding index identity lifecycle with `vectorStore.ts`: switching
 * embedding backend, model, or dimensions automatically clears stale `media_vec`
 * and `media_embeddings` rows before recreating `media_vec` with the new dimensions.
 */

import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { open, readFile, realpath, stat } from 'node:fs/promises'
import { resolve } from 'node:path'
import type Database from 'better-sqlite3'
import * as sqliteVec from 'sqlite-vec'
import {
  type EmbeddingProvider,
  type MultimodalEmbeddingInput,
  type MultimodalEmbeddingProvider,
  currentEmbeddingProvider,
  getEmbeddingProvider,
  isEmbeddingAvailable,
  isMultimodalEmbeddingProvider,
} from './embedding.js'
import {
  MEDIA_DEFAULT_MAX_FILE_BYTES,
  MEDIA_PDF_MAX_PAGES_PER_CHUNK,
  MEDIA_VIDEO_MAX_DURATION_SEC,
  type MediaChunk,
  type PdfChunkSplitter,
  defaultPdfChunkSplitter,
  inferMediaMimeFromPath,
  isSupportedMediaMime,
  isVideoMediaMime,
  normalizeMediaMime,
  parseMp4DurationSeconds,
  probeVideoDurationWithFfprobe,
} from './mediaChunker.js'
import { getSessionsDb } from './sessionsDb.js'
import { closestMediaChunks, mediaScope } from './mediaVectorScope.js'
import { initVectorStore, notePersistentVectorMutation } from './vectorStore.js'

// ── Public Types ─────────────────────────────────────────

export interface MediaEmbeddingRecord {
  id: string
  sha256: string
  filePath: string
  mimeType: string
  pageStart: number | null
  pageEnd: number | null
  sizeBytes: number
  mtimeMs: number
  createdAt: number
}

export interface MediaIndexResult {
  status: 'indexed' | 'deduped' | 'skipped'
  reason?: string
  filePath: string
  mimeType?: string
  sha256?: string
  chunksIndexed: number
  chunksTotal: number
  records: MediaEmbeddingRecord[]
}

export interface MediaSearchHit {
  id: string
  filePath: string
  mimeType: string
  pageStart: number | null
  pageEnd: number | null
  sizeBytes: number
  mtimeMs: number
  sha256: string
  score: number
}

export interface MediaSearchResult {
  status: 'ok' | 'degraded'
  reason?: string
  hits: MediaSearchHit[]
}

export interface IndexMediaOptions {
  provider?: EmbeddingProvider | null
  mimeType?: string
  maxFileBytes?: number
  maxVideoDurationSec?: number
  pdfSplitter?: PdfChunkSplitter
  videoDurationProbe?: (filePath: string, mimeType: string) => Promise<number | null>
}

export interface SearchMediaOptions {
  topK?: number
  mimePrefix?: string
  provider?: EmbeddingProvider | null
  /** Query an existing compatible index only. Never rebuild or re-embed on a tool read. */
  existingIndexOnly?: boolean
  allowPath?: (path: string) => boolean
  stillAllowed?: () => Promise<boolean>
  /** Pinned originals by canonical path and SHA-256. Implies existingIndexOnly. */
  candidates?: ReadonlyMap<string, string>
  signal?: AbortSignal
}

// ── Internal State & Helpers ─────────────────────────────

interface MediaEmbeddingRow {
  id: string
  sha256: string
  file_path: string
  mime_type: string
  page_start: number | null
  page_end: number | null
  size_bytes: number
  mtime_ms: number
  created_at: number
}

let _mediaVecDb: Database.Database | null = null
let _mediaVecDimensions = 0
const _sqliteVecLoadedDbs = new WeakSet<Database.Database>()

function tableExists(db: Database.Database, name: string): boolean {
  return db.prepare('SELECT 1 FROM sqlite_master WHERE name = ?').get(name) !== undefined
}

function ensureMediaMetadataSchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS media_embeddings (
      id TEXT PRIMARY KEY,
      sha256 TEXT NOT NULL,
      file_path TEXT NOT NULL,
      mime_type TEXT NOT NULL,
      page_start INTEGER,
      page_end INTEGER,
      size_bytes INTEGER NOT NULL,
      mtime_ms INTEGER NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_media_embeddings_sha256 ON media_embeddings(sha256);
    CREATE INDEX IF NOT EXISTS idx_media_embeddings_file_path ON media_embeddings(file_path);
    CREATE INDEX IF NOT EXISTS idx_media_embeddings_mime_type ON media_embeddings(mime_type);
  `)
}

function createMediaVecTable(db: Database.Database, dimensions: number): void {
  db.exec(`
    CREATE VIRTUAL TABLE IF NOT EXISTS media_vec USING vec0(
      id TEXT PRIMARY KEY,
      embedding FLOAT[${dimensions}] distance_metric=cosine
    );
  `)
}

function mediaVecMatchesDimensions(db: Database.Database, dimensions: number): boolean {
  if (!tableExists(db, 'media_vec')) return false
  const probe = new Float32Array(dimensions)
  try {
    db.prepare('SELECT id FROM media_vec WHERE embedding MATCH ? AND k = 1').all(probe)
    return true
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    if (msg.includes('dimensions') || msg.includes('vector')) return false
    return true
  }
}

function l2Normalize(vec: Float32Array): Float32Array {
  let sumSq = 0
  for (let i = 0; i < vec.length; i++) {
    const v = vec[i]
    sumSq += v * v
  }
  const norm = Math.sqrt(sumSq)
  const out = new Float32Array(vec.length)
  if (norm > 0 && Number.isFinite(norm)) {
    for (let i = 0; i < vec.length; i++) {
      out[i] = vec[i] / norm
    }
  } else {
    out.set(vec)
  }
  return out
}

function cosineDistanceToScore(distance: number): number {
  if (!Number.isFinite(distance)) return 0
  return Math.max(-1, Math.min(1, 1 - distance))
}

function rowToRecord(row: MediaEmbeddingRow): MediaEmbeddingRecord {
  return {
    id: row.id,
    sha256: row.sha256,
    filePath: row.file_path,
    mimeType: row.mime_type,
    pageStart: row.page_start,
    pageEnd: row.page_end,
    sizeBytes: row.size_bytes,
    mtimeMs: row.mtime_ms,
    createdAt: row.created_at,
  }
}

function buildMediaChunkId(
  sha256: string,
  pageStart: number | null,
  pageEnd: number | null,
  chunkIndex: number,
  totalChunks: number,
): string {
  if (pageStart !== null && pageEnd !== null) {
    return `${sha256}:p${pageStart}-${pageEnd}`
  }
  return totalChunks === 1 ? sha256 : `${sha256}:c${chunkIndex}`
}

function resolveMultimodalProvider(
  explicit?: EmbeddingProvider | null,
): MultimodalEmbeddingProvider | null {
  let candidate: EmbeddingProvider | null = null
  if (explicit !== undefined) {
    candidate = explicit
  } else {
    const existing = currentEmbeddingProvider()
    if (existing) {
      candidate = existing
    } else if (isEmbeddingAvailable()) {
      try {
        candidate = getEmbeddingProvider()
      } catch {
        return null
      }
    }
  }
  if (!candidate || !isMultimodalEmbeddingProvider(candidate)) {
    return null
  }
  return candidate
}

function skippedResult(
  filePath: string,
  reason: string,
  extra?: { mimeType?: string; sha256?: string; chunksTotal?: number },
): MediaIndexResult {
  return {
    status: 'skipped',
    reason,
    filePath,
    ...(extra?.mimeType ? { mimeType: extra.mimeType } : {}),
    ...(extra?.sha256 ? { sha256: extra.sha256 } : {}),
    chunksIndexed: 0,
    chunksTotal: extra?.chunksTotal ?? 0,
    records: [],
  }
}

// ── Initialization & Lifecycle ───────────────────────────

/**
 * Initialize `media_vec` (sqlite-vec virtual table) and `media_embeddings` in sessions.db.
 * Delegates embedding identity alignment to `initVectorStore(dimensions, provider)` first so
 * switching models or dimensions automatically clears stale media vectors before recreating
 * `media_vec` with the target dimensions.
 */
export async function initMediaVectorStore(
  dimensions: number,
  provider?: EmbeddingProvider | null,
): Promise<Database.Database> {
  if (!Number.isFinite(dimensions) || dimensions <= 0 || !Number.isInteger(dimensions)) {
    throw new Error(
      `initMediaVectorStore: dimensions must be a positive integer, got ${dimensions}`,
    )
  }

  const db = await initVectorStore(dimensions, provider)
  _sqliteVecLoadedDbs.add(db)
  ensureMediaMetadataSchema(db)

  const exists = tableExists(db, 'media_vec')
  if (!exists) {
    createMediaVecTable(db, dimensions)
  } else if (_mediaVecDb !== db || _mediaVecDimensions !== dimensions) {
    if (!mediaVecMatchesDimensions(db, dimensions)) {
      db.transaction(() => {
        db.exec('DROP TABLE IF EXISTS media_vec; DELETE FROM media_embeddings;')
        createMediaVecTable(db, dimensions)
      })()
    }
  }

  _mediaVecDb = db
  _mediaVecDimensions = dimensions
  return db
}

/** Reset cached media vector store state (for testing). */
export function resetMediaVectorStore(): void {
  _mediaVecDb = null
  _mediaVecDimensions = 0
}

// ── Deduplication & Chunk Preparation ────────────────────

function tryReuseExistingMediaSha(
  db: Database.Database,
  sha256: string,
  targetPath: string,
  mtimeMs: number,
): MediaEmbeddingRecord[] | null {
  const existingRows = db
    .prepare(
      `SELECT id, sha256, file_path, mime_type, page_start, page_end, size_bytes, mtime_ms, created_at
       FROM media_embeddings
       WHERE sha256 = ?
       ORDER BY page_start ASC, id ASC`,
    )
    .all(sha256) as MediaEmbeddingRow[]

  if (existingRows.length === 0) return null

  const existingIds = existingRows.map((row) => row.id)
  const placeholders = existingIds.map(() => '?').join(',')
  const vecRows = db
    .prepare(`SELECT id FROM media_vec WHERE id IN (${placeholders})`)
    .all(...existingIds) as Array<{ id: string }>

  if (vecRows.length !== existingRows.length) {
    return null
  }

  db.transaction(() => {
    const staleAtPath = db
      .prepare('SELECT id FROM media_embeddings WHERE file_path = ? AND sha256 != ?')
      .all(targetPath, sha256) as Array<{ id: string }>
    if (staleAtPath.length > 0) {
      const delVec = db.prepare('DELETE FROM media_vec WHERE id = ?')
      const delMeta = db.prepare('DELETE FROM media_embeddings WHERE id = ?')
      for (const row of staleAtPath) {
        delVec.run(row.id)
        delMeta.run(row.id)
      }
      notePersistentVectorMutation(db)
    }
    db.prepare('UPDATE media_embeddings SET file_path = ?, mtime_ms = ? WHERE sha256 = ?').run(
      targetPath,
      mtimeMs,
      sha256,
    )
  })()

  return existingRows.map((row) => ({
    ...rowToRecord(row),
    filePath: targetPath,
    mtimeMs,
  }))
}

async function prepareChunksForMedia(
  targetPath: string,
  mimeType: string,
  buf: Buffer,
  opts?: IndexMediaOptions,
): Promise<{ ok: true; chunks: MediaChunk[] } | { ok: false; reason: string }> {
  if (isVideoMediaMime(mimeType)) {
    const maxSec = opts?.maxVideoDurationSec ?? MEDIA_VIDEO_MAX_DURATION_SEC
    const durationSec = opts?.videoDurationProbe
      ? await opts.videoDurationProbe(targetPath, mimeType)
      : (parseMp4DurationSeconds(buf) ?? (await probeVideoDurationWithFfprobe(targetPath)))
    if (durationSec !== null && durationSec > maxSec) {
      return { ok: false, reason: 'video_duration_exceeded' }
    }
    return {
      ok: true,
      chunks: [{ mimeType, data: buf, pageStart: null, pageEnd: null }],
    }
  }

  if (mimeType === 'application/pdf') {
    const splitter = opts?.pdfSplitter ?? defaultPdfChunkSplitter
    const split = await splitter(targetPath, MEDIA_PDF_MAX_PAGES_PER_CHUNK)
    if (!split) {
      return { ok: false, reason: 'pdf_split_unavailable' }
    }
    if (split.chunks.length === 0) {
      return { ok: false, reason: 'empty_pdf' }
    }
    return { ok: true, chunks: split.chunks }
  }

  return {
    ok: true,
    chunks: [{ mimeType, data: buf, pageStart: null, pageEnd: null }],
  }
}

// ── Indexing ─────────────────────────────────────────────

/**
 * Index a local media file (image, PDF, audio, or short video) into `media_vec`.
 * Fail-soft: unsupported MIME types, oversized files, >120s videos, unavailable PDF splitters,
 * or non-multimodal providers return `{ status: 'skipped', reason }` without throwing.
 */
export async function indexMediaFile(
  filePath: string,
  opts?: IndexMediaOptions,
): Promise<MediaIndexResult> {
  if (!filePath || !filePath.trim()) {
    return skippedResult(filePath, 'invalid_file_path')
  }
  const targetPath = resolve(filePath)

  const provider = resolveMultimodalProvider(opts?.provider)
  if (!provider) {
    return skippedResult(targetPath, 'multimodal_provider_unavailable')
  }

  const rawMime = opts?.mimeType ?? inferMediaMimeFromPath(targetPath) ?? ''
  const mimeType = normalizeMediaMime(rawMime)
  if (!mimeType || !isSupportedMediaMime(mimeType)) {
    return skippedResult(targetPath, 'unsupported_mime', mimeType ? { mimeType } : undefined)
  }

  const maxBytes = opts?.maxFileBytes ?? MEDIA_DEFAULT_MAX_FILE_BYTES
  let fileStat: Awaited<ReturnType<typeof stat>>
  try {
    fileStat = await stat(targetPath)
  } catch {
    return skippedResult(targetPath, 'file_not_found', { mimeType })
  }
  if (!fileStat.isFile()) {
    return skippedResult(targetPath, 'not_a_file', { mimeType })
  }
  if (fileStat.size === 0) {
    return skippedResult(targetPath, 'empty_file', { mimeType })
  }
  if (fileStat.size > maxBytes) {
    return skippedResult(targetPath, 'file_too_large', { mimeType })
  }

  let buf: Buffer
  try {
    buf = await readFile(targetPath)
  } catch {
    return skippedResult(targetPath, 'file_read_failed', { mimeType })
  }
  if (buf.byteLength === 0) {
    return skippedResult(targetPath, 'empty_file', { mimeType })
  }
  if (buf.byteLength > maxBytes) {
    return skippedResult(targetPath, 'file_too_large', { mimeType })
  }

  const sha256 = createHash('sha256').update(buf).digest('hex')
  const mtimeMs = Math.trunc(fileStat.mtimeMs)
  const sizeBytes = buf.byteLength

  let db: Database.Database
  try {
    db = await initMediaVectorStore(provider.dimensions, provider)
  } catch {
    return skippedResult(targetPath, 'vector_store_unavailable', { mimeType, sha256 })
  }

  const deduped = tryReuseExistingMediaSha(db, sha256, targetPath, mtimeMs)
  if (deduped) {
    return {
      status: 'deduped',
      filePath: targetPath,
      mimeType,
      sha256,
      chunksIndexed: 0,
      chunksTotal: deduped.length,
      records: deduped,
    }
  }

  const prepared = await prepareChunksForMedia(targetPath, mimeType, buf, opts)
  if (!prepared.ok) {
    return skippedResult(targetPath, prepared.reason, { mimeType, sha256 })
  }

  return embedPreparedMedia(db, provider, prepared.chunks, {
    filePath: targetPath, mimeType, sha256, mtimeMs, sizeBytes,
  })
}

async function embedPreparedMedia(
  db: Database.Database,
  provider: MultimodalEmbeddingProvider,
  chunks: MediaChunk[],
  source: Pick<MediaEmbeddingRecord, 'filePath' | 'mimeType' | 'sha256' | 'mtimeMs' | 'sizeBytes'>,
): Promise<MediaIndexResult> {
  const { filePath: targetPath, mimeType, sha256, mtimeMs, sizeBytes } = source
  const inputs: MultimodalEmbeddingInput[] = chunks.map((chunk) => ({
    parts: [{ inlineData: {
      mimeType: normalizeMediaMime(chunk.mimeType),
      data: chunk.data.toString('base64'),
    } }],
  }))

  let rawVectors: Float32Array[]
  try {
    rawVectors = await provider.embedMultimodal(inputs, 'document')
  } catch {
    return skippedResult(targetPath, 'embedding_failed', {
      mimeType,
      sha256,
      chunksTotal: chunks.length,
    })
  }

  if (
    rawVectors.length !== chunks.length ||
    rawVectors.some((vec) => vec.length !== provider.dimensions)
  ) {
    return skippedResult(targetPath, 'embedding_dimension_mismatch', {
      mimeType,
      sha256,
      chunksTotal: chunks.length,
    })
  }

  const normalizedVectors = rawVectors.map((vec) => l2Normalize(vec))
  const now = Date.now()
  const records: MediaEmbeddingRecord[] = chunks.map((chunk, i) => ({
    id: buildMediaChunkId(sha256, chunk.pageStart, chunk.pageEnd, i, chunks.length),
    sha256,
    filePath: targetPath,
    mimeType: normalizeMediaMime(chunk.mimeType),
    pageStart: chunk.pageStart,
    pageEnd: chunk.pageEnd,
    sizeBytes,
    mtimeMs,
    createdAt: now,
  }))

  db.transaction(() => {
    const staleRows = db
      .prepare('SELECT id FROM media_embeddings WHERE sha256 = ? OR file_path = ?')
      .all(sha256, targetPath) as Array<{ id: string }>
    const delVec = db.prepare('DELETE FROM media_vec WHERE id = ?')
    const delMeta = db.prepare('DELETE FROM media_embeddings WHERE id = ?')
    for (const row of staleRows) {
      delVec.run(row.id)
      delMeta.run(row.id)
    }

    const insVec = db.prepare('INSERT INTO media_vec (id, embedding) VALUES (?, ?)')
    const insMeta = db.prepare(`
      INSERT INTO media_embeddings
        (id, sha256, file_path, mime_type, page_start, page_end, size_bytes, mtime_ms, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)
    for (let i = 0; i < records.length; i++) {
      const rec = records[i]
      insVec.run(rec.id, normalizedVectors[i])
      insMeta.run(
        rec.id,
        rec.sha256,
        rec.filePath,
        rec.mimeType,
        rec.pageStart,
        rec.pageEnd,
        rec.sizeBytes,
        rec.mtimeMs,
        rec.createdAt,
      )
    }
    notePersistentVectorMutation(db)
  })()

  return {
    status: 'indexed',
    filePath: targetPath,
    mimeType,
    sha256,
    chunksIndexed: records.length,
    chunksTotal: records.length,
    records,
  }
}

// ── Cross-Modal Search ───────────────────────────────────

function indexMatches(db: Database.Database, provider: EmbeddingProvider): boolean {
  return tableExists(db, 'media_vec') && tableExists(db, 'media_embeddings') &&
    tableExists(db, 'embedding_index_identity') && !!db.prepare(
      'SELECT 1 FROM embedding_index_identity WHERE id = 1 AND backend = ? AND model = ? AND dimensions = ?',
    ).get(provider.backendId || provider.providerId, provider.modelId, provider.dimensions)
}

async function openSearchIndex(provider: EmbeddingProvider, existingOnly?: boolean) {
  if (!existingOnly) return initMediaVectorStore(provider.dimensions, provider)
  const db = await getSessionsDb()
  if (!indexMatches(db, provider)) return null
  if (!_sqliteVecLoadedDbs.has(db)) {
    sqliteVec.load(db)
    _sqliteVecLoadedDbs.add(db)
  }
  return db
}

// Metadata alone cannot distinguish a same-size replacement. Hash only the ranked
// files locally (once per PDF), bounding the read even if a file grows concurrently.
async function fileMatches(row: MediaEmbeddingRow, allow?: SearchMediaOptions['allowPath'], signal?: AbortSignal): Promise<boolean> {
  try {
    if (allow && !allow(row.file_path)) return false
    const path = await realpath(row.file_path)
    if (allow && !allow(path)) return false
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const before = await file.stat()
      if (!before.isFile() || before.size !== row.size_bytes || before.size === 0) return false
      const hash = createHash('sha256')
      const stream = file.createReadStream({ autoClose: false, end: before.size - 1, signal })
      for await (const chunk of stream) hash.update(chunk)
      if (hash.digest('hex') !== row.sha256 || await realpath(row.file_path) !== path) return false
      const after = await stat(path)
      return before.dev === after.dev && before.ino === after.ino && before.ctimeMs === after.ctimeMs
    } finally {
      await file.close()
    }
  } catch {
    return false
  }
}

/**
 * Search indexed multimodal media chunks using a text query.
 * Returns `{ status: 'degraded', reason: 'multimodal_provider_unavailable', hits: [] }`
 * when no multimodal provider is available.
 */
export async function searchMediaByQuery(
  query: string,
  opts?: SearchMediaOptions,
): Promise<MediaSearchResult> {
  const provider = resolveMultimodalProvider(opts?.provider)
  if (!provider) return { status: 'degraded', reason: 'multimodal_provider_unavailable', hits: [] }

  const trimmed = query.trim()
  if (!trimmed) {
    return { status: 'ok', hits: [] }
  }

  const rawTopK = opts?.topK ?? 5
  const topK = Math.max(1, Math.min(50, Math.floor(Number.isFinite(rawTopK) ? rawTopK : 5)))
  const mimePrefix = opts?.mimePrefix?.trim().toLowerCase() ?? ''

  const existing = opts?.existingIndexOnly || !!opts?.candidates
  let files: ReturnType<typeof mediaScope>
  let db: Database.Database | null
  try {
    db = await openSearchIndex(provider, existing)
    if (!db || opts?.signal?.aborted) return { status: 'ok', hits: [] }
    if (opts?.candidates) {
      files = mediaScope(db, opts.candidates, mimePrefix, provider.dimensions, opts.allowPath)
      if (!files) return { status: 'ok', hits: [] }
    } else if (!db.prepare(
      'SELECT 1 FROM media_embeddings JOIN media_vec USING(id) WHERE instr(lower(mime_type), ?) = 1 LIMIT 1',
    ).get(mimePrefix)) return { status: 'ok', hits: [] }
  } catch {
    return { status: 'degraded', reason: 'vector_store_unavailable', hits: [] }
  }

  if (opts?.stillAllowed && !(await opts.stillAllowed())) return { status: 'ok', hits: [] }
  let queryVec: Float32Array
  try {
    if (opts?.signal?.aborted) return { status: 'ok', hits: [] }
    const [rawVec] = await provider.embed([trimmed], 'query', opts?.signal)
    if (!rawVec || rawVec.length !== provider.dimensions) {
      return { status: 'degraded', reason: 'embedding_dimension_mismatch', hits: [] }
    }
    queryVec = l2Normalize(rawVec)
  } catch {
    return { status: 'degraded', reason: 'embedding_failed', hits: [] }
  }

  if (opts?.stillAllowed && !(await opts.stillAllowed())) return { status: 'ok', hits: [] }
  if (opts?.signal?.aborted || (existing && !indexMatches(db, provider))) return { status: 'ok', hits: [] }
  const scope = files && closestMediaChunks(files, queryVec)
  return verifiedHits(db, queryVec, topK, mimePrefix, opts?.allowPath, scope, opts?.signal)
}

async function verifiedHits(
  db: Database.Database,
  queryVec: Float32Array,
  topK: number,
  mimePrefix: string,
  allowPath?: SearchMediaOptions['allowPath'],
  scopedRows?: Array<{ id: string; distance: number }>,
  signal?: AbortSignal,
): Promise<MediaSearchResult> {
  const fetchK = Math.min(200, Math.max(topK * 5, 50))
  const vecRows = scopedRows ?? db
    .prepare(
      `SELECT id, distance
       FROM media_vec
       WHERE embedding MATCH ? AND k = ?
       ORDER BY distance`,
    )
    .all(queryVec, fetchK) as Array<{ id: string; distance: number }>

  if (vecRows.length === 0) {
    return { status: 'ok', hits: [] }
  }

  const ids = vecRows.map((row) => row.id)
  const placeholders = ids.map(() => '?').join(',')
  const metaRows = db
    .prepare(
      `SELECT id, sha256, file_path, mime_type, page_start, page_end, size_bytes, mtime_ms, created_at
       FROM media_embeddings
       WHERE id IN (${placeholders})`,
    )
    .all(...ids) as MediaEmbeddingRow[]

  const metaById = new Map(metaRows.map(row => [row.id, row]))
  const verified = new Map<string, boolean>()
  const hits: MediaSearchHit[] = []
  for (const vecRow of vecRows) {
    if (signal?.aborted) return { status: 'ok', hits: [] }
    const meta = metaById.get(vecRow.id)
    if (!meta) continue
    if (mimePrefix && !meta.mime_type.toLowerCase().startsWith(mimePrefix)) continue
    const key = `${meta.sha256}:${meta.file_path}`
    if (!verified.has(key)) verified.set(key, await fileMatches(meta, allowPath, signal))
    if (!verified.get(key)) continue
    const { createdAt: _, ...record } = rowToRecord(meta)
    hits.push({ ...record, score: cosineDistanceToScore(vecRow.distance) })
    if (hits.length === topK) break
  }

  const stillIndexed = db.prepare('SELECT 1 FROM media_embeddings WHERE id = ? AND file_path = ? AND sha256 = ?')
  return {
    status: 'ok',
    hits: hits.filter(hit => stillIndexed.get(hit.id, hit.filePath, hit.sha256)),
  }
}

// ── Deletion ─────────────────────────────────────────────

/**
 * Delete all indexed media vectors and metadata rows associated with `filePath`.
 * Returns the number of deleted chunk records.
 */
export async function deleteMediaVectorsByPath(filePath: string): Promise<number> {
  if (!filePath || !filePath.trim()) return 0
  const targetPath = resolve(filePath)
  const db = await getSessionsDb()
  if (!tableExists(db, 'media_embeddings')) return 0

  const hasVecTable = tableExists(db, 'media_vec')
  if (hasVecTable && !_sqliteVecLoadedDbs.has(db)) {
    sqliteVec.load(db)
    _sqliteVecLoadedDbs.add(db)
  }

  const deleted = db.transaction((): number => {
    const rows = db
      .prepare('SELECT id FROM media_embeddings WHERE file_path = ? OR file_path = ?')
      .all(targetPath, filePath) as Array<{ id: string }>
    if (rows.length === 0) return 0

    const delMeta = db.prepare('DELETE FROM media_embeddings WHERE id = ?')
    const delVec = hasVecTable ? db.prepare('DELETE FROM media_vec WHERE id = ?') : null
    for (const row of rows) {
      delVec?.run(row.id)
      delMeta.run(row.id)
    }
    notePersistentVectorMutation(db)
    return rows.length
  })()

  return deleted
}
