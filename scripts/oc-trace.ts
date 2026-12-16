/**
 * oc-trace (phase 3 plan v3.6 §7.7, P2, OCV5-566): one read-only command for a turn's path.
 *
 *   npx tsx scripts/oc-trace.ts <traceId | dispatchId | requestId> [--verbose] [--json]
 *   npx tsx scripts/oc-trace.ts --drill 20      the 20 latest failed dispatches: first error + seconds
 *   npx tsx scripts/oc-trace.ts --drill 20 --model <id>   the same, for one model's turns only
 *
 * Root on v5-dev only. Database access is the local postgres role over the Unix socket (peer auth;
 * no DSN or password anywhere) in a read-only session with a 5 s statement timeout; every query is
 * by id with psql variables (never interpolated), no fan-out joins, capped at
 * ROW_CAP rows. Host logs (master, egress, rotated and .gz) are searched for every id found, by
 * structured fields. Output: one UTC timeline, first error, retention and per-dispatch server
 * latency and tape/job state. No tape bodies or job payloads; --verbose adds the log
 * message. Everything printed goes through the kernel's redactText.
 */
import { spawn, spawnSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { redactText } from '../packages/kernel/src/redact.ts'
import {
  JOURNAL_RETENTION_POLICY,
  RETENTION_DAYS,
  type Source,
  collapseRuns,
  eventsFromRows,
  firstError,
  idsFromRows,
  isRelatedLogEvent,
  parseCsv,
  pastRetention,
  timeline,
} from './lib/ocTraceLib.ts'

import {
  type LogLocation,
  type LogReadOptions,
  type LogReadResult,
  type LogTimeWindow,
  readLogEvents,
} from './lib/ocTraceLogs.ts'
import { TIMING_NOTE, diagnoseTurns, formatTurn } from './lib/ocTraceTurn.ts'

const ROW_CAP = 200
const ID_CAP = 256
const DISCOVERY_ROUNDS = 4
const TRACE_BUDGET_MS = 50_000
const LOG_LINE_CAP = 5000 // raw matching lines read; the timeline is collapsed and capped after
const EVENT_CAP = 400
const PSQL_MAX_BUFFER = 1 << 26
const LOG_WINDOW_PAD_BEFORE_MS = 15 * 60_000
const LOG_WINDOW_PAD_AFTER_MS = 30 * 60_000
const LOG_WINDOW_PAD_AFTER_NO_DISPATCH_MS = 2 * 60 * 60_000
const DB = process.env.OC_TRACE_DB ?? 'openclaude_v5_selfhost'
const LOG_DIR = process.env.OC_TRACE_LOG_DIR ?? '/var/log'
const CONTAINER_LOG_DIR =
  process.env.OC_TRACE_CONTAINER_LOG_DIR ?? '/var/log/openclaude-v5-containers'
const LOGS: LogLocation[] = [
  {
    source: 'master-log',
    dir: LOG_DIR,
    pattern: /^openclaude-v5-selfhost\.log(\.\d+(\.gz)?)?$/,
  },
  {
    source: 'egress-log',
    dir: LOG_DIR,
    pattern: /^openclaude-v5-selfhost-egress\.log(\.\d+(\.gz)?)?$/,
  },
  // saved before each turn-runtime container removal (OCV5-568, plan §7.5)
  { source: 'container-log', dir: CONTAINER_LOG_DIR, pattern: /\.log$/ },
]
const ID_RE = /^[0-9A-Za-z_-]{8,128}$/

function buildPsqlArgs(vars: Record<string, string>): string[] {
  const args = [
    '-n',
    '-u',
    'postgres',
    '--preserve-env=PGOPTIONS',
    'psql',
    '-d',
    DB,
    '-X',
    '-q',
    '--csv',
    '-v',
    'ON_ERROR_STOP=1',
  ]
  for (const [k, v] of Object.entries(vars)) args.push('-v', `${k}=${v}`)
  return args
}

function psqlEnv(timeoutMs: number): NodeJS.ProcessEnv {
  return {
    ...process.env,
    PGOPTIONS: `-c default_transaction_read_only=on -c statement_timeout=${timeoutMs}`,
  }
}

function psql(
  sql: string,
  vars: Record<string, string>,
  timeoutMs = 5000,
): Record<string, string>[] {
  const r = spawnSync('sudo', buildPsqlArgs(vars), {
    input: sql,
    encoding: 'utf8',
    env: psqlEnv(timeoutMs),
    maxBuffer: PSQL_MAX_BUFFER,
    timeout: timeoutMs,
  })
  if (r.status !== 0) throw new Error('database-read-failed')
  return parseCsv(r.stdout)
}

function psqlAsync(
  sql: string,
  vars: Record<string, string>,
  timeoutMs = 5000,
): Promise<Record<string, string>[]> {
  return new Promise((resolve, reject) => {
    const child = spawn('sudo', buildPsqlArgs(vars), {
      env: psqlEnv(timeoutMs),
      stdio: ['pipe', 'pipe', 'ignore'],
    })
    const chunks: Buffer[] = []
    let bytes = 0
    let settled = false
    const fail = () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try {
        child.kill('SIGKILL')
      } catch {
        // ignore
      }
      reject(new Error('database-read-failed'))
    }
    const timer = setTimeout(fail, timeoutMs)
    child.stdout.on('data', (chunk: Buffer) => {
      bytes += chunk.length
      if (bytes > PSQL_MAX_BUFFER) {
        fail()
        return
      }
      chunks.push(chunk)
    })
    child.on('error', fail)
    child.stdin.on('error', () => {
      // Child may exit before reading stdin; 'close' handles status reporting.
    })
    child.on('close', (code, signal) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (code !== 0 || signal !== null) {
        reject(new Error('database-read-failed'))
        return
      }
      resolve(parseCsv(Buffer.concat(chunks).toString('utf8')))
    })
    child.stdin.end(sql)
  })
}

