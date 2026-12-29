import type Database from 'better-sqlite3'
import {
  canEmbedMemoryText, GEMINI_EMBEDDING_2_DIMENSIONS as DIM, type MemoryGeminiProvider, paths, parseMemoryFrontmatter, parseMemoryAceMeta,
} from '@openclaude/storage'
import { createLimitRegistry, sha256Hex } from '@openclaude/kernel'
import type { MarkdownChunk, MarkdownSourceDocument } from './markdownHybridIndex.js'

export interface CloudMarkdownRead {
  provider: MemoryGeminiProvider
  current: (paths: Set<string>) => Promise<boolean>
  /** Optional per-file validity filter returning still-valid paths, or null if policy was revoked. */
  filterCurrent?: (paths: Set<string>) => Promise<Set<string> | null>
  /** Explicit searches can fill more than one page under their one shared budget. */
  maxPages?: number
}

export function canIndexGeminiDocument(doc: MarkdownSourceDocument): boolean {
  return doc.path !== paths.sharedUserMd && canEmbedMemoryText(doc.content) && canEmbedMemoryText(doc.label) &&
    parseMemoryAceMeta(parseMemoryFrontmatter(doc.content).fm).status !== 'superseded'
}

export function geminiChunkText(doc: MarkdownSourceDocument, chunk: MarkdownChunk): string {
  return [doc.label, chunk.headingPath, chunk.text].filter(Boolean).join('\n')
}

const limits = createLimitRegistry()
const pageLimit = 'mcp_memory.search.explicit_gemini_pages'
limits.register({
  id: pageLimit, domain: 'mcp_memory.search', tier: 'L2_budget', unit: 'pages',
  owner: 'mcp-memory', onHit: 'backpressure', value: 6,
  rationale: 'Cold explicit searches progressively cache up to six 64-chunk pages; E5 covers any tail',
})
export const explicitGeminiPages = limits.resolve(pageLimit)

type Item = { chunkId: string; path: string; label: string; sha: string; hash: string; text: string; vector?: Float32Array }
function unit(v: Float32Array | undefined) {
  if (v?.length !== DIM) throw Error('invalid memory vector dimension')
  let n = 0
  for (const x of v) n += x * x
  if (!Number.isFinite(n) || !n) throw Error('invalid memory vector')
  const norm = Math.sqrt(n)
  return v.map(x => x / norm)
}

function loadSnapshot(
  db: Database.Database, scope: string, docs: readonly MarkdownSourceDocument[],
  chunk: (d: MarkdownSourceDocument) => MarkdownChunk[],
) {
  db.exec(`CREATE TABLE IF NOT EXISTS md_gemini_2_1536 (
    id TEXT PRIMARY KEY REFERENCES md_chunks(chunk_id) ON DELETE CASCADE,
    fingerprint TEXT NOT NULL, vec BLOB NOT NULL
  )`)
  const cached = db.prepare(`SELECT v.id,v.fingerprint,v.vec FROM md_gemini_2_1536 v
    JOIN md_chunks c ON c.chunk_id=v.id WHERE c.scope=?`)
    .all(scope) as Array<{id:string; fingerprint:string; vec:Buffer}>
  const cache = new Map(cached.map(row => [row.id, row]))
  const items: Item[] = []
  const missing: Item[] = []
  // Construct every outbound byte from the verified source snapshot, never
  // from rows another writer could have changed while the reader was idle.
  for (const doc of docs) {
    if (!canIndexGeminiDocument(doc)) continue
    for (const c of chunk(doc)) {
      const text = geminiChunkText(doc, c)
      const hash = sha256Hex(text)
      const item: Item = { chunkId: c.chunkId, path: doc.path, label: doc.label, sha: c.chunkSha256, hash, text }
      const row = cache.get(c.chunkId)
      if (row?.fingerprint === hash && row.vec.byteLength === DIM * 4) {
        item.vector = new Float32Array(Uint8Array.from(row.vec).buffer)
      } else missing.push(item)
      items.push(item)
    }
  }
  return { items, missing }
}

