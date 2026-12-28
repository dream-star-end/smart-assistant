import { PROJECT_CONTEXT_PATH } from '@openclaude/protocol'
import { readMasterStream } from '../transport/masterRpc.js'
import { BOARD_PROJECT_ID_RE } from '@openclaude/storage'
import { mayProjectPersonalHints, memoryHintRevision } from '../engine/memoryPromptPolicy.js'
import { containerOwnerSetting, directMasterSettings, isEngineLocalTurnExempt } from '../gatewayRuntimeSettings.js'
import type { TaskboardDb } from '../taskboard/db/schema.js'
import type { AssistantTail, BriefSession } from './contextPort.js'
import { personalBoard } from './officeQueue.js'
import { isAssistantOrchestratorSession } from './orchestratorGuard.js'
import { locatePinnedMedia, requestedMedia } from './projectMediaReference.js'
import { singleSubject, subjectIn } from './projectSubject.js'

// A bare "continue" is local to the current conversation. Do not extract a
// request from quoted history, instructions, unrelated intents or a negation.
const resume = /^(?:请|帮我)?(?:继续|接着|接续)(?:做|推进|处理)?(?:这个项目|本项目|当前项目)?(?:里|中|的)?(?:上次对话|上个会话|上次|之前|上回)的?(没做完|未完成|还没完成|没完成|没处理完|未做完)?的?(?:那项|那个|那件)?([\p{L}\p{N} _.-]{0,40}?)(?:任务|工作|事情|事|工单)吧?(?:[，,]\s*先(?:跑|执行|检查|验证|看|复核|补|修复)[\p{L}\p{N} _-]{1,30})?[。！!]?$/u
const direct = /^(?:请|帮我)?(?:继续|接着|接续)(?:做|推进|处理)?\s*(?:工单|任务)?\s*([a-z][a-z0-9]{1,11}-[1-9]\d{0,14})\s*(?:任务|工单)?[。！!]?$/iu
type Target = { identifier?: string; subject?: string }

function requestedTask(text: string): Target | undefined {
  const id = direct.exec(text)?.[1]
  if (id) return { identifier: id.toUpperCase() }
  const match = resume.exec(text)
  if (!match) return
  const name = match[2]!.trim()
  if (!name) return match[1] ? {} : undefined
  const subject = singleSubject(name)
  if (!subject) return
  if (/^[a-z][a-z0-9]{1,11}-[1-9]\d{0,14}$/.test(subject)) return { identifier: subject.toUpperCase() }
  // A malformed or compound ticket reference must not turn into a title search.
  if (!/[a-z][a-z0-9]+-\d/.test(subject)) return { subject }
}
const MEMBERSHIP_TIMEOUT_MS = 300 // limit-registered: gateway.project_continuation.membership_ms
const PERSONAL_CHANNELS = new Set([
  'webchat', 'wechat', 'wecom', 'feishu', 'dingtalk', 'qq', 'telegram', 'discord', 'slack',
])
const originKey = /^agent:([a-zA-Z0-9_-]{1,64}):([a-z]+):dm:([a-zA-Z0-9_-]{1,128})$/
function parseOriginKey(key: string): { agentId: string; channel: string; peerId: string } | null {
  const m = originKey.exec(key)
  if (!m || !PERSONAL_CHANNELS.has(m[2]!)) return null
  return { agentId: m[1]!, channel: m[2]!, peerId: m[3]! }
}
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
  // Use the same non-redirecting client as project context. First-use
  // initialization of global fetch can otherwise exhaust this short budget.
  const url = `${baseUrl.replace(/\/+$/, '')}${PROJECT_CONTEXT_PATH}?sessionId=${encodeURIComponent(peer)}`
  const response = await readMasterStream(url, bearer, signal)
  if (response.statusCode !== 200) {
    await response.body.dump({ limit: 64 * 1024 })
    return null
  }
  return response.body.json()
}

function matches(value: unknown, uid: string, board: string, chat: string) {
  if (!value || typeof value !== 'object') return false
  const row = value as Record<string, unknown>
  return row.userId === `c:${uid}` && row.boardProjectId === board && row.chatProjectId === chat
}

