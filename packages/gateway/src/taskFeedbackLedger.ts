import { createLimitRegistry } from '@openclaude/kernel'
import { getSessionsDb } from '@openclaude/storage'

// Increasing precedence, independent of the sign and size of a ranking bias.
const signals = ['match', 'adopt', 'rework', 'misuse', 'approve', 'correct'] as const
const stages = new Set(['diagnose', 'verify', 'plan', 'produce'])
const digest = (value: string) => typeof value === 'string' && /^[0-9a-f]{32}$/u.test(value)
const horizon = 90 * 86_400_000
const limits = createLimitRegistry()
const capacity = 'gateway.task_feedback.events_per_scope'
limits.register({
  id: capacity, domain: 'gateway.task_feedback', tier: 'L2_budget', unit: 'rows',
  owner: 'gateway', value: 2048, tunable: true, onHit: 'backpressure',
  rationale: 'Keep the newest evidence per owner/agent/project without an unbounded ranking scan',
})

/** Every key is an opaque digest. The timestamp and stage belong to the
 * original delivery, not the time a follow-up or classifier finished. */
export interface FeedbackEvent {
  scope: string
  session: string
  turn: string
  note: string
  stage: string
  at: number
  signal: typeof signals[number]
}

type Db = Awaited<ReturnType<typeof getSessionsDb>>

function valid(event: FeedbackEvent, now: number) {
  return [event.scope, event.session, event.turn, event.note].every(digest) &&
    stages.has(event.stage) && signals.includes(event.signal) &&
    Number.isSafeInteger(event.at) && event.at > now - horizon && event.at <= now
}

function ensureTables(db: Db) {
  db.exec(`CREATE TABLE IF NOT EXISTS memory_task_feedback (
    scope TEXT NOT NULL, session TEXT NOT NULL, turn TEXT NOT NULL, note TEXT NOT NULL,
    stage TEXT NOT NULL, at INTEGER NOT NULL, signal TEXT NOT NULL, strength INTEGER NOT NULL,
    UNIQUE(scope, session, turn, note)
  );
  CREATE INDEX IF NOT EXISTS task_feedback_history ON memory_task_feedback(scope, at);
  CREATE INDEX IF NOT EXISTS task_feedback_source ON memory_task_feedback(session);
  CREATE INDEX IF NOT EXISTS task_feedback_expiry ON memory_task_feedback(at);
  CREATE TABLE IF NOT EXISTS memory_task_feedback_retired (
    session TEXT PRIMARY KEY NOT NULL, at INTEGER NOT NULL
  )`)
}

// A tombstone lives at least as long as any in-flight event for its session.
// Once it expires, the original delivery time itself fences late arrivals.
function expire(db: Db, now: number) {
  db.prepare('DELETE FROM memory_task_feedback WHERE at <= ?').run(now - horizon)
  db.prepare('DELETE FROM memory_task_feedback_retired WHERE at <= ?').run(now - horizon)
}

export async function writeFeedback(events: FeedbackEvent[], current: () => boolean): Promise<void> {
  if (!events.length || !current()) return
  const db = await getSessionsDb()
  db.transaction(() => {
    if (!current()) return
    const now = Date.now()
    const safe = events.filter(event => valid(event, now))
    if (!safe.length) return
    ensureTables(db)
    expire(db, now)
    const write = db.prepare(`INSERT INTO memory_task_feedback
      (scope,session,turn,note,stage,at,signal,strength)
      SELECT ?,?,?,?,?,?,?,?
      WHERE NOT EXISTS (SELECT 1 FROM memory_task_feedback_retired WHERE session=? AND at>=?)
      ON CONFLICT(scope,session,turn,note) DO UPDATE SET
        signal=excluded.signal, strength=excluded.strength
      WHERE excluded.strength > memory_task_feedback.strength AND excluded.stage = memory_task_feedback.stage`)
    for (const e of safe) {
      write.run(e.scope, e.session, e.turn, e.note, e.stage, e.at, e.signal, signals.indexOf(e.signal), e.session, e.at)
    }
    const trim = db.prepare(`DELETE FROM memory_task_feedback WHERE rowid IN (
      SELECT rowid FROM memory_task_feedback WHERE scope=? ORDER BY at DESC,rowid DESC LIMIT -1 OFFSET ?
    )`)
    for (const scope of new Set(safe.map(e => e.scope))) trim.run(scope, limits.resolve(capacity))
  }).immediate()
}

export async function readFeedback(scope: string, notes: string[], now: number): Promise<FeedbackEvent[]> {
  if (!digest(scope) || !Number.isSafeInteger(now)) return []
  const keys = new Set(notes.filter(digest))
  if (!keys.size) return []
  const db = await getSessionsDb()
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='memory_task_feedback'").get()) return []
  const rows = db.prepare(`SELECT scope,session,turn,note,stage,at,signal FROM memory_task_feedback
    WHERE scope=? AND at>? AND at<=? ORDER BY at DESC,rowid DESC`).all(scope, now - horizon, now) as FeedbackEvent[]
  return rows.filter(row => keys.has(row.note) && valid(row, now))
}

/** Advance a session's withdrawal watermark atomically. A subsequent delivery
 * after reassignment can still supply evidence in the new project. */
export async function retireFeedback(session: string, through = Date.now()): Promise<void> {
  if (!digest(session) || !Number.isSafeInteger(through)) return
  const db = await getSessionsDb()
  db.transaction(() => {
    ensureTables(db)
    expire(db, Date.now())
    db.prepare(`INSERT INTO memory_task_feedback_retired(session,at) VALUES (?,?)
      ON CONFLICT(session) DO UPDATE SET at=MAX(at,excluded.at)`).run(session, through)
    db.prepare('DELETE FROM memory_task_feedback WHERE session=? AND at<=?').run(session, through)
  }).immediate()
}
