// Google Flow media bridge — atomic per-job credit billing (OCV5-1206).
//
// Policy (user decision 2026-12-11):
//   - Video: 1 Google Flow credit = 10 platform credits (OC_FLOW_CREDIT_MULTIPLIER, default 10).
//   - Image: fixed 10 platform credits/image (OC_FLOW_PRICE_IMAGE_CREDITS, default 10).
//   - Admission checks total spendable balance covers this quote + user's open Flow jobs;
//     nothing is held upfront.
//   - Charge executes once, atomically in the same PG transaction that transitions the job
//     to `succeeded`, via resolveOrgBillingContext + spendTwoBucket (org_period -> org_wallet
//     -> period -> wallet). Failed, cancelled, timed-out, or orphaned jobs are NEVER charged.

import type { Pool } from 'pg'

import type { spendTwoBucket as SpendBuckets } from '../billing/spend.js'
import { rootLogger } from '../logging/logger.js'
import type { resolveOrgBillingContext as ResolveBillingContext } from '../org/orgBilling.js'
import {
  FlowError,
  type FlowKind,
  type FlowPricingConfig,
  computeSettledPlatformCredits,
  estimateFlowJobQuote,
} from './protocol.js'
import type { FlowFileRecord } from './store.js'

export const FLOW_PRICE_SOURCE =
  'OCV5-1206 user decision 2026-12-11: 1 Flow credit = 10 platform credits; image fixed 10 credits/image'

export interface FlowSettleInput {
  jobId: string
  userId: string
  kind: FlowKind
  mode?: import('./protocol.js').FlowMode
  model: string
  durationSec: number | null
  reportedFlowCredits: number | null
  estimatedFlowCredits: number
  files: FlowFileRecord[]
  flowMediaIds: string[]
  flowProjectId: string | null
}

export interface FlowSettleResult {
  flowCredits: number
  costCredits: bigint
  debitedCredits: bigint | null
  ledgerId: bigint | null
  clamped: boolean
}

export interface FlowBilling {
  readonly pricing: FlowPricingConfig
  quote(input: { kind: FlowKind; model?: string | null; durationSec?: number | null }): {
    estimatedFlowCredits: number
    estimatedPlatformCredits: bigint
  }
  ensureBalance(userId: string, required: bigint): Promise<void>
  settle(input: FlowSettleInput): Promise<FlowSettleResult>
  outcome(jobId: string): Promise<{
    charged: boolean
    costCredits: bigint | null
    debitedCredits: bigint | null
  }>
}

export function createFlowBilling(
  pool: Pool,
  pricing: FlowPricingConfig,
  deps: {
    spendable: (userId: string) => Promise<bigint>
    resolveOrgBillingContext: typeof ResolveBillingContext
    spendTwoBucket: typeof SpendBuckets
  },
): FlowBilling {
  const { spendable, resolveOrgBillingContext, spendTwoBucket } = deps
  const log = rootLogger.child({ subsys: 'flowBilling' })

  return {
    pricing,

    quote(input) {
      return estimateFlowJobQuote(input, pricing)
    },

    async ensureBalance(userId, required) {
      if (required <= 0n) return
      const balance = await spendable(userId)
      if (balance < required) {
        throw new FlowError(
          402,
          'FLOW_INSUFFICIENT_CREDITS',
          `insufficient credits: balance=${balance} required=${required}`,
        )
      }
    },

    async settle(input) {
      const { flowCredits, platformCredits } = computeSettledPlatformCredits(
        {
          kind: input.kind,
          reportedFlowCredits: input.reportedFlowCredits,
          estimatedFlowCredits: input.estimatedFlowCredits,
        },
        pricing,
      )

      const client = await pool.connect()
      try {
        await client.query('BEGIN')
        await client.query("SET LOCAL statement_timeout = '60s'")
        const snapshot = {
          provider: 'google-flow',
          kind: input.kind,
          ...(input.mode ? { mode: input.mode } : {}),
          model: input.model,
          duration_sec: input.durationSec,
          flow_credits: flowCredits,
          credit_multiplier: pricing.multiplier,
          cost_credits: platformCredits.toString(),
          source: FLOW_PRICE_SOURCE,
          captured_at: new Date().toISOString(),
        }
        const done = await client.query(
          `UPDATE flow_media_jobs
              SET status = 'succeeded',
                  error_code = NULL,
                  upstream_error_code = NULL,
                  files = $3::jsonb,
                  flow_media_ids = $4,
                  flow_project_id = $5,
                  flow_credits = $6,
                  cost_credits = $7,
                  price_snapshot = $8::jsonb,
                  finished_at = NOW()
            WHERE id = $1 AND user_id = $2 AND status IN ('dispatched', 'running')
            RETURNING id`,
          [
            input.jobId,
            input.userId,
            JSON.stringify(input.files),
            input.flowMediaIds,
            input.flowProjectId,
            flowCredits,
            platformCredits.toString(),
            JSON.stringify(snapshot),
          ],
        )
        if (done.rowCount !== 1) throw new Error('FLOW_JOB_NOT_RUNNING')

        let ledgerId: bigint | null = null
        let debited: bigint = 0n
        let clamped = false

        if (platformCredits > 0n) {
          const orgCtx = await resolveOrgBillingContext(client, BigInt(input.userId))
          const spend = await spendTwoBucket(client, {
            userId: input.userId,
            amount: platformCredits,
            reason: 'flow_media',
            ref: { type: 'flow_media_job', id: input.jobId },
            memo: `flow ${input.kind} model=${input.model} flow_credits=${flowCredits} cost=${platformCredits}`,
            orgId: orgCtx?.billingEnabled ? orgCtx.orgId : undefined,
            monthlyOrgBudget: orgCtx?.billingEnabled ? orgCtx.monthlyOrgBudget : undefined,
          })
          ledgerId = spend.primaryLedgerId
          debited = spend.debited
          clamped = spend.clamped
        }

        await client.query(
          `UPDATE flow_media_jobs
              SET ledger_id = $2, debited_credits = $3
            WHERE id = $1`,
          [input.jobId, ledgerId?.toString() ?? null, debited.toString()],
        )
        await client.query('COMMIT')
        return {
          flowCredits,
          costCredits: platformCredits,
          debitedCredits: debited,
          ledgerId,
          clamped,
        }
      } catch (err) {
        try {
          await client.query('ROLLBACK')
        } catch (rbErr) {
          log.warn('flow_settle_rollback_failed', {
            jobId: input.jobId,
            error: rbErr instanceof Error ? rbErr.message : String(rbErr),
          })
        }
        throw err
      } finally {
        client.release()
      }
    },

    async outcome(jobId) {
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
             FROM flow_media_jobs WHERE id = $1 FOR UPDATE`,
          [jobId],
        )
        await client.query('COMMIT')
        const row = r.rows[0]
        const charged = row?.status === 'succeeded' && row.cost !== null
        return {
          charged,
          costCredits: charged && row.cost !== null ? BigInt(row.cost) : null,
          debitedCredits: charged && row.debited !== null ? BigInt(row.debited) : null,
        }
      } catch (err) {
        try {
          await client.query('ROLLBACK')
        } catch (rbErr) {
          log.warn('flow_outcome_rollback_failed', {
            jobId,
            error: rbErr instanceof Error ? rbErr.message : String(rbErr),
          })
        }
        throw err
      } finally {
        client.release()
      }
    },
  }
}
