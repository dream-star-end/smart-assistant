import { getSessionsDb } from './sqliteHandle.js'
import { locateDreamTurns } from './autoDreamReadWindow.js'
import type { AutoDreamSuccessfulSession, SessionMeta } from './types.js'

interface AutoDreamSuccessDbRow {
  seq: number
  session_id: string
  agent_id: string
  channel: string
  completed_at: number
}

function mapAutoDreamSuccessRow(row: AutoDreamSuccessDbRow): AutoDreamSuccessfulSession {
  return {
    seq: row.seq,
    id: row.session_id,
    agentId: row.agent_id,
    channel: row.channel,
    completedAt: row.completed_at,
  }
}

/** All retained session metadata for the optimizer's first consented audit. */
export async function listAutoDreamAuditSessions(agentId: string): Promise<SessionMeta[]> {
  const db = await getSessionsDb()
  const rows = db
    .prepare(
      `SELECT id, agent_id, channel, peer_id, title, started_at, last_at, turn_count, total_cost_usd
         FROM sessions_meta
        WHERE agent_id = ?
        ORDER BY last_at ASC, id ASC`,
    )
    .all(agentId) as Array<{
    id: string
    agent_id: string
    channel: string
    peer_id: string
    title: string | null
    started_at: number
    last_at: number
    turn_count: number
    total_cost_usd: number
  }>
  return rows.map((row) => ({
    id: row.id,
    agentId: row.agent_id,
    channel: row.channel,
    peerId: row.peer_id,
    title: row.title ?? '(untitled)',
    startedAt: row.started_at,
    lastAt: row.last_at,
    turnCount: row.turn_count,
    totalCostUSD: row.total_cost_usd,
  }))
}

async function queryAutoDreamSuccessWindow(opts: {
  agentId: string
  channels: readonly string[]
  afterSeq?: number
  limit?: number | null
  order: 'oldest' | 'newest'
}): Promise<{ sessions: AutoDreamSuccessfulSession[]; throughSeq: number }> {
  const channels = [...new Set(opts.channels.filter(Boolean))]
  const afterSeq = Math.max(0, Math.floor(opts.afterSeq ?? 0))
  if (channels.length === 0) return { sessions: [], throughSeq: afterSeq }
  const db = await getSessionsDb()
  const placeholders = channels.map(() => '?').join(',')
  const upperRow = db
    .prepare(
      `SELECT COALESCE(MAX(seq), 0) AS seq
         FROM auto_dream_success_events
        WHERE agent_id = ?
          AND channel IN (${placeholders})`,
    )
    .get(opts.agentId, ...channels) as { seq: number }
  const throughSeq = Math.max(afterSeq, Number(upperRow.seq) || 0)
  if (throughSeq <= afterSeq) return { sessions: [], throughSeq }
  const newest = opts.order === 'newest'
  const limitClause = opts.limit != null ? '\n        LIMIT ?' : ''
  const params: unknown[] = [opts.agentId, ...channels, afterSeq, throughSeq]
  if (opts.limit != null) params.push(opts.limit)
  const rows = db
    .prepare(
      `WITH first_events AS (
         SELECT session_id, ${newest ? 'MAX' : 'MIN'}(seq) AS seq
           FROM auto_dream_success_events
          WHERE agent_id = ?
            AND channel IN (${placeholders})
            AND seq > ?
            AND seq <= ?
          GROUP BY session_id
       )
       SELECT e.seq, e.session_id, e.agent_id, e.channel, e.completed_at
         FROM first_events f
         JOIN auto_dream_success_events e ON e.seq = f.seq
        ORDER BY e.seq ${newest ? 'DESC' : 'ASC'}${limitClause}`,
    )
    .all(...params) as AutoDreamSuccessDbRow[]
  return {
    sessions: rows.map(mapAutoDreamSuccessRow),
    throughSeq,
  }
}

