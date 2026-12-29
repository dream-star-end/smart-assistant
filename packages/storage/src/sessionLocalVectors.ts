/**
 * Bounded, local-only session recall. FTS rowids are locators, never grants:
 * a digest, a live client session AND the caller's current project must still
 * match before each vector is saved or served. No duplicate history text.
 */
import type Database from 'better-sqlite3'
import { sqliteRecallReader, type RecallOwner as Owner } from './sessions/clientSessionsRead.js'
import { ensureSessionVectorCache } from './sessions/schemaClientSessions.js'
import { sha256Hex } from '@openclaude/kernel'
import { isCanonicalSessionId } from '@openclaude/protocol'
import { scanMemoryContent } from './memoryShared.js'
import { classifyMemoryTurnPolicy } from './memoryTurnPolicy.js'
import type { SearchHit } from './sessions/types.js'

// Bounded working set per model+owner+agent+project. Each lookup reserves
// half the batch for new turns, half for older history, without locking the
// history cursor once the cache fills.
const PAGE = 48
const BATCH = 8
const CAP = 2048
// Master proofs are chunked at <=96 peers per request inside masterWindow.
const REMOTE = { cap: 2048, page: 16 }
const MASTER_PROOF_PEER_CHUNK = 96
const PERSONAL_DM_CHANNELS = new Set([
  'webchat', 'wechat', 'wecom', 'feishu', 'dingtalk', 'qq', 'telegram', 'discord', 'slack',
])
const PERSONAL_IM_CHANNELS_SQL = "'wechat','wecom','feishu','dingtalk','qq','telegram','discord','slack'"
type MasterGrant = { revision: string; userHashes: Set<string> }
type MasterProof = { projectId: string | null; originRevision: string; grants: Map<string, MasterGrant> }
type Prove = (originId: string, peers: string[]) => Promise<MasterProof | undefined>

export function hasPersistentSessionVectors(db: Database.Database): boolean {
  // The rowid mapping is readable even before sqlite-vec is loaded. Preserve
  // the old provider path on unknown extension layouts.
  const exists = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?")
  if (!exists.get('sessions_vec')) return false
  if (!exists.get('sessions_vec_rowids')) return true
  return Boolean(db.prepare('SELECT 1 FROM sessions_vec_rowids LIMIT 1').get())
}

type Caller = { agentId: string; key: string; owner: string; project: string }
type Source = {
  id: number; session: string; peer: string; turn: number; title: string | null; lastAt: number
  content: string; history_revision: number | string; timeline_generation: number; channel?: string
}
export type HistoryPassage = { id: number; revision: string; text: string; hit: SearchHit; vector?: Float32Array }

function parsePersonalDmKey(agentId: string, key: string): { channel: string; peer: string } | undefined {
  const prefix = `agent:${agentId}:`
  if (!key.startsWith(prefix)) return
  const rest = key.slice(prefix.length)
  const idx = rest.indexOf(':dm:')
  if (idx <= 0) return
  const channel = rest.slice(0, idx)
  const peer = rest.slice(idx + 4)
  if (!peer || !PERSONAL_DM_CHANNELS.has(channel)) return
  return { channel, peer }
}

function active(owner: Owner, caller: Caller) {
  return owner.deleted_at === null && owner.archived_at === null && owner.user_id === caller.owner && owner.agent_id === caller.agentId &&
    (owner.project_id === null ? !caller.project : Boolean(caller.project && owner.board === caller.project))
}

function safePassage(row: Source): HistoryPassage | undefined {
  const channel = row.channel && PERSONAL_DM_CHANNELS.has(row.channel) ? row.channel : 'webchat'
  if (!row.content.trim() || !classifyMemoryTurnPolicy(row.content, channel).allowed ||
      !scanMemoryContent(row.content).ok || !scanMemoryContent(row.title ?? '').ok) return
  return {
    id: row.id,
    revision: sha256Hex(JSON.stringify(row)),
    text: row.content.slice(0, 640),
    hit: {
      sessionId: row.session, agentId: row.session.split(':')[1]!, channel,
      peerId: row.peer, title: row.title ?? '(untitled)', lastAt: row.lastAt,
      snippet: row.content.slice(0, 300), score: 0,
    },
  }
}

