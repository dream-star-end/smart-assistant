import assert from 'node:assert/strict'
import { beforeEach, describe, test } from 'node:test'

import { createLogger } from '../../logging/logger.js'
import { syncHeadlessOcpAcceptedInTx } from '../../billing/remoteDriverTurnBilling.js'
import { createTypedEventBus, routeActionEvent } from '../../observability/typedEventBus.js'
import {
  type OcpProcessTransitionEvent,
  _resetOcpProcessHooksForTest,
  flushOcpProcessHooksForTest,
  getOcpProcessHookStats,
  mapDispatchOutcomeToProcessState,
  reconcileStaleOcpProcesses,
  recordOcpDispatchAccepted,
  recordOcpDispatchAdmitted,
  recordOcpDispatchManualReconcile,
  recordOcpDispatchTerminal,
  registerOcpProcessTransitionListener,
} from '../ocpProcessLifecycleHook.js'
import { admitDurableControl } from '../turnControlStore.js'
import {
  markRecoveryContainerReceipt,
  pauseRecoveryPreReceipt,
} from '../turnRecoveryStore.js'
import {
  type Queryable,
  type TransactionalPoolLike,
  admitDispatch,
  admitDispatchTx,
  casAdmittedToAccepted,
  casRejectingToAccepted,
  casToManualReconcile,
  casToTerminal,
} from '../turnDispatchStore.js'

interface ProcessRecord {
  process_id: string
  root_task_id: string
  parent_process_id: string | null
  deadline_at: Date | null
  state: string
  lease_epoch: string
  step_seq: string
  event_seq: string
}

interface JournalRecord {
  process_id: string
  root_task_id: string
  lease_epoch: string
  state: string
  step_seq: string
  event_seq: string
}

class InMemoryOcpDb {
  readonly processes = new Map<string, ProcessRecord>()
  readonly journal: JournalRecord[] = []
  readonly dispatches = new Map<string, Record<string, unknown>>()
  readonly sqlLog: string[] = []
  failOcpWith: (Error & { code?: string }) | null = null
  failSavepointWith: (Error & { code?: string }) | null = null
  failNextAdvanceCas = false
  onNextAdvanceCasMiss: (() => void) | null = null
  recoveryJobs: Array<{ status: string; dispatch_id: string | null; dispatch_attempt_no: number | null }> = []
  inTx = false
  txAborted = false
  savepoints = new Map<string, { processes: Map<string, ProcessRecord>; journalLen: number }>()

