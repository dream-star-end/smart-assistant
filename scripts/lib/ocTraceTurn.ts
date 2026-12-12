import { toIso } from './ocTraceLib.ts'

type Row = Record<string, string>
export const TIMING_NOTE =
  'admitted → container accepted → first visible server event (including thinking/tools, not browser first token)'

const revision = (value?: string) => (value && /^[a-f0-9]{7,40}$/.test(value) ? value : null)

function timing(d: Row, traces: Row[]) {
  // A retry can have another trace; never substitute a trace/session match for the dispatch.
  let first: Row | undefined
  let firstVisibleAt: string | undefined
  for (const t of traces) {
    if (t.dispatch_id !== d.dispatch_id || !t.first_visible_at) continue
    if (t.user_id && d.user_id && t.user_id !== d.user_id) continue
    const at = toIso(t.first_visible_at)
    if (!first || (at && (!firstVisibleAt || at < firstVisibleAt))) {
      first = t
      firstVisibleAt = at
    }
  }
  const gaps: string[] = []
  const times = {
    admitted_at: toIso(d.admitted_at),
    accepted_at: toIso(d.accepted_at),
    first_visible_at: firstVisibleAt,
  }
  for (const [key, at] of Object.entries(times)) {
    const raw = key === 'first_visible_at' ? first?.first_visible_at : d[key]
    if (!at) gaps.push(`${raw ? 'invalid' : 'missing'}:${key}`)
  }
  function elapsed(from: keyof typeof times, to: keyof typeof times) {
    const start = times[from]
    const end = times[to]
    if (!start || !end) return null
    const ms = Date.parse(end) - Date.parse(start)
    if (ms >= 0) return ms
    gaps.push(`out-of-order:${to}<${from}`)
    return null
  }
  return {
    admittedAt: times.admitted_at ?? null,
    acceptedAt: times.accepted_at ?? null,
    firstVisibleAt: firstVisibleAt ?? null,
    firstVisibleKind: first?.first_visible_kind || null,
    firstVisibleTraceId: first?.trace_id || null,
    runtimeCommit: revision(first?.runtime_source_commit),
    controlPlaneCommit: revision(first?.control_plane_commit),
    admittedToAcceptedMs: elapsed('admitted_at', 'accepted_at'),
    acceptedToFirstVisibleMs: elapsed('accepted_at', 'first_visible_at'),
    admittedToFirstVisibleMs: elapsed('admitted_at', 'first_visible_at'),
    gaps,
  }
}

// Tape header times are epoch milliseconds, unlike the job and dispatch timestamptz columns.
function tapeTime(raw?: string) {
  if (!raw || !/^\d+$/.test(raw)) return null
  const d = new Date(Number(raw))
  return Number.isNaN(d.getTime()) ? null : d.toISOString()
}

const jobState = (j: Row) => ({
  status: j.status,
  attempt: j.attempt ? Number(j.attempt) : null,
  updatedAt: toIso(j.updated_at) ?? null,
})

function tapeState(tapeId: string, h: Row | undefined, mat: Row | undefined, settlements: Row[]) {
  const head = h
    ? {
        status: h.status,
        attemptNo: h.attempt_no ? Number(h.attempt_no) : null,
        turnKey: h.turn_key,
        continuationOfTurnKey: /^[a-f0-9]{64}$/.test(h.continuation_of_turn_key ?? '')
          ? h.continuation_of_turn_key
          : null,
        visibleAt: tapeTime(h.visible_at),
        finalizedAt: tapeTime(h.finalized_at),
        materializationStatus: h.materialization_status,
        settlementVerifiedAt: toIso(h.settlement_verified_at) ?? null,
      }
    : null
  const anomalies: string[] = []
  if (head?.materializationStatus === 'failed' || mat?.status === 'failed')
    anomalies.push('materialization_failed')
  if (
    head &&
    mat?.status === 'failed' &&
    (head.materializationStatus !== 'failed' || head.finalizedAt)
  )
    anomalies.push('materialization_failed_head_mismatch')
  for (const status of ['held', 'failed'])
    if (settlements.some((j) => j.status === status)) anomalies.push(`settlement_${status}`)
  // A crashed/interrupted tape can be fully finalized. Missing (cut off/unreadable) is unknown.
  if (head && (head.materializationStatus !== 'complete' || !head.finalizedAt)) {
    if (mat?.status === 'complete') anomalies.push('materialization_complete_head_incomplete')
    if (settlements.some((j) => j.status === 'complete'))
      anomalies.push('settlement_complete_head_incomplete')
  }
  return {
    tapeId,
    head,
    materializationJob: mat ? jobState(mat) : null,
    settlementJobs: settlements.map((j) => ({ kind: j.kind, ...jobState(j) })),
    anomalies,
  }
}

// The dispatch PK fences each lookup to one owner/session. No search by tape_id alone,
// client id, parent key or recovery root, and no fan-out between different kinds of jobs.
const TAPE_SCOPE = `JOIN turn_dispatches d ON d.dispatch_id = j.dispatch_id
    AND d.session_id = j.session_id AND j.user_id = 'c:' || d.user_id::text
  WHERE j.dispatch_id = ANY(:'dispatch_ids'::uuid[])`

