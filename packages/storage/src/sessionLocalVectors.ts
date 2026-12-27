/**
 * Bounded, local-only session recall. FTS rowids are locators, never grants:
 * a digest, a live client session AND the caller's current project must still
 * match before each vector is saved or served. No duplicate history text.
 */
import type Database from 'better-sqlite3'
import { sha256Hex } from '@openclaude/kernel'
import { scanMemoryContent } from './memoryShared.js'
import { classifyMemoryTurnPolicy } from './memoryTurnPolicy.js'
import type { SearchHit } from './sessions/types.js'

// A small bounded working set per model+owner+agent+project. Each explicit
// lookup reserves half the batch for new turns, half for older history.
const PAGE = 48
const BATCH = 8
const CAP = 256

export function hasPersistentSessionVectors(db: Database.Database): boolean {
  // The rowid mapping is readable even before sqlite-vec is loaded. Preserve
  // the old provider path on unknown extension layouts.
  const exists = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?")
  if (!exists.get('sessions_vec')) return false
  if (!exists.get('sessions_vec_rowids')) return true
  return Boolean(db.prepare('SELECT 1 FROM sessions_vec_rowids LIMIT 1').get())
}

type Caller = { agentId: string; key: string; owner: string; project: string }
type Owner = { user_id: string; agent_id: string; project_id: string | null; board: string | null; deleted_at: number | null }
type Source = {
  id: number; session: string; peer: string; turn: number; title: string | null; lastAt: number
  content: string; history_revision: number; timeline_generation: number
}
export type HistoryPassage = { id: number; revision: string; text: string; hit: SearchHit; vector?: Float32Array }

function active(owner: Owner, caller: Caller) {
  return owner.deleted_at === null && owner.user_id === caller.owner && owner.agent_id === caller.agentId &&
    (owner.project_id === null ? !caller.project : Boolean(caller.project && owner.board === caller.project))
}

function safePassage(row: Source): HistoryPassage | undefined {
  if (!row.content.trim() || !classifyMemoryTurnPolicy(row.content, 'webchat').allowed ||
      !scanMemoryContent(row.content).ok || !scanMemoryContent(row.title ?? '').ok) return
  return {
    id: row.id,
    revision: sha256Hex(JSON.stringify(row)),
    text: row.content.slice(0, 640),
    hit: {
      sessionId: row.session, agentId: row.session.split(':')[1]!, channel: 'webchat',
      peerId: row.peer, title: row.title ?? '(untitled)', lastAt: row.lastAt,
      snippet: row.content.slice(0, 300), score: 0,
    },
  }
}

export function sessionRecallScope(db: Database.Database, caller: Caller) {
  const ownerOf = db.prepare(`SELECT c.user_id,c.agent_id,c.project_id,c.deleted_at,p.board_project_id AS board
    FROM client_sessions c LEFT JOIN chat_projects p ON p.id=c.project_id
    AND p.user_id=c.user_id AND p.deleted_at IS NULL WHERE c.id=?`)
  const owner = (peer: string) => ownerOf.get(peer) as Owner | undefined
  const prefix = `agent:${caller.agentId}:webchat:dm:`
  const peer = caller.key.startsWith(prefix) ? caller.key.slice(prefix.length) : ''
  const origin = peer && caller.owner ? owner(peer) : undefined
  const trusted = !!origin && active(origin, caller)
  const current = () => {
    const now = trusted && owner(peer)
    return !!now && now.project_id === origin?.project_id && active(now, caller)
  }
  const known = new Set<string>()
  return {
    current,
    // Missing local authority (e.g. primary lives on a remote master) is
    // never enough to discover a new session. Existing FTS hits remain usable.
    visible(hit: SearchHit) {
      if (hit.agentId !== caller.agentId || (origin && !current())) return false
      if (hit.channel !== 'webchat') return true
      const source = owner(hit.peerId)
      if (!source) return !known.has(hit.peerId)
      known.add(hit.peerId)
      if (source.deleted_at !== null || source.agent_id !== caller.agentId) return false
      if (!caller.owner) return true
      return active(source, caller) && (!origin || source.project_id === origin.project_id)
    },
    window(modelId: string, dimensions: number) {
      if (!origin || !current()) return
      const key = sha256Hex(JSON.stringify([1, caller.agentId, caller.owner, origin.project_id, caller.project, modelId, dimensions]))
      const read = db.prepare(`SELECT f.rowid id, f.session_id session, f.turn_idx turn, f.content,
        m.peer_id peer,m.title,m.last_at lastAt,c.history_revision,c.timeline_generation
        FROM sessions_fts f JOIN sessions_meta m ON m.id=f.session_id
        JOIN client_sessions c ON c.id=m.peer_id AND c.agent_id=m.agent_id
        WHERE f.rowid=? AND f.role='user' AND length(CAST(f.content AS BLOB)) BETWEEN 1 AND 8192
          AND m.channel='webchat' AND m.agent_id=?
          AND m.id=(? || m.peer_id) AND m.id<>? AND c.user_id=? AND c.deleted_at IS NULL AND c.project_id IS ?`)
      return openWindow(db, key, dimensions, id => {
        const row = read.get(id, caller.agentId, prefix, caller.key, caller.owner, origin.project_id) as Source | undefined
        return row && safePassage(row)
      }, current)
    },
  }
}

