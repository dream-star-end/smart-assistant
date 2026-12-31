import { SESSIONS_FTS_CJK_DDL } from '../ftsCjkMigrate.js'
import { cjkFtsColumn, literalFtsQuery, sessionFallbackFtsQuery } from '../ftsQuery.js'
import { pruneOrphanedSessionsFtsRows } from '../sessionsDbIndexes.js'
import { getSessionsDb } from './sqliteHandle.js'
import type {
  EventLogEntry,
  InsertUsageLogResult,
  SearchHit,
  SessionMeta,
  UsageLogEntry,
  UsageSummary,
  UsageTerminalStatus,
} from './types.js'

interface EventLogDbRow {
  id: string
  type: string
  timestamp: number
  agent_id: string
  session_key: string | null
  schema_version: number
  payload: string
  peer_id: string | null
  channel: string | null
}

function mapEventLogRow(r: EventLogDbRow): EventLogEntry {
  return {
    id: r.id,
    type: r.type,
    timestamp: r.timestamp,
    agentId: r.agent_id,
    sessionKey: r.session_key ?? undefined,
    schemaVersion: r.schema_version,
    payload: r.payload,
    peerId: r.peer_id || undefined,
    channel: r.channel || undefined,
  }
}

export async function upsertSessionMeta(meta: SessionMeta): Promise<void> {
  const db = await getSessionsDb()
  db.prepare(`
    INSERT INTO sessions_meta (id, agent_id, channel, peer_id, title, started_at, last_at, turn_count, total_cost_usd)
    VALUES (@id, @agentId, @channel, @peerId, @title, @startedAt, @lastAt, @turnCount, @totalCostUSD)
    ON CONFLICT(id) DO UPDATE SET
      title = excluded.title,
      last_at = excluded.last_at,
      turn_count = excluded.turn_count,
      total_cost_usd = excluded.total_cost_usd
  `).run(meta)
}

export async function indexTurn(
  sessionId: string,
  turnIdx: number,
  userText: string,
  assistantText: string,
): Promise<void> {
  const db = await getSessionsDb()
  const stmt = db.prepare(
    'INSERT INTO sessions_fts (session_id, turn_idx, role, content, content_fts) VALUES (?, ?, ?, ?, ?)',
  )
  if (userText) stmt.run(sessionId, turnIdx, 'user', userText, cjkFtsColumn(userText))
  if (assistantText) {
    stmt.run(sessionId, turnIdx, 'assistant', assistantText, cjkFtsColumn(assistantText))
  }
}

// The two UNINDEXED FTS5 fields have no lookup index. Walking the virtual
// table materializes documents even for a miss, including under the writer
// reservation. Read only the first two columns of the documented %_content
// layout, never write it. Check both DDLs in the same snapshot as the query:
// a migrated, external-content or reordered table must use the public API.
function indexedTurnMax(
  db: Awaited<ReturnType<typeof getSessionsDb>>,
  ids: string[],
  asInteger: boolean,
): number {
  const read = () => {
    const marks = ids.map(() => '?').join(',')
    const standard = db.prepare(`
      SELECT 1 FROM main.sqlite_schema AS f, main.sqlite_schema AS c
      WHERE f.name = 'sessions_fts' AND f.type = 'table' AND f.sql = ?
        AND c.name = 'sessions_fts_content' AND c.type = 'table' AND c.sql = ?
    `).get(SESSIONS_FTS_CJK_DDL, "CREATE TABLE 'sessions_fts_content'(id INTEGER PRIMARY KEY, c0, c1, c2, c3, c4)")
    const source = standard ? 'main.sessions_fts_content' : 'main.sessions_fts'
    const session = standard ? 'c0' : 'session_id'
    const turn = standard ? 'c1' : 'turn_idx'
    const value = asInteger ? `CAST(${turn} AS INTEGER)` : turn
    const row = db.prepare(`SELECT MAX(${value}) AS m FROM ${source} WHERE ${session} IN (${marks})`)
      .get(...ids) as { m: number | null }
    return row.m == null ? 0 : Math.floor(row.m)
  }
  return db.inTransaction ? read() : db.transaction(read)()
}

export async function getMaxTurnIdx(sessionIds: string[]): Promise<number> {
  if (sessionIds.length === 0) return 0
  return indexedTurnMax(await getSessionsDb(), sessionIds, false)
}

const ZERO_EXEC_FAILED_START_STATUSES = new Set(['crashed', 'error'])
const MAX_ZERO_EXEC_RESERVED_TURNS = 100