export function sessionRecallScope(db: Database.Database, caller: Caller) {
  const { owner, read } = sqliteRecallReader(db)
  const parsed = parsePersonalDmKey(caller.agentId, caller.key)
  const peer = parsed?.peer ?? ''
  const origin = peer && caller.owner ? owner(peer) : undefined
  const personalImOrigin = Boolean(parsed && parsed.channel !== 'webchat' && !origin && caller.owner && !caller.project)
  const trusted = (!!origin && active(origin, caller)) || personalImOrigin
  const current = () => {
    if (personalImOrigin) return !caller.project
    const now = trusted && owner(peer)
    return !!now && now.project_id === origin?.project_id && active(now, caller)
  }
  const readIm = db.prepare(`SELECT f.rowid id, f.session_id session, f.turn_idx turn, f.content,
      m.peer_id peer, m.title, m.last_at lastAt, m.channel, 0 history_revision, 0 timeline_generation
    FROM sessions_fts f JOIN sessions_meta m ON m.id=f.session_id
    LEFT JOIN client_sessions c ON c.id=m.peer_id AND c.agent_id=m.agent_id
    WHERE f.rowid=? AND f.role='user' AND length(CAST(f.content AS BLOB)) BETWEEN 1 AND 8192
      AND m.channel IN (${PERSONAL_IM_CHANNELS_SQL}) AND m.agent_id=?
      AND m.id=('agent:' || m.agent_id || ':' || m.channel || ':dm:' || m.peer_id) AND m.id<>?
      AND (c.id IS NULL OR (c.user_id=? AND c.deleted_at IS NULL AND c.archived_at IS NULL AND c.project_id IS NULL))`)
  const known = new Set<string>()
  return {
    current,
    // Missing local authority (e.g. primary lives on a remote master) is
    // never enough to discover a new session. Existing FTS hits remain usable.
    visible(hit: SearchHit) {
      if (hit.agentId !== caller.agentId || (origin && !current())) return false
      if (hit.channel !== 'webchat') {
        const source = owner(hit.peerId)
        if (!source) return true
        if (source.deleted_at !== null || source.archived_at !== null || source.agent_id !== caller.agentId) return false
        if (!caller.owner) return true
        return active(source, caller) && (!origin || source.project_id === origin.project_id)
      }
      const source = owner(hit.peerId)
      if (!source) return !known.has(hit.peerId)
      known.add(hit.peerId)
      if (source.deleted_at !== null || source.archived_at !== null || source.agent_id !== caller.agentId) return false
      if (!caller.owner) return true
      return active(source, caller) && (!origin || source.project_id === origin.project_id)
    },
    window(modelId: string, dimensions: number) {
      if ((!origin && !personalImOrigin) || !current()) return
      const projectScope = origin ? origin.project_id : null
      const key = sha256Hex(JSON.stringify([1, caller.agentId, caller.owner, projectScope, caller.project, modelId, dimensions]))
      return openWindow(db, key, dimensions, id => {
        const webRow = read(id, caller.agentId, caller.key, caller.owner, projectScope)
        if (webRow) return safePassage(webRow)
        if (projectScope === null && !caller.project) {
          const imRow = readIm.get(id, caller.agentId, caller.key, caller.owner) as Source | undefined
          if (imRow) return safePassage(imRow)
        }
      }, current)
    },
    async masterWindow(modelId: string, dimensions: number, prove: Prove) {
      if (!caller.owner || !isCanonicalSessionId(peer)) return
      return masterWindow(db, caller, peer, modelId, dimensions, prove)
    },
  }
}

// Freeze only locators before authorization. A rowid reused by another chat
// while the request is in flight must never resolve under the original grant.
function masterLocators(db: Database.Database, caller: Caller, state: ReturnType<typeof snapshot>) {
  const locate = db.prepare(`SELECT m.peer_id peer,f.turn_idx turn FROM sessions_fts f
    JOIN sessions_meta m ON m.id=f.session_id WHERE f.rowid=? AND f.role='user'
    AND m.channel='webchat' AND m.agent_id=? AND m.id=(? || m.peer_id) AND m.id<>?`)
  // Master also caps total message bytes in request order. A full warm set
  // must not permanently starve new turns or the next page of older history.
  const ids = new Set([...state.head, ...state.tail, ...state.cached.map(row => row.src)])
  const result = new Map<number, {peer: string; turn: number}>()
  for (const id of ids) {
    const row = locate.get(id, caller.agentId, `agent:${caller.agentId}:webchat:dm:`, caller.key) as
      {peer: string; turn: number} | undefined
    if (row && isCanonicalSessionId(row.peer)) result.set(id, row)
  }
  return result
}

async function proveAll(prove: Prove, originId: string, peers: string[]): Promise<MasterProof | undefined> {
  if (peers.length <= MASTER_PROOF_PEER_CHUNK) return prove(originId, peers)
  let projectId: string | null = null
  let originRevision = ''
  const grants = new Map<string, MasterGrant>()
  for (let i = 0; i < peers.length; i += MASTER_PROOF_PEER_CHUNK) {
    const part = await prove(originId, peers.slice(i, i + MASTER_PROOF_PEER_CHUNK))
    if (!part) return
    if (i === 0) {
      projectId = part.projectId
      originRevision = part.originRevision
    } else if (part.projectId !== projectId || part.originRevision !== originRevision) {
      return
    }
    for (const [k, v] of part.grants) grants.set(k, v)
  }
  return { projectId, originRevision, grants }
}

