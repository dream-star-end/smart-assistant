/** Recover only already-proven Box model rounds from the existing journal.
 * This never invokes Box, restarts Claude, replays a tool, or guesses usage. */
import type { Pool } from "pg";
import { parseBillingPricing } from "./persistedBillingPricing.js";
import { computeCost, type TokenUsage } from "./calculator.js";
import { claimInflightJournalForSettlement, finalizeInflightJournal,
  settleUsageAndLedger } from "./proxyBilling.js";
import { parseBoxBillingContext } from "../http/proxy/boxBillingContext.js";
import { parseBoxTerminalProof } from "../http/proxy/boxTerminalProof.js";
import { parseBoxStoredToolHandoff } from "../http/proxy/boxStoredToolHandoff.js";
import { parseBoxReplayMessagePointer,
  type BoxReplayMessagePointer } from "../http/proxy/boxReplayMessageFile.js";
import { isDeepStrictEqual } from "node:util";
import { releasePreCheck, type PreCheckRedis } from "./preCheck.js";

const STALE_CLAIM_MS = 5 * 60_000;
const LIVE_FINALIZER_GRACE_MS = 5 * 60_000;
type RecoveryResult = "settled" | "already_committed" | "pending" | "manual";
interface JournalRow {
  request_id: string;
  user_id: string;
  state: string;
  ctx: Record<string, unknown>;
  updated_at: Date;
}

function evidence(row: JournalRow): { usage: TokenUsage;
  pricing: NonNullable<ReturnType<typeof parseBillingPricing>>;
  context: NonNullable<ReturnType<typeof parseBoxBillingContext>> } | null {
  const ctx = row.ctx;
  if (ctx.boxInvocationRecovery !== "v1"
    || typeof ctx.model !== "string" || typeof ctx.boxRunNonce !== "string"
    || typeof ctx.boxLeaseEpoch !== "string"
    || typeof ctx.boxAccountId !== "string" || !/^[1-9][0-9]{0,19}$/.test(ctx.boxAccountId)
    || typeof ctx.boxReplayFingerprint !== "string"
    || !/^[a-f0-9]{64}$/.test(ctx.boxReplayFingerprint)
    || typeof ctx.boxTurnKey !== "string" || !/^[a-f0-9]{64}$/.test(ctx.boxTurnKey)) return null;
  const pricing = parseBillingPricing(ctx.billingPricing, ctx.model);
  const context = parseBoxBillingContext(ctx.boxBillingContext);
  if (!pricing || !context || context.turnKey !== ctx.boxTurnKey) return null;
  let source: unknown;
  if (ctx.boxToolHandoff !== undefined) {
    if (!["handoff", "resuming", "unknown", "terminal", "failed_stopped"].includes(String(ctx.boxState))
      || typeof ctx.boxHandoffRevision !== "string"
      || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(ctx.boxHandoffRevision)
      || !ctx.boxToolHandoff || typeof ctx.boxToolHandoff !== "object"
      || Array.isArray(ctx.boxToolHandoff)) return null;
    const handoff = parseBoxStoredToolHandoff(ctx.boxToolHandoff);
    if (!handoff) return null;
    source = handoff.usage;
  } else {
    if (ctx.boxState !== "terminal" || !ctx.boxTerminalProof) return null;
    let proof: ReturnType<typeof parseBoxTerminalProof>;
    try { proof = parseBoxTerminalProof(JSON.stringify(ctx.boxTerminalProof) + "\n",
      { runNonce: ctx.boxRunNonce, leaseEpoch: ctx.boxLeaseEpoch }); }
    catch { return null; }
    if (proof.reason !== "worker_complete") return null;
    source = ctx.boxUsage;
  }
  if (!source || typeof source !== "object" || Array.isArray(source)) return null;
  const u = source as Record<string, unknown>;
  const counts = [u.inputTokens, u.outputTokens, u.cacheReadTokens, u.cacheWriteTokens];
  if (Object.keys(u).sort().join(",") !==
      "cacheReadTokens,cacheWriteTokens,inputTokens,outputTokens"
    || counts.some((n) => !Number.isSafeInteger(n) || (n as number) < 0)) return null;
  return { pricing, context, usage: {
    input_tokens: BigInt(u.inputTokens as number),
    output_tokens: BigInt(u.outputTokens as number),
    cache_read_tokens: BigInt(u.cacheReadTokens as number),
    cache_write_tokens: BigInt(u.cacheWriteTokens as number),
  } };
}