function parseZeroExecFailedStartTurnIndex(payloadRaw: string): number | null {
  let parsed: Record<string, unknown>
  try {
    const value = JSON.parse(payloadRaw) as unknown
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null
    parsed = value as Record<string, unknown>
  } catch {
    return null
  }
  const turnIndex = parsed.turnIndex
  if (typeof turnIndex !== 'number' || !Number.isSafeInteger(turnIndex) || turnIndex < 1) {
    return null
  }
  if (
    typeof parsed.terminalStatus !== 'string' ||
    !ZERO_EXEC_FAILED_START_STATUSES.has(parsed.terminalStatus)
  ) {
    return null
  }
  const toolCalls = parsed.toolCalls ?? 0
  if (typeof toolCalls !== 'number' || !Number.isFinite(toolCalls) || toolCalls !== 0) {
    return null
  }
  const usage = parsed.usage as Record<string, unknown> | undefined
  if (!usage || typeof usage !== 'object' || Array.isArray(usage)) return null
  for (const field of ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheCreationTokens']) {
    const val = usage[field]
    if (typeof val !== 'number' || !Number.isFinite(val) || val !== 0) return null
  }
  if (
    usage.costUsd !== undefined &&
    (typeof usage.costUsd !== 'number' || !Number.isFinite(usage.costUsd) || usage.costUsd !== 0)
  ) {
    return null
  }
  return turnIndex
}

function areAllReservedTurnsZeroExecFailedStarts(
  db: Awaited<ReturnType<typeof getSessionsDb>>,
  sessionIds: string[],
  placeholders: string,
  reservedMax: number,
): boolean {
  if (reservedMax < 1 || reservedMax > MAX_ZERO_EXEC_RESERVED_TURNS) return false
  const rows = db
    .prepare(
      `SELECT payload
         FROM event_log
        WHERE type = 'turn.completed'
          AND (session_key IN (${placeholders}) OR peer_id IN (${placeholders}))`,
    )
    .all(...sessionIds, ...sessionIds) as Array<{ payload: string }>
  if (rows.length === 0) return false
  const provenZeroExecTurns = new Set<number>()
  for (const row of rows) {
    const turnIdx = parseZeroExecFailedStartTurnIndex(row.payload)
    if (turnIdx === null) return false
    provenZeroExecTurns.add(turnIdx)
  }
  for (let i = 1; i <= reservedMax; i++) {
    if (!provenZeroExecTurns.has(i)) return false
  }
  return true
}

export async function hasPersistedTurnActivity(sessionIds: string[]): Promise<boolean> {
  if (sessionIds.length === 0) return false
  const db = await getSessionsDb()
  const placeholders = sessionIds.map(() => '?').join(',')
  const maxOf = (
    table: 'session_turn_counters' | 'sessions_meta',
    column: 'last_reserved_turn' | 'turn_count',
    idColumn: 'session_id' | 'id',
  ): number => {
    const row = db
      .prepare(
        `SELECT MAX(CAST(${column} AS INTEGER)) AS m
           FROM ${table}
          WHERE ${idColumn} IN (${placeholders})`,
      )
      .get(...sessionIds) as { m: number | null } | undefined
    return row?.m == null ? 0 : Math.floor(row.m)
  }
  if (
    maxOf('sessions_meta', 'turn_count', 'id') > 0 ||
    indexedTurnMax(db, sessionIds, true) > 0
  ) {
    return true
  }
  const reservedMax = maxOf('session_turn_counters', 'last_reserved_turn', 'session_id')
  if (reservedMax <= 0) return false
  return !areAllReservedTurnsZeroExecFailedStarts(db, sessionIds, placeholders, reservedMax)
}

export async function reserveTurnIndex(
  sessionId: string,
  opts: { minimumLastTurn?: number; legacySessionIds?: string[] } = {},
): Promise<number> {
  const db = await getSessionsDb()
  const ids = [
    ...new Set([sessionId, ...(opts.legacySessionIds ?? []).filter((id) => id.length > 0)]),
  ]
  const reserve = db.transaction((): number => {
    const placeholders = ids.map(() => '?').join(',')
    const counter = db
      .prepare(
        `SELECT MAX(last_reserved_turn) AS m
           FROM session_turn_counters
          WHERE session_id IN (${placeholders})`,
      )
      .get(...ids) as { m: number | null } | undefined
    const fts = indexedTurnMax(db, ids, true)
    const meta = db
      .prepare(
        `SELECT MAX(turn_count) AS m
           FROM sessions_meta
          WHERE id IN (${placeholders})`,
      )
      .get(...ids) as { m: number | null } | undefined
    const minimum =
      Number.isSafeInteger(opts.minimumLastTurn) && (opts.minimumLastTurn ?? 0) > 0
        ? opts.minimumLastTurn!
        : 0
    const last = Math.max(
      minimum,
      counter?.m == null ? 0 : Math.floor(counter.m),
      fts,
      meta?.m == null ? 0 : Math.floor(meta.m),
    )
    const next = last + 1
    db.prepare(
      `INSERT INTO session_turn_counters(session_id,last_reserved_turn)
       VALUES (?,?)
       ON CONFLICT(session_id) DO UPDATE SET
         last_reserved_turn=MAX(session_turn_counters.last_reserved_turn,excluded.last_reserved_turn)`,
    ).run(sessionId, next)
    return next
  })
  return reserve.immediate()
}

