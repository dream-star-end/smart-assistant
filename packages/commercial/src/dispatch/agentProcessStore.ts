import {
  type EffectId,
  type EffectIntent,
  type ProcessId,
  type StepJournalEntry,
  StepSeq,
} from '@openclaude/protocol/ocp'
import { type QueryRunner, query, tx } from '../db/queries.js'
import {
  type AgentProcess,
  type EffectRequest,
  type NewProcess,
  type Outcome,
  type Owner,
  type ProcessCommand,
  ProcessConflict,
  type Registration,
  advanceProcess,
  assertOwner,
  cancelChild,
  createProcess,
  isTerminal,
  registerIntent,
  settleIntent,
} from './agentProcessKernel.js'

// pg returns int8 as decimal text. Keep epochs as text; validate counters before using JS arithmetic.
type ProcessRow = Omit<AgentProcess, 'step_seq' | 'event_seq'> & {
  step_seq: string
  event_seq: string
}
type IntentRow = Omit<EffectIntent, 'step_seq'> & { step_seq: string }

function decode(row: ProcessRow): AgentProcess {
  return {
    ...row,
    step_seq: StepSeq(Number(row.step_seq)),
    event_seq: StepSeq(Number(row.event_seq)),
  }
}

async function lock(db: QueryRunner, owner: Owner, treeWrite = false): Promise<AgentProcess> {
  // Spawn and cancel serialize before taking any row lock: the recursive query
  // must see every child committed while waiting for a concurrent spawn.
  if (treeWrite)
    await db.query(
      `SELECT pg_advisory_xact_lock(hashtextextended('ocp.tree:' || root_task_id::text, 0))
         FROM ocp_agent_processes WHERE process_id = $1`,
      [owner.process_id],
    )
  const { rows } = await db.query<ProcessRow>(
    'SELECT * FROM ocp_agent_processes WHERE process_id = $1 FOR UPDATE',
    [owner.process_id],
  )
  if (!rows[0]) throw new ProcessConflict('Process not found')
  const process = decode(rows[0])
  assertOwner(process, owner)
  return process
}

// Lock the full subtree before writing. A fresh READ COMMITTED snapshot in save()
// also sees any intent that committed while we waited for a descendant's lock.
async function descendants(db: QueryRunner, root: AgentProcess): Promise<AgentProcess[]> {
  const { rows } = await db.query<ProcessRow>(
    `WITH RECURSIVE tree AS (
       SELECT process_id FROM ocp_agent_processes WHERE parent_process_id = $1
       UNION ALL
       SELECT p.process_id FROM ocp_agent_processes p JOIN tree t ON p.parent_process_id = t.process_id
     )
     SELECT p.* FROM ocp_agent_processes p JOIN tree USING (process_id)
      ORDER BY p.process_id FOR UPDATE OF p`,
    [root.process_id],
  )
  return rows.map(decode)
}

// One CAS for a normal step or the entire cancellation tree. Only successful
// updates feed the journal. Lost ownership turns unresolved writes into UNKNOWN.
async function save(db: QueryRunner, before: AgentProcess, next: AgentProcess): Promise<void> {
  const changes = [{ before, next }]
  if (next.state === 'CANCELLED') {
    const children = await descendants(db, next)
    const parents = new Map([next, ...children].map((p) => [p.process_id, p]))
    const now = new Date()
    for (const child of children) {
      const cancelled = cancelChild(parents.get(child.parent_process_id!)!, child, now)
      if (cancelled !== child) changes.push({ before: child, next: cancelled })
    }
  }
  const result = await db.query(
    `WITH expected AS (
       SELECT * FROM unnest($1::text[], $2::bigint[], $3::bigint[], $4::bigint[], $5::bigint[])
         AS v(id, epoch, new_epoch, new_step, new_event)
     ), changed AS (
       UPDATE ocp_agent_processes AS p
          SET state = $6, lease_epoch = v.new_epoch, step_seq = v.new_step, event_seq = v.new_event
         FROM expected AS v
        WHERE p.process_id = v.id AND p.lease_epoch = v.epoch
          AND p.step_seq + 1 = v.new_step AND p.event_seq + 1 = v.new_event
       RETURNING p.process_id, p.root_task_id, p.lease_epoch, p.step_seq, p.event_seq, p.state
     ), uncertain AS (
       UPDATE ocp_effect_intents AS e SET status = 'UNKNOWN'
         FROM changed AS c
        WHERE $7::boolean AND e.process_id = c.process_id AND e.status = 'INTENT'
     )
     INSERT INTO ocp_step_journal (process_id, root_task_id, lease_epoch, step_seq, event_seq, state)
       SELECT process_id, root_task_id, lease_epoch, step_seq, event_seq, state FROM changed
     RETURNING process_id`,
    [
      changes.map((c) => c.before.process_id),
      changes.map((c) => c.before.lease_epoch),
      changes.map((c) => c.next.lease_epoch),
      changes.map((c) => c.next.step_seq),
      changes.map((c) => c.next.event_seq),
      next.state,
      isTerminal(next.state) || next.lease_epoch !== before.lease_epoch,
    ],
  )
  if (result.rows.length !== changes.length) throw new ProcessConflict('Process CAS lost')
}

