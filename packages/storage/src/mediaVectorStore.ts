/**
 * Multimodal Media Vector Store (OCV5-1225 Phase 1.2)
 *
 * Stores cross-modal embeddings (images, <=6-page PDF chunks, Office, audio/video clips)
 * inside sessions.db using sqlite-vec (`media_vec`) + metadata table (`media_embeddings`).
 *
 * Shares the embedding index identity lifecycle with `vectorStore.ts`: switching
 * embedding backend, model, or dimensions automatically clears stale `media_vec`
 * and `media_embeddings` rows before recreating `media_vec` with the new dimensions.
 */

import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { open, realpath, stat } from 'node:fs/promises'
import { resolve } from 'node:path'
import type Database from 'better-sqlite3'
import * as sqliteVec from 'sqlite-vec'
import {
  type EmbeddingProvider,
  type MultimodalEmbeddingProvider,
  currentEmbeddingProvider,
  getEmbeddingProvider,
  isEmbeddingAvailable,
  isMultimodalEmbeddingProvider,
} from './embedding.js'
import {
  MEDIA_DEFAULT_MAX_FILE_BYTES,
  MEDIA_VIDEO_MAX_DURATION_SEC,
  type MediaChunk,
  OFFICE_MIME,
  type PdfChunkSplitter,
  inferMediaMimeFromPath,
  isSupportedMediaMime,
  normalizeMediaMime,
} from './mediaChunker.js'
import { embedChunks, embedMediaQuery } from './mediaEmbed.js'
import { mediaBytes, prepareMedia, snapshot } from './mediaEvidence.js'
import { type MediaWrite, beginMediaWrite, cancelMediaWrites } from './mediaIndexLease.js'
import { eraseContent, hasMediaSources, initMediaSources, registerSource, releaseSource } from './mediaSources.js'
import { getSessionsDb } from './sessionsDb.js'
import { type RankedChunk, closestMediaChunks, mediaScope, mediaTimes } from './mediaVectorScope.js'
import { initVectorStore, notePersistentVectorMutation } from './vectorStore.js'

// ── Public Types ─────────────────────────────────────────

export interface MediaEmbeddingRecord {
  id: string
  sha256: string
  filePath: string
  mimeType: string
  pageStart: number | null
  pageEnd: number | null
  startSec?: number
  endSec?: number
  sizeBytes: number
  mtimeMs: number
  createdAt: number
}

export interface MediaIndexResult {
  status: 'indexed' | 'deduped' | 'skipped'
  reason?: string
  /** Numeric/closed diagnostics only. Never carry an upstream error or its body. */
  embeddingStatus?: number
  embeddingTransport?: 'network' | 'timeout'
  retryAfterMs?: number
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
  startSec?: number
  endSec?: number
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
  signal?: AbortSignal
  stillAllowed?: () => Promise<boolean>
  expectedSha256?: string
  provider?: EmbeddingProvider | null
  mimeType?: string
  maxFileBytes?: number
  maxVideoDurationSec?: number
  pdfSplitter?: PdfChunkSplitter
  videoDurationProbe?: (filePath: string, mimeType: string) => Promise<number | null>
}

export interface SearchMediaOptions {
  queryImage?: { mimeType: string; data: Buffer }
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
    ...mediaTimes(row.id),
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
  initMediaSources(db)