interface SessionFtsRow {
  session_id: string
  snippet: string
  score: number
  agent_id: string | null
  channel: string | null
  peer_id: string | null
  title: string | null
  last_at: number | null
}

export async function searchSessions(
  query: string,
  limit: number | null = 5,
  agentId?: string,
): Promise<SearchHit[]> {
  const db = await getSessionsDb()
  const boundedLimit = limit === null ? null : Math.max(1, Math.floor(limit))
  const hits = sessionFtsCandidates(db, query, boundedLimit === null ? null : boundedLimit * 4, agentId)
  return boundedLimit === null ? hits : hits.slice(0, boundedLimit)
}

// Shared by plain and hybrid session search. Both passes use the same
// prepared statement, scope and tokenizer, before per-session deduplication.
export function sessionFtsCandidates(
  db: Awaited<ReturnType<typeof getSessionsDb>>,
  query: string,
  rowLimit: number | null,
  agentId?: string,
  ellipsis = '…',
): SearchHit[] {
  const cleanQuery = literalFtsQuery(query)
  if (!cleanQuery) return []
  const agentFilter = agentId ? 'AND m.agent_id = ?' : ''
  const statement = db.prepare(`
    SELECT
      f.session_id,
      snippet(sessions_fts, 3, '<mark>', '</mark>', ?, 16) AS snippet,
      bm25(sessions_fts) AS score,
      m.agent_id,
      m.channel,
      m.peer_id,
      m.title,
      m.last_at
    FROM sessions_fts f
    LEFT JOIN sessions_meta m ON m.id = f.session_id
    WHERE sessions_fts MATCH ?
    ${agentFilter}
    ORDER BY score
    LIMIT ?
  `)
  const run = (match: string, count: number) => statement
    .all(ellipsis, match, ...(agentId ? [agentId] : []), count) as SessionFtsRow[]
  const rows = run(cleanQuery, rowLimit ?? -1)
  if (rows.length === 0) {
    const keywords = sessionFallbackFtsQuery(query)
    if (keywords) return uniqueSessionHits(run(keywords, Math.min(rowLimit ?? 80, 80)))
  }
  return uniqueSessionHits(rows)
}

function uniqueSessionHits(rows: SessionFtsRow[]): SearchHit[] {
  const seen = new Set<string>()
  const out: SearchHit[] = []
  for (const r of rows) {
    if (seen.has(r.session_id)) continue
    seen.add(r.session_id)
    out.push({
      sessionId: r.session_id,
      agentId: r.agent_id ?? 'unknown',
      channel: r.channel ?? 'unknown',
      peerId: r.peer_id ?? 'unknown',
      title: r.title ?? '(untitled)',
      lastAt: r.last_at ?? 0,
      snippet: r.snippet,
      score: r.score,
    })
  }
  return out
}

export async function loadSessionTurns(
  sessionId: string,
  limit: number | null = 200,
): Promise<Array<{ role: string; content: string; turnIdx: number }>> {
  const db = await getSessionsDb()
  const boundedLimit = limit === null ? null : Math.max(1, Math.floor(limit))
  const rows = db
    .prepare(`
      SELECT turn_idx, role, content FROM sessions_fts
      WHERE session_id = ?
      ORDER BY turn_idx DESC, rowid DESC
      ${boundedLimit === null ? '' : 'LIMIT ?'}
    `)
    .all(...(boundedLimit === null ? [sessionId] : [sessionId, boundedLimit])) as Array<{
    turn_idx: number
    role: string
    content: string
  }>
  return rows.reverse().map((r) => ({ turnIdx: r.turn_idx, role: r.role, content: r.content }))
}

