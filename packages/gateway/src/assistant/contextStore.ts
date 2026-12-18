import type Database from 'better-sqlite3'
import { label, matchTopic, type Fact, type Need } from './contextPolicy.js'

type CaseRow = {
  job: string
  state: string
  worker: string
  goal: string
  revision: string | null
  proof: string | null
  delivery: string | null
  changed: number
  replaced: string | null
  resultAt: number | null
  evidence: number
}
const DAY = 86400000
const request = '(CASE WHEN json_valid(o.request_json) THEN o.request_json END)'

// A projection over the existing idempotency ledger, not a second queue.
// No inbox body, raw answer, delegate context, tool call or receipt secret leaves SQL.
export class AssistantContextStore {
  constructor(private readonly db: Database.Database) {}

  initialize() {
    this.db.exec(
      'CREATE INDEX IF NOT EXISTS assistant_context_recent ON assistant_operations(user_id,updated_at DESC);' +
        'CREATE INDEX IF NOT EXISTS assistant_context_results ON assistant_callback_inbox(user_id,origin_session_key,job_id,id DESC);' +
        'CREATE TABLE IF NOT EXISTS assistant_context_revision(' +
        'uid TEXT NOT NULL, job TEXT NOT NULL, parent TEXT NOT NULL, amended TEXT NOT NULL, at INTEGER NOT NULL,' +
        'PRIMARY KEY(uid,parent,job));' +
        'CREATE TABLE IF NOT EXISTS assistant_context_cursor(' +
        'uid TEXT NOT NULL, parent TEXT NOT NULL, snapshot TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY(uid,parent));',
    )
  }
  owns(uid: string, parent: string) {
    return !!this.db
      .prepare('SELECT 1 FROM assistant_orchestrators WHERE session_key=? AND user_id=?')
      .get(parent, uid)
  }
  unreadCount(uid: string, parent: string) {
    return this.db.prepare<[string, string], { n: number }>(
      `SELECT count(*) n FROM assistant_callback_inbox
       WHERE user_id=? AND origin_session_key=? AND read_at IS NULL AND state IN ('pending','delivered')`,
    ).get(uid, parent)!.n
  }
  amended(uid: string, parent: string, job: string, message: string, now: number) {
    // Only an accepted native amendment. A replacement has its own durable
    // request with replacesJobId. Never treat a failed steer as user consent.
    this.db
      .prepare(
        `INSERT OR REPLACE INTO assistant_context_revision(uid,parent,job,amended,at)
         SELECT o.user_id,?,o.job_id,?,? FROM assistant_operations o
         WHERE o.user_id=? AND o.job_id=?
         AND json_extract(${request},'$.parentSessionKey')=? AND o.job_id!=''`,
      )
      .run(parent, label(message, 180), now, uid, job, parent)
  }
  expire(uid: string, now: number) {
    this.db
      .prepare('DELETE FROM assistant_context_revision WHERE uid=? AND at<?')
      .run(uid, now - 30 * DAY)
    this.db.prepare('DELETE FROM assistant_context_cursor WHERE uid=? AND at<?').run(uid, now - DAY)
  }
  baseline(uid: string, parent: string, now: number) {
    return this.db
      .prepare<[string, string, number], { snapshot: string }>(
        'SELECT snapshot FROM assistant_context_cursor WHERE uid=? AND parent=? AND at>=?',
      )
      .get(uid, parent, now - DAY)?.snapshot
  }
  delivered(uid: string, parent: string, snapshot: string, now: number) {
    this.db
      .prepare(
        'INSERT INTO assistant_context_cursor VALUES(?,?,?,?) ON CONFLICT(uid,parent) DO UPDATE SET ' +
          'snapshot=excluded.snapshot,at=excluded.at WHERE excluded.at>=assistant_context_cursor.at',
      )
      .run(uid, parent, snapshot, now)
  }
  private recent(uid: string, parent: string, now: number, active: boolean) {
    const states = active
      ? "IN ('queued','running','needs_user')"
      : "NOT IN ('queued','running','needs_user')"
    const sql = `SELECT o.job_id job,o.status state,o.agent_id worker,o.updated_at changed,
      substr(json_extract(${request},'$.goal'),1,400) goal,
      json_extract(${request},'$.replacesJobId') replaced,
      p.proof,c.state delivery,c.created_at resultAt,r.amended revision,
      CASE WHEN json_valid(c.payload_json)
        THEN coalesce(json_array_length(c.payload_json,'$.artifacts'),0) ELSE 0 END evidence
      FROM assistant_operations o
      LEFT JOIN assistant_proofs p ON p.uid=o.user_id AND p.op=o.operation_id
      LEFT JOIN assistant_context_revision r ON r.uid=o.user_id AND r.job=o.job_id
        AND r.parent=@parent AND r.at>=@since
      LEFT JOIN assistant_callback_inbox c ON c.id=(
        SELECT id FROM assistant_callback_inbox
        WHERE user_id=o.user_id AND origin_session_key=@parent AND job_id=o.job_id
        ORDER BY id DESC LIMIT 1)
      WHERE o.user_id=@uid AND o.status ${states}
        AND json_extract(${request},'$.parentSessionKey')=@parent
      ORDER BY o.updated_at DESC,o.operation_id LIMIT 32`
    return this.db
      .prepare<{ uid: string; parent: string; since: number }, CaseRow>(sql)
      .all({ uid, parent, since: now - 30 * DAY })
  }
  tasks(uid: string, parent: string, query: string, need: Need, now: number): Fact[] {
    const pending = this.recent(uid, parent, now, true)
    const recent = this.recent(uid, parent, now, false)
    const rows = [...pending, ...recent].filter((r) => typeof r.goal === 'string' && r.goal)
    const score = matchTopic(query)
    const scored = rows
      .map((row) => ({ row, score: score(`${row.goal} ${row.revision ?? ''}`) }))
      .sort((a, b) => b.score - a.score)
    const matching = scored.filter((x) => x.score > 0)
    if (
      !need.overview &&
      !need.ids.length &&
      !need.resume &&
      (matching[0]?.score ?? 0) < (need.follow ? 2 : 4)
    )
      return []
    const selected = need.ids.length
      ? scored.filter((x) =>
          need.ids.some((id) =>
            x.row.goal
              .toUpperCase()
              .match(/\b[A-Z][A-Z0-9_]*-\d+\b/g)
              ?.includes(id),
          ),
        )
      : !need.overview && matching.length
        ? matching
        : scored
    const facts: Fact[] = []
    if (
      need.follow &&
      !need.overview &&
      !need.ids.length &&
      selected.length > 1 &&
      (!matching.length || matching[0]?.score === matching[1]?.score)
    ) {
      facts.push({
        id: 'ambiguous',
        data: { 提醒: '存在多项候选，先确认所指；不得据此启动或恢复任务' },
      })
    }
    const limit = need.overview ? 5 : 3
    for (const { row: r } of selected.slice(0, limit)) {
      const disposition = !r.job
        ? '受理未知，先对账，禁止重发'
        : r.state === 'cancelled'
          ? '已取消，不自动恢复'
          : r.state === 'failed'
            ? '核实失败阶段和副作用，不自动重试'
            : r.state === 'completed'
              ? '核对交付及验收，执行完成不代表已验收'
              : '先查在途，不重复派发'
      facts.push({
        id: `job:${r.job || `${r.changed}:${r.goal}`}`,
        mutable: true,
        data: {
          事项: label(r.goal),
          任务: r.job ? label(r.job, 90) : undefined,
          执行方: r.worker || undefined,
          接替: r.replaced ? label(r.replaced) : undefined,
          最近已传达补充: r.revision || undefined,
          执行: r.state,
          回执: r.proof ?? undefined,
          通知: r.delivery ?? undefined,
          产物数: r.evidence || undefined,
          更新: r.resultAt ?? r.changed,
          下一步: disposition,
        },
      })
    }
    if (selected.length > limit || pending.length === 32 || recent.length === 32)
      facts.push({ id: 'window', data: { 范围: '仅限近期及在办候选，精确内容请按原任务核验' } })
    return facts
  }
  // Aggregate by *matched work*, never by copying content from another conversation.
  experience(uid: string, parent: string, goal: string, since: number) {
    const outcomes = this.db
      .prepare<[string, number, string], { goal: string; status: string }>(
        `SELECT substr(json_extract(${request},'$.goal'),1,260) goal,o.status
         FROM assistant_operations o WHERE o.user_id=? AND o.created_at>=?
         AND o.status IN ('completed','failed') AND o.job_id!=''
         AND json_extract(${request},'$.parentSessionKey')=?
         ORDER BY o.updated_at DESC LIMIT 48`,
      )
      .all(uid, since, parent)
    const score = matchTopic(goal)
    const similar = outcomes.filter((x) => typeof x.goal === 'string' && score(x.goal) >= 4)
    if (similar.length < 3) return ''
    const failed = similar.filter((x) => x.status === 'failed').length
    return failed >= 2 && failed * 2 >= similar.length
      ? '同类工作近期多次失败，先核对前置条件和已有结果，不照搬上次路径；这不是用户授权。'
      : ''
  }
}
