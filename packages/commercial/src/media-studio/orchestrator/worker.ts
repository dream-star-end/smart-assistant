// OCV5-591 A2-1a — the studio worker. Runs on both A/B masters: claims due tasks (Muse-affine ones
// only while this process's bridge is online), renews leases while a task runs, aborts a task whose
// lease is lost or that exceeds the hard timeout, and advances the project after every task.

import { randomBytes } from 'node:crypto'
import type { Pool } from 'pg'

import type { Logger } from '../../logging/logger.js'
import { STUDIO_TASK_HARD_TIMEOUT_MS } from '../providers/charges.js'
import { type StudioTask, claimStudioTasks, renewStudioTask } from '../queue.js'
import { appendStudioEvent } from '../store.js'
import { type AdvanceDeps, advanceProject } from './advance.js'
import type { ComposeRunnerLike } from './compose.js'
import { type ExecuteDeps, LeaseLostError, executeTask } from './execute.js'
import { RECONCILE_INTERVAL_MS, reconcileCharges } from './reconcile.js'

export const WORKER_POLL_MS = 2_000
export const WORKER_IDLE_MS = 10_000
export const MAX_RUNNING_PER_PROCESS = 8
const RENEW_EVERY_MS = 30_000
const SWEEP_EVERY_MS = 30_000
const MUSE_TASK_CEILING_MS = 45 * 60_000 // limit-registered: studio.worker.muse_task_ceiling_ms
const MUSE_SETTLE_GRACE_MS = 5 * 60_000 // limit-registered: studio.worker.muse_settle_grace_ms
const COMPOSE_TASK_CEILING_MS = 35 * 60_000 // limit-registered: studio.worker.compose_task_ceiling_ms

/** The claim has one absolute deadline, not a fresh allowance for each poll or retry.
 * Only long-running Muse bridge tasks and local FFmpeg compose tasks need room beyond 10 minutes
 * (the compose sandbox still enforces its own scaled per-render timeout). */
export function studioTaskWatchdog(ac: AbortController, museLifetimeMs?: number) {
  const startedAt = Date.now()
  const expire = () => ac.abort(new Error('studio task timed out'))
  let hard = setTimeout(expire, STUDIO_TASK_HARD_TIMEOUT_MS)
  return {
    onProviderStart(affinity: string | null) {
      if (ac.signal.aborted) return
      const budget = affinity === 'muse'
        ? Math.min(MUSE_TASK_CEILING_MS, Math.max(STUDIO_TASK_HARD_TIMEOUT_MS,
            (museLifetimeMs ?? MUSE_TASK_CEILING_MS) + MUSE_SETTLE_GRACE_MS))
        : affinity === 'compose'
          ? COMPOSE_TASK_CEILING_MS
          : STUDIO_TASK_HARD_TIMEOUT_MS
      clearTimeout(hard)
      hard = setTimeout(expire, Math.max(0, budget - (Date.now() - startedAt)))
    },
    dispose: () => clearTimeout(hard),
  }
}

export interface WorkerDeps extends ExecuteDeps, AdvanceDeps {
  /** Both sides read the sandbox; the executor needs the full runner. */
  compose?: ComposeRunnerLike
  pool: Pool
  museOnline: () => boolean
  museLifetimeMs?: number
  log: Logger
  slot: string
  pollMs?: number
  idleMs?: number
}

export class StudioWorker {
  readonly owner: string
  private running = new Set<Promise<void>>()
  private active = false
  private stopped = true
  private runGen = 0
  private inFlightClaim: Promise<void> | undefined
  private loopTimer: NodeJS.Timeout | undefined
  private timers: NodeJS.Timeout[] = []

  constructor(private readonly deps: WorkerDeps) {
    this.owner = `${deps.slot}:${process.pid}:${randomBytes(3).toString('hex')}`
  }

  isRunning(): boolean {
    return this.active
  }

  start(): void {
    if (this.active) return
    this.active = true
    this.stopped = false
    const gen = ++this.runGen
    const pollMs = this.deps.pollMs ?? WORKER_POLL_MS
    const idleMs = this.deps.idleMs ?? WORKER_IDLE_MS
    const loop = async () => {
      if (this.stopped || this.runGen !== gen) return
      let next = idleMs
      const claimPass = (async () => {
        try {
          const free = MAX_RUNNING_PER_PROCESS - this.running.size
          if (free > 0) {
            const tasks = await claimStudioTasks(this.deps.pool, {
              owner: this.owner,
              limit: Math.min(4, free),
              museOnline: this.deps.museOnline(),
            })
            for (const t of tasks) this.track(this.run(t))
            if (tasks.length) next = pollMs
          } else {
            next = pollMs
          }
        } catch (err) {
          this.deps.log.warn('studio_claim_failed', { err: err as Error })
        }
      })()
      this.inFlightClaim = claimPass
      try {
        await claimPass
      } finally {
        if (this.inFlightClaim === claimPass) this.inFlightClaim = undefined
      }
      if (!this.stopped && this.runGen === gen) {
        this.loopTimer = setTimeout(() => void loop(), next)
        this.loopTimer.unref()
      }
    }
    void loop()
    const sweep = setInterval(() => {
      if (!this.stopped && this.runGen === gen) void this.sweep()
    }, SWEEP_EVERY_MS)
    const recon = setInterval(() => {
      if (this.stopped || this.runGen !== gen) return
      void reconcileCharges(this.deps).catch((err) =>
        this.deps.log.warn('studio_reconcile_failed', { err: err as Error }),
      )
    }, RECONCILE_INTERVAL_MS)
    sweep.unref()
    recon.unref()
    this.timers.push(sweep, recon)
  }