  private makeDispatchRaw(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      trace_id: 'a'.repeat(32),
      dispatch_id: '11111111-1111-4111-8111-111111111111',
      user_id: '3',
      session_id: 'sess-ocp-1',
      client_message_id: 'cm-ocp-1',
      agent_id: 'main',
      model: 'gpt-6.3',
      request_hash: 'hash-ocp-1',
      billing_request_id: 'br-ocp-1',
      attempt_no: 1,
      status: 'admitted',
      outcome: null,
      failure_code: null,
      conflict_reason: null,
      resolution: null,
      resolved_at: null,
      client_notified: false,
      owner_id: 'owner-1',
      lease_epoch: '1',
      lease_until: new Date(Date.now() + 90_000),
      anchor_seq: '1',
      admitted_at: new Date(),
      accepted_at: null,
      terminal_at: null,
      last_attempt_at: new Date(),
      visible_head: null,
      visible_at: null,
      producer_fenced_at: null,
      shutdown_ctx: null,
      agent_container_id: 7001,
      runtime_kind: 'docker',
      ...overrides,
    }
  }

  async query(rawSql: string, params: unknown[] = []) {
    const sql = rawSql.replace(/\s+/g, ' ').trim()
    this.sqlLog.push(sql)

    if (sql === 'BEGIN') {
      this.inTx = true
      this.txAborted = false
      return { rows: [], rowCount: 0 }
    }
    if (sql === 'COMMIT') {
      if (this.txAborted) {
        const e = new Error('current transaction is aborted') as Error & { code?: string }
        e.code = '25P02'
        throw e
      }
      this.inTx = false
      this.savepoints.clear()
      return { rows: [], rowCount: 0 }
    }
    if (sql === 'ROLLBACK') {
      this.inTx = false
      this.txAborted = false
      this.savepoints.clear()
      return { rows: [], rowCount: 0 }
    }
    if (sql.startsWith('SAVEPOINT ')) {
      if (this.failSavepointWith) throw this.failSavepointWith
      const name = sql.slice('SAVEPOINT '.length)
      this.savepoints.set(name, {
        processes: new Map([...this.processes.entries()].map(([k, v]) => [k, { ...v }])),
        journalLen: this.journal.length,
      })
      return { rows: [], rowCount: 0 }
    }
    if (sql.startsWith('ROLLBACK TO SAVEPOINT ')) {
      const name = sql.slice('ROLLBACK TO SAVEPOINT '.length)
      const snap = this.savepoints.get(name)
      if (snap) {
        this.processes.clear()
        for (const [k, v] of snap.processes) this.processes.set(k, v)
        this.journal.length = snap.journalLen
      }
      this.txAborted = false
      return { rows: [], rowCount: 0 }
    }
    if (sql.startsWith('RELEASE SAVEPOINT ')) {
      this.savepoints.delete(sql.slice('RELEASE SAVEPOINT '.length))
      return { rows: [], rowCount: 0 }
    }

    if (this.txAborted) {
      const e = new Error('current transaction is aborted') as Error & { code?: string }
      e.code = '25P02'
      throw e
    }

    if (sql.includes('ocp_agent_processes') || sql.includes('ocp_step_journal')) {
      if (this.failOcpWith) {
        if (this.inTx) this.txAborted = true
        throw this.failOcpWith
      }
      return this.handleOcpSql(sql, params)
    }

    return this.handleDispatchSql(sql, params)
  }

  private handleOcpSql(sql: string, params: unknown[]) {
    if (sql.includes('ocp02:reconcile-stale-processes')) {
      const limit = Number(params[0] ?? 100)
      const matched: Array<Record<string, unknown>> = []
      for (const [id, p] of this.processes.entries()) {
        if (p.state === 'COMPLETED' || p.state === 'FAILED' || p.state === 'CANCELLED') continue
        const d = this.dispatches.get(id)
        if (!d) continue
        const st = String(d.status)
        const drift =
          (p.state === 'CREATED' && (st === 'accepted' || st === 'terminal' || st === 'manual_reconcile')) ||
          ((p.state === 'RUNNING' || p.state === 'SUSPENDED' || p.state === 'WAITING_HUMAN') && st === 'terminal') ||
          ((p.state === 'RUNNING' || p.state === 'SUSPENDED') && st === 'manual_reconcile')
        if (!drift) continue
        matched.push({
          dispatch_id: String(d.dispatch_id),
          status: st,
          outcome: d.outcome ?? null,
          failure_code: d.failure_code ?? null,
          conflict_reason: d.conflict_reason ?? null,
          resolution: d.resolution ?? null,
          lease_epoch: String(d.lease_epoch ?? '1'),
          accepted_at: d.accepted_at ?? null,
          agent_container_id: d.agent_container_id == null ? null : String(d.agent_container_id),
          ocp_state: p.state,
        })
      }
      return { rows: matched.slice(0, limit), rowCount: Math.min(matched.length, limit) }
    }
    if (sql.includes('ocp02:headless-accepted-lock')) {
      const rec = this.processes.get(String(params[0]))
      return { rows: rec ? [{ ...rec }] : [], rowCount: rec ? 1 : 0 }
    }
    if (sql.includes('ocp02:headless-accepted-takeover')) {
      const [id, oldEpoch, newEpoch, stepSeq, eventSeq] = params.map(String)
      const rec = this.processes.get(id!)
      if (!rec || rec.lease_epoch !== oldEpoch || rec.step_seq !== stepSeq || rec.event_seq !== eventSeq) {
        return { rows: [], rowCount: 0 }
      }
      rec.lease_epoch = newEpoch!
      rec.step_seq = String(Number(rec.step_seq) + 1)
      rec.event_seq = String(Number(rec.event_seq) + 1)
      this.journal.push({ ...rec })
      return { rows: [{ process_id: rec.process_id }], rowCount: 1 }
    }
    if (sql.includes('ocp02:headless-accepted-transition')) {
      const [id, epoch, stepSeq, eventSeq] = params.map(String)
      const rec = this.processes.get(id!)
      if (!rec || rec.lease_epoch !== epoch || rec.step_seq !== stepSeq || rec.event_seq !== eventSeq) {
        return { rows: [], rowCount: 0 }
      }
      rec.state = 'RUNNING'
      rec.step_seq = String(Number(rec.step_seq) + 1)
      rec.event_seq = String(Number(rec.event_seq) + 1)
      this.journal.push({ ...rec })
      return { rows: [{ process_id: rec.process_id }], rowCount: 1 }
    }
    if (sql.includes('pg_advisory_xact_lock')) return { rows: [], rowCount: 0 }
    if (sql.includes('WITH RECURSIVE tree')) return { rows: [], rowCount: 0 }
    if (sql.startsWith('SELECT * FROM ocp_agent_processes WHERE process_id = $1')) {
      const rec = this.processes.get(String(params[0]))
      return { rows: rec ? [{ ...rec }] : [], rowCount: rec ? 1 : 0 }
    }
    if (sql.startsWith('WITH created AS ( INSERT INTO ocp_agent_processes')) {
      const rec: ProcessRecord = {
        process_id: String(params[0]),
        root_task_id: String(params[1]),
        lease_epoch: String(params[2]),
        parent_process_id: params[3] ? String(params[3]) : null,
        deadline_at: (params[4] as Date | null) ?? null,
        state: String(params[5]),
        step_seq: String(params[6]),
        event_seq: String(params[7]),
      }
      if (this.processes.has(rec.process_id)) {
        if (this.inTx) this.txAborted = true
        const err = new Error('duplicate key') as Error & { code?: string }
        err.code = '23505'
        throw err
      }
      this.processes.set(rec.process_id, rec)
      this.journal.push({
        process_id: rec.process_id,
        root_task_id: rec.root_task_id,
        lease_epoch: rec.lease_epoch,
        state: rec.state,
        step_seq: rec.step_seq,
        event_seq: rec.event_seq,
      })
      return { rows: [], rowCount: 1 }
    }
    if (sql.startsWith('WITH expected AS (')) {
      if (this.failNextAdvanceCas) {
        this.failNextAdvanceCas = false
        this.onNextAdvanceCasMiss?.()
        this.onNextAdvanceCasMiss = null
        return { rows: [], rowCount: 0 }
      }
      const ids = params[0] as string[]
      const epochs = params[1] as string[]
      const newEpochs = params[2] as string[]
      const newSteps = params[3] as number[]
      const newEvents = params[4] as number[]
      const nextState = String(params[5])
      const updated: Array<{ process_id: string }> = []
      for (let i = 0; i < ids.length; i++) {
        const rec = this.processes.get(ids[i]!)
        if (
          rec &&
          rec.lease_epoch === epochs[i] &&
          Number(rec.step_seq) + 1 === newSteps[i] &&
          Number(rec.event_seq) + 1 === newEvents[i]
        ) {
          rec.state = nextState
          rec.lease_epoch = newEpochs[i]!
          rec.step_seq = String(newSteps[i]!)
          rec.event_seq = String(newEvents[i]!)
          this.journal.push({
            process_id: rec.process_id,
            root_task_id: rec.root_task_id,
            lease_epoch: rec.lease_epoch,
            state: rec.state,
            step_seq: rec.step_seq,
            event_seq: rec.event_seq,
          })
          updated.push({ process_id: rec.process_id })
        }
      }
      return { rows: updated, rowCount: updated.length }
    }
    return { rows: [], rowCount: 0 }
  }

  private handleDispatchSql(sql: string, params: unknown[]) {
    if (sql.includes('pg_advisory_xact_lock')) return { rows: [], rowCount: 1 }
    if (sql.includes('SELECT root_client_message_id FROM turn_recovery_jobs')) return { rows: [], rowCount: 0 }
    if (sql.includes('INSERT INTO turn_control_requests')) return { rows: [{ status: 'pending' }], rowCount: 1 }
    if (sql.includes('UPDATE turn_permission_requests')) return { rows: [], rowCount: 0 }
    if (sql.includes('SELECT status,dispatch_id,dispatch_attempt_no FROM turn_recovery_jobs')) {
      return { rows: this.recoveryJobs, rowCount: this.recoveryJobs.length }
    }
    if (sql.includes('WITH accepted AS ( UPDATE turn_dispatches') && sql.includes("status='admitted'") && sql.includes("status='forwarded'")) {
      const rec = this.dispatches.get(String(params[0]))
      if (rec && rec.status === 'admitted' && String(rec.lease_epoch) === String(params[2])) {
        rec.status = 'accepted'
        rec.accepted_at = new Date()
        return { rows: [], rowCount: 1 }
      }
      return { rows: [], rowCount: 0 }
    }
    if (sql.includes('WITH ended AS ( UPDATE turn_dispatches') && sql.includes('UPDATE turn_recovery_jobs')) {
      const rec = this.dispatches.get(String(params[0]))
      if (rec && rec.status === 'admitted' && String(rec.lease_epoch) === String(params[2])) {
        rec.status = 'terminal'
        rec.outcome = 'not_accepted'
        rec.failure_code = params[6]
        rec.terminal_at = new Date()
        return { rows: [], rowCount: 1 }
      }
      return { rows: [], rowCount: 0 }
    }
    if (sql.startsWith('UPDATE turn_recovery_jobs')) return { rows: [], rowCount: this.recoveryJobs.length }
    if (sql.includes("failure_code='USER_CANCELLED'") && sql.includes('FROM unnest(')) {
      const ids = params[0] as string[]
      const attempts = params[1] as number[]
      const out: Array<{ dispatch_id: string; lease_epoch: string }> = []
      for (let i = 0; i < ids.length; i++) {
        const rec = this.dispatches.get(String(ids[i]))
        if (rec && rec.status === 'admitted' && Number(rec.attempt_no) === Number(attempts[i])) {
          rec.status = 'terminal'
          rec.outcome = 'not_accepted'
          rec.failure_code = 'USER_CANCELLED'
          out.push({ dispatch_id: String(rec.dispatch_id), lease_epoch: String(rec.lease_epoch) })
        }
      }
      return { rows: out, rowCount: out.length }
    }
    if (sql.includes("failure_code='USER_CANCELLED'") && sql.includes('RETURNING dispatch_id, lease_epoch')) {
      const rec = this.dispatches.get(String(params[0]))
      if (rec && rec.status === 'admitted' && Number(rec.attempt_no) === Number(params[1])) {
        rec.status = 'terminal'
        rec.outcome = 'not_accepted'
        rec.failure_code = 'USER_CANCELLED'
        return { rows: [{ dispatch_id: String(rec.dispatch_id), lease_epoch: String(rec.lease_epoch) }], rowCount: 1 }
      }
      return { rows: [], rowCount: 0 }
    }
    if (sql.includes('FROM agent_containers')) {
      return { rows: [{ state: 'active', runtime_kind: 'docker', update_required: false }], rowCount: 1 }
    }
    if (sql.includes('FROM turn_dispatches') && sql.includes('client_message_id = $3')) {
      const match = [...this.dispatches.values()].find(
        (d) =>
          d.user_id === String(params[0]) &&
          d.session_id === params[1] &&
          d.client_message_id === params[2],
      )
      return { rows: match ? [{ ...match }] : [], rowCount: match ? 1 : 0 }
    }
    if (sql.startsWith('INSERT INTO turn_dispatches')) {
      const raw = this.makeDispatchRaw({
        dispatch_id: params[0],
        user_id: params[1],
        session_id: params[2],
        client_message_id: params[3],
        agent_id: params[4],
        model: params[5],
        request_hash: params[6],
        billing_request_id: params[7],
        owner_id: params[8],
        lease_epoch: '1',
        lease_until: params[9],
        anchor_seq: params[10],
        admitted_at: params[11],
        last_attempt_at: params[11],
        agent_container_id: params[12],
        runtime_kind: params[13],
        trace_id: params[14],
      })
      this.dispatches.set(String(raw.dispatch_id), raw)
      return { rows: [{ ...raw }], rowCount: 1 }
    }
    if (sql.includes('UPDATE turn_dispatches') && sql.includes('lease_epoch = lease_epoch + 1')) {
      const rec = this.dispatches.get(String(params[0]))
      if (!rec || rec.status !== 'admitted' || rec.lease_epoch !== String(params[4])) {
        return { rows: [], rowCount: 0 }
      }
      rec.owner_id = params[1]
      rec.lease_epoch = String(Number(rec.lease_epoch) + 1)
      rec.lease_until = params[2]
      return { rows: [{ ...rec }], rowCount: 1 }
    }
    if (sql.includes("SET status = 'accepted'") && sql.includes("status = 'admitted'")) {
      const rec = this.dispatches.get(String(params[0]))
      if (!rec || rec.status !== 'admitted' || rec.lease_epoch !== String(params[1])) {
        return { rows: [], rowCount: 0 }
      }
      rec.status = 'accepted'
      rec.accepted_at = params[2]
      return { rows: [{ ...rec }], rowCount: 1 }
    }
    if (sql.startsWith('WITH accepted AS ( UPDATE turn_dispatches') && sql.includes("status = 'rejecting'")) {
      const rec = this.dispatches.get(String(params[0]))
      if (!rec || rec.status !== 'rejecting') return { rows: [], rowCount: 0 }
      rec.status = 'accepted'
      rec.accepted_at = params[1]
      return { rows: [{ ...rec }], rowCount: 1 }
    }
    if (sql.includes("SET status = 'terminal'")) {
      const rec = this.dispatches.get(String(params[0]))
      const from = params[5] as string[]
      if (!rec || !from.includes(String(rec.status))) return { rows: [], rowCount: 0 }
      if (params.length > 6 && rec.lease_epoch !== String(params[6])) return { rows: [], rowCount: 0 }
      rec.status = 'terminal'
      rec.outcome = params[1]
      rec.failure_code = params[2]
      rec.terminal_at = params[4]
      return { rows: [{ ...rec }], rowCount: 1 }
    }
    if (sql.includes("SET status = 'manual_reconcile'")) {
      const rec = this.dispatches.get(String(params[0]))
      const from = params[3] as string[]
      if (!rec || !from.includes(String(rec.status)) || rec.status === 'manual_reconcile') {
        return { rows: [], rowCount: 0 }
      }
      rec.status = 'manual_reconcile'
      rec.conflict_reason = params[1]
      return { rows: [{ ...rec }], rowCount: 1 }
    }
    return { rows: [], rowCount: 0 }
  }

  asClient(): Queryable {
    return { query: (sql: string, params?: unknown[]) => this.query(sql, params) } as unknown as Queryable
  }

  asPool(): TransactionalPoolLike {
    const client = {
      query: (sql: string, params?: unknown[]) => this.query(sql, params),
      release() {},
    }
    return {
      query: (sql: string, params?: unknown[]) => this.query(sql, params),
      async connect() {
        return client
      },
    } as unknown as TransactionalPoolLike
  }
}