export async function listAutoDreamSuccessfulSessionsBetween(opts: {
  agentId: string
  channels: readonly string[]
  afterSeq?: number
}): Promise<{ sessions: AutoDreamSuccessfulSession[]; throughSeq: number }> {
  return queryAutoDreamSuccessWindow({ ...opts, limit: null, order: 'oldest' })
}

/** Persisted only from the signed, proven-success gateway terminal hook. */
export async function recordAutoDreamSuccessfulSession(input: {
  agentId: string
  sessionId: string
  channel: string
  completedAt: number
  source?: { userId: string; projectId: string | null; turnIdx: number; peerId?: string; userHash: string; awaitPolicy?: boolean }
}): Promise<number> {
  const db = await getSessionsDb()
  const { source, ...event } = input
  ensureQueue(db)
  return db.transaction(() => {
    const result = db.prepare(`
      INSERT INTO auto_dream_success_events (agent_id, session_id, channel, completed_at)
      VALUES (@agentId, @sessionId, @channel, @completedAt)
    `)
      .run(event)
    const seq = Number(result.lastInsertRowid)
    if (source) {
      if (!source.userId || !Number.isSafeInteger(source.turnIdx) || source.turnIdx < 1)
        throw new Error('AUTO_DREAM_INVALID_SOURCE')
      db.prepare(`INSERT INTO auto_dream_sources(seq, user_id, project_id, turn_idx, peer_id, user_hash, done)
                  VALUES (?, ?, ?, ?, ?, ?, ?)`)
        .run(seq, source.userId, source.projectId, source.turnIdx, source.peerId ?? null, source.userHash, source.awaitPolicy ? -1 : 0)
    }
    return seq
  })()
}

export async function scanAutoDreamSuccessfulSessions(opts: {
  agentId: string
  channels: readonly string[]
  afterSeq?: number
  limit?: number
  order?: 'oldest' | 'newest'
}): Promise<{ sessions: AutoDreamSuccessfulSession[]; throughSeq: number }> {
  const limit = Math.max(1, Math.min(100, Math.floor(opts.limit ?? 32)))
  return queryAutoDreamSuccessWindow({
    agentId: opts.agentId,
    channels: opts.channels,
    afterSeq: opts.afterSeq,
    limit,
    order: opts.order === 'newest' ? 'newest' : 'oldest',
  })
}

type Db = Awaited<ReturnType<typeof getSessionsDb>>
const initialized = new WeakSet<Db>()

// The legacy cadence table has no owner/project/turn binding. Never infer a
// binding from today's trigger, nor copy transcripts into this queue.
function ensureQueue(db: Db): void {
  if (initialized.has(db)) return
  db.exec(`
    CREATE TABLE IF NOT EXISTS auto_dream_sources (
      seq INTEGER PRIMARY KEY, user_id TEXT NOT NULL, project_id TEXT, turn_idx INTEGER NOT NULL,
      peer_id TEXT, user_hash TEXT NOT NULL, reviewed_offset INTEGER NOT NULL DEFAULT 0,
      done INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS auto_dream_consumers (
      agent_id TEXT NOT NULL, consumer TEXT NOT NULL, through_seq INTEGER NOT NULL,
      PRIMARY KEY (agent_id, consumer)
    );
    CREATE TABLE IF NOT EXISTS auto_dream_source_grants (
      seq INTEGER PRIMARY KEY, epoch TEXT NOT NULL
    );
  `)
  initialized.add(db)
}

type SourceRow = AutoDreamSuccessDbRow & {
  turn_idx: number
  peer_id: string | null
  user_hash: string
  reviewed_offset: number
}

interface QueueScope {
  learningEpoch?: string
  agentId: string
  afterSeq: number
  userId?: string
  projectId?: string
  limit?: number
  /** Metadata for the verified status and idle scan. Never a content grant. */
  pendingOwner?: string
  projectBefore?: number
  inspection?: { after: number; limit: number }
  /** A bounded read window only; never used to acknowledge or prune work. */
  probe?: { afterSeq: number; throughSeq: number }
}

