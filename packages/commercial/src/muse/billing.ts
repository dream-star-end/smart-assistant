// Muse media bridge — per-job credits (OCV5-574, commercial).
//
// Prices are whole credits per job (the 积分 the UI shows = cost_credits): user decision
// 2026-10-22, video 50 and image 10. Admission only checks that the balance covers this job plus
// the account's other open jobs; nothing is held. The charge happens once, when a job succeeds,
// in the same transaction that records the success on its muse_media_jobs row, so a row is never
// charged without being succeeded or succeeded without being charged. Failed, cancelled, timed-out
// or orphaned jobs are never charged, so there is nothing to refund.

import type { Pool } from 'pg'
import type { MuseFence } from './durable.js'

import { MuseError, type MuseKind } from './protocol.js'

export interface MuseSettleInput {
  fence?: MuseFence
  jobId: string
  userId: string
  kind: MuseKind
  price: bigint
  files: Array<{ mime: string; bytes: number; sha256: string }>
  artifactIds: string[]
  snapshotId: string | null
}

export interface MuseSettleResult {
  ledgerId: bigint | null
  debitedCredits: bigint | null
  clamped: boolean
}

export interface MuseBilling {
  /** Credits a successful job of this kind costs; 0n = not billed. */
  price(kind: MuseKind): bigint
  /** Throws MuseError 402 MUSE_INSUFFICIENT_CREDITS when the spendable balance is below `required`. */
  ensureBalance(userId: string, required: bigint): Promise<void>
  /** Marks the running row succeeded and charges it, atomically. Throws when the row is no longer running. */
  settle(input: MuseSettleInput): Promise<MuseSettleResult>
  /** After settle threw: whether that transaction committed anyway (a lost COMMIT reply). Waits
   * (row lock, at most 30 s) for a settle still in flight; throws when it cannot tell. */
  outcome(jobId: string): Promise<{ charged: boolean; debitedCredits: bigint | null }>
}

export const MUSE_PRICE_SOURCE =
  'OCV5-574 user decision 2026-10-22: video 50, image 10 credits per job'

interface MuseSettlementPort {
  spendable(userId: string): Promise<bigint>
  spendTwoBucket: typeof import('../billing/spend.js').spendTwoBucket
  resolveOrgBillingContext: typeof import('../org/orgBilling.js').resolveOrgBillingContext
}

export function createMuseJobLedger(
  pool: Pool,
  prices: Readonly<Record<MuseKind, number>>,
  { spendable, spendTwoBucket, resolveOrgBillingContext }: MuseSettlementPort,
): MuseBilling {
  return {
    price(kind) {
      return BigInt(prices[kind] ?? 0)
    },

    async ensureBalance(userId, required) {
      if (required <= 0n) return
      const balance = await spendable(userId)
      if (balance < required) {
        throw new MuseError(
          402,
          'MUSE_INSUFFICIENT_CREDITS',
          `insufficient credits: balance=${balance} required=${required}`,
        )
      }
    },

    async settle(input) {
      const client = await pool.connect()
      try {
        await client.query('BEGIN')
        // Bounded, so a job can only be "being charged" for so long (the hub and oc-muse wait for it).
        await client.query("SET LOCAL statement_timeout = '60s'")
        const snapshot = {
          provider: 'muse',
          kind: input.kind,
          unit: 'job',
          cost_credits: input.price.toString(),
          source: MUSE_PRICE_SOURCE,
          captured_at: new Date().toISOString(),
        }
        const done = await client.query(
          `UPDATE muse_media_jobs
              SET status = 'succeeded', error_code = NULL, upstream_error_code = NULL, files = $3,
                  muse_artifact_ids = $4, muse_snapshot_id = $5, finished_at = NOW(),
                  cost_credits = $6, price_snapshot = $7
            WHERE id = $1 AND user_id = $2 AND status = 'running'
              AND (NOT $8::boolean OR (lease_owner = $9 AND durable->>'nonce' = $10 AND lease_until > NOW()))
            RETURNING id`,
          [
            input.jobId,
            input.userId,
            JSON.stringify(input.files),
            input.artifactIds,
            input.snapshotId,
            input.price.toString(),
            JSON.stringify(snapshot),
            Boolean(input.fence),
            input.fence?.owner ?? null,
            input.fence?.nonce ?? null,
          ],
        )
        if (done.rowCount !== 1) throw new Error('MUSE_JOB_NOT_RUNNING')
        // org 归属(0112):billing_enabled 的成员先扣 org 钱包,与 MiniMax 媒体计费同一条路径。
        const orgCtx = await resolveOrgBillingContext(client, BigInt(input.userId))
        const spend = await spendTwoBucket(client, {
          userId: input.userId,
          amount: input.price,
          reason: 'muse_media',
          ref: { type: 'muse_media_job', id: input.jobId },
          memo: `muse ${input.kind} cost=${input.price}`,
          orgId: orgCtx?.billingEnabled ? orgCtx.orgId : undefined,
          monthlyOrgBudget: orgCtx?.billingEnabled ? orgCtx.monthlyOrgBudget : undefined,
        })
        await client.query(
          'UPDATE muse_media_jobs SET ledger_id = $2, debited_credits = $3 WHERE id = $1',
          [input.jobId, spend.primaryLedgerId?.toString() ?? null, spend.debited.toString()],
        )
        await client.query('COMMIT')
        return {
          ledgerId: spend.primaryLedgerId,
          debitedCredits: spend.debited,
          clamped: spend.clamped,
        }
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {})
        throw err
      } finally {
        client.release()
      }
    },

    outcome: jobId => readSettlementOutcome(pool, jobId),
  }
}

async function readSettlementOutcome(pool: Pool, jobId: string): ReturnType<MuseBilling['outcome']> {
  // Lock the row: a settle transaction that is still finishing (its COMMIT reply lost) holds
  // it until it commits or rolls back, so what this reads afterwards is final. A plain read
  // could see `running` and the commit land a moment later.
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    await client.query("SET LOCAL lock_timeout = '30s'")
    const r = await client.query<{
      status: string
      cost: string | null
      debited: string | null
    }>(
      `SELECT status, cost_credits::text AS cost, debited_credits::text AS debited
         FROM muse_media_jobs WHERE id = $1 FOR UPDATE`,
      [jobId],
    )
    await client.query('COMMIT')
    const row = r.rows[0]
    const charged = row?.status === 'succeeded' && row.cost !== null
    return {
      charged,
      debitedCredits: charged && row!.debited !== null ? BigInt(row!.debited) : null,
    }
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {})
    throw err
  } finally {
    client.release()
  }
}