const asArray = (ids: Iterable<string>) => `{${[...new Set(ids)].map((s) => `"${s}"`).join(',')}}`

interface Found {
  ids: Set<string>
  rows: Partial<Record<Source, Record<string, string>[]>>
  truncated: string[]
  incomplete: string[]
}

const KEY_COLUMNS: Partial<Record<Source, string[]>> = {
  turn_traces: ['trace_id'],
  turn_dispatches: ['dispatch_id'],
  request_finalize_journal: ['request_id'],
  usage_records: ['request_id', 'attempt_no', 'created_at'],
  turn_upstream_performance: ['request_id', 'dispatch_id', 'observed_at'],
  turn_runtime_observations: ['event_id'],
  credit_ledger: ['ledger_id'],
}

function mergeRowsBySource(
  target: Found['rows'],
  incomingBySource: Found['rows'],
): Found['rows'] {
  const rows: Found['rows'] = { ...target }
  for (const [source, incoming] of Object.entries(incomingBySource) as [
    Source,
    Record<string, string>[],
  ][]) {
    if (!incoming) continue
    const cols = KEY_COLUMNS[source]
    const key = (row: Record<string, string>) =>
      cols ? JSON.stringify(cols.map((column) => row[column])) : JSON.stringify(row)
    const merged = new Map((rows[source] ?? []).map((row) => [key(row), row]))
    for (const row of incoming) merged.set(key(row), row)
    rows[source] = [...merged.values()]
  }
  return rows
}

function boundedReader(
  query: typeof psql,
  deadline: number,
  { incomplete, truncated }: Pick<Found, 'incomplete' | 'truncated'>,
) {
  return (source: string, sql: string, vars: Record<string, string>) => {
    const remaining = Math.min(5000, deadline - Date.now())
    if (remaining <= 0) {
      incomplete.push('trace-deadline')
      return
    }
    try {
      const r = query(`${sql} LIMIT ${ROW_CAP + 1}`, vars, remaining)
      if (r.length > ROW_CAP) truncated.push(source)
      return r.slice(0, ROW_CAP)
    } catch {
      incomplete.push(`${source}:database-read-failed`)
    }
  }
}

function boundedAsyncReader(
  query: TraceQuery,
  deadline: number,
  { incomplete, truncated }: Pick<Found, 'incomplete' | 'truncated'>,
) {
  return async (source: string, sql: string, vars: Record<string, string>) => {
    const remaining = Math.min(5000, deadline - Date.now())
    if (remaining <= 0) {
      incomplete.push('trace-deadline')
      return
    }
    try {
      const r = await query(`${sql} LIMIT ${ROW_CAP + 1}`, vars, remaining)
      if (r.length > ROW_CAP) truncated.push(source)
      return r.slice(0, ROW_CAP)
    } catch {
      incomplete.push(`${source}:database-read-failed`)
    }
  }
}