  /** Stop claiming; give in-flight tasks a moment, the rest expire to the other slot. */
  async stop(graceMs = 30_000): Promise<void> {
    this.active = false
    this.stopped = true
    this.runGen++
    if (this.loopTimer) {
      clearTimeout(this.loopTimer)
      this.loopTimer = undefined
    }
    for (const t of this.timers) clearInterval(t)
    this.timers = []
    if (!this.inFlightClaim && this.running.size === 0) return
    const waitAll = async () => {
      if (this.inFlightClaim) await Promise.allSettled([this.inFlightClaim])
      if (this.running.size > 0) await Promise.allSettled([...this.running])
    }
    let graceTimer: NodeJS.Timeout | undefined
    try {
      await Promise.race([
        waitAll(),
        new Promise<void>((r) => {
          graceTimer = setTimeout(r, graceMs)
          graceTimer.unref()
        }),
      ])
    } finally {
      if (graceTimer) clearTimeout(graceTimer)
    }
  }

  private track(p: Promise<void>) {
    this.running.add(p)
    void p.finally(() => this.running.delete(p))
  }

  private async run(task: StudioTask): Promise<void> {
    const ac = new AbortController()
    const deadline = studioTaskWatchdog(ac, this.deps.museLifetimeMs)
    const renew = setInterval(() => {
      void renewStudioTask(this.deps.pool, task)
        .then((ok) => {
          if (!ok) ac.abort(new LeaseLostError())
        })
        .catch(() => {})
    }, RENEW_EVERY_MS)
    try {
      await executeTask({ ...this.deps, onProviderStart: deadline.onProviderStart }, task, ac.signal)
    } catch (err) {
      if (!(err instanceof LeaseLostError)) {
        this.deps.log.warn('studio_task_failed', {
          taskId: task.id,
          kind: task.kind,
          err: err as Error,
        })
      }
    } finally {
      deadline.dispose()
      clearInterval(renew)
    }
    await this.advance(task.projectId)
  }

  /** Advance now; if another process holds the project's lock, try once more shortly. */
  async advance(projectId: string): Promise<void> {
    try {
      if (!(await advanceProject(this.deps, projectId))) {
        setTimeout(() => void advanceProject(this.deps, projectId).catch(() => {}), 2_000).unref()
      }
    } catch (err) {
      this.deps.log.warn('studio_advance_failed', { projectId, err: err as Error })
    }
  }

  /** Safety net: projects in an active state with no recent event get another pass. */
  private async sweep(): Promise<void> {
    try {
      const r = await this.deps.pool.query<{ id: string }>(
        `SELECT p.id::text AS id FROM studio_projects p
          WHERE p.deleted_at IS NULL AND p.status IN ('planning', 'running', 'composing')
            AND NOT EXISTS (SELECT 1 FROM studio_events e WHERE e.project_id = p.id AND e.ts > NOW() - INTERVAL '2 minutes')
          LIMIT 20`,
      )
      for (const row of r.rows) await this.advance(row.id)
      // Reclaim orphaned DAG nodes stuck in queued/running for >5 minutes with no active task.
      const orphans = await this.deps.pool.query<{ project_id: string; id: string }>(
        `UPDATE studio_workflow_nodes n
            SET status = 'failed',
                progress = 0,
                progress_label = '任务已失效',
                last_error = 'ORPHAN_NODE_TIMEOUT: 节点超过 5 分钟无活跃后台任务，已自动回收',
                updated_at = NOW()
          WHERE n.status IN ('queued', 'running')
            AND n.updated_at < NOW() - INTERVAL '5 minutes'
            AND NOT EXISTS (
              SELECT 1 FROM studio_tasks t
               WHERE t.project_id = n.project_id
                 AND t.kind = 'workflow_node'
                 AND t.status IN ('queued', 'leased')
                 AND (
                   t.payload->>'nodeId' = n.id::text
                   OR (jsonb_typeof(t.payload->'cascadeIds') = 'array' AND t.payload->'cascadeIds' ? n.id::text)
                 )
            )
         RETURNING n.project_id::text AS project_id, n.id::text AS id`,
      )
      for (const row of orphans.rows) {
        await appendStudioEvent(this.deps.pool, row.project_id, 'workflow.node_status', {
          nodeId: row.id,
          status: 'failed',
          progress: 0,
          progressLabel: '任务已失效',
          error: 'ORPHAN_NODE_TIMEOUT: 节点超过 5 分钟无活跃后台任务，已自动回收',
        }).catch(() => {})
      }
      // Reclaim stale streaming director turns left behind by rolling restarts or lost SSE connections.
      await this.deps.pool
        .query(
          `UPDATE studio_director_turns
              SET status = 'failed', updated_at = NOW()
            WHERE status = 'streaming' AND updated_at < NOW() - INTERVAL '15 minutes'`,
        )
        .catch(() => {})
    } catch (err) {
      this.deps.log.warn('studio_sweep_failed', { err: err as Error })
    }
  }
}