const DISPATCH_UUID = '11111111-1111-4111-8111-111111111111'

const baseAdmitInput = {
  dispatchId: DISPATCH_UUID,
  userId: 3n,
  sessionId: 'sess-ocp-1',
  clientMessageId: 'cm-ocp-1',
  agentId: 'main',
  model: 'gpt-6.3',
  requestHash: 'hash-ocp-1',
  billingRequestId: 'br-ocp-1',
  ownerId: 'owner-1',
  anchorSeq: 1n,
  agentContainerId: 7001,
  runtimeKind: 'docker',
}

beforeEach(() => {
  _resetOcpProcessHooksForTest()
})

describe('ocpProcessLifecycleHook full dispatch lifecycle', () => {
  test('admit -> accept -> terminal(completed) writes monotonic step journal and emits OCP-07 events', async () => {
    const db = new InMemoryOcpDb()
    const bus = createTypedEventBus()
    const unsub = registerOcpProcessTransitionListener((ev) => { bus.publish(ev) })
    try {
      const client = db.asClient()
      const admitted = await admitDispatch(client, baseAdmitInput)
      assert.equal(admitted.kind, 'admitted')

      const accepted = await casAdmittedToAccepted(client, {
        dispatchId: DISPATCH_UUID,
        expectedEpoch: 1,
        agentContainerId: 7001,
        runtimeKind: 'docker',
      })
      assert.ok(accepted)

      const terminal = await casToTerminal(client, {
        dispatchId: DISPATCH_UUID,
        outcome: 'completed',
        expectedEpoch: 1,
      })
      assert.ok(terminal)

      const proc = db.processes.get(DISPATCH_UUID)
      assert.ok(proc)
      assert.equal(proc.state, 'COMPLETED')
      assert.equal(proc.root_task_id, DISPATCH_UUID)
      assert.equal(proc.step_seq, '2')
      assert.equal(proc.event_seq, '2')
      assert.deepEqual(
        db.journal.map((j) => [j.step_seq, j.state]),
        [
          ['0', 'CREATED'],
          ['1', 'RUNNING'],
          ['2', 'COMPLETED'],
        ],
      )

      const events = bus.queryRecent({ kind: 'process.transition' })
      assert.equal(events.length, 3)
      assert.deepEqual(
        events.map((e) => (e.kind === 'process.transition' ? [e.fromState, e.toState] : [])),
        [
          ['CREATED', 'CREATED'],
          ['CREATED', 'RUNNING'],
          ['RUNNING', 'COMPLETED'],
        ],
      )
      assert.deepEqual(getOcpProcessHookStats(), { attempted: 3, succeeded: 3, failed: 0 })
    } finally {
      unsub()
    }
  })

  test('admitDispatchTx runs OCP-02 after COMMIT on pool and serializes accepted/terminal in FIFO order', async () => {
    const db = new InMemoryOcpDb()
    const pool = db.asPool()
    const events: OcpProcessTransitionEvent[] = []
    const unsub = registerOcpProcessTransitionListener((ev) => events.push(ev))
    try {
      const res = await admitDispatchTx(pool, baseAdmitInput)
      assert.equal(res.kind, 'admitted')
      const accepted = await casAdmittedToAccepted(pool, { dispatchId: DISPATCH_UUID, expectedEpoch: 1 })
      assert.ok(accepted)
      const done = await casToTerminal(pool, {
        dispatchId: DISPATCH_UUID,
        outcome: 'executed_error',
        failureCode: 'UPSTREAM_502',
      })
      assert.ok(done)
      await flushOcpProcessHooksForTest()

      const commitIdx = db.sqlLog.indexOf('COMMIT')
      const firstOcpIdx = db.sqlLog.findIndex((s) => s.includes('ocp_agent_processes'))
      assert.ok(commitIdx >= 0 && firstOcpIdx > commitIdx, 'admitDispatchTx must commit before OCP-02 write')

      assert.equal(db.processes.get(DISPATCH_UUID)?.state, 'FAILED')
      assert.equal(events.length, 3)
      const alert = routeActionEvent(events[2]!)
      assert.equal(alert?.trigger, 'process.failed')
      assert.equal(alert?.subjectId, DISPATCH_UUID)
    } finally {
      unsub()
    }
  })

  test('takeover bumps lease_epoch; rejecting->accepted & manual_reconcile map to legal OCP-02 states', async () => {
    const db = new InMemoryOcpDb()
    const client = db.asClient()
    const now = Date.now()
    const first = await admitDispatch(client, { ...baseAdmitInput, now, leaseTtlMs: 1_000 })
    assert.equal(first.kind, 'admitted')

    // Expired lease takeover bumps epoch 1 -> 2
    const taken = await admitDispatch(client, {
      ...baseAdmitInput,
      ownerId: 'owner-2',
      now: now + 10_000,
    })
    assert.equal(taken.kind, 'admitted')
    assert.equal(taken.takeover, true)
    assert.equal(db.processes.get(DISPATCH_UUID)?.lease_epoch, '2')

    // Simulate rejecting -> accepted recovery
    db.dispatches.get(DISPATCH_UUID)!.status = 'rejecting'
    const accepted = await casRejectingToAccepted(client, { dispatchId: DISPATCH_UUID })
    assert.ok(accepted)
    assert.equal(db.processes.get(DISPATCH_UUID)?.state, 'RUNNING')

    // Manual reconcile maps RUNNING -> WAITING_HUMAN
    const held = await casToManualReconcile(client, {
      dispatchId: DISPATCH_UUID,
      conflictReason: 'billed_but_failed',
    })
    assert.ok(held)
    assert.equal(db.processes.get(DISPATCH_UUID)?.state, 'WAITING_HUMAN')
    assert.deepEqual(
      db.journal.map((j) => `${j.step_seq}:${j.state}@${j.lease_epoch}`),
      ['0:CREATED@1', '1:CREATED@2', '2:RUNNING@2', '3:WAITING_HUMAN@2'],
    )
  })

  test('direct CREATED->CANCELLED, CREATED->FAILED bridge, and non-UUID synthetic dispatchId work cleanly', async () => {
    const db = new InMemoryOcpDb()
    const client = db.asClient()
    const events: OcpProcessTransitionEvent[] = []
    const unsub = registerOcpProcessTransitionListener((ev) => events.push(ev))
    try {
      // Direct CREATED -> CANCELLED on not_accepted (no RUNNING bridge needed)
      assert.equal(
        await recordOcpDispatchAdmitted(client, {
          dispatchId: 'd-cancel-1',
          userId: 3n,
          sessionId: 's1',
          agentId: 'main',
          leaseEpoch: 1,
        }),
        true,
      )
      assert.equal(
        await recordOcpDispatchTerminal(client, {
          dispatchId: 'd-cancel-1',
          outcome: 'not_accepted',
          failureCode: 'QUEUE_FULL',
        }),
        true,
      )
      assert.equal(db.processes.get('d-cancel-1')?.state, 'CANCELLED')
      assert.equal(db.processes.get('d-cancel-1')?.step_seq, '1')

      // Direct CREATED -> FAILED bridges via RUNNING to obey agentProcessKernel transitions
      assert.equal(
        await recordOcpDispatchAdmitted(client, {
          dispatchId: 'd-fail-1',
          userId: 3n,
          sessionId: 's1',
          agentId: 'main',
          leaseEpoch: 1,
        }),
        true,
      )
      assert.equal(
        await recordOcpDispatchTerminal(client, {
          dispatchId: 'd-fail-1',
          outcome: 'crashed',
        }),
        true,
      )
      assert.equal(db.processes.get('d-fail-1')?.state, 'FAILED')
      assert.equal(db.processes.get('d-fail-1')?.step_seq, '2')

      // Terminal process ignores subsequent manual_reconcile without error
      assert.equal(
        await recordOcpDispatchManualReconcile(client, {
          dispatchId: 'd-fail-1',
          reason: 'late_tape_conflict',
        }),
        true,
      )
      assert.equal(db.processes.get('d-fail-1')?.state, 'FAILED')

      assert.equal(mapDispatchOutcomeToProcessState('completed'), 'COMPLETED')
      assert.equal(mapDispatchOutcomeToProcessState('interrupted'), 'CANCELLED')
      assert.equal(mapDispatchOutcomeToProcessState('not_accepted'), 'CANCELLED')
      assert.equal(mapDispatchOutcomeToProcessState('crashed'), 'FAILED')
      assert.equal(mapDispatchOutcomeToProcessState('executed_error'), 'FAILED')
    } finally {
      unsub()
    }
  })

  test('CAS misses and non-admitted conflicts never fire OCP-02 hooks', async () => {
    const db = new InMemoryOcpDb()
    const client = db.asClient()
    assert.equal(await casAdmittedToAccepted(client, { dispatchId: DISPATCH_UUID, expectedEpoch: 1 }), null)
    assert.equal(await casRejectingToAccepted(client, { dispatchId: DISPATCH_UUID }), null)
    assert.equal(await casToTerminal(client, { dispatchId: DISPATCH_UUID, outcome: 'completed' }), null)
    assert.equal(await casToManualReconcile(client, { dispatchId: DISPATCH_UUID, conflictReason: 'x' }), null)
    assert.deepEqual(getOcpProcessHookStats(), { attempted: 0, succeeded: 0, failed: 0 })
  })
})