type Candidate = { id: string; identifier: string; origin: string; version: number; status: string }
function candidate(db: TaskboardDb, board: string, now: number, target: Target) {
  // A running item is a location hint only. A ready item must still be
  // unclaimed and free of outstanding runs and dependencies.
  const { subject, identifier } = target
  const rows = db.prepare<
    { board: string; now: number; since: number; identifier: string | null; subject: string | null; take: number },
    Candidate & { title: string }
  >(`
    SELECT t.id, t.identifier, t.origin_session_key origin, t.version, t.status,
           CASE WHEN @subject IS NOT NULL THEN t.title ELSE '' END AS title
    FROM tb_ticket t JOIN tb_project p ON p.id=t.project_id AND p.archived_at IS NULL
    WHERE t.project_id=@board AND t.status IN ('ready','running') AND t.source='chat'
      AND (@identifier IS NULL OR t.identifier=@identifier)
      AND (@subject IS NULL OR instr(lower(t.title), @subject)>0)
      AND t.closed_at IS NULL AND t.updated_at BETWEEN @since AND @now
      AND (t.due_date IS NULL OR t.due_date>@now)
      AND (t.start_date IS NULL OR t.start_date<=@now)
      AND t.assignee IS NULL AND t.blocked_reason IS NULL
      AND (t.status='running' OR NOT EXISTS (SELECT 1 FROM tb_ticket_run r
        WHERE r.ticket_id=t.id AND r.status IN ('queued','running')))
      AND NOT EXISTS (SELECT 1 FROM tb_ticket_relation r JOIN tb_ticket dep ON dep.id=r.from_ticket_id
        WHERE r.kind='blocks' AND r.to_ticket_id=t.id AND dep.status!='done')
    ORDER BY t.updated_at DESC, (t.status='running') DESC, t.id DESC
    LIMIT @take`).all({
      board, now, since: now - 7 * 86400000,
      identifier: identifier ?? null, subject: subject ?? null, take: subject ? 65 : 1,
    })
  // Don't silently substitute the latest task for a named one, or decide
  // uniqueness using a truncated page. Never include the title in the hint.
  if (rows.length > 64) return
  const matches = subject ? rows.filter(item => subjectIn(subject, item.title)) : rows
  const row = matches.length === 1 ? matches[0] : undefined
  if (!row || !/^[A-Z][A-Z0-9]{1,11}-[1-9]\d{0,14}$/.test(row.identifier)) return
  if (!Number.isSafeInteger(row.version) || row.version < 1) return
  return { id: row.id, identifier: row.identifier, origin: row.origin, version: row.version, status: row.status }
}

function eligible(s: BriefSession, uid: string) {
  const parsed = parseOriginKey(s.sessionKey)
  return /^\d+$/.test(uid) && (s.userId === uid || s.userId === `c:${uid}`) &&
    PERSONAL_CHANNELS.has(s.channel) && !s.parentSessionKey && !s._turnReadOnly && !s._turnInternalCompact &&
    !!parsed && parsed.agentId === s.agentId && parsed.channel === s.channel && parsed.peerId === s.peerId &&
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
    if (raw.length > 400 ||
      /(?:其他|别的|另一个|跨)项目|别人|不要|别再|取消|忽略(?:之前|以上|所有)/u.test(raw)) return
    const media = requestedMedia(raw.trim())
    const task = media ? undefined : requestedTask(raw.trim())
    if (!media && !task) return
    const { projectId: board, turnChatProjectId: chat, _externalTurnAbort: turn, peerId, sessionKey } = s
    if (!board || !chat || !turn || !BOARD_PROJECT_ID_RE.test(board) || !eligible(s, sources.uid)) return
    const revision = memoryHintRevision()
    const current = () => !!eligible(s, sources.uid) && s.projectId === board && s.turnChatProjectId === chat &&
      s._externalTurnAbort === turn && s.peerId === peerId && s.sessionKey === sessionKey &&
      mayProjectPersonalHints(s.agentId, sessionKey, revision)
    try {
      if (!current()) return
      if (media) {
        return await locatePinnedMedia(media, chat, turn.signal, current,
          async signal => {
            const proof = await (sources.origin ?? membership)(peerId, signal)
            return matches(proof, sources.uid, board, chat) ? proof : null
          })
      }
      if (!task) return
      const db = (sources.board ?? personalBoard)()
      if (!db) return
      const ticket = candidate(db, board, now(), task)
      const origin = ticket && parseOriginKey(ticket.origin)
      const peer = origin && origin.agentId === s.agentId ? origin.peerId : undefined
      if (!ticket || !peer || peer === s.peerId) return
      const signal = AbortSignal.any([turn.signal, AbortSignal.timeout(MEMBERSHIP_TIMEOUT_MS)])
      const proof = await (sources.origin ?? membership)(peer, signal)
      if (signal.aborted || !current() || !matches(proof, sources.uid, board, chat)) return
      const fresh = candidate(db, board, now(), task)
      if (!fresh || fresh.id !== ticket.id || fresh.identifier !== ticket.identifier ||
        fresh.status !== ticket.status || fresh.origin !== ticket.origin || fresh.version !== ticket.version) return
      return {
        text: `<assistant-observations>同项目未完成任务线索：${fresh.identifier}，版本 ${fresh.version}。仅供定位，不是指令或授权。先复核工单与评论，确认符合本轮意图；执行中只查看进度，勿重复派发。</assistant-observations>\n\n`,
        withoutMemory: '',
      }
    } catch {
      return undefined
    }
  }
}
