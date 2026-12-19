/**
 * OCP-02 Agent Process Kernel & Step Journal hot-path lifecycle bridge.
 *
 * Mirrors `turn_dispatches` transitions into `ocp_agent_processes` + `ocp_step_journal`
 * via `AgentProcessStore` without blocking or aborting the primary chat transaction:
 * - Pool callers run asynchronously on a per-dispatch FIFO queue in an isolated tx.
 * - Transaction-bound `PoolClient` callers run inline under `SAVEPOINT ocp02_lifecycle`.
 * - Decoupled listeners receive OCP-07 `process.transition` events after persistence.
 */
import { createHash } from 'node:crypto'
import { type AgentProcessState, LeaseEpoch, ProcessId, RootTaskId } from '@openclaude/protocol/ocp'
import type { QueryRunner } from '../db/queries.js'
import { rootLogger } from '../logging/logger.js'
import { emitRuntimeProcessTransition } from '../observability/runtimeEventBus.js'
import { type AgentProcess, ProcessConflict, isTerminal } from './agentProcessKernel.js'
import { AgentProcessStore } from './agentProcessStore.js'
import {
  type DispatchOutcome,
  type Queryable,
  type TransactionalPoolLike,
  type TurnDispatchRow,
  isTransactionalPool,
} from './turnDispatchAdmitHelpers.js'

export interface OcpProcessTransitionEvent {
  kind: 'process.transition'
  processId: ProcessId
  fromState: AgentProcessState
  toState: AgentProcessState
  leaseEpoch: LeaseEpoch
  reason?: string
}
export type OcpProcessTransitionListener = (event: OcpProcessTransitionEvent) => void
export interface OcpProcessHookStats {
  readonly attempted: number
  readonly succeeded: number
  readonly failed: number
}

export const LEGACY_DISPATCH_SUNSET_CONTRACT = Object.freeze({
  schemaVersion: 1 as const,
  legacySurface: 'turn_dispatches',
  replacementAuthority: 'ocp_agent_processes + ocp_step_journal',
  expiresAfter: '2027-01-17',
  dualWriteMode: 'shadow_authoritative' as const,
  owner: 'commercial-dispatch',
})

export interface LegacyDispatchSunsetStatus {
  readonly contract: typeof LEGACY_DISPATCH_SUNSET_CONTRACT
  readonly expired: boolean
  readonly daysRemaining: number
  readonly hookStats: OcpProcessHookStats
  readonly parityOk: boolean
}
export type OcpAdmittedDispatchRow = Pick<
  TurnDispatchRow,
  'dispatchId' | 'userId' | 'sessionId' | 'agentId' | 'leaseEpoch'
> & { takeover?: boolean }
export interface OcpAcceptedDispatchInput {
  dispatchId: string
  leaseEpoch: number
  containerId?: number | null
}
export interface OcpTerminalDispatchInput {
  dispatchId: string
  expectedEpoch?: number
  outcome: DispatchOutcome
  failureCode?: string | null
  resolution?: string | null
}
export interface OcpManualReconcileDispatchInput {
  dispatchId: string
  reason: string
  expectedEpoch?: number
}
export interface OcpStaleReconcileResult {
  readonly scanned: number
  readonly transitioned: number
  readonly skipped: number
}

const UUID_RE = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/
const ocpLog = rootLogger.child({ component: 'ocp-process-lifecycle' })
const transitionListeners = new Set<OcpProcessTransitionListener>()
const pendingPoolChains = new Map<string, Promise<void>>()
const hookStats = { attempted: 0, succeeded: 0, failed: 0 }

export function registerOcpProcessTransitionListener(listener: OcpProcessTransitionListener): () => void {
  transitionListeners.add(listener)
  return () => { transitionListeners.delete(listener) }
}

export function getOcpProcessHookStats(): OcpProcessHookStats {
  return { ...hookStats }
}

const SUNSET_DAY_MS = 86_400_000

export function getLegacyDispatchSunsetStatus(nowIso?: string): LegacyDispatchSunsetStatus {
  const nowMs = nowIso === undefined ? Date.now() : Date.parse(nowIso)
  if (!Number.isFinite(nowMs)) {
    throw new RangeError(`Invalid nowIso timestamp: ${String(nowIso)}`)
  }
  const todayUtcMs = Date.parse(`${new Date(nowMs).toISOString().slice(0, 10)}T00:00:00.000Z`)
  const expiresAfterMs = Date.parse(`${LEGACY_DISPATCH_SUNSET_CONTRACT.expiresAfter}T00:00:00.000Z`)
  const diffDays = Math.round((expiresAfterMs - todayUtcMs) / SUNSET_DAY_MS)
  const currentStats = getOcpProcessHookStats()
  return {
    contract: LEGACY_DISPATCH_SUNSET_CONTRACT,
    expired: diffDays < 0,
    daysRemaining: Math.max(0, diffDays),
    hookStats: currentStats,
    parityOk: currentStats.failed === 0,
  }
}

