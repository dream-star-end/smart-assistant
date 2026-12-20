import { createHash, randomUUID } from 'node:crypto'
import type { AssistantFollow, AssistantIdea } from '@openclaude/protocol'
import type Database from 'better-sqlite3'
import type { TaskboardDb } from '../taskboard/db/schema.js'
import type { OfficeQueue } from './officeQueue.js'

interface FollowRow {
  id: string
  subscription: string
  identifier: string
  title: string
  stamp: string
  revision: number
  checkedAt: number | null
}

function evidenceFor(db: TaskboardDb, id: string): string | undefined {
  const audit = db.prepare<[string], { data: string }>(`SELECT a.to_value data FROM tb_ticket_activity a
    JOIN tb_ticket t ON t.id=a.ticket_id WHERE t.id=? AND a.action='close_audit'
    AND a.created_at>=t.closed_at ORDER BY a.created_at DESC, a.rowid DESC LIMIT 1`).get(id)
  if (!audit) return
  try {
    const value = JSON.parse(audit.data)?.evidence
    if (typeof value === 'string') return value.trim().slice(0, 300) || undefined
  } catch { /* A missing proof must not be represented as verification. */ }
}

export class OfficeRecords {
  constructor(private readonly db: Database.Database) {
    db.exec(`CREATE TABLE IF NOT EXISTS assistant_follows (
      user_id TEXT NOT NULL, ticket_id TEXT NOT NULL, identifier TEXT NOT NULL, title TEXT NOT NULL, subscription TEXT NOT NULL,
      stamp TEXT NOT NULL DEFAULT '', revision INTEGER NOT NULL DEFAULT 0, checked_at INTEGER,
      PRIMARY KEY(user_id,identifier));
      CREATE TABLE IF NOT EXISTS assistant_idea_choices (
      user_id TEXT NOT NULL, idea_id TEXT NOT NULL, hidden_until INTEGER NOT NULL,
      PRIMARY KEY(user_id,idea_id));`)
  }

  list(uid: string) {
    return this.db.prepare<[string], FollowRow>(`SELECT ticket_id id,subscription,identifier,title,stamp,revision,checked_at checkedAt
      FROM assistant_follows WHERE user_id=? ORDER BY rowid DESC`).all(uid)
  }

  follow(uid: string, db: TaskboardDb, identifier: string) {
    const row = db.prepare<[string], { id: string; title: string }>(`SELECT t.id,t.title FROM tb_ticket t
      JOIN tb_project p ON t.project_id=p.id WHERE t.identifier=? AND p.archived_at IS NULL
      AND t.status IN ('ready','running','blocked','waiting_human')`).get(identifier)
    if (!row || this.list(uid).length >= 20) return false
    return this.db.prepare(`INSERT OR IGNORE INTO assistant_follows(user_id,ticket_id,identifier,title,subscription)
      VALUES(?,?,?,?,?)`).run(uid, row.id, identifier, row.title.slice(0, 140), randomUUID()).changes > 0
  }

  remove(uid: string, identifier: string) {
    this.db.prepare('DELETE FROM assistant_follows WHERE user_id=? AND identifier=?').run(uid, identifier)
  }

  inspect(uid: string, db: TaskboardDb | null, queue: OfficeQueue, now: number, watching: boolean,
    post: (key: string, title: string, output: string, topic?: string) => void): AssistantFollow[] {
    return this.list(uid).map(row => {
      const item = queue.focus.find(t => t.identifier === row.identifier)
      const ticket = db?.prepare<[string, string], { status: string }>(`SELECT t.status FROM tb_ticket t
        JOIN tb_project p ON p.id=t.project_id AND p.archived_at IS NULL WHERE t.id=? AND t.identifier=?`)
        .get(row.id, row.identifier)
      const status = ticket?.status === 'done' || ticket?.status === 'canceled'
        ? ticket.status : item && ticket ? 'active' : 'unknown'
      const evidence = status === 'done' && db ? evidenceFor(db, row.id) : undefined
      const next = status === 'unknown' ? '暂时无法核实，保留跟进'
        : status === 'canceled' ? '已取消，不再推进'
        : status === 'done' ? evidence ? '已关单 · 有验收记录' : '已关单 · 未取得验收证据'
        : (item?.reason === 'overdue' ? '已到期 · ' : item?.reason === 'soon' ? '一天内到期 · ' : '') + item!.next
      const stamp = JSON.stringify([status, next, evidence, item?.status, item?.dueAt])
      const title = item?.title ?? row.title
      if (watching) {
        if (row.stamp && stamp !== row.stamp && item?.reason !== 'held') {
          post(JSON.stringify([row.subscription, row.revision, stamp]), `跟进 · ${row.identifier}`,
            [title, next, evidence].filter(Boolean).join('\n'),
            item?.reason === 'working' || item?.reason === 'queued' ? 'follow:' + row.subscription : undefined)
        }
        this.db.prepare(`UPDATE assistant_follows SET checked_at=?,stamp=?,title=?,
          revision=revision+CASE WHEN stamp=? THEN 0 ELSE 1 END WHERE user_id=? AND ticket_id=?`)
          .run(now, stamp, title, stamp, uid, row.id)
      }
      return { identifier: row.identifier, status, title, next, evidence,
        checkedAt: watching ? now : row.checkedAt }
    })
  }

  hide(uid: string, id: string, until: number) {
    this.db.prepare(`INSERT INTO assistant_idea_choices(user_id,idea_id,hidden_until) VALUES(?,?,?)
      ON CONFLICT(user_id,idea_id) DO UPDATE SET hidden_until=max(hidden_until,excluded.hidden_until)`)
      .run(uid, id, until)
  }

  canSuggest(uid: string, now: number) {
    const day = 86_400_000
    return !this.db.prepare(`SELECT 1 FROM assistant_callback_inbox
      WHERE user_id=? AND job_id GLOB 'idea-*'
      AND (created_at>? OR (read_at IS NULL AND state!='read' AND created_at>?)) LIMIT 1`)
      .get(uid, now - day, now - 7 * day)
  }

  // Structured success receipts only. Never mine raw chats, model replies or
  // request context. An idea has no scheduling or approval authority.
  idea(uid: string, now: number, existing: string[], resetAt?: number | null): AssistantIdea | undefined {
    const candidates = this.db.prepare<[string, number, number], { goal: string; n: number }>(`
      WITH recent AS (SELECT DISTINCT job_id, trim(json_extract(request_json,'$.goal')) goal
        FROM assistant_operations WHERE user_id=? AND status='completed' AND job_id!=''
        AND updated_at BETWEEN ? AND ? AND json_valid(request_json) AND json_valid(route_decision_json)
        AND json_extract(route_decision_json,'$.riskAlert')=0
        AND json_extract(route_decision_json,'$.injectionRisk')=0
        AND json_extract(request_json,'$.context') IS NULL AND json_extract(request_json,'$.replacesJobId') IS NULL
        ORDER BY updated_at DESC LIMIT 200)
      SELECT goal, count(*) n FROM recent WHERE length(goal) BETWEEN 4 AND 240
      GROUP BY goal HAVING count(*)>=3 ORDER BY n DESC,goal LIMIT 12`).all(uid, Math.max(now - 14 * 86_400_000, (resetAt ?? 0) + 1), now)
    for (const { goal, n } of candidates) {
      if (existing.includes(goal)) continue
      const id = createHash('sha256').update(goal).digest('hex')
      if (!this.db.prepare('SELECT 1 FROM assistant_idea_choices WHERE user_id=? AND idea_id=? AND hidden_until>?')
        .get(uid, id, now)) return { id, goal, count: n }
    }
  }
}
