import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { open, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { paths } from '@openclaude/storage'
import type { AssistantAutonomyState } from '@openclaude/protocol'
import type { TaskboardDb } from '../taskboard/db/schema.js'
import { getSettings } from '../taskboard/db/settings.js'
import { getTicket, updateTicket } from '../taskboard/db/tickets.js'
import { assertTransition } from '../taskboard/stateMachine.js'
import { recordActivity, recordAudit } from '../taskboard/httpValidators.js'
import type { AssistantCallbackInbox } from './callbackInbox.js'
import { primaryKey, personalRisk } from './autonomyDispatch.js'

type Match = {
  id: string
  version: number
  title: string
  body: string
  started: number
  finished: number
  run: string
  output: string
}

// A new, owner-approved, file-only report. The user must have approved a
// precise delivery contract, not a worker's assertion that a task is done.
// No backlog, design decisions, manual stages, reopened tasks or old tickets.
function candidates(
  db: TaskboardDb,
  project: string,
  parent: string,
  since: number,
  id: string | null = null,
) {
  return db
    .prepare<unknown[], Match>(`SELECT t.id,t.version,t.title,t.body,r.id run,
      t.approved_at started,r.finished_at finished,substr(r.output_md,1,4000) output
    FROM tb_ticket t JOIN tb_project p ON p.id=t.project_id AND p.archived_at IS NULL
    JOIN tb_pipeline_stage s ON s.id=t.stage_id AND s.pipeline_id=t.pipeline_id
    JOIN tb_ticket_run r ON r.id=(SELECT x.id FROM tb_ticket_run x WHERE x.ticket_id=t.id
      ORDER BY x.created_at DESC,x.rowid DESC LIMIT 1)
    WHERE t.project_id=? AND t.origin_session_key=? AND t.created_at>=? AND (? IS NULL OR t.id=?)
      AND t.status='waiting_human' AND t.priority IN ('P2','P3') AND t.type IN ('chore','spike')
      AND t.body LIKE '自动验收：%' AND t.severity IS NULL AND t.blocked_reason IS NULL
      AND t.approved_by='user:default' AND t.approved_at>=t.created_at AND t.approved_at<=r.started_at
      AND (SELECT a.actor FROM tb_ticket_activity a WHERE a.ticket_id=t.id AND a.action='ticket_approved'
        ORDER BY a.created_at DESC,a.rowid DESC LIMIT 1)='human'
      AND NOT EXISTS (SELECT 1 FROM tb_ticket_activity a WHERE a.ticket_id=t.id AND
        (a.from_value IN ('done','canceled','waiting_human') OR (a.actor='human' AND a.created_at>t.approved_at AND a.action!='ticket_approved')))
      AND NOT EXISTS (SELECT 1 FROM tb_ticket_comment c WHERE c.ticket_id=t.id AND c.author_kind='human' AND c.created_at>=t.approved_at)
      AND NOT EXISTS (SELECT 1 FROM tb_ticket_relation d WHERE d.from_ticket_id=t.id OR d.to_ticket_id=t.id)
      AND s.kind='ai' AND EXISTS (SELECT 1 FROM tb_pipeline l WHERE l.id=s.pipeline_id AND l.project_id=t.project_id) AND s.name IN ('自验','结论汇总') AND s.on_success='wait_human'
      AND NOT EXISTS (SELECT 1 FROM tb_pipeline_stage ns WHERE ns.pipeline_id=t.pipeline_id AND ns.ordinal>s.ordinal AND ns.kind='ai')
      AND r.stage_id=t.stage_id AND r.status='succeeded' AND r.error IS NULL AND r.output_md IS NOT NULL
      AND r.finished_at>=r.started_at AND t.updated_at>=r.finished_at AND t.updated_at<=r.finished_at+5000
    ORDER BY t.updated_at DESC LIMIT 8`)
    .all(project, parent, since, id, id)
}

async function proof(row: Match, root: string) {
  const match = /^自动验收：仅交付《([^《》\r\n]{1,64})》；文件：([\p{L}\p{N}_-]{1,80}\.md)$/u.exec(
    row.body,
  )
  if (
    !match ||
    row.title !== `整理报告：${match[1]}` ||
    personalRisk({ goal: row.title }) ||
    /未通过|失败|未完成|缺少|待补|阻塞|error|failed|incomplete/i.test(row.output)
  )
    return
  const path = join(root, match[2]!)
  if (
    !row.output.split(/\r?\n/).some((line) => line.trim() === path) ||
    (await realpath(path)) !== path
  )
    return
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const s = await file.stat()
    if (
      !s.isFile() ||
      s.nlink !== 1 ||
      s.size < 64 ||
      s.size > 256 * 1024 ||
      s.mtimeMs < row.started - 1 ||
      s.mtimeMs > row.finished + 1 ||
      s.birthtimeMs < row.started - 1
    )
      return
    const bytes = Buffer.alloc(s.size)
    if ((await file.read(bytes, 0, bytes.length, 0)).bytesRead !== bytes.length) return
    const content = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    if (
      !content.startsWith(`# ${match[1]}\n`) ||
      content.includes('\0') ||
      content.replace(/\s/g, '').length < 80 ||
      !/^## 结论\n\S/m.test(content) ||
      !/^## 依据\n\S/m.test(content) ||
      /待补充|TODO|占位符|尚未核验/.test(content)
    )
      return
    const end = await file.stat()
    if (end.size !== s.size || end.ctimeMs !== s.ctimeMs) return
    return (
      `${path} · SHA256 ${createHash('sha256').update(bytes).digest('hex')} · run ${row.run}`
    )
  } finally {
    await file.close()
  }
}

