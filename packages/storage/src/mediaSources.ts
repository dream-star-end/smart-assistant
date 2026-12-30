import type Database from 'better-sqlite3'

// Content lives once per digest in media_embeddings + media_vec. A path is
// merely a locator: authorisation for its chat, project and turn is supplied
// separately by the caller. Never infer access from another identical file.
export function hasMediaSources(db: Database.Database) {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='media_sources'").get()
}

export function initMediaSources(db: Database.Database) {
  if (hasMediaSources(db)) return
  db.transaction(() => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS media_sources (
        file_path TEXT PRIMARY KEY, sha256 TEXT NOT NULL, mtime_ms INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_media_sources_sha ON media_sources(sha256);
      INSERT OR IGNORE INTO media_sources(file_path, sha256, mtime_ms)
        SELECT file_path, sha256, mtime_ms FROM media_embeddings ORDER BY created_at DESC;
    `)
  }).immediate()
}

export function eraseContent(db: Database.Database, sha: string, hasVectors = true) {
  const rows = db.prepare<[string], { id: string }>('SELECT id FROM media_embeddings WHERE sha256=?').all(sha)
  if (hasVectors) {
    const remove = db.prepare('DELETE FROM media_vec WHERE id=?')
    for (const row of rows) remove.run(row.id)
  }
  db.prepare('DELETE FROM media_embeddings WHERE sha256=?').run(sha)
  return rows.length
}

/** Called inside the same transaction as media_vec mutations. Removing a
 * path must never remove another live locator with the same content. */
export function releaseSource(db: Database.Database, path: string, digest?: string, hasVectors = true) {
  const source = db.prepare<[string], { sha256: string }>('SELECT sha256 FROM media_sources WHERE file_path=?').get(path)
  if (!source || (digest !== undefined && digest !== source.sha256)) return 0
  const sha = source.sha256
  db.prepare('DELETE FROM media_sources WHERE file_path=?').run(path)
  const next = db.prepare<[string], { file_path: string; mtime_ms: number }>(
    'SELECT file_path, mtime_ms FROM media_sources WHERE sha256=? ORDER BY rowid DESC LIMIT 1',
  ).get(sha)
  if (!next) return eraseContent(db, sha, hasVectors)
  // Retain a representative path for legacy unscoped readers, never for
  // scope membership.
  db.prepare('UPDATE media_embeddings SET file_path=?, mtime_ms=? WHERE sha256=? AND file_path=?')
    .run(next.file_path, next.mtime_ms, sha, path)
  return db.prepare<[string], { n: number }>('SELECT COUNT(*) n FROM media_embeddings WHERE sha256=?').get(sha)!.n
}

export function registerSource(db: Database.Database, path: string, digest: string, mtime: number) {
  const source = db.prepare<[string], { sha256: string; mtime_ms: number }>(
    'SELECT sha256, mtime_ms FROM media_sources WHERE file_path=?',
  ).get(path)
  if (source?.sha256 === digest && source.mtime_ms === mtime) return false
  if (source && source.sha256 !== digest) releaseSource(db, path)
  db.prepare('INSERT OR REPLACE INTO media_sources(file_path, sha256, mtime_ms) VALUES(?,?,?)')
    .run(path, digest, mtime)
  db.prepare('UPDATE media_embeddings SET file_path=?, mtime_ms=? WHERE sha256=?').run(path, mtime, digest)
  return true
}
