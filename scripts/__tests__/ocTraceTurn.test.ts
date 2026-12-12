import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { type TraceIo, trace } from '../oc-trace.ts'

const T = '12120000000000000000000000000001'
const D = '12120000-0000-4000-8000-000000000001'
const D2 = '12120000-0000-4000-8000-000000000002'
const at = '2026-12-01T00:00:00.000Z'
const accepted = '2026-12-01T00:00:00.250Z'
const visible = '2026-12-01T00:00:01.000Z'
const readLogs = async () => ({ events: [], truncated: false, errors: [], windows: [] })
const dispatch = { dispatch_id: D, trace_id: T, admitted_at: at, accepted_at: accepted }

test('1212: same trace, distinct dispatches; earliest exact server event wins, never a session fallback', async () => {
  const r = await trace(T, {
    readLogs,
    query: (sql): Record<string, string>[] => {
      if (sql.includes('FROM turn_dispatches'))
        return [dispatch, { ...dispatch, dispatch_id: D2, accepted_at: visible }]
      if (sql.includes('FROM turn_traces'))
        return [
          { trace_id: T, dispatch_id: '', first_visible_at: at, first_visible_kind: 'text' },
          {
            trace_id: 'late-trace',
            dispatch_id: D,
            first_visible_at: visible,
            first_visible_kind: 'agent',
          },
          {
            trace_id: 'early-trace',
            dispatch_id: D,
            first_visible_at: accepted,
            first_visible_kind: 'tool',
            runtime_source_commit: 'abcdef123',
            control_plane_commit: 'PRIVATE_VERSION',
          },
        ]
      if (sql.includes('FROM client_session_turn_tapes'))
        return [
          {
            dispatch_id: D,
            tape_id: 'shared',
            materialization_status: 'complete',
            finalized_at: '1796083202000',
          },
          {
            dispatch_id: D2,
            tape_id: 'shared',
            materialization_status: 'pending',
            finalized_at: '',
          },
        ]
      if (sql.includes('FROM turn_tape_materialization_jobs'))
        return [{ dispatch_id: D, tape_id: 'shared', status: 'complete' }]
      return []
    },
  })
  const [a, b] = r.turnDiagnostics
  assert.equal(a!.dispatchId, D)
  assert.equal(a!.timing.firstVisibleKind, 'tool')
  assert.equal(a!.timing.runtimeCommit, 'abcdef123')
  assert.equal(a!.timing.controlPlaneCommit, null)
  assert.equal(b!.timing.runtimeCommit, null)
  assert.equal(a!.timing.acceptedToFirstVisibleMs, 0)
  assert.equal(a!.tapes[0]!.materializationJob?.status, 'complete')
  assert.deepEqual(a!.timing.gaps, [])
  assert.equal(b!.dispatchId, D2)
  assert.equal(b!.timing.admittedToAcceptedMs, 1000)
  assert.equal(b!.timing.acceptedToFirstVisibleMs, null)
  assert.equal(b!.timing.admittedToFirstVisibleMs, null)
  assert.deepEqual(b!.timing.gaps, ['missing:first_visible_at'])
  assert.equal(b!.tapes[0]!.materializationJob, null)
  assert.deepEqual(b!.tapes[0]!.anomalies, [])
})

test('1212: missing, invalid and backwards timestamps do not turn into zero/negative latency', async () => {
  for (const [start, receipt, first, gap, toReceipt, toFirst, total] of [
    [accepted, at, visible, 'out-of-order:accepted_at<admitted_at', null, 1000, 750],
    [at, visible, accepted, 'out-of-order:first_visible_at<accepted_at', 1000, null, 250],
    [accepted, visible, at, 'out-of-order:first_visible_at<admitted_at', 750, null, null],
    [at, '', visible, 'missing:accepted_at', null, null, 1000],
    [at, 'broken', visible, 'invalid:accepted_at', null, null, 1000],
    ['', accepted, visible, 'missing:admitted_at', null, 750, null],
  ] as const) {
    const r = await trace(T, {
      readLogs,
      query: (sql) => {
        if (sql.includes('FROM turn_dispatches'))
          return [{ ...dispatch, admitted_at: start, accepted_at: receipt }]
        if (sql.includes('FROM turn_traces'))
          return [{ trace_id: T, dispatch_id: D, first_visible_at: first }]
        return []
      },
    })
    const timing = r.turnDiagnostics[0]!.timing
    assert.ok(timing.gaps.includes(gap))
    assert.equal(timing.admittedToAcceptedMs, toReceipt)
    assert.equal(timing.acceptedToFirstVisibleMs, toFirst)
    assert.equal(timing.admittedToFirstVisibleMs, total)
  }
})