// Independent, derived rows in the existing Markdown DB: no second copy of
// plaintext and no rebuild of the 384d sqlite-vec table during an outage.
export async function geminiMarkdown(
  db: Database.Database, cloud: CloudMarkdownRead, query: string, scope: string,
  docs: readonly MarkdownSourceDocument[], chunk: (d: MarkdownSourceDocument) => MarkdownChunk[],
  lexical: string[], limit: number, outer?: AbortSignal,
) {
  // Model I/O already has a transport deadline. Do not cut a healthy cold
  // read short (including --deep) with a second, shorter wall clock here.
  const signal = outer ?? new AbortController().signal
  signal.throwIfAborted()
  const { provider, current } = cloud
  if (!canEmbedMemoryText(query) || !await current(new Set())) return
  signal.throwIfAborted()
  const { items, missing } = loadSnapshot(db, scope, docs, chunk)
  if (!items.length) return
  const priority = new Set(lexical)
  missing.sort((a,b) => Number(priority.has(b.chunkId)) - Number(priority.has(a.chunkId)))
  const width = Math.min(provider.maxBatchSize, 64)
  if (!Number.isSafeInteger(width) || width < 1) return
  const write = db.prepare(`INSERT OR REPLACE INTO md_gemini_2_1536(id,fingerprint,vec)
    SELECT c.chunk_id,?,? FROM md_chunks c JOIN md_files f ON f.scope=c.scope AND f.path=c.path
    WHERE c.chunk_id=? AND c.scope=? AND c.path=? AND c.chunk_sha256=? AND f.label=?`)
  let embedded = 0
  let cursor = 0
  let q: Float32Array | undefined
  const { filterCurrent } = cloud
  const checkPaths = async (selected: Set<string>): Promise<Set<string> | null> => {
    if (filterCurrent) return filterCurrent(selected)
    return (await current(selected)) ? selected : null
  }
  // One question. Each page commits independently; a later failure or
  // cancellation never makes a future reader pay for earlier pages again.
  // When filterCurrent is supplied, a single concurrent file edit only skips
  // that changed file while persisting and ranking all unchanged paid vectors.
  for (let n = 0; n < (cloud.maxPages ?? 1); n++) {
    const rawPage = missing.slice(cursor, cursor + width)
    const rawSelected = new Set(rawPage.map(item => item.path))
    signal.throwIfAborted()
    const validBefore = await checkPaths(rawSelected)
    if (validBefore === null) return
    signal.throwIfAborted()
    const page = rawPage.filter(item => validBefore.has(item.path))
    const selected = new Set(page.map(item => item.path))
    if (!page.length && q) {
      cursor += rawPage.length
      if (cursor >= missing.length) break
      continue
    }
    const questionRequest: Promise<Float32Array> = q
      ? Promise.resolve(q)
      : provider.embed([query], 'query', signal).then(rows => unit(rows[0]))
    const [question, documents] = await Promise.allSettled([
      questionRequest,
      page.length ? provider.embed(page.map(item => item.text), 'document', signal).then(rows => rows.map(unit)) : [],
    ] as const)
    signal.throwIfAborted()
    const validAfter = await checkPaths(selected)
    if (validAfter === null) return
    signal.throwIfAborted()
    if (documents.status === 'fulfilled' && documents.value.length === page.length && page.length) {
      const vectors = documents.value
      let written = 0
      db.transaction(() => {
        for (const [i, item] of page.entries()) {
          if (!validAfter.has(item.path)) continue
          item.vector = vectors[i]!
          write.run(item.hash, Buffer.from(item.vector.buffer), item.chunkId, scope, item.path, item.sha, item.label)
          written++
        }
      }).immediate()
      embedded += written
      cursor += rawPage.length
    } else if (page.length) {
      // No retry of a failed provider request. Supplement remaining gaps locally.
      if (question.status === 'fulfilled') q = question.value
      break
    } else {
      cursor += rawPage.length
    }
    if (question.status !== 'fulfilled') return
    q = question.value
    if (cursor >= missing.length) break
  }
  if (!q) return
  return rankCovered(items, q, limit, embedded, cursor < missing.length)
}

function rankCovered(items: Item[], q: Float32Array, limit: number, embedded: number, incomplete: boolean) {
  const coveredIds = new Set<string>()
  const rows: Array<{chunkId:string; vecScore:number}> = []
  for (const { chunkId, vector } of items) {
    if (!vector) continue
    coveredIds.add(chunkId)
    let dot = 0
    for (let i = 0; i < DIM; i++) dot += q[i]! * vector[i]!
    if (Number.isFinite(dot) && dot >= 0.05) rows.push({chunkId, vecScore:dot})
  }
  if (!coveredIds.size) return
  return {
    rows: rows.sort((a,b) => b.vecScore - a.vecScore).slice(0, limit),
    embedded,
    incomplete,
    coveredIds,
  }
}