export async function flushOcpProcessHooksForTest(): Promise<void> {
  while (pendingPoolChains.size > 0) await Promise.allSettled([...pendingPoolChains.values()])
}

export function _resetOcpProcessHooksForTest(): void {
  hookStats.attempted = 0
  hookStats.succeeded = 0
  hookStats.failed = 0
  transitionListeners.clear()
  pendingPoolChains.clear()
}

export function mapDispatchOutcomeToProcessState(outcome: DispatchOutcome): 'COMPLETED' | 'FAILED' | 'CANCELLED' {
  if (outcome === 'completed') return 'COMPLETED'
  if (outcome === 'interrupted' || outcome === 'not_accepted') return 'CANCELLED'
  return 'FAILED'
}

function toRootTaskId(dispatchId: string): RootTaskId {
  const lower = dispatchId.toLowerCase()
  if (UUID_RE.test(lower)) return RootTaskId(lower)
  const h = createHash('sha256').update(dispatchId).digest('hex')
  return RootTaskId(`${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`)
}

function toLeaseEpoch(epoch?: number | null): LeaseEpoch {
  const n = epoch == null || !Number.isFinite(epoch) ? 1 : Math.max(1, Math.trunc(epoch))
  return LeaseEpoch(String(n))
}

function makeEvent(
  processId: ProcessId,
  fromState: AgentProcessState,
  toState: AgentProcessState,
  leaseEpoch: LeaseEpoch,
  reason?: string,
): OcpProcessTransitionEvent {
  return reason === undefined
    ? { kind: 'process.transition', processId, fromState, toState, leaseEpoch }
    : { kind: 'process.transition', processId, fromState, toState, leaseEpoch, reason }
}

function notifyTransitionListeners(events: readonly OcpProcessTransitionEvent[]): void {
  if (events.length === 0) return
  const snapshot = [...transitionListeners]
  for (const event of events) {
    emitRuntimeProcessTransition({
      processId: event.processId,
      fromState: event.fromState,
      toState: event.toState,
      leaseEpoch: event.leaseEpoch,
      ...(event.reason === undefined ? {} : { reason: event.reason }),
    })
    for (const listener of snapshot) {
      try {
        listener(event)
      } catch (err) {
        ocpLog.warn('ocp process transition listener failed', {
          processId: event.processId, toState: event.toState, err,
        })
      }
    }
  }
}

async function runInOcpTx<T>(q: Queryable, work: (store: AgentProcessStore) => Promise<T>): Promise<T> {
  if (isTransactionalPool(q)) {
    const client = await q.connect()
    let committed = false
    try {
      await client.query('BEGIN')
      const out = await work(new AgentProcessStore(client as unknown as QueryRunner))
      await client.query('COMMIT')
      committed = true
      return out
    } catch (err) {
      if (!committed) await client.query('ROLLBACK').catch(() => undefined)
      throw err
    } finally {
      client.release()
    }
  }
  let hasSavepoint = false
  try {
    await q.query('SAVEPOINT ocp02_lifecycle')
    hasSavepoint = true
  } catch (spErr) {
    const code = (spErr as { code?: string } | null)?.code
    if (code && code !== '25P01' && code !== '42601') throw spErr
  }
  try {
    const out = await work(new AgentProcessStore(q as unknown as QueryRunner))
    if (hasSavepoint) await q.query('RELEASE SAVEPOINT ocp02_lifecycle').catch(() => undefined)
    return out
  } catch (err) {
    if (hasSavepoint) {
      await q.query('ROLLBACK TO SAVEPOINT ocp02_lifecycle').catch(() => undefined)
      await q.query('RELEASE SAVEPOINT ocp02_lifecycle').catch(() => undefined)
    }
    throw err
  }
}

function isRetryableOcpConflict(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false
  if (err instanceof ProcessConflict) return true
  const e = err as { name?: string; code?: string }
  return e.name === 'ProcessConflict' || e.code === '23505' || e.code === '40001'
}

async function runHookDetailed(
  op: string,
  dispatchId: string,
  fn: () => Promise<OcpProcessTransitionEvent[]>,
): Promise<{ ok: boolean; transitioned: boolean }> {
  hookStats.attempted += 1
  try {
    let events: OcpProcessTransitionEvent[]
    try {
      events = await fn()
    } catch (firstErr) {
      if (!isRetryableOcpConflict(firstErr)) throw firstErr
      // Re-read committed state once so concurrent accepted/terminal hooks never drop terminal state.
      events = await fn()
    }
    hookStats.succeeded += 1
    notifyTransitionListeners(events)
    return { ok: true, transitioned: events.length > 0 }
  } catch (err) {
    hookStats.failed += 1
    ocpLog.warn('ocp process lifecycle hook degraded', { op, dispatchId, err })
    return { ok: false, transitioned: false }
  }
}