const DISCOVERY_QUERIES: ReadonlyArray<{ source: Source; sql: string }> = [
  {
    source: 'turn_traces',
    sql: `SELECT trace_id, dispatch_id, request_id, user_id, session_key, runtime_container_id, model, created_at, first_visible_at, first_visible_kind, runtime_observed_at,
              runtime_source_commit, control_plane_commit
         FROM turn_traces WHERE trace_id = ANY(:'ids'::text[]) OR request_id = ANY(:'ids'::text[]) OR dispatch_id::text = ANY(:'ids'::text[]) ORDER BY created_at, trace_id`,
  },
  {
    source: 'turn_dispatches',
    sql: `SELECT trace_id, dispatch_id, user_id, session_id, billing_request_id, attempt_no, status, outcome, failure_code, model, agent_container_id, admitted_at, accepted_at, last_attempt_at, terminal_at
         FROM turn_dispatches WHERE trace_id = ANY(:'ids'::text[]) OR dispatch_id::text = ANY(:'ids'::text[]) OR billing_request_id = ANY(:'ids'::text[]) ORDER BY admitted_at, dispatch_id`,
  },
  {
    source: 'request_finalize_journal',
    sql: `SELECT request_id, dispatch_id, attempt_no, state, failure_code, error_msg IS NOT NULL AS has_error, created_at, updated_at
         FROM request_finalize_journal WHERE request_id = ANY(:'ids'::text[]) OR dispatch_id::text = ANY(:'ids'::text[]) ORDER BY created_at, request_id`,
  },
  {
    source: 'usage_records',
    sql: `SELECT id, request_id, dispatch_id, attempt_no, status, model, cost_credits, error_msg IS NOT NULL AS has_error, created_at
         FROM usage_records WHERE request_id = ANY(:'ids'::text[]) OR dispatch_id::text = ANY(:'ids'::text[]) ORDER BY created_at, request_id`,
  },
  {
    source: 'turn_upstream_performance',
    sql: `SELECT request_id, dispatch_id, model, ttft_ms, stream_ms, outcome, observed_at
         FROM turn_upstream_performance WHERE request_id = ANY(:'ids'::text[]) OR dispatch_id::text = ANY(:'ids'::text[]) ORDER BY observed_at, request_id`,
  },
  {
    source: 'turn_runtime_observations',
    sql: `SELECT event_id, trace_id, dispatch_id, session_key, duration_ms, tool_calls, observed_at
         FROM turn_runtime_observations WHERE trace_id = ANY(:'ids'::text[]) OR dispatch_id::text = ANY(:'ids'::text[]) ORDER BY observed_at, event_id`,
  },
]

/** Collect every id reachable from the input through traces and dispatches (bounded rounds, deduped + parallel per round). */
async function collect(
  seed: Iterable<string>,
  query: TraceQuery,
  deadline: number,
  queriedIds: Set<string>,
  queriedUsageIds: Set<string>,
): Promise<Found> {
  const ids = new Set(seed)
  let rows: Found['rows'] = {}
  const truncated: string[] = []
  const incomplete: string[] = []
  const read = boundedAsyncReader(query, deadline, { incomplete, truncated })

  // Every table can contribute ids (an upstream request id may appear only in the finalize journal
  // or upstream rows, and the egress log lines carry only that id), so all six are queried in
  // parallel per round for newly discovered ids only until the id set stops growing.
  for (let round = 0; round < 4; round++) {
    const deltaIds = [...ids].filter((id) => !queriedIds.has(id))
    if (deltaIds.length === 0) break
    const before = ids.size
    const vars = { ids: asArray(deltaIds) }
    for (const id of deltaIds) queriedIds.add(id)

    const results = await Promise.all(
      DISCOVERY_QUERIES.map(async ({ source, sql }) => ({
        source,
        result: await read(source, sql, vars),
      })),
    )
    const roundRows: Found['rows'] = {}
    for (const { source, result } of results) {
      if (result) roundRows[source] = result
    }
    rows = mergeRowsBySource(rows, roundRows)

    for (const id of idsFromRows(roundRows)) {
      if (!ID_RE.test(id) || ids.has(id)) continue
      if (ids.size >= ID_CAP) incomplete.push('id-cap')
      else ids.add(id)
    }
    if (ids.size === before) break
    if (round === 3) incomplete.push('database-closure-incomplete')
  }
  // The chain's billing end (pilot, plan §9.4): ledger rows written for these usage rows. Debits and
  // refunds both reference the usage row id; ledger ids never seed id discovery.
  const usageIds = [
    ...new Set(
      (rows.usage_records ?? [])
        .map((r) => r.id ?? '')
        .filter((id) => /^\d+$/.test(id) && !queriedUsageIds.has(id)),
    ),
  ]
  if (usageIds.length) {
    for (const id of usageIds) queriedUsageIds.add(id)
    const ledgerRows = await read(
      'credit_ledger',
      `SELECT id AS ledger_id, ref_id AS usage_id, reason, bucket, created_at
         FROM credit_ledger WHERE ref_type = 'usage_record' AND ref_id = ANY(:'uids'::text[]) ORDER BY created_at, id`,
      { uids: asArray(usageIds) },
    )
    if (ledgerRows) rows = mergeRowsBySource(rows, { credit_ledger: ledgerRows })
  }
  return {
    ids,
    rows,
    truncated: [...new Set(truncated)],
    incomplete: [...new Set(incomplete)],
  }
}