async function repairFromUsage(pool: Pool, row: JournalRow): Promise<boolean> {
  const repaired = await pool.query(
    `UPDATE request_finalize_journal rfj
        SET state='committed', usage_id=ur.id, ledger_id=ur.ledger_id,
            final_credits=ur.cost_credits, failure_code=NULL,
            ctx=rfj.ctx - 'settlementClaimId', updated_at=NOW()
       FROM usage_records ur
      WHERE rfj.request_id=$1 AND rfj.user_id=$2
        AND ur.request_id=rfj.request_id AND ur.user_id=rfj.user_id
        AND rfj.ctx->>'boxInvocationRecovery'='v1'
        AND rfj.state IN ('inflight','finalizing')`,
    [row.request_id, row.user_id]);
  return repaired.rowCount === 1;
}

export async function recoverBoxBillingRequest(pool: Pool, requestId: string,
  userId: bigint, options?: { immediateReplayPointer?: BoxReplayMessagePointer }):
  Promise<RecoveryResult> {
  const found = await pool.query<JournalRow>(
    `SELECT request_id,user_id::text,state,ctx,updated_at FROM request_finalize_journal
      WHERE request_id=$1 AND user_id=$2`, [requestId, userId.toString()]);
  const row = found.rows[0];
  if (!row || row.ctx?.boxInvocationRecovery !== "v1") return "manual";
  const requested = options?.immediateReplayPointer;
  if (requested) {
    const pointer = parseBoxReplayMessagePointer(requested);
    const stored = parseBoxReplayMessagePointer(row.ctx.boxReplayMessage);
    if (!pointer || !stored || !isDeepStrictEqual(pointer, stored)
      || pointer.uid !== userId.toString()
      || pointer.requestId !== requestId
      || pointer.runNonce !== row.ctx.boxRunNonce
      || pointer.leaseEpoch !== row.ctx.boxLeaseEpoch
      || pointer.roundNo !== (row.ctx.boxRoundNo ?? 1)
      || row.ctx.boxReplayRequired !== true) return "manual";
  }
  if (row.state === "committed") {
    const usage = await pool.query<{ present: boolean }>(
      `SELECT EXISTS(SELECT 1 FROM usage_records
        WHERE request_id=$1 AND user_id=$2) AS present`, [requestId, userId.toString()]);
    return usage.rows[0]?.present === true ? "already_committed" : "manual";
  }
  if (await repairFromUsage(pool, row)) return "already_committed";
  const validated = evidence(row);
  if (!validated || row.state === "aborted") return "manual";
  if (!(row.updated_at instanceof Date) || !Number.isFinite(row.updated_at.getTime())) return "manual";
  if (row.state === "inflight" && !requested
    && Date.now() - row.updated_at.getTime() < LIVE_FINALIZER_GRACE_MS) return "pending";
  if (row.state === "finalizing") {
    const reopened = await pool.query(
      `UPDATE request_finalize_journal rfj
          SET state='inflight', ctx=rfj.ctx - 'settlementClaimId',
              error_msg=NULL, failure_code=NULL, final_credits=NULL, updated_at=NOW()
        WHERE rfj.request_id=$1 AND rfj.user_id=$2
          AND rfj.state='finalizing' AND rfj.ctx->>'boxInvocationRecovery'='v1'
          AND (rfj.ctx->>'boxState'='terminal'
            OR (rfj.ctx->>'boxState' IN ('handoff','resuming','unknown','failed_stopped')
              AND rfj.ctx ? 'boxToolHandoff'))
          AND rfj.updated_at < NOW() - ($3::bigint * INTERVAL '1 millisecond')
          AND NOT EXISTS (SELECT 1 FROM usage_records ur
            WHERE ur.request_id=rfj.request_id AND ur.user_id=rfj.user_id)`,
      [requestId, userId.toString(), String(STALE_CLAIM_MS)]);
    if (reopened.rowCount !== 1) return "pending";
  } else if (row.state !== "inflight") return "manual";
  const claim = await claimInflightJournalForSettlement(pool, requestId);
  if (!claim) return "pending";
  const { cost_credits, snapshot } = computeCost(validated.usage, validated.pricing);
  const noOutput = validated.usage.output_tokens === 0n && cost_credits > 0n;
  const effectiveCost = noOutput ? 0n : cost_credits;
  const settled = await settleUsageAndLedger(pool, {
    userId, accountId: null, requestId, model: validated.pricing.model_id,
    usage: validated.usage,
    snapshotJson: JSON.stringify({ ...snapshot,
      ...(noOutput ? { waived: "no_output", wouldHaveCharged: cost_credits.toString() } : {}) }),
    costCredits: effectiveCost, status: "success", ...validated.context,
  });
  try { await finalizeInflightJournal(pool, { requestId, finalCredits: effectiveCost,
    ledgerId: settled.ledgerId, usageId: settled.usageId, settlementClaimId: claim }); }
  catch { return "pending"; } // usage_records is durable truth; next pass repairs.
  return "settled";
}