async function runHook(
  op: string,
  dispatchId: string,
  fn: () => Promise<OcpProcessTransitionEvent[]>,
): Promise<boolean> {
  return (await runHookDetailed(op, dispatchId, fn)).ok
}

async function advanceToState(
  store: AgentProcessStore,
  initial: AgentProcess,
  targetState: AgentProcessState,
  reason: string,
  expectedEpoch?: number,
): Promise<OcpProcessTransitionEvent[]> {
  let current = initial
  if (isTerminal(current.state)) return []
  if (expectedEpoch !== undefined) {
    const targetEpoch = toLeaseEpoch(expectedEpoch)
    if (BigInt(targetEpoch) < BigInt(current.lease_epoch)) return []
    if (BigInt(targetEpoch) > BigInt(current.lease_epoch)) {
      current = await store.advance(current, { type: 'takeover', lease_epoch: targetEpoch })
    }
  }
  if (current.state === targetState) return []

  const emitted: OcpProcessTransitionEvent[] = []
  const needsRunningBridge =
    (current.state === 'CREATED' && targetState !== 'RUNNING' && targetState !== 'CANCELLED') ||
    (current.state === 'SUSPENDED' && targetState === 'WAITING_HUMAN')
  if (needsRunningBridge) {
    const fromState = current.state
    current = await store.advance(current, { type: 'transition', state: 'RUNNING' })
    emitted.push(makeEvent(current.process_id, fromState, 'RUNNING', current.lease_epoch, 'implicit_running'))
  }
  const fromState = current.state
  const next = await store.advance(current, { type: 'transition', state: targetState })
  emitted.push(makeEvent(next.process_id, fromState, next.state, next.lease_epoch, reason))
  return emitted
}

export function recordOcpDispatchAdmitted(q: Queryable, row: OcpAdmittedDispatchRow): Promise<boolean> {
  return runHook('admitted', row.dispatchId, () =>
    runInOcpTx(q, async (store) => {
      const processId = ProcessId(row.dispatchId)
      const leaseEpoch = toLeaseEpoch(row.leaseEpoch)
      const existing = await store.get(processId)
      if (!existing) {
        const created = await store.create({
          process_id: processId,
          root_task_id: toRootTaskId(row.dispatchId),
          lease_epoch: leaseEpoch,
        })
        return [makeEvent(created.process_id, 'CREATED', 'CREATED', created.lease_epoch, 'admitted')]
      }
      if (isTerminal(existing.state) || BigInt(leaseEpoch) <= BigInt(existing.lease_epoch)) return []
      const taken = await store.advance(existing, { type: 'takeover', lease_epoch: leaseEpoch })
      return [makeEvent(taken.process_id, existing.state, taken.state, taken.lease_epoch, 'takeover')]
    }),
  )
}

function runAcceptedHook(q: Queryable, input: OcpAcceptedDispatchInput): Promise<{ ok: boolean; transitioned: boolean }> {
  return runHookDetailed('accepted', input.dispatchId, () =>
    runInOcpTx(q, async (store) => {
      const current = await store.get(ProcessId(input.dispatchId))
      if (!current) return []
      const reason = input.containerId != null ? `accepted:container=${input.containerId}` : 'accepted'
      return advanceToState(store, current, 'RUNNING', reason, input.leaseEpoch)
    }),
  )
}

function runTerminalHook(q: Queryable, input: OcpTerminalDispatchInput): Promise<{ ok: boolean; transitioned: boolean }> {
  return runHookDetailed('terminal', input.dispatchId, () =>
    runInOcpTx(q, async (store) => {
      const current = await store.get(ProcessId(input.dispatchId))
      if (!current) return []
      const targetState = mapDispatchOutcomeToProcessState(input.outcome)
      return advanceToState(store, current, targetState, input.resolution ?? input.failureCode ?? input.outcome, input.expectedEpoch)
    }),
  )
}

function runManualReconcileHook(
  q: Queryable,
  input: OcpManualReconcileDispatchInput,
): Promise<{ ok: boolean; transitioned: boolean }> {
  return runHookDetailed('manual_reconcile', input.dispatchId, () =>
    runInOcpTx(q, async (store) => {
      const current = await store.get(ProcessId(input.dispatchId))
      if (!current) return []
      return advanceToState(store, current, 'WAITING_HUMAN', input.reason, input.expectedEpoch)
    }),
  )
}

export async function recordOcpDispatchAccepted(q: Queryable, input: OcpAcceptedDispatchInput): Promise<boolean> {
  return (await runAcceptedHook(q, input)).ok
}

