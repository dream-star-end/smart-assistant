import { sha256Hex } from '@openclaude/kernel'
import { invalidateMemoryHints } from './engine/memoryPromptPolicy.js'
import {
  MemoryDir,
  getChatProjectBindBySessionId, getSessionsDb, verifyClientSessionOwnership,
  isMemoryExpired, memoryCalendarDate, parseMemoryFrontmatter,
} from '@openclaude/storage'
import type { QueuePage } from './autoDreamQueue.js'
import { fetchMasterAutoDreamScopesChecked, type MasterDreamScopeMap } from './ocDreamScopeClient.js'
import { containerBindingSettings, masterChannelEndpoint } from './settings/containerRuntime.js'

type Source = QueuePage['sources'][number]
type Origin = {
  session_id: string; session_key: string; turn_idx: number; user_hash: string
}

const PERSONAL_DM_CHANNELS = new Set([
  'webchat', 'wechat', 'wecom', 'feishu', 'dingtalk', 'qq', 'telegram', 'discord', 'slack',
])

function isPersonalImDmKey(sessionKey: string): boolean {
  const m = /^agent:[^:]+:([^:]+):dm:[^:]+$/u.exec(sessionKey)
  return Boolean(m && m[1] !== 'webchat' && PERSONAL_DM_CHANNELS.has(m[1]!))
}

function normalizeEvidence(text: string): string {
  return text.normalize('NFKC').replace(/\s+/gu, ' ').trim()
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
}

export function locateEvidenceSpan(text: string, evidence: string): { start: number; length: number } | undefined {
  const exact = text.indexOf(evidence)
  if (exact >= 0) return { start: exact, length: evidence.length }
  const trimmed = evidence.trim()
  if (!trimmed) return
  const parts = trimmed.split(/\s+/u).filter(Boolean)
  if (!parts.length) return
  const pattern = new RegExp(parts.map(escapeRegExp).join('\\s+'), 'u')
  const match = pattern.exec(text)
  if (match && match.index >= 0) return { start: match.index, length: match[0].length }
}

// Managed webchat may record the turn as 'default'. Only the verified
// container user can give that alias a concrete, tenant-bound identity.
function originOwner(owner: string | undefined) {
  if (!owner) return
  if (!masterChannelEndpoint()) return owner === 'default' ? undefined : { id: owner, managed: false }
  const uid = containerBindingSettings().OC_USER_ID?.trim()
  if (!uid || !/^[1-9]\d*$/u.test(uid)) return
  const id = `c:${uid}`
  if (owner === 'default' || owner === uid || owner === id) return { id, managed: true }
}

// A missing entry in a complete lookup is a denial. An unreachable master
// is not evidence of deletion, and cannot authorize displaying a citation.
async function personalOrigin(
  owner: NonNullable<ReturnType<typeof originOwner>>, peer: string, committed?: MasterDreamScopeMap | null,
): Promise<boolean | undefined> {
  if (!owner.managed) {
    return await verifyClientSessionOwnership(peer, owner.id) === 'owner' && !await getChatProjectBindBySessionId(peer)
  }
  const scopes = committed === undefined ? await fetchMasterAutoDreamScopesChecked([peer], owner.id) : committed
  if (!scopes) return
  const scope = scopes.get(peer)
  return scope?.bound === false && scope.boardProjectId === null
}

// Never use a frontmatter-provided id or the first session of a multi-note
// batch. Match user-side evidence (>=4 chars); if repeated across turns in the
// same verified batch, attribute to the latest supporting turn.
export function matchMemorySource(
  evidence: string | undefined, userSlices: readonly string[], sources: readonly Source[],
): Source | undefined {
  if (!evidence) return
  const trimmed = evidence.trim()
  if (trimmed.length < 4 || evidence.length > 160) return
  const exact = userSlices.map((text, i) => text.includes(evidence) ? i : -1).filter(i => i >= 0)
  if (exact.length >= 1) return sources[exact.at(-1)!]
  const norm = normalizeEvidence(evidence)
  if (norm.length < 4) return
  const folded = userSlices.map((text, i) => normalizeEvidence(text).includes(norm) ? i : -1).filter(i => i >= 0)
  if (folded.length >= 1) return sources[folded.at(-1)!]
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
  committedScopes?: MasterDreamScopeMap | null,
): Promise<void> {
  const binding = originOwner(owner)
  if (!binding) return
  if (!source || !PERSONAL_DM_CHANNELS.has(source.channel)) {
    return forgetMemoryOrigin(agentId, file)
  }
  const isWebchat = source.channel === 'webchat'
  if (isWebchat && !source.peerId) {
    return forgetMemoryOrigin(agentId, file)
  }
  if (!isWebchat && !source.peerId && !isPersonalImDmKey(source.id)) {
    return forgetMemoryOrigin(agentId, file)
  }
  const sessionId = source.peerId || source.id
  const db = await originStore()
  db.prepare(`INSERT OR REPLACE INTO memory_note_origins
    (agent_id,file,content_hash,owner_id,session_id,session_key,turn_idx,user_hash)
    VALUES (?,?,?,?,?,?,?,?)`).run(agentId, file, sha256Hex(content), binding.id, sessionId,
      source.id, source.turnIdx, source.userHash)
  // The source could disappear between the final policy check and the commit.
  if (source.peerId && await personalOrigin(binding, source.peerId, committedScopes) === false) {
    await retireMemorySource(binding.id, source.peerId)
  }
}

/** Empty owner is a pending withdrawal. Drop session pointers immediately;
 * leave only a content-bound marker until the file lock is available. */
export async function retireMemorySource(owner: string, sessionId: string): Promise<void> {
  const binding = originOwner(owner)
  if (!binding || !sessionId) return
  const db = await getSessionsDb()
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='memory_note_origins'").get()) return
  const changed = db.prepare(`UPDATE memory_note_origins SET owner_id='',session_key='',session_id='',turn_idx=0,user_hash=''
    WHERE owner_id=? AND session_id=? RETURNING agent_id`).all(binding.id, sessionId) as { agent_id: string }[]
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
  const binding = originOwner(owner)
  if (!binding) return {}
  try {
    const { fm } = parseMemoryFrontmatter(content)
    if (fm.source !== 'auto' || (fm.expires && isMemoryExpired(fm.expires, memoryCalendarDate()))) return {}
    const db = await getSessionsDb()
    const lookup = db.prepare(`SELECT session_id,session_key,turn_idx,user_hash FROM memory_note_origins
      WHERE agent_id=? AND file=? AND content_hash=? AND owner_id=?`)
    const hash = sha256Hex(content)
    const row = lookup.get(agentId, file, hash, binding.id) as Origin | undefined
    const directImOrigin = row && row.session_id === row.session_key && isPersonalImDmKey(row.session_key)
    if (!row || (!directImOrigin && !await personalOrigin(binding, row.session_id))) return {}
    // Scope verification may race a deletion, manual edit or re-assignment.
    const current = lookup.get(agentId, file, hash, binding.id) as Origin | undefined
    if (!current || current.session_id !== row.session_id || current.session_key !== row.session_key ||
        current.turn_idx !== row.turn_idx || current.user_hash !== row.user_hash) return {}
    const turns = db.prepare(`SELECT content FROM sessions_fts
      WHERE session_id=? AND turn_idx=? AND role='user' LIMIT 2`)
      .all(row.session_key, row.turn_idx) as {content: string}[]
    if (turns.length !== 1 || sha256Hex(turns[0]!.content) !== row.user_hash) return {}
    return { sourceSessionId: row.session_id, sourceSessionVerified: true }
  } catch {
    return {}
  }
}
