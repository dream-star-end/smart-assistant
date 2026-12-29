import type Database from 'better-sqlite3'
import {
  canEmbedMemoryText, GEMINI_EMBEDDING_2_DIMENSIONS as DIM, type MemoryGeminiProvider, paths, parseMemoryFrontmatter, parseMemoryAceMeta,
} from '@openclaude/storage'
import { sha256Hex } from '@openclaude/kernel'
import type { MarkdownChunk, MarkdownSourceDocument } from './markdownHybridIndex.js'

export interface CloudMarkdownRead {
  provider: MemoryGeminiProvider
  current: (paths: Set<string>) => Promise<boolean>
}

type Item = { chunkId: string; path: string; hash: string; text: string; vector?: Float32Array }
function unit(v: Float32Array | undefined) {
  if (v?.length !== DIM) throw Error('invalid memory vector dimension')
  let n = 0
  for (const x of v) n += x * x
  if (!Number.isFinite(n) || !n) throw Error('invalid memory vector')
  const norm = Math.sqrt(n)
  return v.map(x => x / norm)
}

// Independent, derived rows in the existing Markdown DB: no second copy of
// plaintext and no rebuild of the 384d sqlite-vec table during an outage.
export async function geminiMarkdown(
  db: Database.Database, cloud: CloudMarkdownRead, query: string, scope: string,
  docs: readonly MarkdownSourceDocument[], chunk: (d: MarkdownSourceDocument) => MarkdownChunk[],
  lexical: string[], limit: number, outer?: AbortSignal,
) {
  const signal = AbortSignal.any([AbortSignal.timeout(3000), ...(outer ? [outer] : [])])
  const { provider, current } = cloud
  if (!canEmbedMemoryText(query) || !await current(new Set())) return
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
    if (doc.path === paths.sharedUserMd || !canEmbedMemoryText(doc.content) || !canEmbedMemoryText(doc.label)) continue
    if (parseMemoryAceMeta(parseMemoryFrontmatter(doc.content).fm).status === 'superseded') continue
    for (const c of chunk(doc)) {
      const text = [doc.label, c.headingPath, c.text].filter(Boolean).join('\n')
      const hash = sha256Hex(text)
      const item: Item = { chunkId: c.chunkId, path: doc.path, hash, text }
      const row = cache.get(c.chunkId)
      if (row?.fingerprint === hash && row.vec.byteLength === DIM * 4) {
        item.vector = new Float32Array(Uint8Array.from(row.vec).buffer)
      } else missing.push(item)
      items.push(item)
    }
  }
  if (!items.length) return
  const priority = new Set(lexical)
  missing.sort((a,b) => Number(priority.has(b.chunkId)) - Number(priority.has(a.chunkId)))
  // One bounded page per request. Future reads advance without a sweep.
  const page = missing.slice(0, Math.min(provider.maxBatchSize, 64))
  const incomplete = missing.length > page.length
  const pathsInPage = new Set(page.map(i => i.path))
  signal.throwIfAborted()
  if (!await current(pathsInPage)) return
  const [questions, documents] = await Promise.all([
    provider.embed([query], 'query', signal),
    page.length ? provider.embed(page.map(i => i.text), 'document', signal) : [],
  ])
  const q = unit(questions[0])
  if (documents.length !== page.length || !await current(pathsInPage)) return
  signal.throwIfAborted()
  for (const [i,item] of page.entries()) item.vector = unit(documents[i])
  if (page.length) {
    const write = db.prepare(`INSERT OR REPLACE INTO md_gemini_2_1536(id,fingerprint,vec)
      SELECT chunk_id,?,? FROM md_chunks WHERE chunk_id=? AND scope=?`)
    db.transaction(() => {
      for (const item of page) write.run(item.hash, Buffer.from(item.vector!.buffer), item.chunkId, scope)
    }).immediate()
  }
  const coveredIds = new Set<string>()
  const rows: Array<{chunkId:string; vecScore:number}> = []
  for (const { chunkId, vector } of items) {
    if (!vector) continue
    coveredIds.add(chunkId)
    let dot = 0
    for (let i = 0; i < DIM; i++) dot += q[i]! * vector[i]!
    if (Number.isFinite(dot) && dot >= 0.05) rows.push({chunkId, vecScore:dot})
  }
  return {
    rows: rows.sort((a,b) => b.vecScore - a.vecScore).slice(0, limit),
    embedded: page.length,
    incomplete,
    coveredIds,
  }
}