test('1212: read leaf tables once by matched dispatch only, preserve partial evidence and caps', async () => {
  const reads: Array<[string, Record<string, string>, number | undefined]> = []
  const query: NonNullable<TraceIo['query']> = (sql, vars, timeout) => {
    if (sql.includes('FROM turn_dispatches')) return [dispatch]
    if (!/FROM (client_session_turn_tapes|turn_tape_\w+_jobs|turn_recovery_jobs)\b/.test(sql))
      return []
    reads.push([sql, vars, timeout])
    if (sql.includes('FROM client_session_turn_tapes')) throw new Error('PRIVATE_DB_ERROR')
    if (sql.includes('FROM turn_tape_materialization_jobs'))
      return [{ dispatch_id: D, tape_id: 'only-job', status: 'complete' }]
    if (sql.includes('FROM turn_tape_settlement_jobs'))
      return Array.from({ length: 201 }, (_, i) => ({
        dispatch_id: D,
        tape_id: `bill-${i}`,
        status: 'failed',
        kind: 'billing',
      }))
    return []
  }
  const r = await trace(T, { query, readLogs })
  assert.equal(reads.length, 4)
  for (const [sql, vars, timeout] of reads) {
    assert.deepEqual(vars, { dispatch_ids: `{"${D}"}` })
    assert.match(sql, /dispatch_id = ANY\(:'dispatch_ids'::uuid\[\]\)/)
    assert.match(sql, /d.session_id = j.session_id/)
    assert.match(sql, /d.user_id = j.user_id|j.user_id = 'c:' \|\| d.user_id::text/)
    assert.match(sql, /ORDER BY .* LIMIT 201$/)
    assert.doesNotMatch(
      sql,
      /\*|payload|visible_head|last_error|materialization_error|request_json|pause_reason|\bOR\b/i,
    )
    assert.ok(timeout && timeout > 0 && timeout <= 5000)
  }
  assert.ok(r.incomplete.includes('client_session_turn_tapes:database-read-failed'))
  assert.ok(r.truncated.includes('turn_tape_settlement_jobs'))
  assert.doesNotMatch(JSON.stringify(r), /PRIVATE_DB_ERROR|bill-200|complete_head_incomplete/)
  const tapes = r.turnDiagnostics[0]!.tapes
  assert.equal(tapes.find((t) => t.tapeId === 'only-job')!.head, null)
  assert.equal(tapes.filter((t) => t.anomalies.includes('settlement_failed')).length, 200)
  reads.length = 0
  await trace(T, {
    query: (sql, ...rest) => (sql.includes('FROM turn_dispatches') ? [] : query(sql, ...rest)),
    readLogs,
  })
  assert.equal(reads.length, 0)
  await trace(T, { query, readLogs, timelineOnly: true })
  assert.equal(reads.length, 0)
})

