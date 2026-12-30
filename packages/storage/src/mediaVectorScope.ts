import type Database from 'better-sqlite3'

import { hasMediaSources } from './mediaSources.js'

interface Chunk {
  id: string
  embedding: Buffer
  file_path: string
  mtime_ms: number
  mime_type: string
  page_start: number | null
  page_end: number | null
}
export interface RankedChunk { id: string; distance: number; file_path?: string; mtime_ms?: number }

/** The index is shared across projects. Never use a global top-k followed by
 * a filter: another project's neighbours could hide a tie or the whole page.
 * Only a complete, bounded set of *existing* path+digest pairs can query. */
export function mediaScope(
  db: Database.Database, candidates: ReadonlyMap<string, string>, prefix: string,
  dimensions: number, allow?: (path: string) => boolean,
) {
  if (!candidates.size || candidates.size > 2048) return
  const sources = hasMediaSources(db)
  const path = sources ? 's' : 'm'
  const select = db.prepare<[string, string, string, number], Chunk>(`
    SELECT m.id, m.mime_type, m.page_start, m.page_end, v.embedding, ${path}.file_path, ${path}.mtime_ms
    FROM media_embeddings m ${sources ? 'JOIN media_sources s ON s.sha256=m.sha256' : ''}
    CROSS JOIN media_vec v ON v.id=m.id
    WHERE ${path}.file_path=? AND m.sha256=? AND instr(lower(m.mime_type), ?)=1 LIMIT ?`)
  const files: Chunk[][] = []
  let remaining = 8192
  for (const [path, sha] of candidates) {
    if (allow && !allow(path)) return
    const chunks = select.all(path, sha, prefix, remaining + 1)
    if (!chunks.length) continue
    if (chunks.length > remaining ||
      chunks.some(row => row.embedding.byteLength !== dimensions * 4)) return
    remaining -= chunks.length
    files.push(chunks)
  }
  return files.length ? files : undefined
}

export function mediaTimes(id: string) {
  const times = id.split(':t')[1]?.split('_').map(Number)
  if (times?.length === 2 && times.every(Number.isFinite)) return { startSec: times[0]!, endSec: times[1]! }
}

function ordinal(raw: string) {
  if (/^\d/u.test(raw)) return Number(raw)
  const digits = raw.replaceAll('两', '二').replaceAll('〇', '零')
    .replace(/[零一二三四五六七八九]/gu, n => String('零一二三四五六七八九'.indexOf(n)))
  if (/^\d+$/u.test(digits)) return Number(digits)
  const units = /^(?:(\d)千)?0?(?:(\d)百)?0?(?:(\d?)十)?(\d)?$/u.exec(digits)
  if (!units) return Number.NaN
  return Number(units[1] ?? 0) * 1000 + Number(units[2] ?? 0) * 100 +
    Number(units[3] === '' ? 1 : units[3] ?? 0) * 10 + Number(units[4] ?? 0)
}

function requestedPosition(text: string) {
  const query = text.normalize('NFKC')
  const page = /第\s*(\d+|[零〇一二三四五六七八九十百千两]+)\s*页/u.exec(query)?.[1] ??
    /\bpage\s+(\d+)\b/iu.exec(query)?.[1]
  const second = /第\s*(\d+(?:\.\d+)?|[零〇一二三四五六七八九十百千两]+)\s*秒/u.exec(query)?.[1]
  const clock = /(?:^|\D)(?:(\d{1,3}):)?(\d{1,4}):(\d{2}(?:\.\d+)?)(?![\d:])/u.exec(query)
  let seconds: number | undefined
  if (second) seconds = ordinal(second)
  else if (clock) {
    const [, hours, minutes, secs] = clock
    seconds = Number(secs) >= 60 || (hours !== undefined && Number(minutes) >= 60)
      ? Number.NaN : Number(hours ?? 0) * 3600 + Number(minutes) * 60 + Number(secs)
  }
  return { page: page ? ordinal(page) : undefined, seconds }
}

function contains(chunk: Chunk, position: ReturnType<typeof requestedPosition>) {
  const { page, seconds } = position
  if (page !== undefined && chunk.mime_type.startsWith('application/')) {
    return chunk.page_start !== null && chunk.page_end !== null && page >= chunk.page_start && page <= chunk.page_end
  }
  if (seconds !== undefined && /^(?:audio|video)\//u.test(chunk.mime_type)) {
    const span = mediaTimes(chunk.id)
    return !!span && seconds >= span.startSec && seconds < span.endSec
  }
  return true
}

/** Rank each authorised original by its strongest semantic match. A page or
 * timestamp is an address inside the winning file, not a ranking boost. Never
 * silently substitute a different excerpt for a missing address. */
export function closestMediaChunks(files: Chunk[][], query: Float32Array, text = '') {
  const winners: RankedChunk[] = []
  const position = requestedPosition(text)
  for (const chunks of files) {
    let distance = Number.POSITIVE_INFINITY
    let nearest: RankedChunk | undefined
    for (const chunk of chunks) {
      const vector = new Float32Array(Uint8Array.from(chunk.embedding).buffer)
      let dot = 0
      for (let i = 0; i < query.length; i++) dot += vector[i]! * query[i]!
      if (!Number.isFinite(dot)) return []
      distance = Math.min(distance, 1 - dot)
      if ((!nearest || 1 - dot < nearest.distance) && contains(chunk, position)) {
        nearest = { id: chunk.id, distance: 1 - dot, file_path: chunk.file_path, mtime_ms: chunk.mtime_ms }
      }
    }
    if (nearest) winners.push({ ...nearest, distance })
  }
  return winners.sort((a, b) => a.distance - b.distance)
}