async function findIntent(
  db: QueryRunner,
  processId: ProcessId,
  effectId: EffectId,
): Promise<EffectIntent | undefined> {
  const { rows } = await db.query<IntentRow>(
    'SELECT * FROM ocp_effect_intents WHERE process_id = $1 AND effect_id = $2',
    [processId, effectId],
  )
  const row = rows[0]
  return row && { ...row, step_seq: StepSeq(Number(row.step_seq)) }
}

export class AgentProcessStore {
  // Inject only a transaction-bound runner (or a test double), never a multi-connection pool.
  constructor(private readonly runner?: QueryRunner) {}

  private write<T>(work: (db: QueryRunner) => Promise<T>): Promise<T> {
    return this.runner ? work(this.runner) : tx((client) => work(client))
  }

  async get(id: ProcessId): Promise<AgentProcess | undefined> {
    const { rows } = await query<ProcessRow>(
      'SELECT * FROM ocp_agent_processes WHERE process_id = $1',
      [id],
      this.runner,
    )
    return rows[0] && decode(rows[0])
  }

  async journal(id: ProcessId, after?: StepSeq): Promise<StepJournalEntry[]> {
    const { rows } = await query<Omit<ProcessRow, 'parent_process_id' | 'deadline_at'>>(
      `SELECT process_id, root_task_id, lease_epoch, state, step_seq, event_seq
         FROM ocp_step_journal
        WHERE process_id = $1 AND ($2::bigint IS NULL OR event_seq > $2)
        ORDER BY event_seq`,
      [id, after ?? null],
      this.runner,
    )
    return rows.map((row) => ({
      ...row,
      step_seq: StepSeq(Number(row.step_seq)),
      event_seq: StepSeq(Number(row.event_seq)),
    }))
  }

  create(input: NewProcess, parent?: Owner): Promise<AgentProcess> {
    return this.write(async (db) => {
      const ancestor = parent && (await lock(db, parent, true))
      const p = createProcess(input, new Date(), ancestor)
      await db.query(
        `WITH created AS (
           INSERT INTO ocp_agent_processes
             (process_id, root_task_id, lease_epoch, parent_process_id, deadline_at, state, step_seq, event_seq)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
           RETURNING process_id, root_task_id, lease_epoch, state, step_seq, event_seq
         )
         INSERT INTO ocp_step_journal (process_id, root_task_id, lease_epoch, state, step_seq, event_seq)
           SELECT process_id, root_task_id, lease_epoch, state, step_seq, event_seq FROM created`,
        [
          p.process_id,
          p.root_task_id,
          p.lease_epoch,
          p.parent_process_id,
          p.deadline_at,
          p.state,
          p.step_seq,
          p.event_seq,
        ],
      )
      return p
    })
  }

  advance(owner: Owner, command: ProcessCommand): Promise<AgentProcess> {
    return this.write(async (db) => {
      const before = await lock(
        db,
        owner,
        command.type === 'transition' && command.state === 'CANCELLED',
      )
      const next = advanceProcess(before, owner, command, new Date())
      await save(db, before, next)
      return next
    })
  }

  registerEffect(owner: Owner, request: EffectRequest): Promise<Registration> {
    return this.write(async (db) => {
      const process = await lock(db, owner)
      const existing = await findIntent(db, owner.process_id, request.effect_id)
      const registration = registerIntent(process, owner, request, new Date(), existing)
      if (!registration.created) return registration
      const e = registration.intent
      const result = await db.query(
        `INSERT INTO ocp_effect_intents
           (effect_id, process_id, root_task_id, lease_epoch, step_seq, capability_ref, status)
         SELECT $1, process_id, root_task_id, lease_epoch, step_seq, $5, 'INTENT'
           FROM ocp_agent_processes
          WHERE process_id = $2 AND lease_epoch = $3 AND step_seq = $4 AND state = 'RUNNING'
            AND (deadline_at IS NULL OR deadline_at > clock_timestamp())
         ON CONFLICT (effect_id) DO NOTHING
         RETURNING effect_id`,
        [e.effect_id, e.process_id, e.lease_epoch, e.step_seq, e.capability_ref],
      )
      // Same-process replays were serialized by lock(); never reuse a different process's UUID.
      if (!result.rows.length) throw new ProcessConflict('Effect registration conflict or deadline')
      return registration
    })
  }

  settleEffect(owner: Owner, id: EffectId, outcome: Outcome): Promise<EffectIntent> {
    return this.write(async (db) => {
      const process = await lock(db, owner)
      const current = await findIntent(db, owner.process_id, id)
      if (!current) throw new ProcessConflict('Effect not found')
      const next = settleIntent(process, owner, current, outcome)
      if (next === current) return current
      const result = await db.query(
        `UPDATE ocp_effect_intents AS e SET status = $4
           FROM ocp_agent_processes AS p
          WHERE e.effect_id = $1 AND e.process_id = $2 AND e.status = 'INTENT'
            AND p.process_id = e.process_id AND p.lease_epoch = $3 AND e.lease_epoch = p.lease_epoch
         RETURNING e.effect_id`,
        [id, owner.process_id, owner.lease_epoch, outcome],
      )
      if (!result.rows.length) throw new ProcessConflict('Effect CAS lost')
      return next
    })
  }
}