  const exists = tableExists(db, 'media_vec')
  if (!exists) {
    createMediaVecTable(db, dimensions)
  } else if (_mediaVecDb !== db || _mediaVecDimensions !== dimensions) {
    if (!mediaVecMatchesDimensions(db, dimensions)) {
      db.transaction(() => {
        db.exec('DROP TABLE IF EXISTS media_vec; DELETE FROM media_embeddings; DELETE FROM media_sources;')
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

  if (registerSource(db, targetPath, sha256, mtimeMs)) notePersistentVectorMutation(db)

  return existingRows.map((row) => ({
    ...rowToRecord(row),
    filePath: targetPath,
    mtimeMs,
  }))
}

/** Index a source snapshot, retaining separately revocable aliases for identical originals. */
export async function indexMediaFile(
  filePath: string,
  opts?: IndexMediaOptions,
): Promise<MediaIndexResult> {
  if (!filePath || !filePath.trim()) {
    return skippedResult(filePath, 'invalid_file_path')
  }
  const targetPath = resolve(filePath)
  const lease = beginMediaWrite(targetPath, opts)
  try {
    return await indexSnapshot(targetPath, lease, opts)
  } finally {
    lease.done()
  }
}

async function indexSnapshot(targetPath: string, lease: MediaWrite, opts?: IndexMediaOptions): Promise<MediaIndexResult> {
  const provider = resolveMultimodalProvider(opts?.provider)
  if (!provider) {
    return skippedResult(targetPath, 'multimodal_provider_unavailable')
  }

  const rawMime = opts?.mimeType ?? inferMediaMimeFromPath(targetPath) ?? ''
  const mimeType = normalizeMediaMime(rawMime)
  if (!mimeType || !isSupportedMediaMime(mimeType)) {
    return skippedResult(targetPath, 'unsupported_mime', mimeType ? { mimeType } : undefined)
  }

  // Extending format discovery must not automatically transmit Office files
  // or longer recordings through the legacy, non-scoped inbound index hook.
  const managed = !!opts?.expectedSha256 && !!opts.stillAllowed
  if (!managed && Object.values(OFFICE_MIME).includes(mimeType)) {
    return skippedResult(targetPath, 'managed_source_required', { mimeType })
  }
  const maxBytes = opts?.maxFileBytes ?? (managed ? mediaBytes(mimeType) : MEDIA_DEFAULT_MAX_FILE_BYTES)
  if (opts?.signal?.aborted) return skippedResult(targetPath, 'cancelled')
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

  const buf = await snapshot(targetPath, maxBytes, opts?.signal).catch(() => null)
  if (!buf) return skippedResult(targetPath, 'file_read_failed', { mimeType })
  const sha256 = createHash('sha256').update(buf).digest('hex')
  if (!lease.match(sha256, fileStat)) return skippedResult(targetPath, 'digest_mismatch')
  if (!await lease.allowed()) return skippedResult(targetPath, 'cancelled')
  const mtimeMs = Math.trunc(fileStat.mtimeMs)
  const sizeBytes = buf.byteLength

  let db: Database.Database
  try {
    db = await initMediaVectorStore(provider.dimensions, provider)
  } catch {
    return skippedResult(targetPath, 'vector_store_unavailable', { mimeType, sha256 })
  }

  if (!await lease.allowed()) return skippedResult(targetPath, 'cancelled')
  const deduped = db.transaction(() => indexMatches(db, provider)
    ? tryReuseExistingMediaSha(db, sha256, targetPath, mtimeMs) : null).immediate()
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

  const prepared = await prepareMedia(targetPath, mimeType, buf, managed ? opts : {
    ...opts, maxVideoDurationSec: opts?.maxVideoDurationSec ?? MEDIA_VIDEO_MAX_DURATION_SEC,
  })
  if (!prepared.ok) {
    return skippedResult(targetPath, prepared.reason, { mimeType, sha256 })
  }

  return embedPreparedMedia(db, provider, prepared.chunks, lease, opts?.signal, {
    filePath: targetPath, mimeType, sha256, mtimeMs, sizeBytes,
  })
}

function embeddingFailure(error: unknown) {
  const failure = error as { status?: unknown; retryAfterMs?: unknown } | null
  const status = failure?.status
  if (typeof status === 'number' && Number.isInteger(status) && status >= 400 && status <= 599) {
    const delay = failure?.retryAfterMs
    return status === 429 && typeof delay === 'number' && Number.isSafeInteger(delay) && delay > 0
      ? { embeddingStatus: status, retryAfterMs: Math.min(delay, 300_000) }
      : { embeddingStatus: status }
  }
  // Direct Gemini transport wraps network and deadline errors without an HTTP response.
  if (error instanceof Error) {
    if (error.name === 'TimeoutError' || error.message.startsWith('Embedding timeout error')) {
      return { embeddingTransport: 'timeout' as const }
    }
    if (error instanceof TypeError || error.message.startsWith('Embedding network error')) {
      return { embeddingTransport: 'network' as const }
    }
  }
  return {}
}

async function embedPreparedMedia(
  db: Database.Database,
  provider: MultimodalEmbeddingProvider,
  chunks: MediaChunk[],
  lease: MediaWrite,
  signal: AbortSignal | undefined,
  source: Pick<MediaEmbeddingRecord, 'filePath' | 'mimeType' | 'sha256' | 'mtimeMs' | 'sizeBytes'>,
): Promise<MediaIndexResult> {
  const { filePath: targetPath, mimeType, sha256, mtimeMs, sizeBytes } = source
  let rawVectors: Float32Array[]
  try {
    const vectors = await embedChunks(provider, chunks, lease, signal)
    if (!vectors) return skippedResult(targetPath, 'cancelled')
    rawVectors = vectors
  } catch (error) {
    if (signal?.aborted) return skippedResult(targetPath, 'cancelled')
    return {
      ...skippedResult(targetPath, 'embedding_failed', { mimeType, sha256, chunksTotal: chunks.length }),
      ...embeddingFailure(error),
    }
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
    id: chunk.startSec !== undefined && chunk.endSec !== undefined
      ? `${sha256}:t${chunk.startSec}_${chunk.endSec}`
      : buildMediaChunkId(sha256, chunk.pageStart, chunk.pageEnd, i, chunks.length),
    sha256,
    filePath: targetPath,
    mimeType,
    ...(chunk.startSec !== undefined ? { startSec: chunk.startSec, endSec: chunk.endSec } : {}),
    pageStart: chunk.pageStart,
    pageEnd: chunk.pageEnd,
    sizeBytes,
    mtimeMs,
    createdAt: now,
  }))

  if (!await lease.allowed()) return skippedResult(targetPath, 'cancelled')
  const committed = db.transaction(() => {
    if (!indexMatches(db, provider)) return false
    registerSource(db, targetPath, sha256, mtimeMs)
    eraseContent(db, sha256)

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
    return true
  }).immediate()
  if (!committed) return skippedResult(targetPath, 'provider_changed')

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

// Coverage check for incremental backfill. No network access, file reads or
// database upgrades; this is index presence only, never evidence of live ownership.
export async function existingMediaPaths(
  paths: ReadonlyMap<string, string>, provider: EmbeddingProvider,
): Promise<Set<string>> {
  const found = new Set<string>()
  if (!paths.size) return found
  try {
    const db = await openSearchIndex(provider, true)
    if (!db) return found
    const sources = hasMediaSources(db)
    const matches = db.prepare<[string, string, number], { n: number }>(`
      SELECT COUNT(*) n FROM media_embeddings m
      ${sources ? 'JOIN media_sources s USING(sha256)' : ''}
      LEFT JOIN media_vec v ON v.id=m.id
      WHERE ${sources ? 's' : 'm'}.file_path=? AND m.sha256=?
      HAVING COUNT(*)=COUNT(v.id) AND MIN(length(v.embedding))=?`)
    for (const [path, digest] of paths) {
      if (matches.get(path, digest, provider.dimensions * 4)?.n) found.add(path)
    }
  } catch {
    return new Set<string>()
  }
  return found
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
  if (!trimmed && !opts?.queryImage) {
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
    const [rawVec] = await embedMediaQuery(provider, trimmed, opts?.queryImage, opts?.signal)
    if (!rawVec || rawVec.length !== provider.dimensions) {
      return { status: 'degraded', reason: 'embedding_dimension_mismatch', hits: [] }
    }
    queryVec = l2Normalize(rawVec)
  } catch {
    return { status: 'degraded', reason: 'embedding_failed', hits: [] }
  }

  if (opts?.stillAllowed && !(await opts.stillAllowed())) return { status: 'ok', hits: [] }
  if (opts?.signal?.aborted || (existing && !indexMatches(db, provider))) return { status: 'ok', hits: [] }
  const scope = files && closestMediaChunks(files, queryVec, trimmed)
  const result = await verifiedHits(db, queryVec, topK, mimePrefix, opts?.allowPath, scope, opts?.signal)
  if (opts?.stillAllowed && !(await opts.stillAllowed())) return { status: 'ok', hits: [] }
  if (opts?.signal?.aborted || !indexMatches(db, provider)) return { status: 'ok', hits: [] }
  return result
}

async function verifiedHits(
  db: Database.Database,
  queryVec: Float32Array,
  topK: number,
  mimePrefix: string,
  allowPath?: SearchMediaOptions['allowPath'],
  scopedRows?: RankedChunk[],
  signal?: AbortSignal,
): Promise<MediaSearchResult> {
  const fetchK = Math.min(200, Math.max(topK * 5, 50))
  const vecRows: RankedChunk[] = scopedRows ?? db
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
  const aliases = hasMediaSources(db)
    ? db.prepare<[string], { file_path: string; mtime_ms: number }>(
      'SELECT file_path, mtime_ms FROM media_sources WHERE sha256=? ORDER BY rowid DESC')
    : null
  const hits: MediaSearchHit[] = []
  for (const vecRow of vecRows) {
    if (signal?.aborted) return { status: 'ok', hits: [] }
    const meta = metaById.get(vecRow.id)
    if (!meta || (mimePrefix && !meta.mime_type.toLowerCase().startsWith(mimePrefix))) continue
    // A scoped winner is a single authorised path. Only unscoped searches
    // can fall back to another locator when a copy was removed from disk.
    const paths = vecRow.file_path !== undefined
      ? [{ file_path: vecRow.file_path, mtime_ms: vecRow.mtime_ms! }]
      : aliases?.all(meta.sha256) ?? [{ file_path: meta.file_path, mtime_ms: meta.mtime_ms }]
    for (const ref of paths) {
      const row = { ...meta, ...ref }
      const key = `${row.sha256}:${row.file_path}`
      if (!verified.has(key)) verified.set(key, await fileMatches(row, allowPath, signal))
      if (!verified.get(key)) continue
      const { createdAt: _, ...record } = rowToRecord(row)
      hits.push({ ...record, score: cosineDistanceToScore(vecRow.distance) })
      break
    }
    if (hits.length === topK) break
  }
  const stillIndexed = db.prepare(aliases
    ? 'SELECT 1 FROM media_embeddings m JOIN media_sources s USING(sha256) WHERE m.id=? AND s.file_path=? AND m.sha256=?'
    : 'SELECT 1 FROM media_embeddings WHERE id=? AND file_path=? AND sha256=?')
  return {
    status: 'ok',
    hits: hits.filter(hit => (!allowPath || allowPath(hit.filePath)) && stillIndexed.get(hit.id, hit.filePath, hit.sha256)),
  }
}

// ── Deletion ─────────────────────────────────────────────

/**
 * Delete all indexed media vectors and metadata rows associated with `filePath`.
 * Returns the number of deleted chunk records.
 */
export async function deleteMediaVectorsByPath(filePath: string, expectedSha256?: string): Promise<number> {
  if (!filePath || !filePath.trim()) return 0
  const targetPath = resolve(filePath)
  cancelMediaWrites(targetPath, expectedSha256)
  const db = await getSessionsDb()
  if (!tableExists(db, 'media_embeddings')) return 0

  const hasVecTable = tableExists(db, 'media_vec')
  if (hasVecTable && !_sqliteVecLoadedDbs.has(db)) {
    sqliteVec.load(db)
    _sqliteVecLoadedDbs.add(db)
  }

  initMediaSources(db)
  return db.transaction(() => {
    const count = releaseSource(db, targetPath, expectedSha256, hasVecTable)
    if (count) notePersistentVectorMutation(db)
    return count
  }).immediate()
}