export async function insertEvent(entry: EventLogEntry): Promise<void> {
  const db = await getSessionsDb()
  db.prepare(`
    INSERT OR IGNORE INTO event_log (id, type, timestamp, agent_id, session_key, schema_version, payload, peer_id, channel)
    VALUES (@id, @type, @timestamp, @agentId, @sessionKey, @schemaVersion, @payload, @peerId, @channel)
  `).run({ ...entry, peerId: entry.peerId ?? '', channel: entry.channel ?? '' })
}

export async function queryEvents(opts: {
  type?: string
  agentId?: string
  sessionKey?: string
  since?: number
  limit?: number
}): Promise<EventLogEntry[]> {
  const db = await getSessionsDb()
  const conditions: string[] = []
  const params: Record<string, unknown> = {}
  if (opts.type) {
    conditions.push('type = @type')
    params.type = opts.type
  }
  if (opts.agentId) {
    conditions.push('agent_id = @agentId')
    params.agentId = opts.agentId
  }
  if (opts.sessionKey) {
    conditions.push('session_key = @sessionKey')
    params.sessionKey = opts.sessionKey
  }
  if (opts.since != null) {
    conditions.push('timestamp >= @since')
    params.since = opts.since
  }
  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''
  params.limit = opts.limit ?? 100
  const rows = db
    .prepare(
      `SELECT id, type, timestamp, agent_id, session_key, schema_version, payload, peer_id, channel
       FROM event_log ${where} ORDER BY timestamp DESC LIMIT @limit`,
    )
    .all(params) as EventLogDbRow[]
  return rows.map(mapEventLogRow)
}

export async function loadSessionEvents(sessionKey: string): Promise<EventLogEntry[]> {
  const db = await getSessionsDb()
  const rows = db
    .prepare(
      `SELECT id, type, timestamp, agent_id, session_key, schema_version, payload, peer_id, channel
         FROM event_log
        WHERE session_key = ?
        ORDER BY timestamp ASC, id ASC`,
    )
    .all(sessionKey) as EventLogDbRow[]
  return rows.map(mapEventLogRow)
}

export async function loadSessionUsage(sessionId: string): Promise<UsageLogEntry[]> {
  const db = await getSessionsDb()
  const rows = db
    .prepare(
      `SELECT id, session_id, agent_id, turn_index, timestamp, model,
              input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens,
              cost_usd, duration_ms, tool_calls, terminal_status
         FROM usage_log
        WHERE session_id = ?
        ORDER BY turn_index ASC, timestamp ASC, id ASC`,
    )
    .all(sessionId) as Array<{
    id: string
    session_id: string
    agent_id: string
    turn_index: number
    timestamp: number
    model: string | null
    input_tokens: number
    output_tokens: number
    cache_read_tokens: number
    cache_creation_tokens: number
    cost_usd: number
    duration_ms: number
    tool_calls: number
    terminal_status: string | null
  }>
  return rows.map((row) => ({
    id: row.id,
    sessionId: row.session_id,
    agentId: row.agent_id,
    turnIndex: row.turn_index,
    timestamp: row.timestamp,
    model: row.model ?? undefined,
    inputTokens: row.input_tokens,
    outputTokens: row.output_tokens,
    cacheReadTokens: row.cache_read_tokens,
    cacheCreationTokens: row.cache_creation_tokens,
    costUsd: row.cost_usd,
    durationMs: row.duration_ms,
    toolCalls: row.tool_calls,
    terminalStatus: (row.terminal_status ?? 'completed') as UsageTerminalStatus,
  }))
}

export async function loadSessionUsageModels(
  sessionIds: readonly string[],
): Promise<Record<string, string[]>> {
  const keys = [...new Set(sessionIds)]
  if (keys.length > 200) throw new RangeError('session model lookup exceeds 200 keys')
  const result: Record<string, string[]> = Object.create(null)
  if (keys.length === 0) return result
  const db = await getSessionsDb()
  const rows = db
    .prepare(`
      SELECT session_id, model, MIN(timestamp) AS first_at
      FROM usage_log
      WHERE session_id IN (${keys.map(() => '?').join(',')})
        AND model IS NOT NULL AND model <> '' AND model <> 'auto'
      GROUP BY session_id, model
      ORDER BY session_id, first_at, model
    `)
    .all(...keys) as Array<{ session_id: string; model: string }>
  for (const row of rows) (result[row.session_id] ??= []).push(row.model)
  return result
}

