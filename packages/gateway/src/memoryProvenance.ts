import { sha256Hex } from '@openclaude/kernel'
import { invalidateMemoryHints } from './engine/memoryPromptPolicy.js'
import {
  MemoryDir,
  getChatProjectBindBySessionId, getSessionsDb, verifyClientSessionOwnership,
  isMemoryExpired, memoryCalendarDate, parseMemoryFrontmatter,
} from '@openclaude/storage'
import type { QueuePage } from './autoDreamQueue.js'

type Source = QueuePage['sources'][number]
type Origin = {
  session_id: string; session_key: string; turn_idx: number; user_hash: string
}

// Never use a frontmatter-provided id or the first session of a multi-note
// batch. A citation needs exact user-side evidence from ONE eligible turn.
export function matchMemorySource(
  evidence: string | undefined, userSlices: readonly string[], sources: readonly Source[],
): Source | undefined {
  if (!evidence || evidence.trim().length < 6 || evidence.length > 160) return
  const matching = userSlices.map((text, i) => text.includes(evidence) ? i : -1).filter(i => i >= 0)
  if (matching.length !== 1) return
  return sources[matching[0]!]
}

async function originStore() {
  const db = await getSessionsDb()
  db.exec(`CREATE TABLE IF NOT EXISTS memory_note_origins (
    agent_id TEXT NOT NULL, file TEXT NOT NULL, content_hash TEXT NOT NULL, owner_id TEXT NOT NULL,
    session_id TEXT NOT NULL, session_key TEXT NOT NULL, turn_idx INTEGER NOT NULL, user_hash TEXT NOT NULL,
    PRIMARY KEY(agent_id,file)
  );
  CREATE INDEX IF NOT EXISTS memory_origin_session ON memory_note_origins(owner_id,session_id)`)
  return db
}

/** The queue has already verified scope and content. Store only references
 * and digests, never a transcript, model output or user quotation. */
export async function rememberMemoryOrigin(
  owner: string, agentId: string, file: string, content: string, source?: Source,
): Promise<void> {
  if (!source?.peerId || source.channel !== 'webchat' || !owner || owner === 'default') {
    return forgetMemoryOrigin(agentId, file)
  }
  const db = await originStore()
  db.prepare(`INSERT OR REPLACE INTO memory_note_origins
    (agent_id,file,content_hash,owner_id,session_id,session_key,turn_idx,user_hash)
    VALUES (?,?,?,?,?,?,?,?)`).run(agentId, file, sha256Hex(content), owner, source.peerId,
      source.id, source.turnIdx, source.userHash)
  // The source could disappear between the final policy check and the commit.
  if (await verifyClientSessionOwnership(source.peerId, owner) !== 'owner' ||
      await getChatProjectBindBySessionId(source.peerId)) {
    await retireMemorySource(owner, source.peerId)
  }
}

/** Empty owner is a pending withdrawal. Drop session pointers immediately;
 * leave only a content-bound marker until the file lock is available. */
export async function retireMemorySource(owner: string, sessionId: string): Promise<void> {
  if (!owner || owner === 'default' || !sessionId) return
  const db = await getSessionsDb()
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='memory_note_origins'").get()) return
  const changed = db.prepare(`UPDATE memory_note_origins SET owner_id='',session_key='',session_id='',turn_idx=0,user_hash=''
    WHERE owner_id=? AND session_id=? RETURNING agent_id`).all(owner, sessionId) as { agent_id: string }[]
  for (const id of new Set(changed.map(row => row.agent_id))) await reconcileMemoryRetirements(id)
}

export async function reconcileMemoryRetirements(agentId: string): Promise<void> {
  if (!/^[a-zA-Z0-9_-]+$/.test(agentId)) return
  const db = await getSessionsDb()
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='memory_note_origins'").get()) return
  const rows = db.prepare("SELECT file,content_hash FROM memory_note_origins WHERE agent_id=? AND owner_id=''")
    .all(agentId) as { file: string; content_hash: string }[]
  if (!rows.length) return
  invalidateMemoryHints(agentId)
  const library = new MemoryDir(agentId)
  for (const { file, content_hash } of rows) {
    const hit = await library.read(file)
    if (hit && sha256Hex(hit.content) === content_hash) {
      const paused = await library.changeState(file, 'pause', hit.version)
      if (!paused.ok) continue
      invalidateMemoryHints(agentId)
    }
    db.prepare("DELETE FROM memory_note_origins WHERE agent_id=? AND file=? AND owner_id='' AND content_hash=?")
      .run(agentId, file, content_hash)
  }
}

export async function forgetMemoryOrigin(agentId: string, file: string): Promise<void> {
  try {
    const db = await getSessionsDb()
    db.prepare('DELETE FROM memory_note_origins WHERE agent_id=? AND file=?').run(agentId, file)
  } catch {
    // Missing pre-upgrade sidecar. Content/owner checks are mandatory even if cleanup fails.
  }
}

export async function verifiedMemoryOrigin(
  owner: string | undefined, agentId: string, file: string, content: string,
): Promise<{ sourceSessionId?: string; sourceSessionVerified?: true }> {
  if (!owner || owner === 'default') return {}
  try {
    const { fm } = parseMemoryFrontmatter(content)
    if (fm.source !== 'auto' || (fm.expires && isMemoryExpired(fm.expires, memoryCalendarDate()))) return {}
    const db = await getSessionsDb()
    const row = db.prepare(`SELECT session_id,session_key,turn_idx,user_hash FROM memory_note_origins
      WHERE agent_id=? AND file=? AND content_hash=? AND owner_id=?`)
      .get(agentId, file, sha256Hex(content), owner) as Origin | undefined
    if (!row || await verifyClientSessionOwnership(row.session_id, owner) !== 'owner' ||
        await getChatProjectBindBySessionId(row.session_id)) return {}
    const turns = db.prepare(`SELECT content FROM sessions_fts
      WHERE session_id=? AND turn_idx=? AND role='user' LIMIT 2`)
      .all(row.session_key, row.turn_idx) as {content: string}[]
    if (turns.length !== 1 || sha256Hex(turns[0]!.content) !== row.user_hash) return {}
    return { sourceSessionId: row.session_id, sourceSessionVerified: true }
  } catch {
    return {}
  }
}