describe('ocpProcessLifecycleHook fault and transaction isolation', () => {
  test('missing OCP table inside outer tx rolls back SAVEPOINT and never poisons outer COMMIT (no 25P02)', async () => {
    const db = new InMemoryOcpDb()
    const missingTable = new Error('relation "ocp_agent_processes" does not exist') as Error & { code?: string }
    missingTable.code = '42P01'
    db.failOcpWith = missingTable

    const events: OcpProcessTransitionEvent[] = []
    const unsub = registerOcpProcessTransitionListener((ev) => events.push(ev))
    try {
      const client = db.asClient()
      await client.query('BEGIN')
      const admitted = await admitDispatch(client, baseAdmitInput)
      assert.equal(admitted.kind, 'admitted')
      assert.equal(db.txAborted, false, 'ROLLBACK TO SAVEPOINT must clear aborted state')
      await client.query('COMMIT')

      assert.ok(db.sqlLog.includes('SAVEPOINT ocp02_lifecycle'))
      assert.ok(db.sqlLog.includes('ROLLBACK TO SAVEPOINT ocp02_lifecycle'))
      assert.equal(events.length, 0, 'failed persistence must not emit phantom transition events')
      assert.deepEqual(getOcpProcessHookStats(), { attempted: 1, succeeded: 0, failed: 1 })
    } finally {
      unsub()
    }
  })

  test('SAVEPOINT 25P01 outside transaction degrades cleanly and listener exceptions are isolated', async () => {
    const db = new InMemoryOcpDb()
    const noTxErr = new Error('SAVEPOINT can only be used in transaction blocks') as Error & { code?: string }
    noTxErr.code = '25P01'
    db.failSavepointWith = noTxErr

    const received: OcpProcessTransitionEvent[] = []
    const unsubBad = registerOcpProcessTransitionListener(() => {
      throw new Error('broken downstream subscriber')
    })
    const unsubGood = registerOcpProcessTransitionListener((ev) => {
      received.push(ev)
    })
    try {
      const client = db.asClient()
      assert.equal(
        await recordOcpDispatchAdmitted(client, {
          dispatchId: DISPATCH_UUID,
          userId: 3n,
          sessionId: 'sess-1',
          agentId: 'main',
          leaseEpoch: 1,
        }),
        true,
      )
      assert.equal(
        await recordOcpDispatchAccepted(client, {
          dispatchId: DISPATCH_UUID,
          leaseEpoch: 1,
          containerId: 7001,
        }),
        true,
      )
      assert.equal(db.processes.get(DISPATCH_UUID)?.state, 'RUNNING')
      assert.equal(received.length, 2)
      assert.equal(received[1]?.reason, 'accepted:container=7001')
      assert.deepEqual(getOcpProcessHookStats(), { attempted: 2, succeeded: 2, failed: 0 })
    } finally {
      unsubBad()
      unsubGood()
    }
  })
})