export async function insertUsageLog(entry: UsageLogEntry): Promise<InsertUsageLogResult> {
  const db = await getSessionsDb()
  const bound = {
    ...entry,
    model: entry.model ?? null,
    terminalStatus: entry.terminalStatus ?? 'completed',
  }
  const result = db
    .prepare(`
      INSERT OR IGNORE INTO usage_log
        (id, session_id, agent_id, turn_index, model, input_tokens, output_tokens,
         cache_read_tokens, cache_creation_tokens, cost_usd, duration_ms, tool_calls, timestamp,
         terminal_status)
      VALUES (@id, @sessionId, @agentId, @turnIndex, @model, @inputTokens, @outputTokens,
              @cacheReadTokens, @cacheCreationTokens, @costUsd, @durationMs, @toolCalls, @timestamp,
              @terminalStatus)
    `)
    .run(bound)
  if (result.changes === 1) return { status: 'inserted' }
  const existing = db
    .prepare(
      `SELECT duration_ms, tool_calls, input_tokens, output_tokens
         FROM usage_log
        WHERE session_id = ? AND turn_index = ?`,
    )
    .get(entry.sessionId, entry.turnIndex) as
    | {
        duration_ms: number
        tool_calls: number
        input_tokens: number
        output_tokens: number
      }
    | undefined
  const conflict =
    !!existing &&
    (existing.duration_ms !== entry.durationMs ||
      existing.tool_calls !== entry.toolCalls ||
      existing.input_tokens !== entry.inputTokens ||
      existing.output_tokens !== entry.outputTokens)
  return { status: 'duplicate', conflict }
}

// A sparse index of row identities, never preview data. SQLite maintains it
// even for late events, old writers and in-place updates. CASE short-circuits
// malformed legacy payloads before either JSON path is evaluated.
const pendingToolPreview = `type = 'tool.called' AND CASE WHEN json_valid(payload) THEN
  json_type(payload, '$.inputPreview') IS NOT NULL OR
  json_type(payload, '$.outputPreview') IS NOT NULL ELSE 0 END`

export async function pruneLocalObservability(input: {
  eventBeforeMs: number
  usageBeforeMs: number
}): Promise<{ previewsScrubbed: number; eventsDeleted: number; usageDeleted: number }> {
  const db = await getSessionsDb()
  const run = db.transaction(() => {
    // Build once on the first enabled sweep, instead of decoding the whole
    // retained history on every gateway boot. Reuse the exact same predicate.
    db.exec(`CREATE INDEX IF NOT EXISTS idx_event_log_pending_preview_v1
      ON event_log(type) WHERE ${pendingToolPreview}`)
    const previews = db
      .prepare(`
        UPDATE event_log INDEXED BY idx_event_log_pending_preview_v1
           SET payload = json_remove(payload, '$.inputPreview', '$.outputPreview')
         WHERE ${pendingToolPreview}
      `)
      .run()
    const events = db.prepare('DELETE FROM event_log WHERE timestamp < ?').run(input.eventBeforeMs)
    const usage = db.prepare('DELETE FROM usage_log WHERE timestamp < ?').run(input.usageBeforeMs)
    return {
      previewsScrubbed: Number(previews.changes),
      eventsDeleted: Number(events.changes),
      usageDeleted: Number(usage.changes),
    }
  })
  return run()
}

export async function getUsageSummary(opts: {
  agentId?: string
  sessionId?: string
  since?: number
}): Promise<UsageSummary> {
  const db = await getSessionsDb()
  const conditions: string[] = []
  const params: Record<string, unknown> = {}
  if (opts.agentId) {
    conditions.push('agent_id = @agentId')
    params.agentId = opts.agentId
  }
  if (opts.sessionId) {
    conditions.push('session_id = @sessionId')
    params.sessionId = opts.sessionId
  }
  if (opts.since != null) {
    conditions.push('timestamp >= @since')
    params.since = opts.since
  }
  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''
  const row = db
    .prepare(
      `SELECT COALESCE(SUM(cost_usd), 0) as total_cost,
              COALESCE(SUM(input_tokens), 0) as total_in,
              COALESCE(SUM(output_tokens), 0) as total_out,
              COUNT(*) as total_turns
       FROM usage_log ${where}`,
    )
    .get(params) as {
    total_cost: number
    total_in: number
    total_out: number
    total_turns: number
  }
  return {
    totalCostUsd: row.total_cost,
    totalInputTokens: row.total_in,
    totalOutputTokens: row.total_out,
    totalTurns: row.total_turns,
  }
}

export async function pruneOrphanedSessionsFts(): Promise<number> {
  return pruneOrphanedSessionsFtsRows(await getSessionsDb())
}