function openWindow(
  db: Database.Database, scope: string, dimensions: number,
  read: (id: number) => HistoryPassage | undefined, current: () => boolean,
) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS session_local_vectors (
      scope TEXT NOT NULL, src INTEGER NOT NULL, peer TEXT NOT NULL, version TEXT NOT NULL, vec BLOB NOT NULL,
      PRIMARY KEY(scope,src)
    );
    CREATE INDEX IF NOT EXISTS local_vectors_peer ON session_local_vectors(peer);
    CREATE TABLE IF NOT EXISTS session_vector_pages (scope TEXT PRIMARY KEY, cursor INTEGER NOT NULL);
    CREATE TRIGGER IF NOT EXISTS invalidate_local_session_update AFTER UPDATE OF
      deleted_at,user_id,agent_id,project_id,timeline_generation,history_revision ON client_sessions
      BEGIN DELETE FROM session_local_vectors WHERE peer=OLD.id; END;
    CREATE TRIGGER IF NOT EXISTS invalidate_local_session_delete AFTER DELETE ON client_sessions
      BEGIN DELETE FROM session_local_vectors WHERE peer=OLD.id; END;`)
  const cached = db.prepare('SELECT src,version,vec FROM session_local_vectors WHERE scope=? ORDER BY src DESC LIMIT ?')
    .all(scope, CAP) as Array<{src:number; version:string; vec:Buffer}>
  const passages = new Map<number, HistoryPassage>()
  const stale: {src:number; version:string}[] = []
  const reused = new Set<number>()
  for (const row of cached) {
    const source = read(row.src)
    if (source?.revision !== row.version || row.vec.byteLength !== dimensions * 4) {
      stale.push(row)
      continue
    }
    source.vector = new Float32Array(Uint8Array.from(row.vec).buffer)
    passages.set(source.id, source)
    reused.add(source.id)
  }
  // Head for new turns, cursor for history. Never walk all FTS rows or
  // advance the page past a candidate that did not fit in this batch.
  const cursor = db.prepare('SELECT cursor FROM session_vector_pages WHERE scope=?').pluck().get(scope) as number | undefined
  const page = db.prepare('SELECT rowid FROM sessions_fts WHERE rowid < ? ORDER BY rowid DESC LIMIT ?').pluck()
  function collect(before: number, max: number) {
    const ids = page.all(before, PAGE) as number[]
    for (const id of ids) {
      if (passages.has(id)) continue
      const item = read(id)
      if (!item) continue
      passages.set(id, item)
      if (--max === 0) return id
    }
    return ids.length < PAGE ? Number.MAX_SAFE_INTEGER : ids[ids.length - 1]!
  }
  collect(Number.MAX_SAFE_INTEGER, BATCH / 2)
  const next = passages.size >= CAP ? Number.MAX_SAFE_INTEGER : collect(cursor ?? Number.MAX_SAFE_INTEGER, BATCH / 2)
  return {
    passages: [...passages.values()],
    valid: (item: HistoryPassage) => current() && read(item.id)?.revision === item.revision,
    commit() {
      db.transaction(() => {
        if (!current()) return
        const remove = db.prepare('DELETE FROM session_local_vectors WHERE scope=? AND src=? AND version=?')
        for (const row of stale) remove.run(scope,row.src,row.version)
        const insert = db.prepare('INSERT OR REPLACE INTO session_local_vectors(scope,src,peer,version,vec) VALUES (?,?,?,?,?)')
        for (const item of passages.values()) {
          if (!item.vector || reused.has(item.id)) continue
          if (read(item.id)?.revision === item.revision) insert.run(scope,item.id,item.hit.peerId,item.revision,item.vector)
        }
        db.prepare(`DELETE FROM session_local_vectors WHERE scope=? AND src NOT IN
          (SELECT src FROM session_local_vectors WHERE scope=? ORDER BY src DESC LIMIT ?)`).run(scope,scope,CAP)
        db.prepare('INSERT OR REPLACE INTO session_vector_pages(scope,cursor) VALUES (?,?)').run(scope,next)
      }).immediate()
    },
  }
}