export function diagnoseTurns(
  dispatches: Row[],
  traces: Row[],
  read: (source: string, sql: string) => Row[],
) {
  if (!dispatches.length) return []
  // Read jobs before headers so concurrent finalization cannot pair a new completion with an old head.
  const materializations = read(
    'turn_tape_materialization_jobs',
    `SELECT j.dispatch_id, j.tape_id, j.status, j.attempt, j.updated_at
       FROM turn_tape_materialization_jobs j ${TAPE_SCOPE} ORDER BY j.updated_at, j.job_id`,
  )
  const settlements = read(
    'turn_tape_settlement_jobs',
    `SELECT j.dispatch_id, j.tape_id, j.kind, j.status, j.attempt, j.updated_at
       FROM turn_tape_settlement_jobs j ${TAPE_SCOPE} ORDER BY j.updated_at, j.job_id`,
  )
  const headers = read(
    'client_session_turn_tapes',
    `SELECT j.dispatch_id, j.tape_id, j.attempt_no, j.status, j.turn_key, j.continuation_of_turn_key,
            j.visible_at, j.finalized_at, j.materialization_status, j.settlement_verified_at
       FROM client_session_turn_tapes j ${TAPE_SCOPE} ORDER BY j.created_at, j.dispatch_id, j.tape_id`,
  )
  const recoveries = read(
    'turn_recovery_jobs',
    `SELECT j.dispatch_id, j.source_turn_key, j.recovery_mode,
            j.semantic_recovery_attempt, j.status, j.error_code, j.terminal_outcome
       FROM turn_recovery_jobs j JOIN turn_dispatches d ON d.dispatch_id = j.dispatch_id
        AND d.session_id = j.session_id AND d.user_id = j.user_id AND d.attempt_no = j.dispatch_attempt_no
      WHERE j.dispatch_id = ANY(:'dispatch_ids'::uuid[]) ORDER BY j.created_at, j.job_id`,
  )
  return dispatches.map((d) => {
    const matched = (row: Row) => row.dispatch_id === d.dispatch_id
    const heads = headers.filter(matched)
    const mats = materializations.filter(matched)
    const bills = settlements.filter(matched)
    const ids = new Set([...heads, ...mats, ...bills].map((row) => row.tape_id!))
    return {
      dispatchId: d.dispatch_id!,
      attemptNo: d.attempt_no ? Number(d.attempt_no) : null,
      timing: timing(d, traces),
      tapes: [...ids].map((id) =>
        tapeState(
          id,
          heads.find((h) => h.tape_id === id),
          mats.find((j) => j.tape_id === id),
          bills.filter((j) => j.tape_id === id),
        ),
      ),
      recoveryJobs: recoveries.filter(matched).map((j) => ({
        status: j.status,
        mode: j.recovery_mode,
        semanticRecoveryAttempt: Number(j.semantic_recovery_attempt),
        // These two columns are free-form TEXT in 0202. Only expose known identity/code shapes.
        sourceTurnKey: /^(?:[a-f0-9]{64}|dispatch:[a-f0-9-]{36}:\d+)$/.test(j.source_turn_key ?? '')
          ? j.source_turn_key
          : null,
        errorCode: /^[A-Za-z][A-Za-z0-9_.:-]{0,95}$/.test(j.error_code ?? '') ? j.error_code : null,
        terminalOutcome: j.terminal_outcome || null,
      })),
    }
  })
}

export function formatTurn(turn: ReturnType<typeof diagnoseTurns>[number]) {
  const ms = (n: number | null) => (n === null ? '?' : `${n}ms`)
  const t = turn.timing
  const lines = [
    `  dispatch=${turn.dispatchId} admitted→accepted=${ms(t.admittedToAcceptedMs)} accepted→first_visible=${ms(t.acceptedToFirstVisibleMs)} total=${ms(t.admittedToFirstVisibleMs)} kind=${t.firstVisibleKind ?? '-'}${t.gaps.length ? ` gaps=${t.gaps.join(',')}` : ''}`,
    `    runtime=${t.runtimeCommit ?? '?'} controlPlane=${t.controlPlaneCommit ?? '?'}`,
  ]
  for (const { tapeId, head, materializationJob, settlementJobs, anomalies } of turn.tapes) {
    const jobs = settlementJobs.map((j) => `${j.kind}:${j.status}`).join(',')
    lines.push(
      `    tape=${tapeId} status=${head?.status ?? '?'} visible=${head?.visibleAt ?? '-'} finalized=${head?.finalizedAt ?? '-'} materialization=${head?.materializationStatus ?? '?'} job=${materializationJob?.status ?? '-'} settlement=${jobs || '-'}${anomalies.length ? ` anomalies=${anomalies.join(',')}` : ''}`,
    )
    if (head?.continuationOfTurnKey)
      lines.push(`      continuationOf=${head.continuationOfTurnKey}`)
  }
  for (const j of turn.recoveryJobs)
    lines.push(
      `    recovery#${j.semanticRecoveryAttempt} ${j.mode} ${j.status} ${j.errorCode ?? '-'} outcome=${j.terminalOutcome ?? '-'} source=${j.sourceTurnKey ?? '-'}`,
    )
  return lines
}