function readQueue(db: Db, opts: QueueScope) {
  const where = `FROM auto_dream_success_events e LEFT JOIN auto_dream_sources s ON s.seq=e.seq
    WHERE e.agent_id=? AND e.seq>? AND e.channel IN ('webchat','wechat','wecom','feishu','dingtalk','qq','telegram','discord','slack')
    AND COALESCE(s.done,0)<=0`
  const params = [opts.agentId, opts.afterSeq]
  const pending = opts.pendingOwner ? db.prepare(`SELECT e.*,s.user_id,s.project_id,s.turn_idx,s.peer_id
    ${where} AND s.done=0 AND s.user_id IN ('default',?,?)
    AND (e.channel!='webchat' OR s.peer_id IS NOT NULL)
    AND (SELECT epoch FROM auto_dream_source_grants WHERE seq=e.seq) IS ?
    AND (? IS NULL OR (s.project_id IS NOT NULL AND e.completed_at<=?))
    AND e.seq>? ORDER BY e.seq LIMIT ?`)
    .all(...params, opts.pendingOwner, `c:${opts.pendingOwner}`, opts.learningEpoch ?? null,
      opts.projectBefore ?? null, opts.projectBefore ?? null,
      opts.inspection?.after ?? opts.afterSeq, opts.inspection ? opts.inspection.limit + 1 : -1) as Array<AutoDreamSuccessDbRow & {
        user_id: string; project_id: string | null; turn_idx: number; peer_id: string | null
      }> : undefined
  const more = pending && opts.inspection && pending.length > opts.inspection.limit
  if (more) pending?.pop()
  const stats = db.prepare(`SELECT COUNT(DISTINCT e.session_id) AS pendingSessions,
      COUNT(*)-COUNT(s.seq) AS unknownSources, MIN(e.completed_at) AS oldestAt, MIN(s.seq) AS firstPending,
      COUNT(DISTINCT CASE WHEN s.done=0 THEN e.session_id END) AS boundSessions
      ${where}`).get(...params) as {
    pendingSessions: number; unknownSources: number; oldestAt: number | null; firstPending: number | null; boundSessions: number
  }
  const scoped = where + ' AND s.done=0 AND s.user_id=? AND s.project_id IS ?' +
    ' AND (SELECT epoch FROM auto_dream_source_grants WHERE seq=e.seq) IS ?'
  const args = [...params, opts.userId ?? null, opts.projectId ?? null, opts.learningEpoch ?? null]
  const scopeStats = opts.userId
    ? db.prepare(`SELECT COUNT(DISTINCT e.session_id) AS n, MAX(e.seq) AS high ${scoped}`)
        .get(...args) as { n: number; high: number | null }
    : { n: 0, high: null }
  // Freeze the end of the pass so a continuously growing tail cannot keep
  // previously deferred sources out of the next pass indefinitely.
  const high = opts.probe?.throughSeq ?? scopeStats.high ?? opts.afterSeq
  const start = opts.probe?.afterSeq ?? opts.afterSeq
  const rows = opts.userId && opts.limit
    ? db.prepare(`SELECT e.*, s.turn_idx, s.peer_id, s.user_hash, s.reviewed_offset
        ${scoped} AND e.seq>? AND e.seq<=? ORDER BY e.seq LIMIT ?`)
        .all(...args, start, high, opts.limit + 1) as SourceRow[]
    : []
  const hasNext = opts.limit !== undefined && rows.length > opts.limit
  if (hasNext) rows.pop()
  const tail = rows.at(-1)
  return {
    ...stats,
    boundPending: pending && !more ? new Set(pending.map(row => row.session_id)).size : undefined,
    inspectAfter: more ? pending?.at(-1)?.seq : undefined,
    candidates: pending?.map(row => ({
      ...mapAutoDreamSuccessRow(row), peerId: row.peer_id, userId: row.user_id, projectId: row.project_id,
    })),
    async paired(seqs: number[], rowBudget: number, signal: AbortSignal) {
      const preview = { rowBudget, signal, partial: false }
      const read = await locateDreamTurns(db, pending ?? [], seqs, preview)
      const paired = new Set(seqs.filter(seq => read(seq) !== null))
      return { paired, partial: preview.partial }
    },
    locateTurns: (seqs: number[]) => locateDreamTurns(db, rows, seqs),
    scopedCount: scopeStats.n,
    nextProbe: hasNext && tail ? { afterSeq: tail.seq, throughSeq: high } : undefined,
    sources: rows.map((row) => ({
      ...mapAutoDreamSuccessRow(row),
      turnIdx: row.turn_idx,
      peerId: row.peer_id,
      userHash: row.user_hash,
      offset: row.reviewed_offset,
      // Only materialize after the caller has revalidated the frozen scope.
      readTurn() {
        const turns = db.prepare(`SELECT role,content FROM sessions_fts
          WHERE session_id=? AND turn_idx=? ORDER BY rowid LIMIT 3`)
          .all(row.session_id, row.turn_idx) as Array<{role: string; content: string}>
        if (turns.length !== 2 || turns[0]?.role !== 'user' || turns[1]?.role !== 'assistant') return null
        return { user: turns[0].content, assistant: turns[1].content }
      },
    })),
  }
}