export type TraceQuery = (
  sql: string,
  vars: Record<string, string>,
  timeoutMs?: number,
) => Record<string, string>[] | Promise<Record<string, string>[]>

export interface TraceIo {
  query?: TraceQuery
  readLogs?: (
    ids: Set<string>,
    deadline: number,
    clientInput?: string,
    options?: LogReadOptions,
  ) => Promise<LogReadResult>
  timelineOnly?: boolean // --drill consumes no tape/job data
}

/**
 * Derive a conservative log-file pruning window from observed PG timestamps.
 * Returns undefined when PG yielded no timestamps (caller must fall back to full scan).
 */
export function derivePgTimeWindow(rows: Found['rows']): LogTimeWindow | undefined {
  let minMs = Number.POSITIVE_INFINITY
  let maxMs = Number.NEGATIVE_INFINITY
  for (const [source, list] of Object.entries(rows) as [Source, Record<string, string>[]][]) {
    if (!list?.length) continue
    for (const ev of eventsFromRows(source, list)) {
      const ms = Date.parse(ev.at)
      if (!Number.isFinite(ms)) continue
      if (ms < minMs) minMs = ms
      if (ms > maxMs) maxMs = ms
    }
  }
  if (!Number.isFinite(minMs) || !Number.isFinite(maxMs)) return undefined
  const from = new Date(minMs - LOG_WINDOW_PAD_BEFORE_MS).toISOString()
  const dispatches = rows.turn_dispatches ?? []
  const hasNonTerminalDispatch = dispatches.some((d) => !d.terminal_at)
  if (hasNonTerminalDispatch) {
    // Open upper bound for in-flight or non-terminal dispatches so recent/live logs are never pruned.
    return { from }
  }
  const padAfter = dispatches.length > 0 ? LOG_WINDOW_PAD_AFTER_MS : LOG_WINDOW_PAD_AFTER_NO_DISPATCH_MS
  return {
    from,
    to: new Date(maxMs + padAfter).toISOString(),
  }
}

function mergeFound(previous: Found, next: Found): Found {
  return {
    ids: new Set([...previous.ids, ...next.ids]),
    rows: mergeRowsBySource(previous.rows, next.rows),
    truncated: [...new Set([...previous.truncated, ...next.truncated])],
    incomplete: [...new Set([...previous.incomplete, ...next.incomplete])],
  }
}

function mergeLogs(previous: LogReadResult, next: LogReadResult): LogReadResult {
  // Keep the maximum observed multiplicity, without counting the same scan twice.
  const seen = new Map<string, number>()
  const events = [...previous.events]
  for (const event of previous.events) {
    const key = JSON.stringify(event)
    seen.set(key, (seen.get(key) ?? 0) + 1)
  }
  const incomingCounts = new Map<string, number>()
  for (const event of next.events) {
    const key = JSON.stringify(event)
    const count = (incomingCounts.get(key) ?? 0) + 1
    incomingCounts.set(key, count)
    if (count > (seen.get(key) ?? 0)) events.push(event)
  }
  const windows = new Map(
    previous.windows.map((window) => [`${window.source}:${window.file}`, window]),
  )
  for (const window of next.windows) {
    const key = `${window.source}:${window.file}`
    const old = windows.get(key)
    const bounds = [old?.first, old?.last, window.first, window.last]
      .filter((x): x is string => !!x)
      .sort()
    windows.set(key, {
      ...window,
      first: bounds[0] ?? null,
      last: bounds.at(-1) ?? null,
      complete: window.complete && (old?.complete ?? true),
      ...(old?.pruned === false ? { pruned: false } : {}),
    })
  }
  return {
    events,
    windows: [...windows.values()],
    truncated: previous.truncated || next.truncated,
    errors: [...new Set([...previous.errors, ...next.errors])],
  }
}