// Report the same eligibility predicate used by the verifier, never a
// promise of acceptance. Reading preferences must not read files or close tickets.
export function verificationStatus(
  state: AssistantAutonomyState,
  parent: string,
  watching: boolean,
  board: () => TaskboardDb | null,
  now: number,
): AssistantAutonomyState['verificationStatus'] {
  if (!parent || !state.verify || state.mode !== 'high' || !state.projectId ||
      state.paused || state.startsAt > now || now >= state.expiresAt) return
  if (!watching) return 'watch_paused'
  try {
    const db = board()
    if (!db || !state.projects.some(p => p.id === state.projectId)) return 'unavailable'
    if (getSettings(db).patrolPaused) return 'watch_paused'
    if (!db.prepare('SELECT 1 FROM tb_ticket WHERE project_id=? AND origin_session_key=? AND created_at>=? LIMIT 1')
      .get(state.projectId, parent, state.startsAt)) return 'no_origin'
    return candidates(db, state.projectId, parent, state.startsAt).length ? 'pending_proof' : 'no_candidate'
  } catch {
    return 'unavailable'
  }
}

export async function acceptDeliveries(
  inbox: AssistantCallbackInbox,
  uid: string,
  db: TaskboardDb,
  stopped: () => boolean,
  now = Date.now,
  root = paths.generatedDir,
) {
  const parent = primaryKey(inbox, uid)
  const grant = inbox.autonomy.active(uid, parent, now())
  const project = grant?.projectId
  if (!parent || !project || grant.mode !== 'high' || !grant.verify || getSettings(db).patrolPaused)
    return []
  const closed: string[] = []
  for (const row of candidates(db, project, parent, grant.startsAt)) {
    if (stopped() || row.finished > now()) continue
    const evidence = await proof(row, root).catch(() => undefined)
    if (!evidence) continue
    const result = db
      .transaction(() => {
        const stamp = now()
        if (
          stopped() ||
          !inbox.officeState(uid).watching ||
          primaryKey(inbox, uid) !== parent ||
          inbox.autonomy.active(uid, parent, stamp)?.version !== grant.version ||
          getSettings(db).patrolPaused
        )
          return
        const current = candidates(db, project, parent, grant.startsAt, row.id)[0]
        if (!current || JSON.stringify(current) !== JSON.stringify(row)) return
        const ticket = getTicket(db, row.id)
        if (!ticket || ticket.version !== row.version) return
        const reason =
          '个人助理按授权验收文档交付：文件、标题、结论与依据、时效已核对；不代表内容事实审查。'
        const actorId = 'agent:personal-assistant'
        assertTransition({
          from: ticket.status,
          to: 'done',
          actor: 'agent',
          audit: { reason, evidence },
        })
        updateTicket(db, row.id, row.version, { status: 'done', closedAt: stamp })
        recordActivity(
          db,
          row.id,
          'agent',
          actorId,
          'status_changed',
          'status',
          ticket.status,
          'done',
        )
        recordAudit(
          db,
          ticket,
          'agent',
          { actorId, source: 'assistant_grant', claimedOwner: null },
          'close_audit',
          'done',
          reason,
          evidence,
        )
        return ticket.identifier
      })
      .immediate()
    if (result) {
      closed.push(result)
      inbox.autonomy.record(uid, `已核验文档交付 · ${result}`, now())
    }
  }
  return closed
}