// Real CLI (argv → sudo/psql CSV → log scan → redacted text/JSON). PATH has only this
// fixture, both log roots are isolated and no real database can be opened.
test('1212: CLI keeps the old timeline and reports per-tape anomalies and recovery without content', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'oc-trace-1212-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const csv = {
    turn_dispatches: `trace_id,dispatch_id,attempt_no,admitted_at,accepted_at
${T},${D},1,2026-12-01 08:00:00+08,${accepted}`,
    turn_traces: `trace_id,dispatch_id,first_visible_at,first_visible_kind
${T},${D},${visible},thinking`,
    client_session_turn_tapes: `dispatch_id,tape_id,status,materialization_status,visible_at,finalized_at,visible_head
${D},bad,completed,pending,1796083201000,,PRIVATE_CONTENT
${D},contradictory,completed,complete,1796083201000,1796083202000,PRIVATE_CONTENT
${D},done,interrupted,complete,1796083201000,1796083202000,PRIVATE_CONTENT
${D},stuck,completed,failed,1796083201000,,PRIVATE_CONTENT`,
    turn_tape_materialization_jobs: `dispatch_id,tape_id,status,attempt,last_error
${D},done,complete,1,
${D},contradictory,failed,1,PRIVATE_ERROR
${D},bad,complete,2,
${D},stuck,failed,3,PRIVATE_ERROR`,
    turn_tape_settlement_jobs: `dispatch_id,tape_id,status,kind,attempt,payload
${D},stuck,held,billing,2,PRIVATE_BILL
${D},stuck,queued,waiver,1,PRIVATE_BILL`,
    turn_recovery_jobs: `dispatch_id,source_turn_key,status,recovery_mode,semantic_recovery_attempt,error_code,request_json
${D},dispatch:${D2}:1,forwarded,checkpoint,2,SERVICE_RESTART,PRIVATE_REQUEST`,
  }
  const cases = Object.entries(csv)
    .map(
      ([table, rows]) => `*"FROM ${table} "*) /bin/cat <<'CSV'
${rows}
CSV
;;`,
    )
    .join('\n')
  await writeFile(
    join(dir, 'sudo'),
    `#!/bin/sh
case "$PGOPTIONS" in *default_transaction_read_only=on*statement_timeout=*) ;; *) exit 1 ;; esac
case "$(/bin/cat)" in
${cases}
esac
`,
    { mode: 0o700 },
  )
  const run = (...args: string[]) => {
    const p = spawnSync(process.execPath, ['--import', 'tsx', 'scripts/oc-trace.ts', T, ...args], {
      cwd: join(import.meta.dirname, '../..'),
      env: {
        PATH: dir,
        OC_TRACE_LOG_DIR: dir,
        OC_TRACE_CONTAINER_LOG_DIR: dir,
        OC_TRACE_DB: 'fixture',
      },
      encoding: 'utf8',
      timeout: 20000,
    })
    assert.equal(p.status, 0, p.stderr)
    assert.doesNotMatch(p.stdout + p.stderr, /PRIVATE_/)
    return p.stdout
  }
  const json = JSON.parse(run('--json'))
  assert.deepEqual(json.ids, [T, D])
  assert.deepEqual(json.incomplete, [])
  assert.equal(json.events.at(-1).event, 'trace.first_visible:thinking')
  assert.equal(json.firstError, undefined)
  assert.match(json.timingNote, /server.*not browser/i)
  const [turn] = json.turnDiagnostics
  assert.equal(turn.timing.admittedToAcceptedMs, 250)
  assert.equal(turn.timing.acceptedToFirstVisibleMs, 750)
  assert.equal(turn.timing.admittedToFirstVisibleMs, 1000)
  const tapes = Object.fromEntries(turn.tapes.map((x: { tapeId: string }) => [x.tapeId, x]))
  assert.deepEqual(tapes.done.anomalies, [])
  assert.equal(tapes.done.head.finalizedAt, '2026-12-01T00:00:02.000Z')
  assert.deepEqual(tapes.bad.anomalies, ['materialization_complete_head_incomplete'])
  assert.deepEqual(tapes.contradictory.anomalies, [
    'materialization_failed',
    'materialization_failed_head_mismatch',
  ])
  assert.deepEqual(tapes.stuck.anomalies, ['materialization_failed', 'settlement_held'])
  assert.equal(tapes.stuck.settlementJobs.length, 2)
  assert.equal(turn.recoveryJobs[0].semanticRecoveryAttempt, 2)
  assert.equal(turn.recoveryJobs[0].mode, 'checkpoint')
  assert.equal(turn.recoveryJobs[0].sourceTurnKey, `dispatch:${D2}:1`)
  const text = run('--verbose')
  assert.match(text, /server.*not browser/i)
  assert.match(text, /250ms.*750ms.*1000ms/)
  assert.match(text, /materialization_complete_head_incomplete/)
  assert.match(text, /materialization_failed.*settlement_held/)
  assert.match(text, /checkpoint/)
})