export async function trace(input: string, io: TraceIo = {}) {
  if (!ID_RE.test(input)) throw new Error(`not an id: ${JSON.stringify(input)}`)
  const t0 = Date.now()
  const deadline = t0 + TRACE_BUDGET_MS
  const queryAsync: TraceQuery = io.query ?? psqlAsync
  const querySync: typeof psql = io.query
    ? (sql, vars, timeoutMs) => io.query!(sql, vars, timeoutMs) as Record<string, string>[]
    : psql
  const readLogs =
    io.readLogs ??
    ((ids, until, clientInput, options) =>
      readLogEvents(ids, LOGS, until, LOG_LINE_CAP, clientInput, options))
  const queriedIds = new Set<string>()
  const queriedUsageIds = new Set<string>()
  let found = await collect([input], queryAsync, deadline, queriedIds, queriedUsageIds)
  let logs: LogReadResult = {
    events: [],
    truncated: false,
    errors: [],
    windows: [],
  }
  const incomplete = new Set(found.incomplete)
  const clientCandidates = new Set<string>()
  let clientInput = idsFromRows(found.rows).has(input) ? undefined : input
  let logScanWindow: LogTimeWindow | null = null
  let logScanMode: 'pg-window-pruned' | 'full-scan-no-pg-window' = 'full-scan-no-pg-window'
  for (let round = 0; round < DISCOVERY_ROUNDS; round++) {
    if (Date.now() >= deadline) {
      incomplete.add('trace-deadline')
      break
    }
    const pgTimeWindow = derivePgTimeWindow(found.rows)
    logScanWindow = pgTimeWindow ?? null
    logScanMode = pgTimeWindow ? 'pg-window-pruned' : 'full-scan-no-pg-window'
    const latest = await readLogs(
      found.ids,
      deadline,
      clientInput,
      pgTimeWindow ? { timeWindow: pgTimeWindow } : undefined,
    )
    const serverRootObserved = latest.events.some((event) =>
      Object.entries(event.ids).some(
        ([key, id]) => key !== 'clientTraceId' && key !== 'sessionKey' && id === input,
      ),
    )
    if (clientInput && serverRootObserved) {
      if (clientCandidates.size || latest.events.some((event) => event.ids.clientTraceId === input))
        incomplete.add('ambiguous-input-namespace')
      clientInput = undefined
    }
    latest.events = latest.events.filter((event) =>
      isRelatedLogEvent(event, found.ids, clientInput),
    )
    logs = mergeLogs(logs, latest)
    for (const error of logs.errors) incomplete.add(error)
    const extra = new Set(found.ids)
    for (const event of logs.events) {
      if (!isRelatedLogEvent(event, found.ids, clientInput)) continue
      if (clientInput && event.ids.clientTraceId === clientInput && event.ids.traceId)
        clientCandidates.add(event.ids.traceId)
      // Do not follow a canonical id back through a potentially reused client id or session key.
      for (const key of [
        'traceId',
        'dispatchId',
        'requestId',
        'parentTraceId',
        'turnRequestId',
        'billingRequestId',
        'dispatchTraceId',
      ]) {
        const id = event.ids[key]
        if (!id || !ID_RE.test(id) || extra.has(id)) continue
        if (extra.size >= ID_CAP) incomplete.add('id-cap')
        else extra.add(id)
      }
    }
    if (Date.now() >= deadline) {
      incomplete.add('trace-deadline')
      break
    }
    if (extra.size === found.ids.size) break
    if (round === DISCOVERY_ROUNDS - 1) {
      incomplete.add('log-closure-incomplete')
      break
    }
    const newIds = [...extra].filter((id) => !queriedIds.has(id))
    if (newIds.length > 0) {
      found = mergeFound(
        found,
        await collect(newIds, queryAsync, deadline, queriedIds, queriedUsageIds),
      )
    } else {
      found = { ...found, ids: extra }
    }
    for (const error of found.incomplete) incomplete.add(error)
  }
  if (clientCandidates.size > 1) incomplete.add('ambiguous-client-trace-id')
  // Leaf evidence only: never feed tape, recovery or job identities back into DB/log discovery.
  const dispatches = io.timelineOnly
    ? []
    : (found.rows.turn_dispatches ?? []).filter((d) => found.ids.has(d.dispatch_id!))
  const vars = { dispatch_ids: asArray(dispatches.map((d) => d.dispatch_id!)) }
  const read = boundedReader(querySync, deadline, found)
  const turnDiagnostics = diagnoseTurns(
    dispatches,
    found.rows.turn_traces ?? [],
    (source, sql) => read(source, sql, vars) ?? [],
  )
  for (const error of found.incomplete) incomplete.add(error)
  const dbEvents = (Object.entries(found.rows) as [Source, Record<string, string>[]][]).flatMap(
    ([source, rows]) => eventsFromRows(source, rows),
  )
  const all = collapseRuns([...dbEvents, ...logs.events])
  const events = all.slice(0, EVENT_CAP)
  const first = firstError(all)
  const firstUncodedError = timeline(all).find((e) => e.level === 'error' && !e.code)
  const start = events[0]?.at
  const truncated = [
    ...new Set([
      ...found.truncated,
      ...(logs.truncated ? ['logs'] : []),
      ...(all.length > EVENT_CAP ? ['timeline'] : []),
    ]),
  ]
  return {
    input,
    ids: [...found.ids],
    events,
    timingNote: turnDiagnostics.length
      ? TIMING_NOTE
      : `${TIMING_NOTE}; timing gap: no matched dispatch`,
    turnDiagnostics,
    firstError: first,
    firstUncodedError,
    clientCandidates: [...clientCandidates],
    pastRetention: start ? pastRetention(start, new Date()) : [],
    retentionNote: 'nominal policies are not proof of deletion; see observed log windows',
    journalRetention: JOURNAL_RETENTION_POLICY,
    logWindows: logs.windows,
    logScanWindow,
    logScanMode,
    incomplete: [...incomplete],
    truncated,
    containerLogs: `${CONTAINER_LOG_DIR} (tail 20000 lines / 8 MiB; pruned at 14 days or 1 GiB; removed before OCV5-568 left nothing)`,
    seconds: (Date.now() - t0) / 1000,
  }
}