describe('OCV5-1403: ProcessConflict retry, reconcileStaleOcpProcesses, and call-site sync', () => {
  test('isRetryableOcpConflict retries ProcessConflict on CAS loss so terminal state is never dropped', async () => {
    const db = new InMemoryOcpDb()
    const pool = db.asPool()
    assert.equal(
      await recordOcpDispatchAdmitted(pool, {
        dispatchId: DISPATCH_UUID,
        userId: 3n,
        sessionId: 'sess-retry',
        agentId: 'main',
        leaseEpoch: 1,
      }),
      true,
    )
    assert.equal(db.processes.get(DISPATCH_UUID)?.state, 'CREATED')

    // Simulate concurrent accepted moving CREATED -> RUNNING right before terminal's first CAS write,
    // causing AgentProcessStore.advance() to throw ProcessConflict('Process CAS lost').
    db.failNextAdvanceCas = true
    db.onNextAdvanceCasMiss = () => {
      const rec = db.processes.get(DISPATCH_UUID)!
      rec.state = 'RUNNING'
      rec.step_seq = '1'
      rec.event_seq = '1'
      db.journal.push({ ...rec })
    }

    const events: OcpProcessTransitionEvent[] = []
    const unsub = registerOcpProcessTransitionListener((ev) => events.push(ev))
    try {
      const ok = await recordOcpDispatchTerminal(pool, {
        dispatchId: DISPATCH_UUID,
        expectedEpoch: 1,
        outcome: 'completed',
      })
      assert.equal(ok, true, 'ProcessConflict must be retried instead of degrading')
      assert.equal(db.processes.get(DISPATCH_UUID)?.state, 'COMPLETED')
      assert.equal(db.processes.get(DISPATCH_UUID)?.step_seq, '2')
      assert.deepEqual(
        events.map((e) => `${e.fromState}->${e.toState}`),
        ['RUNNING->COMPLETED'],
      )
      assert.equal(getOcpProcessHookStats().failed, 0)
    } finally {
      unsub()
    }
  })

  test('reconcileStaleOcpProcesses heals all drifted shapes idempotently and skips malformed rows', async () => {
    const db = new InMemoryOcpDb()
    const pool = db.asPool()
    const seed = async (
      id: string,
      ocpState: string,
      dispatchOverrides: Record<string, unknown>,
    ) => {
      db.processes.set(id, {
        process_id: id,
        root_task_id: id,
        parent_process_id: null,
        deadline_at: null,
        state: ocpState,
        lease_epoch: '1',
        step_seq: ocpState === 'CREATED' ? '0' : '1',
        event_seq: ocpState === 'CREATED' ? '0' : '1',
      })
      db.journal.push({
        process_id: id,
        root_task_id: id,
        lease_epoch: '1',
        state: ocpState,
        step_seq: ocpState === 'CREATED' ? '0' : '1',
        event_seq: ocpState === 'CREATED' ? '0' : '1',
      })
      db.dispatches.set(id, {
        dispatch_id: id,
        status: 'admitted',
        outcome: null,
        failure_code: null,
        conflict_reason: null,
        resolution: null,
        lease_epoch: '1',
        accepted_at: null,
        agent_container_id: 7001,
        ...dispatchOverrides,
      })
    }

    const idCompletedWithAccept = '22222222-2222-4222-8222-222222222201'
    const idInterruptedNoAccept = '22222222-2222-4222-8222-222222222202'
    const idInflightAccepted = '22222222-2222-4222-8222-222222222203'
    const idRunningFailed = '22222222-2222-4222-8222-222222222204'
    const idManualReconcile = '22222222-2222-4222-8222-222222222205'
    const idAlreadySynced = '22222222-2222-4222-8222-222222222206'
    const idMissingOutcome = '22222222-2222-4222-8222-222222222207'

    await seed(idCompletedWithAccept, 'CREATED', { status: 'terminal', outcome: 'completed', accepted_at: new Date() })
    await seed(idInterruptedNoAccept, 'CREATED', { status: 'terminal', outcome: 'interrupted', accepted_at: null })
    await seed(idInflightAccepted, 'CREATED', { status: 'accepted', accepted_at: new Date() })
    await seed(idRunningFailed, 'RUNNING', { status: 'terminal', outcome: 'executed_error', accepted_at: new Date() })
    await seed(idManualReconcile, 'CREATED', { status: 'manual_reconcile', conflict_reason: 'late_tape', accepted_at: new Date() })
    await seed(idAlreadySynced, 'COMPLETED', { status: 'terminal', outcome: 'completed', accepted_at: new Date() })
    await seed(idMissingOutcome, 'CREATED', { status: 'terminal', outcome: null, accepted_at: null })

    const r1 = await reconcileStaleOcpProcesses(pool, { limit: 50 })
    assert.deepEqual(r1, { scanned: 6, transitioned: 5, skipped: 1 })

    assert.equal(db.processes.get(idCompletedWithAccept)?.state, 'COMPLETED')
    assert.deepEqual(
      db.journal.filter((j) => j.process_id === idCompletedWithAccept).map((j) => `${j.step_seq}:${j.state}`),
      ['0:CREATED', '1:RUNNING', '2:COMPLETED'],
    )
    assert.equal(db.processes.get(idInterruptedNoAccept)?.state, 'CANCELLED')
    assert.deepEqual(
      db.journal.filter((j) => j.process_id === idInterruptedNoAccept).map((j) => `${j.step_seq}:${j.state}`),
      ['0:CREATED', '1:CANCELLED'],
    )
    assert.equal(db.processes.get(idInflightAccepted)?.state, 'RUNNING')
    assert.equal(db.processes.get(idRunningFailed)?.state, 'FAILED')
    assert.equal(db.processes.get(idManualReconcile)?.state, 'WAITING_HUMAN')
    assert.deepEqual(
      db.journal.filter((j) => j.process_id === idManualReconcile).map((j) => `${j.step_seq}:${j.state}`),
      ['0:CREATED', '1:RUNNING', '2:WAITING_HUMAN'],
    )

    // Re-running is completely idempotent: zero new transitions or journal entries.
    const journalBefore = db.journal.length
    const r2 = await reconcileStaleOcpProcesses(pool, { limit: 50 })
    assert.deepEqual(r2, { scanned: 1, transitioned: 0, skipped: 1 })
    assert.equal(db.journal.length, journalBefore)

    // Missing table 42P01 degrades cleanly.
    const missing = new Error('relation "ocp_agent_processes" does not exist') as Error & { code?: string }
    missing.code = '42P01'
    db.failOcpWith = missing
    assert.deepEqual(await reconcileStaleOcpProcesses(pool), { scanned: 0, transitioned: 0, skipped: 0 })
  })

  test('remoteDriverTurnBilling syncHeadlessOcpAcceptedInTx transitions CREATED->RUNNING, supports takeover, and isolates 42P01', async () => {
    const db = new InMemoryOcpDb()
    const client = db.asClient()
    const log = createLogger({ out: () => {} })

    await recordOcpDispatchAdmitted(client, {
      dispatchId: DISPATCH_UUID,
      userId: 3n,
      sessionId: 'sess-headless',
      agentId: 'main',
      leaseEpoch: 1,
    })

    await client.query('BEGIN')
    const ev = await syncHeadlessOcpAcceptedInTx(client, {
      dispatchId: DISPATCH_UUID,
      leaseEpoch: 2,
      containerId: 7001,
      log,
    })
    await client.query('COMMIT')

    assert.equal(db.processes.get(DISPATCH_UUID)?.state, 'RUNNING')
    assert.equal(db.processes.get(DISPATCH_UUID)?.lease_epoch, '2')
    assert.deepEqual(
      db.journal.filter((j) => j.process_id === DISPATCH_UUID).map((j) => `${j.step_seq}:${j.state}@${j.lease_epoch}`),
      ['0:CREATED@1', '1:CREATED@2', '2:RUNNING@2'],
    )
    assert.deepEqual(ev, {
      processId: DISPATCH_UUID,
      fromState: 'CREATED',
      toState: 'RUNNING',
      leaseEpoch: '2',
      reason: 'accepted:container=7001',
    })

    // 42P01 inside outer billing tx rolls back SAVEPOINT and never poisons COMMIT.
    const missing = new Error('relation "ocp_agent_processes" does not exist') as Error & { code?: string }
    missing.code = '42P01'
    db.failOcpWith = missing
    await client.query('BEGIN')
    assert.equal(
      await syncHeadlessOcpAcceptedInTx(client, { dispatchId: DISPATCH_UUID, leaseEpoch: 2, log }),
      null,
    )
    assert.equal(db.txAborted, false)
    await client.query('COMMIT')
  })

  test('turnRecoveryStore markRecoveryContainerReceipt & pauseRecoveryPreReceipt sync OCP states', async () => {
    const db = new InMemoryOcpDb()
    const pool = db.asPool()
    const d1 = '33333333-3333-4333-8333-333333333301'
    const d2 = '33333333-3333-4333-8333-333333333302'
    for (const id of [d1, d2]) {
      db.dispatches.set(id, { dispatch_id: id, status: 'admitted', lease_epoch: '3', attempt_no: 1 })
      await recordOcpDispatchAdmitted(pool, {
        dispatchId: id,
        userId: 3n,
        sessionId: 'sess-rec',
        agentId: 'main',
        leaseEpoch: 3,
      })
    }

    assert.equal(
      await markRecoveryContainerReceipt(pool as never, {
        dispatchId: d1,
        dispatchAttemptNo: 1,
        expectedDispatchLeaseEpoch: 3,
      }),
      true,
    )
    assert.equal(
      await pauseRecoveryPreReceipt(pool as never, {
        job: { jobId: 'job-2', leaseOwner: 'master-a', leaseEpoch: 1 },
        dispatchId: d2,
        dispatchOwner: 'owner-2',
        dispatchLeaseEpoch: 3,
        reason: 'UNAUTHORIZED_MODEL',
      }),
      true,
    )
    await flushOcpProcessHooksForTest()
    assert.equal(db.processes.get(d1)?.state, 'RUNNING')
    assert.equal(db.processes.get(d2)?.state, 'CANCELLED')
  })

  test('turnControlStore admitDurableControl Stop cancels single and batch pre-send dispatches in OCP', async () => {
    const db = new InMemoryOcpDb()
    const pool = db.asPool()
    const d1 = '44444444-4444-4444-8444-444444444401'
    const d2 = '44444444-4444-4444-8444-444444444402'
    const d3 = '44444444-4444-4444-8444-444444444403'
    for (const id of [d1, d2, d3]) {
      db.dispatches.set(id, { dispatch_id: id, status: 'admitted', lease_epoch: '2', attempt_no: 1 })
      await recordOcpDispatchAdmitted(pool, {
        dispatchId: id,
        userId: 3n,
        sessionId: 'sess-stop',
        agentId: 'main',
        leaseEpoch: 2,
      })
    }

    // Single pre-send dispatch cancellation
    db.recoveryJobs = [{ status: 'leased', dispatch_id: d1, dispatch_attempt_no: 1 }]
    await admitDurableControl(pool as never, {
      controlId: 'ctrl-1',
      userId: 3n,
      sessionId: 'sess-stop',
      rootClientMessageId: 'cm-1',
      kind: 'stop',
      payload: {},
    })
    assert.equal(db.processes.get(d1)?.state, 'CANCELLED')

    // Batch pre-send dispatch cancellation (unnest)
    db.recoveryJobs = [
      { status: 'queued', dispatch_id: d2, dispatch_attempt_no: 1 },
      { status: 'leased', dispatch_id: d3, dispatch_attempt_no: 1 },
    ]
    await admitDurableControl(pool as never, {
      controlId: 'ctrl-2',
      userId: 3n,
      sessionId: 'sess-stop',
      rootClientMessageId: 'cm-2',
      kind: 'stop',
      payload: {},
    })
    assert.equal(db.processes.get(d2)?.state, 'CANCELLED')
    assert.equal(db.processes.get(d3)?.state, 'CANCELLED')
  })
})
