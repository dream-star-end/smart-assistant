import assert from 'node:assert/strict'
import test from 'node:test'
import {
  type AgentProcessState,
  CapabilityRef,
  EffectId,
  EffectIntentSchema,
  LeaseEpoch,
  ProcessId,
  RootTaskId,
  StepJournalEntrySchema,
} from '@openclaude/protocol/ocp'
import { Value } from '@sinclair/typebox/value'
import type { QueryResult, QueryResultRow } from 'pg'
import type { Params, QueryRunner } from '../../db/queries.js'
import {
  type AgentProcess,
  ProcessConflict,
  advanceProcess,
  cancelChild,
  createProcess,
  journalEntry,
  registerIntent,
  settleIntent,
} from '../agentProcessKernel.js'
import { AgentProcessStore } from '../agentProcessStore.js'

const now = new Date('2026-01-01')
const input = {
  process_id: ProcessId('p:root'),
  root_task_id: RootTaskId('12345678-1234-4123-8123-123456789abc'),
  lease_epoch: LeaseEpoch('9007199254740992'),
}
const newer = LeaseEpoch('9007199254740993')
const initial = createProcess(input, now)
const run = { type: 'transition', state: 'RUNNING' } as const
const cancel = { type: 'transition', state: 'CANCELLED' } as const
const takeover = { type: 'takeover', lease_epoch: newer } as const
const running = advanceProcess(initial, input, run, now)
const request = {
  effect_id: EffectId('22345678-1234-4123-8123-123456789abc'),
  step_seq: running.step_seq,
  capability_ref: CapabilityRef('fs.write@1.0.0'),
}

test('all state pairs: only running can pause; terminal states never reopen', () => {
  const expected: Record<AgentProcessState, AgentProcessState[]> = {
    CREATED: ['RUNNING', 'CANCELLED'],
    RUNNING: ['SUSPENDED', 'WAITING_HUMAN', 'FAILED', 'CANCELLED', 'COMPLETED'],
    WAITING_HUMAN: ['RUNNING', 'FAILED', 'CANCELLED', 'COMPLETED'],
    SUSPENDED: ['RUNNING', 'FAILED', 'CANCELLED', 'COMPLETED'],
    CANCELLED: [],
    FAILED: [],
    COMPLETED: [],
  }
  const states = Object.keys(expected) as AgentProcessState[]
  for (const from of states) {
    for (const state of states) {
      const move = () =>
        advanceProcess({ ...running, state: from }, input, { type: 'transition', state }, now)
      if (expected[from].includes(state)) assert.equal(move().state, state)
      else assert.throws(move, ProcessConflict, `${from} -> ${state}`)
    }
  }
})

test('checkpoints, pause, resume and takeover have monotonic, schema-exact journal entries', () => {
  const step = advanceProcess(running, input, { type: 'step' }, now)
  const waiting = advanceProcess(step, input, { type: 'transition', state: 'WAITING_HUMAN' }, now)
  const resume = advanceProcess(waiting, input, run, now)
  const taken = advanceProcess(resume, input, takeover, now)
  const entries = [initial, running, step, waiting, resume, taken].map(journalEntry)
  for (const [index, entry] of entries.entries()) {
    assert.ok(Value.Check(StepJournalEntrySchema, entry))
    assert.equal(entry.step_seq, index)
    assert.equal(entry.event_seq, index)
  }
  assert.equal(taken.lease_epoch, newer)
  assert.throws(() => advanceProcess(waiting, input, { type: 'step' }, now), /not running/)
  assert.throws(() => advanceProcess(taken, input, cancel, now), /Stale/)
  for (const lease_epoch of [input.lease_epoch, newer])
    assert.throws(
      () => advanceProcess(taken, taken, { type: 'takeover', lease_epoch }, now),
      /increase/,
    )
})