export async function loadAutoDreamQueue(opts: QueueScope) {
  const db = await getSessionsDb()
  ensureQueue(db)
  return db.transaction(() => readQueue(db, opts))()
}

/** Terminal eligibility is bound once before loading content. A held (-1)
 * source can become pending (0) or ineligible (2), never reviewed (1).
 * Only a durable success receipt may advance a pending source's offset. */
export async function settleAutoDreamQueue(opts: QueueScope & {
  decision?: { seq: number; allowed: boolean }
  reviewed: readonly {seq: number; offset: number; end: number; done: boolean}[]
}) {
  const db = await getSessionsDb()
  ensureQueue(db)
  return db.transaction(() => {
    if (opts.decision) {
      if (opts.decision.allowed) {
        const promoted = db.prepare(`UPDATE auto_dream_sources SET done=0
          WHERE seq<=? AND done=-1 AND user_id=? AND project_id IS ?
          AND EXISTS (SELECT 1 FROM auto_dream_success_events WHERE seq=auto_dream_sources.seq AND agent_id=?)
          RETURNING seq`)
          .all(opts.decision.seq, opts.userId, opts.projectId ?? null, opts.agentId) as Array<{ seq: number }>
        if (promoted.length && opts.learningEpoch) {
          const grant = db.prepare('INSERT OR IGNORE INTO auto_dream_source_grants(seq,epoch) VALUES(?,?)')
          for (const row of promoted) grant.run(row.seq, opts.learningEpoch)
        }
      } else {
        db.prepare(`UPDATE auto_dream_sources SET done=2 WHERE seq=? AND done=-1 AND user_id=?
          AND project_id IS ? AND EXISTS (SELECT 1 FROM auto_dream_success_events WHERE seq=? AND agent_id=?)`)
          .run(opts.decision.seq, opts.userId, opts.projectId ?? null, opts.decision.seq, opts.agentId)
      }
      return { pendingSessions: null, throughSeq: opts.afterSeq }
    }
    const ack = db.prepare(`UPDATE auto_dream_sources SET reviewed_offset=?, done=?
      WHERE seq=? AND reviewed_offset=? AND user_id=? AND project_id IS ? AND done=0
      AND EXISTS (SELECT 1 FROM auto_dream_success_events WHERE seq=? AND agent_id=?)`)
    let high = opts.afterSeq
    for (const row of opts.reviewed) {
      if (!opts.userId || !Number.isSafeInteger(row.seq) || row.end <= row.offset)
        throw new Error('AUTO_DREAM_INVALID_ACK')
      ack.run(row.end, Number(row.done), row.seq, row.offset, opts.userId,
        opts.projectId ?? null, row.seq, opts.agentId)
      high = Math.max(high, row.seq)
    }
    const { pendingSessions, firstPending, boundSessions } = readQueue(db, { agentId: opts.agentId, afterSeq: opts.afterSeq })
    // A gap can precede completed work in a different scope. Its source must survive.
    const throughSeq = firstPending === null ? high : Math.min(high, firstPending - 1)
    return { pendingSessions, throughSeq, boundSessions }
  })()
}