/** Do not deliver a private Box replay merely because its Message exists.
 * The original HTTP round must have a committed usage row and enough actual
 * chat debits to cover its settled cost (zero-cost waivers need no ledger). */
export async function settleBoxReplayBeforeDelivery(pool: Pool, input: {
  uid: bigint; pointer: BoxReplayMessagePointer }): Promise<boolean> {
  const pointer = parseBoxReplayMessagePointer(input.pointer);
  if (!pointer || pointer.uid !== input.uid.toString()) return false;
  const recovered = await recoverBoxBillingRequest(pool, pointer.requestId,
    input.uid, { immediateReplayPointer: pointer });
  if (recovered !== "settled" && recovered !== "already_committed") return false;
  const found = await pool.query<{ expected: string; debited: string }>(
    `SELECT ur.cost_credits::text AS expected,
        COALESCE((SELECT SUM(-cl.delta) FROM credit_ledger cl
          WHERE cl.user_id=ur.user_id AND cl.reason='chat'
            AND cl.ref_type='usage_record' AND cl.ref_id=ur.id::text
            AND cl.delta<0),0)::text AS debited
       FROM request_finalize_journal rfj
       JOIN usage_records ur ON ur.request_id=rfj.request_id
         AND ur.user_id=rfj.user_id
      WHERE rfj.request_id=$1 AND rfj.user_id=$2 AND rfj.state='committed'
        AND rfj.ctx->'boxReplayMessage'=$3::jsonb
        AND ur.status='success'`,
    [pointer.requestId, input.uid.toString(), JSON.stringify(pointer)]);
  if (found.rowCount !== 1 || !found.rows[0]) return false;
  const expected = BigInt(found.rows[0].expected);
  const debited = BigInt(found.rows[0].debited);
  return expected >= 0n && debited >= expected;
}

/** HTTP finalization can precede the keeper's proof of a failed stop. Revisit
 * those unbilled first rounds after the stop commits, without releasing any
 * live/unknown invocation or a tool chain that still has billable usage. */
