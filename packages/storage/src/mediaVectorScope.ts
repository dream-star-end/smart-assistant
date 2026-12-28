import type Database from 'better-sqlite3'

interface Chunk { id: string; embedding: Buffer }

/** The index is shared across projects. Never use a global top-k followed by
 * a filter: another project's neighbours could hide a tie or the whole page.
 * Only a complete, bounded set of *existing* path+digest pairs can query. */
export function mediaScope(
  db: Database.Database, candidates: ReadonlyMap<string, string>, prefix: string,
  dimensions: number, allow?: (path: string) => boolean,
) {
  if (!candidates.size || candidates.size > 50) return
  const select = db.prepare<[string, string, string, number], Chunk>(`
    SELECT m.id, v.embedding FROM media_embeddings m CROSS JOIN media_vec v ON v.id=m.id
    WHERE m.file_path=? AND m.sha256=? AND instr(lower(m.mime_type), ?)=1 LIMIT ?`)
  const files: Chunk[][] = []
  let remaining = 200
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

/** Both stored and query vectors are unit length. One best chunk per
 * original keeps multiple pages of the same PDF from winning twice. */
export function closestMediaChunks(files: Chunk[][], query: Float32Array) {
  const winners: { id: string; distance: number }[] = []
  for (const chunks of files) {
    let nearest: { id: string; distance: number } | undefined
    for (const chunk of chunks) {
      const vector = new Float32Array(Uint8Array.from(chunk.embedding).buffer)
      let dot = 0
      for (let i = 0; i < query.length; i++) dot += vector[i]! * query[i]!
      if (!Number.isFinite(dot)) return []
      if (!nearest || 1 - dot < nearest.distance) nearest = { id: chunk.id, distance: 1 - dot }
    }
    if (nearest) winners.push(nearest)
  }
  return winners.sort((a, b) => a.distance - b.distance)
}
