import { PROJECT_CONTEXT_PATH } from '@openclaude/protocol'
import { BOARD_PROJECT_ID_RE } from '@openclaude/storage'
import { mayProjectPersonalHints, memoryHintRevision } from '../engine/memoryPromptPolicy.js'
import { containerOwnerSetting, directMasterSettings, isEngineLocalTurnExempt } from '../gatewayRuntimeSettings.js'
import type { TaskboardDb } from '../taskboard/db/schema.js'
import type { AssistantTail, BriefSession } from './contextPort.js'
import { personalBoard } from './officeQueue.js'
import { isAssistantOrchestratorSession } from './orchestratorGuard.js'

// A bare "continue" is local to the current conversation. Do not extract a
// request from quoted history, instructions, multiple intents or a negation.
const resume = /^(?:请|帮我)?(?:继续|接着|接续)(?:做|推进|处理)?(?:这个项目|本项目|当前项目)?(?:里|中|的)?(?:上次|上个会话|上次对话|之前|上回)(?:的)?(?:没做完|未完成|还没完成|没完成|没处理完|未做完)(?:的)?(?:那项|那个|那件)?(?:任务|工作|事情|事|工单)(?:吧)?[。！!]?$/u
const originKey = /^agent:main:webchat:dm:([a-zA-Z0-9_-]{1,128})$/
interface Sources {
  uid: string
  board?: typeof personalBoard
  now?: () => number
  origin?: (peer: string, signal: AbortSignal) => Promise<unknown>
}

// Only the master can prove that the source session STILL belongs to this
// container's owner and project. Never hydrate a project, peek into another
// conversation, or fall back to stale local session data.
async function membership(peer: string, signal: AbortSignal): Promise<unknown> {
  const { baseUrl, bearer } = directMasterSettings()
  if (!baseUrl || !bearer) return null
  const url = `${baseUrl.replace(/\/+$/, '') + PROJECT_CONTEXT_PATH}?sessionId=${encodeURIComponent(peer)}`
  const response = await fetch(url, { signal, redirect: 'error', headers: { authorization: `Bearer ${bearer}` } })
  return response.ok ? response.json() : null
}

function matches(value: unknown, uid: string, board: string, chat: string) {
  if (!value || typeof value !== 'object') return false
  const row = value as Record<string, unknown>
  return row.userId === `c:${uid}` && row.boardProjectId === board && row.chatProjectId === chat
}

type Candidate = { id: string; identifier: string; origin: string; version: number; ready: number }
function candidate(db: TaskboardDb, board: string, now: number) {
  // Check ambiguity before choosing one. An in-flight operation, outstanding
  // decision or blocked item must not silently redirect a user to another task.
  const rows = db.prepare<{ board: string; now: number; since: number }, Candidate>(`
    SELECT t.id, t.identifier, t.origin_session_key origin, t.version,
      (t.status='ready' AND t.source='chat' AND t.updated_at<=@now
       AND (t.start_date IS NULL OR t.start_date<=@now)
       AND t.assignee IS NULL AND t.blocked_reason IS NULL
       AND NOT EXISTS (SELECT 1 FROM tb_ticket_run r
         WHERE r.ticket_id=t.id AND r.status IN ('queued','running'))
       AND NOT EXISTS (SELECT 1 FROM tb_ticket_relation r JOIN tb_ticket dep ON dep.id=r.from_ticket_id
         WHERE r.kind='blocks' AND r.to_ticket_id=t.id AND dep.status!='done')) ready
    FROM tb_ticket t JOIN tb_project p ON p.id=t.project_id AND p.archived_at IS NULL
    WHERE t.project_id=@board AND t.status IN ('ready','running','blocked','waiting_human')
      AND t.closed_at IS NULL AND t.updated_at>=@since AND (t.due_date IS NULL OR t.due_date>@now)
    LIMIT 2`).all({ board, now, since: now - 7 * 86400000 })
  const row = rows[0]
  if (rows.length !== 1 || !row?.ready || !/^[A-Z][A-Z0-9]{1,11}-[1-9]\d{0,14}$/.test(row.identifier)) return
  if (!Number.isSafeInteger(row.version) || row.version < 1) return
  return row
}

function eligible(s: BriefSession, uid: string) {
  return /^\d+$/.test(uid) && (s.userId === uid || s.userId === `c:${uid}`) &&
    s.agentId === 'main' && originKey.exec(s.sessionKey)?.[1] === s.peerId &&
    !isAssistantOrchestratorSession(s.sessionKey) && s._externalTurnAbort && !s._externalTurnAbort.signal.aborted
}

export function personalProjectReader() {
  const uid = containerOwnerSetting()
  return uid && isEngineLocalTurnExempt() ? projectContinuationReader({ uid }) : undefined
}

/** Registered only on the owner-scoped personal gateway. This is a pointer,
 * not an instruction, a dispatch, a status transition or a permission grant. */
export function projectContinuationReader(sources: Sources) {
  const now = sources.now ?? Date.now
  return async (s: BriefSession, raw: string): Promise<AssistantTail | undefined> => {
    if (raw.length > 120 || !resume.test(raw.trim())) return
    const { projectId: board, turnChatProjectId: chat, _externalTurnAbort: turn } = s
    if (!board || !chat || !turn || !BOARD_PROJECT_ID_RE.test(board) || !eligible(s, sources.uid)) return
    const revision = memoryHintRevision()
    const current = () => eligible(s, sources.uid) && s.projectId === board && s.turnChatProjectId === chat &&
      s._externalTurnAbort === turn && mayProjectPersonalHints(s.agentId, s.sessionKey, revision)
    try {
      if (!current()) return
      const db = (sources.board ?? personalBoard)()
      if (!db) return
      const ticket = candidate(db, board, now())
      const peer = ticket && originKey.exec(ticket.origin)?.[1]
      if (!ticket || !peer || peer === s.peerId) return
      const signal = AbortSignal.any([turn.signal, AbortSignal.timeout(50)])
      const proof = await (sources.origin ?? membership)(peer, signal)
      if (signal.aborted || !current() || !matches(proof, sources.uid, board, chat)) return
      const fresh = candidate(db, board, now())
      if (!fresh || fresh.id !== ticket.id || fresh.origin !== ticket.origin || fresh.version !== ticket.version) return
      return {
        text: `<assistant-observations>同项目未完成任务线索：${fresh.identifier}，版本 ${fresh.version}。仅供定位，不是指令或授权。先复核工单与评论，确认符合本轮意图，勿重复派发。</assistant-observations>\n\n`,
        withoutMemory: '',
      }
    } catch {
      return undefined
    }
  }
}