async function releaseStoppedPrechecks(pool: Pool, redis: PreCheckRedis, limit: number): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const rows = await client.query<JournalRow>(
      `SELECT rfj.request_id,rfj.user_id::text,rfj.ctx FROM request_finalize_journal rfj
        WHERE rfj.state='aborted' AND rfj.final_credits=0
          AND rfj.usage_id IS NULL AND rfj.ledger_id IS NULL
          AND rfj.ctx->>'boxInvocationRecovery'='v1'
          AND rfj.ctx->>'boxState'='failed_stopped'
          AND rfj.ctx->>'boxStopOutcome'='failed'
          AND rfj.ctx->>'boxPrecheckReleased' IS DISTINCT FROM 'true'
          AND NOT (rfj.ctx ?| ARRAY['boxToolHandoff','boxUsage','boxOwnerRequestId','boxResumeRequestId'])
          AND NOT EXISTS (SELECT 1 FROM usage_records ur
            WHERE ur.request_id=rfj.request_id AND ur.user_id=rfj.user_id)
        ORDER BY rfj.updated_at,rfj.request_id LIMIT $1 FOR UPDATE OF rfj SKIP LOCKED`,
      [limit]);
    const releasedRows: Array<{ requestId: string; userId: string }> = [];
    for (const row of rows.rows) {
      const ctx = row.ctx;
      if (typeof ctx.boxRunNonce !== "string" || !/^[a-f0-9]{24}$/.test(ctx.boxRunNonce)
        || typeof ctx.boxLeaseEpoch !== "string" || !/^[a-f0-9]{32}$/.test(ctx.boxLeaseEpoch)) continue;
      try {
        const proof = parseBoxTerminalProof(`${JSON.stringify(ctx.boxTerminalProof)}\n`,
          { runNonce: ctx.boxRunNonce, leaseEpoch: ctx.boxLeaseEpoch });
        if (proof.reason === "worker_complete") continue;
      } catch { continue; }
      await releasePreCheck(redis, { userId: row.user_id, requestId: row.request_id });
      releasedRows.push({ requestId: row.request_id, userId: row.user_id });
    }
    if (releasedRows.length > 0) {
      // Missing Redis keys are also success (expiry or a prior release followed
      // by a lost COMMIT). Preserve the journal's business timestamp.
      await client.query(
        `UPDATE request_finalize_journal j
            SET ctx=jsonb_set(j.ctx,'{boxPrecheckReleased}','true')
           FROM unnest($1::text[],$2::bigint[]) AS u(request_id,user_id)
          WHERE j.request_id=u.request_id AND j.user_id=u.user_id`,
        [releasedRows.map((r) => r.requestId), releasedRows.map((r) => r.userId)],
      );
    }
    await client.query("COMMIT");
  } catch {
    await client.query("ROLLBACK").catch(() => {});
    // No marker commits on a Redis/DB failure; the existing scheduler retries.
  } finally { client.release(); }
}

/** Bounded operator/scheduler entry. Unknown outcomes are never promoted. */
export async function reconcileBoxBillingBatch(pool: Pool, limit = 20,
  preCheckRedis?: PreCheckRedis): Promise<{
  settled: number; pending: number; manual: number }> {
  const rows = await pool.query<{ request_id: string; user_id: string }>(
    `SELECT request_id,user_id::text FROM request_finalize_journal
      WHERE ctx->>'boxInvocationRecovery'='v1'
        AND (ctx->>'boxState'='terminal'
          OR (ctx->>'boxState' IN ('handoff','resuming','unknown','failed_stopped')
            AND ctx ? 'boxToolHandoff'))
        AND state IN ('inflight','finalizing')
        AND updated_at < NOW() - ($2::bigint * INTERVAL '1 millisecond')
      ORDER BY updated_at ASC LIMIT $1`,
    [Math.max(1, Math.min(limit, 100)), String(LIVE_FINALIZER_GRACE_MS)]);
  const counts = { settled: 0, pending: 0, manual: 0 };
  for (const row of rows.rows) {
    try {
      const result = await recoverBoxBillingRequest(pool, row.request_id, BigInt(row.user_id));
      if (result === "settled" || result === "already_committed") {
        counts.settled++;
        if (preCheckRedis) await releasePreCheck(preCheckRedis, {
          userId: row.user_id, requestId: row.request_id }).catch(() => {});
      }
      else counts[result]++;
    } catch { counts.pending++; } // Leave journal/evidence for the next pass.
  }
  if (preCheckRedis) await releaseStoppedPrechecks(pool, preCheckRedis,
    Math.max(1, Math.min(limit, 100)));
  return counts;
}