function print(r: Awaited<ReturnType<typeof trace>>, verbose: boolean) {
  const out: string[] = []
  out.push(`oc-trace ${r.input}  ids: ${r.ids.join(' ')}`)
  if (!r.events.length)
    out.push('  no collected events (check the id, incomplete reads and observed evidence windows)')
  for (const e of r.events) {
    const t = e.timing
    const timing = t
      ? ` ${t.engine}/${t.stage} +${t.elapsedMs.toFixed(1)}ms attempt=${t.attemptNo}` +
        (t.engineAttempt ? ` engineAttempt=${t.engineAttempt} gen=${t.generation}` : '')
      : ''
    const ids = Object.entries(e.ids)
      .map(([k, v]) => `${k}=${v.slice(0, 12)}`)
      .join(' ')
    out.push(
      `  ${e.at}  ${e.source.padEnd(25)} ${e.event}${timing}${e.code ? `  [${e.code}]` : ''}${e.count ? `  ×${e.count} until ${e.until}` : ''}${e.level === 'error' ? '  ERROR' : ''}  ${ids}${verbose && e.message ? `  — ${e.message}` : ''}`,
    )
  }
  const f = r.firstError
  out.push(
    f
      ? `first collected error code/event: ${f.code ?? f.event} at ${f.source} (${f.at})`
      : 'first collected error: none found',
  )
  if (r.firstUncodedError && (!f || r.firstUncodedError.at < f.at))
    out.push(`earlier uncoded error: ${r.firstUncodedError.source} (${r.firstUncodedError.at})`)
  out.push(r.timingNote)
  for (const turn of r.turnDiagnostics) out.push(...formatTurn(turn))
  if (r.incomplete.length) out.push(`incomplete: ${r.incomplete.join(', ')}`)
  if (r.clientCandidates.length > 1)
    out.push(`ambiguous client id: ${r.clientCandidates.join(' ')}`)
  out.push(`journal GC (by updated_at, not turn age): ${JSON.stringify(r.journalRetention)}`)
  out.push(`observed log windows: ${JSON.stringify(r.logWindows)}`)
  out.push(
    r.logScanWindow
      ? `log scan mode: ${r.logScanMode} (${r.logScanWindow.from ?? '-'} .. ${r.logScanWindow.to ?? 'open'})`
      : `log scan mode: ${r.logScanMode} (no PG time window; fell back to full log scan)`,
  )
  if (r.pastRetention.length)
    out.push(`outside nominal retention (not proof of deletion): ${r.pastRetention.join(', ')}`)
  if (r.truncated.length)
    out.push(
      `truncated: ${r.truncated.join(', ')} (row cap ${ROW_CAP} / log lines ${LOG_LINE_CAP} / timeline ${EVENT_CAP})`,
    )
  out.push(`container logs: ${r.containerLogs}`)
  out.push(
    `nominal retention (days; conditional/durable = -): ${Object.entries(RETENTION_DAYS)
      .map(([s, d]) => `${s} ${d ?? '-'}`)
      .join(', ')}`,
  )
  out.push(`took ${r.seconds.toFixed(1)} s`)
  console.log(redactText(out.join('\n'), 1 << 20))
}