export type AutoDreamConsumer = 'legacy_memory_v1' | 'optimizer_v2'

/** Neither mode may compact the other active mode's pending markers.
 * When `activeConsumers` is provided, pruning advances to the minimum
 * checkpoint across the active consumer set so a single-mode user does not
 * accumulate events forever waiting on a disabled second consumer. */
export async function pruneAutoDreamSuccessEvents(
  agentId: string,
  throughSeq: number,
  consumer: AutoDreamConsumer = 'legacy_memory_v1',
  options?: { activeConsumers?: readonly AutoDreamConsumer[]; keepOrphans?: boolean },
): Promise<void> {
  const db = await getSessionsDb()
  ensureQueue(db)
  const boundedSeq = Math.max(0, Math.floor(throughSeq))
  const explicitActive = options?.activeConsumers?.length
    ? [...new Set<AutoDreamConsumer>([...options.activeConsumers, consumer])]
    : null
  db.transaction(() => {
    db.prepare(`INSERT INTO auto_dream_consumers(agent_id,consumer,through_seq) VALUES (?,?,?)
      ON CONFLICT(agent_id,consumer) DO UPDATE SET through_seq=MAX(through_seq,excluded.through_seq)`)
      .run(agentId, consumer, boundedSeq)
    const consumers = db.prepare(
      'SELECT consumer, through_seq FROM auto_dream_consumers WHERE agent_id=?',
    ).all(agentId) as Array<{ consumer: string; through_seq: number }>
    if (consumers.length === 0) return
    if (explicitActive) {
      const present = new Set(consumers.map((row) => row.consumer))
      if (!explicitActive.every((c) => present.has(c))) return
    }
    const minSeq = Math.min(...consumers.map((row) => row.through_seq))
    if (minSeq <= 0) return
    // Orphaned legacy cadence events have no possible consent binding. Skip
    // them logically without deleting them or moving the optimizer's cursor.
    if (options?.keepOrphans) {
      const removed = db.prepare(`DELETE FROM auto_dream_success_events
        WHERE agent_id=? AND seq<=? AND seq IN (SELECT seq FROM auto_dream_sources WHERE done IN (1,2))
        RETURNING seq`).all(agentId, minSeq) as { seq: number }[]
      const ids = JSON.stringify(removed.map(r => r.seq))
      db.prepare('DELETE FROM auto_dream_source_grants WHERE seq IN (SELECT value FROM json_each(?))').run(ids)
      db.prepare('DELETE FROM auto_dream_sources WHERE seq IN (SELECT value FROM json_each(?))').run(ids)
      return
    }
    db.prepare(`DELETE FROM auto_dream_source_grants WHERE seq IN
      (SELECT seq FROM auto_dream_success_events WHERE agent_id=? AND seq<=?)`).run(agentId, minSeq)
    db.prepare(`DELETE FROM auto_dream_sources WHERE seq IN
      (SELECT seq FROM auto_dream_success_events WHERE agent_id=? AND seq<=?)`).run(agentId, minSeq)
    db.prepare('DELETE FROM auto_dream_success_events WHERE agent_id=? AND seq<=?').run(agentId, minSeq)
  })()
}
