import { isDeepStrictEqual } from 'node:util'
import { createLimitRegistry } from '@openclaude/kernel'
import type { Pool } from 'pg'
import { parseContextV4, type RemoteDriverJournalContextV4 } from './remoteDriverTurnBillingHelpers.js'
import { REMOTE_DRIVER_V4_BILLING_RECOVERY_VERSION } from './remoteNativeBillingIdentity.js'

const limits = createLimitRegistry()
const id = 'commercial.remote_receipt.foreground_ack_ms'
limits.register({
  id, domain: 'commercial.remote_receipt', owner: 'commercial-billing', tier: 'L2_budget',
  unit: 'ms', value: 2_000, onHit: 'backpressure',
  rationale: 'Bound only interactive acknowledgement after the native receipt commits; never cancel ledger work.',
})

/** Timeout is not a refund, cancellation, second settlement or terminal proof.
 * Only call after durable execution. The reserved DB owner still guards reuse. */
export async function withinForegroundAck(work: Promise<boolean>, waitMs = limits.resolve(id)): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined
  try {
    return await Promise.race([
      work,
      new Promise<false>(resolve => { timer = setTimeout(() => resolve(false), waitMs) }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

/** The crash spool reader may commit *before* the live writer returns. Only
 * adopt its exact receipt (including the worker's authoritative V5 timestamp).
 * A successful usage row alone is not proof of the original native terminal. */
export async function readConcurrentReceipt(pool: Pool, c: RemoteDriverJournalContextV4) {
  const receipt = c.receipt
  if (!receipt) return null
  const { rows } = await pool.query<{ persisted: unknown }>(
    `SELECT j.ctx->'remoteDriverV4' AS persisted
       FROM request_finalize_journal j JOIN remote_native_turns n
         ON n.request_id=j.request_id AND n.uid=j.user_id
      WHERE j.request_id=$1 AND j.user_id=$2 AND j.dispatch_id=$3 AND j.attempt_no=$4
        AND j.state IN ('inflight','finalizing','committed')
        AND j.ctx->>'remoteNativeBillingRecovery'=$5
        AND n.operation_id=$6 AND n.native_thread_id=$7 AND n.native_turn_id=$8
        AND n.receipt_sha256=$9 AND n.receipt=$10::jsonb`,
    [c.requestId, c.scope.uid, c.dispatchId, c.attemptNo, REMOTE_DRIVER_V4_BILLING_RECOVERY_VERSION,
      c.scope.operationId, receipt.nativeSessionId, receipt.terminalId, receipt.receiptDigest, JSON.stringify(receipt)],
  )
  if (rows.length !== 1) return null
  const stored = parseContextV4(rows[0]!.persisted)
  if (!stored.turnReceiptV5 || !isDeepStrictEqual(stored, { ...c, turnReceiptV5: stored.turnReceiptV5 })) return null
  return stored.turnReceiptV5
}