test('deadline is inherited or shortened; expiry blocks work but permits cancellation', () => {
  const end = new Date('2026-01-03')
  const sooner = new Date('2026-01-02')
  const parent = { ...running, deadline_at: end }
  const childInput = { ...input, process_id: ProcessId('child') }
  const child = createProcess(childInput, now, parent)
  assert.equal(child.deadline_at, end)
  assert.equal(
    createProcess({ ...childInput, deadline_at: sooner }, now, parent).deadline_at,
    sooner,
  )
  assert.equal(
    createProcess({ ...childInput, deadline_at: new Date('2027') }, now, parent).deadline_at,
    end,
  )
  assert.throws(() => advanceProcess(child, child, run, end), /deadline/)
  assert.throws(() => registerIntent(parent, parent, request, end), /deadline/)
  const cancelled = advanceProcess(parent, parent, cancel, end)
  assert.equal(cancelChild(cancelled, child, end).state, 'CANCELLED')
  assert.throws(() => createProcess(childInput, now, cancelled), /parent/)
  assert.throws(() => cancelChild(cancelled, running, end), /Unrelated/)
})

test('same UUID never re-dispatches or overwrites a settled receipt across attempts', () => {
  const attempt = { ...request, attempt_no: 1 }
  const first = registerIntent(running, input, attempt, now)
  assert.ok(first.created)
  assert.ok(Value.Check(EffectIntentSchema, first.intent))
  assert.equal(first.intent.status, 'INTENT')
  assert.ok(!('attempt_no' in first.intent))
  const retry = { ...attempt, attempt_no: 2 }
  assert.equal(registerIntent(running, input, retry, now, first.intent).created, false)
  for (const outcome of ['COMMITTED', 'FAILED', 'UNKNOWN'] as const) {
    const settled = settleIntent(running, input, first.intent, outcome)
    assert.equal(settled.status, outcome)
    assert.equal(settleIntent(running, input, settled, outcome), settled)
    const later = advanceProcess(running, input, { type: 'step' }, now)
    assert.deepEqual(registerIntent(later, input, retry, now, settled), {
      created: false,
      intent: settled,
    })
    const different = outcome === 'COMMITTED' ? 'UNKNOWN' : 'COMMITTED'
    assert.throws(() => settleIntent(running, input, settled, different), /already settled/)
  }
  const other = { ...request, capability_ref: CapabilityRef('fs.delete@1') }
  assert.throws(() => registerIntent(running, input, other, now, first.intent), /identity/)
  const taken = advanceProcess(running, input, takeover, now)
  assert.throws(() => registerIntent(taken, input, retry, now, first.intent), /Stale/)
  assert.throws(() => settleIntent(taken, input, first.intent, 'COMMITTED'), /Stale/)
  assert.throws(() => settleIntent(taken, taken, first.intent, 'COMMITTED'), /Stale/)
})

// Script pg responses in wire format. Check placeholder coverage for each statement.
class ScriptedRunner implements QueryRunner {
  calls: { sql: string; params: Params }[] = []
  constructor(private readonly responses: QueryResultRow[][]) {}

  async query<Row extends QueryResultRow>(
    sql: string,
    params: Params = [],
  ): Promise<QueryResult<Row>> {
    this.calls.push({ sql, params })
    const positions = new Set([...sql.matchAll(/\$(\d+)/g)].map((match) => Number(match[1])))
    assert.deepEqual(positions, new Set(params.map((_, i) => i + 1)))
    for (const value of [
      input.process_id,
      input.root_task_id,
      input.lease_epoch,
      request.effect_id,
    ])
      assert.ok(!sql.includes(value))
    const rows = this.responses.shift()
    assert.ok(rows, `Unexpected SQL: ${sql}`)
    return { rows: rows as Row[], rowCount: rows.length, fields: [], command: '', oid: 0 }
  }
}

function wire(p: AgentProcess) {
  return { ...p, step_seq: String(p.step_seq), event_seq: String(p.event_seq) }
}
const saved = [{ process_id: input.process_id }]

test('store: creation journals CREATED; CAS journal insert has no source on a lost race', async () => {
  const db = new ScriptedRunner([[], [wire(initial)], saved, [wire(running)], []])
  const store = new AgentProcessStore(db)
  assert.deepEqual(await store.create(input), initial)
  assert.match(db.calls[0].sql, /INSERT INTO ocp_step_journal[\s\S]+FROM created/)
  assert.deepEqual(await store.advance(input, run), running)
  assert.match(db.calls[1].sql, /FOR UPDATE/)
  const { sql, params } = db.calls[2]
  assert.match(sql, /WHERE p.process_id = v.id AND p.lease_epoch = v.epoch/)
  assert.match(sql, /p.step_seq \+ 1 = v.new_step AND p.event_seq \+ 1 = v.new_event/)
  assert.match(sql, /INSERT INTO ocp_step_journal[\s\S]+FROM changed/)
  assert.deepEqual(params, [
    [input.process_id],
    [input.lease_epoch],
    [input.lease_epoch],
    [1],
    [1],
    'RUNNING',
    false,
  ])
  await assert.rejects(store.advance(input, { type: 'step' }), /CAS lost/)
  assert.equal(db.calls.length, 5)
})