async function drill(n: number, json: boolean, model = '') {
  // --model narrows the drill to one chain (pilot, plan §9.4: one provider's turns)
  const rows = psql(
    `SELECT dispatch_id, failure_code FROM turn_dispatches WHERE terminal_at IS NOT NULL AND (outcome IN ('crashed', 'executed_error', 'not_accepted') OR (failure_code IS NOT NULL AND failure_code <> 'USER_CANCELLED'))
        AND (:'model' = '' OR model = :'model')
      ORDER BY terminal_at DESC LIMIT :n`,
    { n: String(n), model },
  )
  const results = []
  for (const r of rows) {
    const t = await trace(r.dispatch_id!, { timelineOnly: true })
    results.push({
      dispatchId: r.dispatch_id,
      failureCode: r.failure_code,
      firstError: t.firstError
        ? `${t.firstError.code ?? t.firstError.event} @ ${t.firstError.source}`
        : null,
      events: t.events.length,
      logEvents: t.events.filter((e) => e.source.endsWith('-log')).length,
      seconds: Number(t.seconds.toFixed(1)),
      incomplete: t.incomplete,
      truncated: t.truncated,
      hasCode: !!t.firstError?.code,
    })
  }
  if (json) console.log(redactText(JSON.stringify(results, null, 1), 1 << 22))
  else
    for (const x of results)
      console.log(
        redactText(
          `${x.dispatchId}  ${String(x.failureCode).padEnd(28)} first=${x.firstError ?? '-'}  events=${x.events} logs=${x.logEvents}  ${x.seconds}s`,
        ),
      )
  const within = results.filter(
    (x) => x.hasCode && x.seconds <= 60 && !x.incomplete.length && !x.truncated.length,
  ).length
  console.log(
    `drill: ${within}/${results.length} with a first error within 60 s; ${results.filter((x) => x.logEvents === 0).length} with no host-log evidence`,
  )
}

async function main() {
  const argv = process.argv.slice(2)
  const json = argv.includes('--json')
  const di = argv.indexOf('--drill')
  const mi = argv.indexOf('--model')
  const model = mi >= 0 ? (argv[mi + 1] ?? '') : ''
  if (model && !/^[0-9A-Za-z._-]{1,64}$/.test(model)) {
    console.error(`not a model id: ${JSON.stringify(model)}`)
    process.exit(2)
  }
  if (di >= 0)
    return drill(Math.min(100, Math.max(1, Number(argv[di + 1] ?? 20) || 20)), json, model)
  const id = argv.find((a) => !a.startsWith('--'))
  if (!id) {
    console.error(
      'usage: oc-trace.ts <traceId|dispatchId|requestId> [--verbose] [--json] | --drill N [--model ID]',
    )
    process.exit(2)
  }
  const r = await trace(id)
  if (json) console.log(redactText(JSON.stringify(r, null, 1), 1 << 22))
  else print(r, argv.includes('--verbose'))
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => {
    console.error(`[oc-trace] ${(e as Error).message}`)
    process.exit(2)
  })
}
