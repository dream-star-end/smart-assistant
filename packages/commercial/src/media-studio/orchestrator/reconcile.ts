// OCV5-591 A2-1a — incremental reconciliation (plan r3 §4): project spent always catches up with the
// provider ledgers. Re-reads what each finished generation actually charged and books the
// difference against payload.booked, so a charge that lands late (an abandoned attempt that settles
// after its task failed) is still counted. Safe on both slots: rows are claimed with SKIP LOCKED.

import type { Pool } from 'pg'

import { grokCharged, workflowQaChargeFor } from '../providers/charges.js'
import type { ProviderRegistry } from '../providers/registry.js'
import { appendStudioEvent } from '../store.js'
import { bookTaskCharge, overBudget } from './budget.js'

export const RECONCILE_INTERVAL_MS = 5 * 60_000
export const RECONCILE_LOOKBACK_DAYS = 30
const BATCH = 100

/** One full pass over the lookback window, a batch per transaction (keyset on task id). */
export async function reconcileCharges(deps: {
  pool: Pool
  providers: ProviderRegistry
}): Promise<number> {
  let changed = 0
  let cursor = '00000000-0000-0000-0000-000000000000'
  for (;;) {
    const { n, last, booked } = await reconcileBatch(deps, cursor)
    changed += booked
    if (n < BATCH || !last) return changed
    cursor = last
  }
}

async function reconcileBatch(
  deps: { pool: Pool; providers: ProviderRegistry },
  after: string,
): Promise<{ n: number; last: string | null; booked: number }> {
  const client = await deps.pool.connect()
  let booked = 0
  try {
    await client.query('BEGIN')
    const rows = await client.query<{
      id: string
      project_id: string
      user_id: string
      exec: string
      provider: string
      take_id: string
      booked: string
      kind: string
    }>(
      `SELECT t.id::text AS id, t.project_id::text AS project_id, p.user_id::text AS user_id,
              t.exec_request_id AS exec, t.payload->>'providerId' AS provider, t.payload->>'takeId' AS take_id,
              COALESCE(t.payload->>'booked', '0') AS booked, t.kind
         FROM studio_tasks t JOIN studio_projects p ON p.id = t.project_id
        WHERE (t.kind IN ('gen', 'qa', 'plan', 'interpret', 'workflow_node')
                OR (t.kind='creative' AND t.payload->>'captionProofStarted'='true')) AND t.status IN ('done', 'failed', 'canceled')
          AND t.updated_at > NOW() - make_interval(days => $1) AND p.deleted_at IS NULL
          AND t.id > $2::uuid
        ORDER BY t.id
        LIMIT $3
        FOR UPDATE OF t SKIP LOCKED`,
      [RECONCILE_LOOKBACK_DAYS, after, BATCH],
    )
    const genUpdates: Array<{ id: string; cost: string }> = []
    const qaUpdates: Array<{ id: string; cost: string }> = []
    const overBudgetProjects = new Set<string>()
    for (const r of rows.rows) {
      // A2-1b-1: a QA task's charge is its Grok call; a generation's is its provider's ledger.
      // OCV5-1520: workflow_node bills via its provider ledger or Grok (qa_inspect).
      if (r.kind === 'workflow_node' && !r.provider) continue
      const qaCharge = r.kind === 'workflow_node' ? workflowQaChargeFor(r.provider) : undefined
      const provider =
        r.kind === 'gen' || (r.kind === 'workflow_node' && !qaCharge)
          ? deps.providers.get(r.provider)
          : undefined
      if ((r.kind === 'gen' || (r.kind === 'workflow_node' && !qaCharge)) && !provider) continue
      // A ledger that cannot be read now is retried on a later pass, never booked as 0.
      const charged = provider
        ? await provider.chargedFor(BigInt(r.user_id), r.exec).catch(() => null)
        : await (qaCharge?.read ?? grokCharged)(deps.pool, BigInt(r.user_id), r.exec).catch(() => null)
      if (charged === null || charged === BigInt(r.booked)) continue
      await bookTaskCharge(client, { id: r.id, projectId: r.project_id }, charged, {
        release: false,
      })
      const costStr = charged.toString()
      if ((r.kind === 'gen' || r.kind === 'workflow_node' || r.kind === 'creative') && r.take_id) {
        genUpdates.push({ id: r.take_id, cost: costStr })
      } else if (r.kind === 'qa') {
        qaUpdates.push({ id: r.take_id, cost: costStr })
      }
      await appendStudioEvent(client, r.project_id, 'charge.reconciled', {
        ...((r.kind === 'gen' || r.kind === 'qa' || r.kind === 'workflow_node') && r.take_id
          ? { takeId: r.take_id }
          : { taskId: r.id }),
        costCredits: costStr,
        message: '按服务账单更新了一笔费用。',
      })
      if (await overBudget(client, r.project_id)) {
        overBudgetProjects.add(r.project_id)
      }
      booked += 1
    }
    if (genUpdates.length > 0) {
      await client.query(
        `UPDATE studio_takes t
            SET cost_credits = u.cost
           FROM unnest($1::uuid[], $2::bigint[]) AS u(id, cost)
          WHERE t.id = u.id`,
        [genUpdates.map((u) => u.id), genUpdates.map((u) => u.cost)],
      )
    }
    if (qaUpdates.length > 0) {
      await client.query(
        `UPDATE studio_takes t
            SET qa = jsonb_set(t.qa, '{costCredits}', to_jsonb(u.cost))
           FROM unnest($1::uuid[], $2::text[]) AS u(id, cost)
          WHERE t.id = u.id AND t.qa IS NOT NULL`,
        [qaUpdates.map((u) => u.id), qaUpdates.map((u) => u.cost)],
      )
    }
    if (overBudgetProjects.size > 0) {
      const paused = await client.query<{ id: string }>(
        `UPDATE studio_projects
            SET status = 'paused',
                settings = settings || '{"pausedReason":"budget"}'::jsonb,
                rev = rev + 1
          WHERE id = ANY($1::uuid[]) AND status = 'running'
          RETURNING id::text AS id`,
        [[...overBudgetProjects]],
      )
      for (const p of paused.rows) {
        await appendStudioEvent(client, p.id, 'budget.exceeded_late', {
          message: '补记费用后超出预算，已暂停。',
        })
      }
    }
    await client.query('COMMIT')
    return { n: rows.rows.length, last: rows.rows.at(-1)?.id ?? null, booked }
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {})
    throw err
  } finally {
    client.release()
  }
}