test('store: after takeover a stale owner cannot write, spawn, register or settle', async () => {
  const taken = { ...wire(running), lease_epoch: newer }
  const db = new ScriptedRunner([[], [taken], [], [taken], [taken], [taken]])
  const store = new AgentProcessStore(db)
  await assert.rejects(store.advance(input, cancel), /Stale/)
  await assert.rejects(store.create({ ...input, process_id: ProcessId('child') }, input), /Stale/)
  await assert.rejects(store.registerEffect(input, request), /Stale/)
  await assert.rejects(store.settleEffect(input, request.effect_id, 'UNKNOWN'), /Stale/)
  assert.equal(db.calls.filter(({ sql }) => sql.includes('FOR UPDATE')).length, 4)
  assert.ok(db.calls.every(({ sql }) => sql.startsWith('SELECT')))
})

test('store: UNKNOWN is persisted with a fenced settlement, then returned without another INSERT', async () => {
  const row = [wire(running)]
  const intent = registerIntent(running, input, request, now).intent
  const pending = { ...intent, step_seq: String(intent.step_seq) }
  const db = new ScriptedRunner([
    row,
    [],
    saved,
    row,
    [pending],
    saved,
    row,
    [{ ...pending, status: 'UNKNOWN' }],
  ])
  const store = new AgentProcessStore(db)
  assert.deepEqual(await store.registerEffect(input, request), { created: true, intent })
  assert.match(db.calls[2].sql, /ON CONFLICT \(effect_id\) DO NOTHING/)
  const receipt = await store.settleEffect(input, request.effect_id, 'UNKNOWN')
  assert.equal(receipt.status, 'UNKNOWN')
  const { sql, params } = db.calls[5]
  assert.match(sql, /SET status = \$4/)
  assert.match(sql, /e.status = 'INTENT'/)
  assert.match(sql, /p.lease_epoch = \$3/)
  assert.deepEqual(params, [request.effect_id, input.process_id, input.lease_epoch, 'UNKNOWN'])
  assert.deepEqual(await store.registerEffect(input, request), { created: false, intent: receipt })
  assert.ok(Value.Check(EffectIntentSchema, receipt))
})

test('store: cancellation crosses completed nodes and journals each live descendant under its lease', async () => {
  const child = {
    ...running,
    process_id: ProcessId('child'),
    parent_process_id: input.process_id,
    lease_epoch: newer,
  }
  const done = { ...child, process_id: ProcessId('done'), state: 'COMPLETED' as const }
  const leaf = { ...child, process_id: ProcessId('leaf'), parent_process_id: done.process_id }
  const rows = [wire(child), wire(done), wire(leaf)]
  const db = new ScriptedRunner([[], [wire(running)], rows, [running, child, leaf]])
  const result = await new AgentProcessStore(db).advance(input, cancel)
  assert.equal(result.state, 'CANCELLED')
  assert.match(db.calls[0].sql, /pg_advisory_xact_lock/)
  assert.match(db.calls[2].sql, /WITH RECURSIVE tree/)
  assert.match(db.calls[2].sql, /p.parent_process_id = t.process_id/)
  assert.match(db.calls[2].sql, /FOR UPDATE OF p/)
  const { sql, params } = db.calls[3]
  assert.match(sql, /SET status = 'UNKNOWN'/)
  assert.deepEqual(params, [
    [input.process_id, child.process_id, leaf.process_id],
    [input.lease_epoch, newer, newer],
    [input.lease_epoch, newer, newer],
    [2, 2, 2],
    [2, 2, 2],
    'CANCELLED',
    true,
  ])
  const lost = new ScriptedRunner([[], [wire(running)], rows, [running, child]])
  await assert.rejects(new AgentProcessStore(lost).advance(input, cancel), /CAS lost/)
})
