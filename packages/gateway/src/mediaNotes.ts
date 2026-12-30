import { getSessionsDb } from '@openclaude/storage'
import { digest } from './contracts/engineRecallTopic.js'
import type { MediaSource } from './mediaAuthority.js'

export type MediaNote = { hidden: boolean; correction: string; revision: number }
const untouched: MediaNote = { hidden: false, correction: '', revision: 0 }
type Db = Awaited<ReturnType<typeof getSessionsDb>>

// No asset inventory on disk. Keep only user edits and withdrawal fences;
// losing a file or a project invalidates every lookup via the master.
export function mediaNotebook(db: Db, owner: string) {
  db.exec(
    'CREATE TABLE IF NOT EXISTS memory_media_control (' +
      'ref TEXT PRIMARY KEY NOT NULL, hidden INTEGER NOT NULL, correction TEXT NOT NULL, revision INTEGER NOT NULL)',
  )
  // Standalone explicit tools have no master source IDs. This content-only
  // veto is never a grant, nor can it override a separate proven live source.
  db.exec('CREATE TABLE IF NOT EXISTS memory_media_withdrawn (sha256 TEXT PRIMARY KEY NOT NULL)')
  const withdraw = db.prepare('INSERT OR IGNORE INTO memory_media_withdrawn(sha256) VALUES(?)')
  const ref = (source: MediaSource) =>
    digest(JSON.stringify(['media', owner, source.id, source.digest]))
  const read = db.prepare('SELECT hidden,correction,revision FROM memory_media_control WHERE ref=?')
  return {
    get(source: MediaSource): MediaNote {
      const value = read.get(ref(source)) as MediaNote | undefined
      return value ? { ...value, hidden: !!value.hidden } : untouched
    },
    update(source: MediaSource, correction: string | null, expectedRevision?: number) {
      return db.transaction(() => {
        const result =
          expectedRevision !== undefined && expectedRevision !== 0
            ? db
                .prepare(
                  'UPDATE memory_media_control SET hidden=?, correction=?, revision=revision+1 ' +
                    'WHERE ref=? AND hidden=0 AND revision=?',
                )
                .run(Number(correction === null), correction ?? '', ref(source), expectedRevision)
            : db
                .prepare(
                  'INSERT INTO memory_media_control(ref,hidden,correction,revision) VALUES(?,?,?,1) ' +
                    'ON CONFLICT(ref) DO UPDATE SET hidden=excluded.hidden,correction=excluded.correction,' +
                    'revision=revision+1 WHERE hidden=0 AND ?=1',
                )
                .run(
                  ref(source),
                  Number(correction === null),
                  correction ?? '',
                  Number(expectedRevision === undefined),
                )
        if (result.changes !== 1) return false
        if (correction === null) withdraw.run(source.digest)
        return true
      })()
    },
  }
}

export async function mediaNotes(owner: string) {
  return mediaNotebook(await getSessionsDb(), owner)
}