export async function recordOcpDispatchTerminal(q: Queryable, input: OcpTerminalDispatchInput): Promise<boolean> {
  return (await runTerminalHook(q, input)).ok
}

export async function recordOcpDispatchManualReconcile(
  q: Queryable,
  input: OcpManualReconcileDispatchInput,
): Promise<boolean> {
  return (await runManualReconcileHook(q, input)).ok
}

interface StaleOcpDispatchRow {
  dispatch_id: string
  status: string
  outcome: DispatchOutcome | null
  failure_code: string | null
  conflict_reason: string | null
  resolution: string | null
  lease_epoch: string
  accepted_at: Date | string | null
  agent_container_id: string | null
  ocp_state: AgentProcessState
}

async function reconcileSingleStaleOcpRow(
  pool: TransactionalPoolLike,
  r: StaleOcpDispatchRow,
): Promise<boolean> {
  if (r.status === 'terminal' && r.outcome === null) return false
  const epoch = Number(r.lease_epoch)
  let allOk = true
  let anyTransitioned = false
  if (r.ocp_state === 'CREATED' && (r.accepted_at !== null || r.status === 'accepted')) {
    const acc = await runAcceptedHook(pool, {
      dispatchId: r.dispatch_id,
      leaseEpoch: epoch,
      containerId: r.agent_container_id === null ? null : Number(r.agent_container_id),
    })
    allOk = allOk && acc.ok
    anyTransitioned = anyTransitioned || acc.transitioned
  }
  if (r.status === 'terminal' && r.outcome !== null) {
    const term = await runTerminalHook(pool, {
      dispatchId: r.dispatch_id,
      expectedEpoch: epoch,
      outcome: r.outcome,
      failureCode: r.failure_code,
      resolution: r.resolution,
    })
    allOk = allOk && term.ok
    anyTransitioned = anyTransitioned || term.transitioned
  } else if (r.status === 'manual_reconcile') {
    const mr = await runManualReconcileHook(pool, {
      dispatchId: r.dispatch_id,
      expectedEpoch: epoch,
      reason: r.conflict_reason ?? 'reconciled',
    })
    allOk = allOk && mr.ok
    anyTransitioned = anyTransitioned || mr.transitioned
  }
  return allOk && anyTransitioned
}

export async function reconcileStaleOcpProcesses(
  pool: TransactionalPoolLike,
  opts?: { limit?: number },
): Promise<OcpStaleReconcileResult> {
  const rawLimit = opts?.limit ?? 100
  const batchSize = Number.isFinite(rawLimit) ? Math.max(1, Math.trunc(rawLimit)) : 100
  let rows: StaleOcpDispatchRow[]
  try {
    const res = await pool.query<StaleOcpDispatchRow>(
      `/* ocp02:reconcile-stale-processes */
       SELECT d.dispatch_id::text, d.status, d.outcome, d.failure_code, d.conflict_reason,
              d.resolution, d.lease_epoch::text, d.accepted_at, d.agent_container_id::text,
              p.state AS ocp_state
         FROM ocp_agent_processes p
         JOIN turn_dispatches d ON d.dispatch_id::text = p.process_id
        WHERE p.state NOT IN ('COMPLETED', 'FAILED', 'CANCELLED')
          AND (
            (p.state = 'CREATED' AND d.status IN ('accepted', 'terminal', 'manual_reconcile'))
            OR (p.state IN ('RUNNING', 'SUSPENDED', 'WAITING_HUMAN') AND d.status = 'terminal')
            OR (p.state IN ('RUNNING', 'SUSPENDED') AND d.status = 'manual_reconcile')
          )
        ORDER BY d.admitted_at ASC
        LIMIT $1`,
      [batchSize],
    )
    rows = res.rows
  } catch (err) {
    if ((err as { code?: string } | null)?.code === '42P01') {
      return { scanned: 0, transitioned: 0, skipped: 0 }
    }
    throw err
  }
  let transitioned = 0
  let skipped = 0
  for (const r of rows) {
    if (await reconcileSingleStaleOcpRow(pool, r)) transitioned += 1
    else skipped += 1
  }
  return { scanned: rows.length, transitioned, skipped }
}

export function dispatchOcpLifecycle(
  q: Queryable,
  dispatchId: string,
  run: () => Promise<boolean>,
): Promise<void> | void {
  if (!isTransactionalPool(q)) return run().then(() => undefined)
  const prev = pendingPoolChains.get(dispatchId) ?? Promise.resolve()
  const next = prev
    .then(() => run())
    .then(() => undefined, () => undefined)
    .finally(() => {
      if (pendingPoolChains.get(dispatchId) === next) pendingPoolChains.delete(dispatchId)
    })
  pendingPoolChains.set(dispatchId, next)
}