async function masterWindow(
  db: Database.Database, caller: Caller, originId: string, modelId: string, dimensions: number, prove: Prove,
) {
  const key = sha256Hex(JSON.stringify(['master-v1', caller.agentId, caller.owner, caller.project, modelId, dimensions]))
  const state = snapshot(db, key, REMOTE.cap, REMOTE.page)
  const locators = masterLocators(db, caller, state)
  const peers = [...new Set([...locators.values()].map(row => row.peer))]
  const first = await proveAll(prove, originId, peers)
  if (!first) return
  const { projectId, originRevision } = first
  let proof: MasterProof | undefined = first
  // Master proves user text, not a potentially stale local session title.
  const select = db.prepare(`SELECT f.rowid id,f.session_id session,f.turn_idx turn,f.content,
    m.peer_id peer,NULL title,m.last_at lastAt,0 timeline_generation
    FROM sessions_fts f JOIN sessions_meta m ON m.id=f.session_id
    WHERE f.rowid=? AND f.role='user' AND f.session_id=? AND f.turn_idx=?
      AND m.channel='webchat' AND m.agent_id=? AND m.peer_id=?
      AND length(CAST(f.content AS BLOB)) BETWEEN 1 AND 8192`)
  function read(id: number) {
    const locator = locators.get(id)
    const grant = locator && proof?.grants.get(locator.peer)
    if (!locator || !grant) return
    const session = `agent:${caller.agentId}:webchat:dm:${locator.peer}`
    const row = select.get(id, session, locator.turn, caller.agentId, locator.peer) as Source | undefined
    if (!row || !grant.userHashes.has(sha256Hex(row.content))) return
    return safePassage({ ...row, history_revision: JSON.stringify([projectId, grant.revision]) })
  }
  const view = openWindow(db, key, dimensions, read, () => !!proof, state)
  return {
    ...view,
    commit: () => view.commit(true),
    async renew() {
      const next = await proveAll(prove, originId, peers)
      proof = next && next.projectId === projectId && next.originRevision === originRevision ? next : undefined
      return !!proof
    },
  }
}

function snapshot(db: Database.Database, scope: string, cap: number, pageSize: number) {
  ensureSessionVectorCache(db)
  const cached = db.prepare('SELECT src,version,vec FROM session_local_vectors WHERE scope=? ORDER BY src DESC LIMIT ?')
    .all(scope, cap) as Array<{src:number; version:string; vec:Buffer}>
  const cursor = db.prepare('SELECT cursor FROM session_vector_pages WHERE scope=?').pluck().get(scope) as number | undefined
  const page = db.prepare('SELECT rowid FROM sessions_fts WHERE rowid < ? ORDER BY rowid DESC LIMIT ?').pluck()
  const head = page.all(Number.MAX_SAFE_INTEGER, pageSize) as number[]
  const tail = cursor && cursor < Number.MAX_SAFE_INTEGER ? page.all(cursor, pageSize) as number[] : head
  return { cached, head, tail, cap, pageSize }
}

function openWindow(
  db: Database.Database, scope: string, dimensions: number,
  read: (id: number) => HistoryPassage | undefined, current: () => boolean,
  state = snapshot(db, scope, CAP, PAGE),
) {
  const { cached, head, tail, cap, pageSize } = state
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
  function collect(ids: number[], max: number) {
    for (const id of ids) {
      if (passages.has(id)) continue
      const item = read(id)
      if (!item) continue
      passages.set(id, item)
      if (--max === 0) return id
    }
    return ids.length < pageSize ? Number.MAX_SAFE_INTEGER : ids[ids.length - 1]!
  }
  collect(head, BATCH / 2)
  // Always slide through older history even when cached vectors reach cap.
  const next = collect(tail, BATCH / 2)
  return {
    passages: [...passages.values()],
    valid: (item: HistoryPassage) => current() && read(item.id)?.revision === item.revision,
    commit(recheckReused = false) {
      db.transaction(() => {
        if (!current()) return
        const remove = db.prepare('DELETE FROM session_local_vectors WHERE scope=? AND src=? AND version=?')
        for (const row of stale) remove.run(scope,row.src,row.version)
        const insert = db.prepare('INSERT OR REPLACE INTO session_local_vectors(scope,src,peer,version,vec) VALUES (?,?,?,?,?)')
        for (const item of passages.values()) {
          if (reused.has(item.id)) {
            if (recheckReused && read(item.id)?.revision !== item.revision) remove.run(scope, item.id, item.revision)
            continue
          }
          if (!item.vector) continue
          if (read(item.id)?.revision === item.revision) insert.run(scope,item.id,item.hit.peerId,item.revision,item.vector)
        }
        db.prepare(`DELETE FROM session_local_vectors WHERE scope=? AND src NOT IN
          (SELECT src FROM session_local_vectors WHERE scope=? ORDER BY src DESC LIMIT ?)`).run(scope,scope,cap)
        db.prepare('INSERT OR REPLACE INTO session_vector_pages(scope,cursor) VALUES (?,?)').run(scope,next)
      }).immediate()
    },
  }
}
