/**
 * Generic `remote-driver-v4` financial admission, receipt persistence, ledger settlement,
 * and crash spool recovery (`OCV5-749`).
 *
 * Contains ZERO per-engine branches (`AC-6`): both `per_turn` (`cc`, `example_echo`, future
 * drivers) and `cumulative` (`codex`, future cumulative drivers) settle through a single
 * policy-driven `RemoteReceiptV4` boundary backed by `remote_native_threads` and
 * `remote_native_turns`.
 */
import { closeSync, constants, fstatSync, openSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import type { Pool } from 'pg'
import {
  assertLeaseMatchesAuthority,
  normalizeUsageWithPolicy,
  sameRemoteExecutionBackend,
  validateUsagePolicy,
  verifyAuthority,
  verifyTurnLease,
  zeroCountersForUsagePolicy,
  type RemoteReceiptV4,
  type TurnReceiptV5,
} from '@openclaude/protocol'
import { shouldAutoPromoteHeadlessDispatch } from '@openclaude/protocol/collaboration'
import { type AgentProcessState, LeaseEpoch, ProcessId } from '@openclaude/protocol/ocp'
import {
  assertRemotePoolBinding,
  remotePoolBackendOf,
  type RemotePoolFinancePort,
  type RemotePoolFinanceTurn,
} from '@openclaude/gateway/remote-pool'
import type { Cc5FinanceTerminalOutcome } from '@openclaude/gateway/cc5-finance'
import { loadSettledUsageAttribution } from '../db/pgSessionsBackend.js'
import {
  AUTHORITY_HEADER,
  TURN_LEASE_HEADER,
  enforceRemoteNativeModelAuthority,
} from '../http/proxy/modelAuthorityGate.js'
import type { Logger } from '../logging/logger.js'
import { emitRuntimeProcessTransition } from '../observability/runtimeEventBus.js'
import { readConcurrentReceipt, withinForegroundAck } from './remoteExecutionReceipt.js'
import { computeCost } from './calculator.js'
import { parseBillingPricing } from './persistedBillingPricing.js'
import { preCheckWithCost, releasePreCheck, type PreCheckRedis } from './preCheck.js'
import {
  claimInflightJournalForSettlement,
  finalizeInflightJournal,
  settleUsageAndLedger,
  startInflightJournal,
  type BillingAuthorityStamp,
} from './proxyBilling.js'
import {
  buildRemoteDriverTurnReceiptV5,
  driverReceiptStamp,
  matchesDriverSnapshotStamps,
  persistJournalReceiptV4AndV5,
  prepareRemoteDriverDispatchInput,
  scopeFromBinding,
  validateDriverReceiptForScope,
} from './remoteDriverReceiptV5.js'
import {
  CODEX_REMOTE_BILLING_RECOVERY_VERSION,
  REMOTE_DRIVER_V4_BILLING_RECOVERY_VERSION,
  REMOTE_NATIVE_BILLING_RECOVERY_VERSION,
} from './remoteNativeBillingIdentity.js'
import {
  HASH_RE,
  IDENT_RE,
  NULL_RECEIPT_TERMINAL_GRACE_MS,
  NULL_RECEIPT_VANISHED_GRACE_MS,
  REMOTE_DRIVER_RESERVATION_CREDITS,
  STALE_SETTLEMENT_MS,
  UUID_RE,
  asObject,
  assertRemoteDriverDispatchTier,
  durableServiceTierOf,
  evaluateNativeThreadBoundaryV4,
  freezeRemoteDriverPricing,
  logAuthEpochRotated,
  matchesCommittedContextV4,
  need,
  parseContextV4,
  releaseSoftReservation,
  reservationHandle,
  sanitizeBillingDiagnostic,
  usageOf,
  type JournalRow,
  type ProofRow,
  type RemoteDriverFinanceFixtures,
  type RemoteDriverJournalContextV4,
  type RemoteDriverTurnFinanceDeps,
} from './remoteDriverTurnBillingHelpers.js'

export { REMOTE_DRIVER_V4_BILLING_RECOVERY_VERSION } from './remoteNativeBillingIdentity.js'
export type { RemoteDriverScopeV4 } from './remoteDriverReceiptV5.js'
export { RemoteSessionBoundaryError } from './remoteDriverTurnBillingHelpers.js'
export type {
  RemoteDriverFinanceFixtures, RemoteDriverTurnFinanceDeps,
  RemoteSessionBoundaryDiagnostic, RemoteSessionBoundaryErrorCode, RemoteSessionBoundaryMismatchReason,
} from './remoteDriverTurnBillingHelpers.js'

async function readProofV4(pool: Pool, c: RemoteDriverJournalContextV4): Promise<ProofRow | null> {
  const row = (
    await pool.query<ProofRow>(
      `/* remote-driver-v4:readback */
       SELECT j.state, j.ctx, ur.id::text AS usage_id, ur.ledger_id::text AS ledger_id,
              ur.cost_credits::text, ur.account_id::text, ur.model, j.container_id::text, ur.session_id,
              ur.turn_key, ur.dispatch_id::text, ur.attempt_no, ur.status,
              ur.input_tokens::text, ur.output_tokens::text, ur.cache_read_tokens::text, ur.cache_write_tokens::text,
              ur.price_snapshot, ur.execution_revision, ur.security_epoch::text, ur.authority_kind
         FROM request_finalize_journal j
         JOIN usage_records ur
           ON ur.request_id = j.request_id AND ur.user_id = j.user_id
        WHERE j.request_id = $1
          AND j.user_id = $2
          AND j.ctx->>'remoteNativeBillingRecovery' = $3`,
      [c.requestId, c.scope.uid, REMOTE_DRIVER_V4_BILLING_RECOVERY_VERSION],
    )
  ).rows[0]
  if (!row) return null
  need(c.receipt, 'PROOF_RECEIPT_MISSING')
  need(
    row.account_id === null &&
      row.model === c.scope.canonicalModel &&
      row.container_id === c.scope.containerDbId &&
      row.session_id === c.sessionId &&
      row.turn_key === c.turnKey &&
      row.dispatch_id === c.dispatchId &&
      Number(row.attempt_no) === c.attemptNo &&
      row.status === (c.receipt.status === 'success' ? 'success' : 'error') &&
      row.execution_revision === c.authority.executionRevision &&
      row.security_epoch === c.authority.securityEpoch &&
      row.authority_kind === 'bridge_signed',
    'PROOF_ROW_IDENTITY_MISMATCH',
  )
  const stored = parseContextV4(row.ctx.remoteDriverV4)
  need(matchesCommittedContextV4(stored, c), 'PROOF_CONTEXT_MISMATCH')
  const u = c.receipt.usage
  need(
    row.input_tokens === String(u.inputTokens) &&
      row.output_tokens === String(u.outputTokens) &&
      row.cache_read_tokens === String(u.cacheReadTokens) &&
      row.cache_write_tokens === String(u.cacheWriteTokens),
    'PROOF_USAGE_TOKENS_MISMATCH',
  )
  const snapshotV5 = row.price_snapshot.turn_receipt_v5
  const stampsMatch =
    stored.turnReceiptV5 !== undefined
      ? matchesDriverSnapshotStamps(row.price_snapshot, c.receipt, stored.turnReceiptV5)
      : snapshotV5 === undefined
        ? matchesDriverSnapshotStamps(row.price_snapshot, c.receipt)
        : matchesDriverSnapshotStamps(row.price_snapshot, c.receipt) &&
          (c.turnReceiptV5 === undefined ||
            asObject(snapshotV5, 'PROOF_SNAPSHOT_STAMPS_MISMATCH').semanticDigest ===
              c.turnReceiptV5.semanticDigest)
  need(stampsMatch, 'PROOF_SNAPSHOT_STAMPS_MISMATCH')
  const p = c.pricing
  for (const [key, value] of Object.entries({
    model_id: p.modelId,
    input_per_mtok: p.inputPerMtok,
    output_per_mtok: p.outputPerMtok,
    cache_read_per_mtok: p.cacheReadPerMtok,
    cache_write_per_mtok: p.cacheWritePerMtok,
    multiplier: p.multiplier,
  })) {
    need(row.price_snapshot[key] === value, 'PROOF_PRICING_SNAPSHOT_MISMATCH')
  }
  const attribution = await loadSettledUsageAttribution(pool, BigInt(c.scope.uid), c.requestId)
  need(
    attribution &&
      attribution.usageId.toString() === row.usage_id &&
      (attribution.ledgerId?.toString() ?? null) === row.ledger_id &&
      attribution.costCredits.toString() === row.cost_credits &&
      attribution.attributionCredits !== null,
    'PROOF_ATTRIBUTION_MISMATCH',
  )
  const pricing = parseBillingPricing(c.pricing, c.scope.canonicalModel)
  need(pricing, 'PROOF_PRICING_PARSE_FAILED')
  const nominal = computeCost(usageOf(c), pricing).cost_credits
  const expected = c.receipt.status === 'error' || c.receipt.usage.outputTokens === 0 ? 0n : nominal
  const autoWaived =
    row.price_snapshot.waived === 'turn_auto_waive' &&
    row.price_snapshot.wouldHaveCharged === expected.toString()
  need(
    attribution.costCredits === (autoWaived ? 0n : expected) &&
      attribution.attributionCredits >= 0n &&
      attribution.attributionCredits <= attribution.costCredits &&
      (attribution.attributionCredits === 0n || row.ledger_id !== null),
    'PROOF_COST_OR_LEDGER_MISMATCH',
  )
  return row
}

async function releaseNativeBoundaryV4(pool: Pool, c: RemoteDriverJournalContextV4): Promise<void> {
  if (!c.receipt) return
  const r = c.receipt
  await pool.query(
    `/* remote-driver-v4:release-boundary */
     UPDATE remote_native_threads
        SET pending_request_id = NULL,
            updated_at = NOW()
      WHERE uid = $1
        AND operation_id = $2
        AND native_thread_id = $3
        AND pending_request_id = $4
        AND last_native_turn_id = $5
        AND total = $6::jsonb`,
    [
      c.scope.uid,
      c.scope.operationId,
      r.nativeSessionId,
      c.requestId,
      r.terminalId,
      JSON.stringify(r.countersFinal),
    ],
  )
}

async function proveAndRepairV4(pool: Pool, c: RemoteDriverJournalContextV4): Promise<boolean> {
  const proof = await readProofV4(pool, c)
  if (!proof) return false
  if (proof.state === 'committed') {
    await releaseNativeBoundaryV4(pool, c)
    return true
  }
  need(proof.state === 'inflight' || proof.state === 'finalizing', 'PROOF_UNEXPECTED_JOURNAL_STATE')
  const repaired = await pool.query(
    `/* remote-driver-v4:repair */
     UPDATE request_finalize_journal
        SET state = 'committed',
            usage_id = $4,
            ledger_id = $5,
            final_credits = $6,
            failure_code = NULL,
            ctx = ctx - 'settlementClaimId',
            updated_at = NOW()
      WHERE request_id = $1
        AND user_id = $2
        AND ctx->>'remoteNativeBillingRecovery' = $3
        AND ctx->'remoteDriverV4' = $7::jsonb
        AND state IN ('inflight', 'finalizing')`,
    [
      c.requestId,
      c.scope.uid,
      REMOTE_DRIVER_V4_BILLING_RECOVERY_VERSION,
      proof.usage_id,
      proof.ledger_id,
      proof.cost_credits,
      JSON.stringify(proof.ctx.remoteDriverV4),
    ],
  )
  const proven = repaired.rowCount === 1 || (await readProofV4(pool, c))?.state === 'committed'
  if (proven) await releaseNativeBoundaryV4(pool, c)
  return proven
}

async function bindNativeThreadV4(
  pool: Pool,
  c: RemoteDriverJournalContextV4,
  nativeSessionId: string,
  newlyCreated: boolean,
  log?: Logger,
): Promise<Readonly<Record<string, number>> | null> {
  need(
    IDENT_RE.test(nativeSessionId) &&
      c.hostStartAttempted &&
      c.input === null &&
      c.native === undefined,
    'REMOTE_SESSION_BIND_INVALID',
  )
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    if (newlyCreated) {
      const zeroCounters = zeroCountersForUsagePolicy(c.usagePolicy)
      const added = await client.query(
        `INSERT INTO remote_native_threads
           (uid, operation_id, native_thread_id, profile_id, auth_epoch, upstream_model,
            total, engine_id, driver_id, usage_semantics, usage_mode)
         VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, $10, $11)
         ON CONFLICT DO NOTHING`,
        [
          c.scope.uid,
          c.scope.operationId,
          nativeSessionId,
          c.scope.profileId,
          c.scope.authEpoch,
          c.scope.upstreamModel,
          JSON.stringify(zeroCounters),
          c.scope.engineId,
          c.scope.driverId,
          c.usagePolicy.semanticsId,
          c.usagePolicy.mode,
        ],
      )
      need(added.rowCount === 1, 'REMOTE_SESSION_ALREADY_EXISTS')
    }
    const row = (
      await client.query(
        `SELECT * FROM remote_native_threads
          WHERE uid = $1 AND operation_id = $2 AND native_thread_id = $3
          FOR UPDATE`,
        [c.scope.uid, c.scope.operationId, nativeSessionId],
      )
    ).rows[0]
    const { authEpochRotated, oldEpochPrefix, newEpochPrefix } = evaluateNativeThreadBoundaryV4({
      row, context: c, newlyCreated, log,
    })

    let baseline: Record<string, number> | null = null
    if (c.usagePolicy.mode === 'cumulative') {
      const storedTotal = asObject(row.total, 'REMOTE_CUMULATIVE_BASELINE_INVALID') as Record<string, number>
      const validated = normalizeUsageWithPolicy(c.usagePolicy, storedTotal, storedTotal)
      baseline = { ...validated.final }
    }

    const native = { sessionId: nativeSessionId, baseline }
    const updated = await client.query(
      `UPDATE remote_native_threads
          SET pending_request_id = $4, upstream_model = $5,
              engine_id = COALESCE(engine_id, $6), driver_id = COALESCE(driver_id, $7),
              usage_semantics = COALESCE(usage_semantics, $8), usage_mode = COALESCE(usage_mode, $9),
              auth_epoch = $10, updated_at = NOW()
        WHERE uid = $1 AND operation_id = $2 AND native_thread_id = $3
          AND profile_id = $11 AND pending_request_id IS NULL`,
      [
        c.scope.uid, c.scope.operationId, nativeSessionId, c.requestId, c.scope.upstreamModel,
        c.scope.engineId, c.scope.driverId, c.usagePolicy.semanticsId, c.usagePolicy.mode,
        c.scope.authEpoch, c.scope.profileId,
      ],
    )
    need(updated.rowCount === 1, 'REMOTE_SESSION_BOUNDARY_PENDING_BUSY')
    const bound = await client.query(
      `UPDATE request_finalize_journal
          SET ctx = jsonb_set(ctx, '{remoteDriverV4,native}', $4::jsonb),
              updated_at = NOW()
        WHERE request_id = $1
          AND user_id = $2
          AND ctx->>'remoteNativeBillingRecovery' = $3
          AND state = 'inflight'
          AND NOT (ctx->'remoteDriverV4' ? 'native')
          AND ctx#>>'{remoteDriverV4,hostStartAttempted}' = 'true'`,
      [c.requestId, c.scope.uid, REMOTE_DRIVER_V4_BILLING_RECOVERY_VERSION, JSON.stringify(native)],
    )
    need(bound.rowCount === 1, 'REMOTE_JOURNAL_BIND_FAILED')
    const bindingRows = (
      await client.query<{ native_session_id: string | null }>(
        `SELECT native_session_id
           FROM remote_agent_bindings
          WHERE operation_id = $1
            AND generation = $2
            AND remote_protocol_version = 4
          FOR UPDATE`,
        [c.scope.operationId, c.scope.generation],
      )
    ).rows
    need(bindingRows.length === 1, 'REMOTE_BINDING_NOT_FOUND')
    const existingNative = bindingRows[0]!.native_session_id
    need(
      existingNative === null || existingNative === nativeSessionId,
      'REMOTE_BINDING_NATIVE_SESSION_MISMATCH',
    )
    await client.query(
      `UPDATE remote_agent_bindings
          SET native_session_id = $3,
              updated_at = NOW()
        WHERE operation_id = $1
          AND generation = $2
          AND remote_protocol_version = 4`,
      [c.scope.operationId, c.scope.generation, nativeSessionId],
    )
    await client.query('COMMIT')
    c.native = native
    if (authEpochRotated) logAuthEpochRotated(log, c, oldEpochPrefix, newEpochPrefix)
    return baseline ? Object.freeze({ ...baseline }) : null
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {})
    throw err
  } finally {
    client.release()
  }
}

async function persistDriverReceiptV4(
  pool: Pool,
  c: RemoteDriverJournalContextV4,
  r: RemoteReceiptV4,
  turnReceiptV5?: TurnReceiptV5,
): Promise<TurnReceiptV5 | undefined> {
  need(
    c.native &&
      c.native.sessionId === r.nativeSessionId &&
      isDeepStrictEqual(c.native.baseline, r.countersBaseline),
    'REMOTE_RECEIPT_BOUNDARY_MISMATCH',
  )
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const boundary = (
      await client.query(
        `SELECT * FROM remote_native_threads
          WHERE uid = $1 AND operation_id = $2 AND native_thread_id = $3
          FOR UPDATE`,
        [c.scope.uid, c.scope.operationId, r.nativeSessionId],
      )
    ).rows[0]
    need(boundary && boundary.pending_request_id === c.requestId, 'REMOTE_BOUNDARY_OWNER_MISMATCH')

    const existingByTurn = (
      await client.query(
        `SELECT * FROM remote_native_turns
          WHERE uid = $1 AND operation_id = $2 AND native_thread_id = $3 AND native_turn_id = $4`,
        [c.scope.uid, c.scope.operationId, r.nativeSessionId, r.terminalId],
      )
    ).rows[0]
    const existingByReq = (
      await client.query('SELECT * FROM remote_native_turns WHERE request_id = $1', [c.requestId])
    ).rows[0]

    const previous = existingByTurn ?? existingByReq
    if (previous) {
      need(
        previous.uid?.toString() === c.scope.uid &&
          String(previous.operation_id) === c.scope.operationId &&
          previous.native_thread_id === r.nativeSessionId &&
          previous.native_turn_id === r.terminalId &&
          previous.request_id === c.requestId &&
          previous.receipt_sha256 === r.receiptDigest &&
          previous.semantic_digest === r.semanticDigest &&
          isDeepStrictEqual(previous.receipt, r),
        'REMOTE_RECEIPT_CONFLICT',
      )
    } else {
      if (c.usagePolicy.mode === 'cumulative') {
        need(isDeepStrictEqual(boundary.total, r.countersBaseline), 'REMOTE_CUMULATIVE_BASELINE_DRIFT')
      }
      await client.query(
        `INSERT INTO remote_native_turns
           (uid, operation_id, native_thread_id, native_turn_id, request_id,
            receipt_sha256, receipt, engine_id, driver_id, usage_semantics, usage_mode,
            semantic_digest, raw_evidence_digest)
         VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, $10, $11, $12, $13)`,
        [
          c.scope.uid,
          c.scope.operationId,
          r.nativeSessionId,
          r.terminalId,
          c.requestId,
          r.receiptDigest,
          JSON.stringify(r),
          r.engineId,
          r.driverId,
          r.usageSemantics,
          r.usageMode,
          r.semanticDigest,
          r.rawEvidenceDigest,
        ],
      )
      await client.query(
        `UPDATE remote_native_threads
            SET total = $4::jsonb,
                last_native_turn_id = $5,
                driver_id = $6,
                engine_id = $7,
                usage_semantics = $8,
                usage_mode = $9,
                updated_at = NOW()
          WHERE uid = $1 AND operation_id = $2 AND native_thread_id = $3`,
        [
          c.scope.uid,
          c.scope.operationId,
          r.nativeSessionId,
          JSON.stringify(r.countersFinal),
          r.terminalId,
          r.driverId,
          r.engineId,
          r.usageSemantics,
          r.usageMode,
        ],
      )
    }

    const authoritativeV5 = await persistJournalReceiptV4AndV5(client, {
      requestId: c.requestId,
      scope: c.scope,
      recoveryVersion: REMOTE_DRIVER_V4_BILLING_RECOVERY_VERSION,
      receipt: r,
      serviceTier: durableServiceTierOf(c, r),
      turnReceiptV5,
    })
    await client.query('COMMIT')
    return authoritativeV5
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {})
    throw err
  } finally {
    client.release()
  }
}

async function settleDriverReceiptV4(
  pool: Pool,
  c: RemoteDriverJournalContextV4,
  settle: typeof settleUsageAndLedger,
): Promise<boolean> {
  need(c.hostStartAttempted && c.input && c.receipt)
  if (await proveAndRepairV4(pool, c)) return true
  const claim = await claimInflightJournalForSettlement(pool, c.requestId)
  if (!claim) return false
  const pricing = parseBillingPricing(c.pricing, c.scope.canonicalModel)
  need(pricing)
  const usage = usageOf(c)
  const calculated = computeCost(usage, pricing)
  const noOutput =
    c.receipt.status === 'success' &&
    c.receipt.usage.outputTokens === 0 &&
    calculated.cost_credits > 0n
  const cost = c.receipt.status === 'error' || noOutput ? 0n : calculated.cost_credits
  const result = await settle(pool, {
    userId: BigInt(c.scope.uid),
    accountId: null,
    requestId: c.requestId,
    model: c.scope.canonicalModel,
    usage,
    snapshotJson: JSON.stringify({
      ...calculated.snapshot,
      remote_native: driverReceiptStamp(c.receipt),
      ...(c.turnReceiptV5 ? { turn_receipt_v5: c.turnReceiptV5 } : {}),
      ...(noOutput ? { waived: 'no_output', wouldHaveCharged: calculated.cost_credits.toString() } : {}),
    }),
    costCredits: cost,
    status: c.receipt.status === 'success' ? 'success' : 'error',
    sessionId: c.sessionId,
    mode: c.mode ?? 'chat',
    turnKey: c.turnKey,
    ...(c.parentTurnKey ? { parentTurnKey: c.parentTurnKey } : {}),
    ...(c.parentSessionId ? { parentSessionId: c.parentSessionId } : {}),
    ...(c.delegateAgentId ? { delegateAgentId: c.delegateAgentId } : {}),
    authority: {
      ...c.authority,
      securityEpoch: BigInt(c.authority.securityEpoch),
    } as BillingAuthorityStamp,
    dispatchId: c.dispatchId,
    attemptNo: c.attemptNo,
  })
  await finalizeInflightJournal(pool, {
    requestId: c.requestId,
    finalCredits: result.settledCostCredits ?? cost,
    ledgerId: result.ledgerId,
    usageId: result.usageId,
    settlementClaimId: claim,
  })
  return proveAndRepairV4(pool, c)
}

const MAX_INPROCESS_DEDUP_ENTRIES = 16_384

function rememberBounded(set: Set<string>, key: string): void {
  if (set.has(key)) return
  if (set.size >= MAX_INPROCESS_DEDUP_ENTRIES) {
    const oldest = set.values().next().value
    if (oldest !== undefined) set.delete(oldest)
  }
  set.add(key)
}

async function runTerminalReceiptSettlement(params: {
  readonly deps: RemoteDriverTurnFinanceDeps
  readonly c: RemoteDriverJournalContextV4
  readonly receipt: RemoteReceiptV4
  readonly receiptV5: TurnReceiptV5
  readonly settle: typeof settleUsageAndLedger
  readonly release: typeof releasePreCheck
  readonly releaseActive: () => void
}): Promise<Cc5FinanceTerminalOutcome> {
  const { deps, c, receipt, receiptV5, settle, release, releaseActive } = params
  try {
    const authoritativeV5 = await persistDriverReceiptV4(deps.pool, c, receipt, receiptV5)
    if (authoritativeV5) c.turnReceiptV5 = authoritativeV5
  } catch (err) {
    const persisted = await readConcurrentReceipt(deps.pool, c).catch(() => null)
    if (!persisted) {
      let proofDiag: { stage: string; reason: string } | undefined
      try {
        if (await proveAndRepairV4(deps.pool, c)) {
          await releaseSoftReservation(deps.preCheckRedis, c, deps.log, release)
          releaseActive()
          return { state: 'proven', requestId: c.requestId }
        }
      } catch (proofErr) {
        proofDiag = { stage: 'persist_receipt_proof', reason: sanitizeBillingDiagnostic(proofErr) }
      }
      if (err instanceof Error && err.message === 'REMOTE_RECEIPT_CONFLICT') throw err
      const failureStage = proofDiag?.stage ?? 'persist_receipt'
      const reason = proofDiag?.reason ?? sanitizeBillingDiagnostic(err)
      deps.log.warn('remote_driver_v4_receipt_unconfirmed', {
        requestId: c.requestId,
        failureStage,
        reason,
      })
      return { state: 'pending', failureStage, reason }
    }
    c.turnReceiptV5 = persisted
  }
  // COMMIT includes remote_native_turns, the thread boundary AND the exact
  // journal receipt. Recovery can finish without re-running a tool.
  let settleDiag: { stage: string; reason: string } | undefined
  const confirm = async (): Promise<boolean> => {
    let committed = false
    try {
      committed = await settleDriverReceiptV4(deps.pool, c, settle)
    } catch (err) {
      const reason = sanitizeBillingDiagnostic(err)
      settleDiag = { stage: 'settle_receipt', reason }
      deps.log.warn('remote_driver_v4_settlement_failed', {
        requestId: c.requestId,
        failureStage: 'settle_receipt',
        reason,
      })
    }
    // Missing CAS claim may mean recovery won. Re-read on false as well
    // as exceptions; never issue a second debit.
    if (!committed) {
      try {
        if (!(await proveAndRepairV4(deps.pool, c))) {
          settleDiag ??= { stage: 'prove_and_repair', reason: 'PROOF_NOT_READY' }
          return false
        }
      } catch (err) {
        const reason = sanitizeBillingDiagnostic(err)
        settleDiag = { stage: 'prove_and_repair', reason }
        deps.log.warn('remote_driver_v4_proof_unavailable', {
          requestId: c.requestId,
          failureStage: 'prove_and_repair',
          reason,
        })
        return false
      }
    }
    await releaseSoftReservation(deps.preCheckRedis, c, deps.log, release)
    releaseActive()
    return true
  }
  const ack = confirm().catch((err) => {
    const reason = sanitizeBillingDiagnostic(err)
    settleDiag ??= { stage: 'confirm_unexpected', reason }
    deps.log.warn('remote_driver_v4_proof_unavailable', {
      requestId: c.requestId,
      failureStage: 'confirm_unexpected',
      reason,
    })
    return false
  })
  if (await withinForegroundAck(ack)) return { state: 'proven', requestId: c.requestId }
  // Release the process-local slot only. The reservation, DB pending owner,
  // and operation admission barrier remain until the existing reconciler
  // proves settlement. No waiver or synthetic success in the ledger.
  releaseActive()
  deps.log.warn('remote_driver_v4_settlement_deferred', {
    requestId: c.requestId,
    failureStage: settleDiag?.stage ?? 'foreground_ack_timeout',
    reason: settleDiag?.reason ?? 'FOREGROUND_ACK_TIMEOUT',
  })
  return { state: 'pending', execution: { requestId: c.requestId, receiptDigest: receipt.receiptDigest } }
}

type HeadlessOcpTransitionEvent = Parameters<typeof emitRuntimeProcessTransition>[0]

interface OcpLockedProcessRow {
  state: AgentProcessState
  lease_epoch: string
  step_seq: string
  event_seq: string
  deadline_at: Date | string | null
}

async function advanceHeadlessOcpRow(
  client: Pick<Pool, 'query'>,
  cur: OcpLockedProcessRow,
  input: { dispatchId: string; targetEpoch: string; containerId: number | null },
): Promise<HeadlessOcpTransitionEvent | null> {
  if (cur.state === 'COMPLETED' || cur.state === 'FAILED' || cur.state === 'CANCELLED') return null
  if (BigInt(input.targetEpoch) < BigInt(cur.lease_epoch)) return null
  if (cur.deadline_at && !(new Date(cur.deadline_at) > new Date())) return null
  let leaseEpoch = cur.lease_epoch
  let stepSeq = BigInt(cur.step_seq)
  let eventSeq = BigInt(cur.event_seq)
  if (BigInt(input.targetEpoch) > BigInt(leaseEpoch)) {
    const took = await client.query(
      `/* ocp02:headless-accepted-takeover */
       WITH changed AS (
         UPDATE ocp_agent_processes
            SET lease_epoch = $3::bigint, step_seq = step_seq + 1, event_seq = event_seq + 1
          WHERE process_id = $1 AND lease_epoch = $2::bigint AND step_seq = $4::bigint AND event_seq = $5::bigint
         RETURNING process_id, root_task_id, lease_epoch, step_seq, event_seq, state
       ), uncertain AS (
         UPDATE ocp_effect_intents AS e SET status = 'UNKNOWN'
           FROM changed AS c WHERE e.process_id = c.process_id AND e.status = 'INTENT'
       )
       INSERT INTO ocp_step_journal (process_id, root_task_id, lease_epoch, step_seq, event_seq, state)
         SELECT process_id, root_task_id, lease_epoch, step_seq, event_seq, state FROM changed
       RETURNING process_id`,
      [input.dispatchId, leaseEpoch, input.targetEpoch, stepSeq.toString(), eventSeq.toString()],
    )
    if (took.rows.length !== 1) return null
    leaseEpoch = input.targetEpoch
    stepSeq += 1n
    eventSeq += 1n
  }
  if (cur.state === 'RUNNING') return null
  const moved = await client.query(
    `/* ocp02:headless-accepted-transition */
     WITH changed AS (
       UPDATE ocp_agent_processes
          SET state = 'RUNNING', step_seq = step_seq + 1, event_seq = event_seq + 1
        WHERE process_id = $1 AND lease_epoch = $2::bigint AND step_seq = $3::bigint AND event_seq = $4::bigint
       RETURNING process_id, root_task_id, lease_epoch, step_seq, event_seq, state
     )
     INSERT INTO ocp_step_journal (process_id, root_task_id, lease_epoch, step_seq, event_seq, state)
       SELECT process_id, root_task_id, lease_epoch, step_seq, event_seq, state FROM changed
     RETURNING process_id`,
    [input.dispatchId, leaseEpoch, stepSeq.toString(), eventSeq.toString()],
  )
  if (moved.rows.length !== 1) return null
  return {
    processId: ProcessId(input.dispatchId),
    fromState: cur.state,
    toState: 'RUNNING',
    leaseEpoch: LeaseEpoch(leaseEpoch),
    reason: input.containerId != null ? `accepted:container=${input.containerId}` : 'accepted',
  }
}

export async function syncHeadlessOcpAcceptedInTx(
  client: Pick<Pool, 'query'>,
  input: { dispatchId: string; leaseEpoch: number; containerId?: number | null; log: Logger },
): Promise<HeadlessOcpTransitionEvent | null> {
  const targetEpoch = String(
    Number.isFinite(input.leaseEpoch) ? Math.max(1, Math.trunc(input.leaseEpoch)) : 1,
  )
  const containerId = input.containerId != null && Number.isFinite(input.containerId) ? input.containerId : null
  let hasSavepoint = false
  try {
    try {
      await client.query('SAVEPOINT ocp02_lifecycle')
      hasSavepoint = true
    } catch (spErr) {
      const code = (spErr as { code?: string } | null)?.code
      if (code && code !== '25P01' && code !== '42601') throw spErr
    }
    const cur = (
      await client.query<OcpLockedProcessRow>(
        `/* ocp02:headless-accepted-lock */
         SELECT state, lease_epoch::text, step_seq::text, event_seq::text, deadline_at
           FROM ocp_agent_processes WHERE process_id = $1 FOR UPDATE`,
        [input.dispatchId],
      )
    ).rows[0]
    const ev = cur ? await advanceHeadlessOcpRow(client, cur, { dispatchId: input.dispatchId, targetEpoch, containerId }) : null
    if (hasSavepoint) await client.query('RELEASE SAVEPOINT ocp02_lifecycle').catch(() => undefined)
    return ev
  } catch (err) {
    if (hasSavepoint) {
      await client.query('ROLLBACK TO SAVEPOINT ocp02_lifecycle').catch(() => undefined)
      await client.query('RELEASE SAVEPOINT ocp02_lifecycle').catch(() => undefined)
    }
    input.log.warn('ocp process headless accepted hook degraded', {
      dispatchId: input.dispatchId,
      err: err instanceof Error ? err.message : String(err),
    })
    return null
  }
}

function maybeSyncHeadlessOcpAccepted(
  client: Pick<Pool, 'query'>,
  promote: boolean,
  selected: { dispatch_id: string; status?: string; lease_epoch?: string | number },
  containerDbId: string,
  log: Logger,
): Promise<HeadlessOcpTransitionEvent | null> {
  if (!promote || selected.status !== 'admitted') return Promise.resolve(null)
  return syncHeadlessOcpAcceptedInTx(client, {
    dispatchId: selected.dispatch_id,
    leaseEpoch: Number(selected.lease_epoch ?? 1),
    containerId: Number(containerDbId),
    log,
  })
}

function emitHeadlessOcpAccepted(ev: HeadlessOcpTransitionEvent | null): void {
  if (ev) emitRuntimeProcessTransition(ev)
}

export function createRemoteDriverTurnFinance(
  deps: RemoteDriverTurnFinanceDeps,
  fixtures: RemoteDriverFinanceFixtures = {},
): RemotePoolFinancePort {
  const reserve = fixtures.reserve ?? preCheckWithCost
  const release = fixtures.release ?? releasePreCheck
  const settle = fixtures.settle ?? settleUsageAndLedger
  const claimedAuthorities = new Set<string>()
  const claimedRequests = new Set<string>()
  const claimedTurns = new Set<string>()
  const activeOperations = new Map<string, string>()
  const now = deps.now ?? Date.now

  return {
    async admit(input): Promise<RemotePoolFinanceTurn> {
      assertRemotePoolBinding(input.binding)
      const scope = scopeFromBinding(input.binding, deps.registryPath, true)
      const usagePolicy = validateUsagePolicy(input.usagePolicy)
      need(
        scope.expiresAt > now() &&
          input.sessionKey === scope.sessionKey &&
          HASH_RE.test(input.turnKey),
        'REMOTE_DRIVER_ADMISSION_SCOPE_INVALID',
      )
      const keys = typeof deps.keyring === 'function' ? deps.keyring() : deps.keyring
      const a = verifyAuthority(input.authorityEnvelope, keys, now())
      const lease = verifyTurnLease(input.leaseEnvelope, keys, now())
      assertLeaseMatchesAuthority(lease, a)
      need(
        a.engine === scope.authorityEngine &&
          a.canonicalModel === scope.canonicalModel &&
          String(a.uid) === scope.uid &&
          String(a.containerId) === scope.containerDbId &&
          sameRemoteExecutionBackend(a.executionBackend, remotePoolBackendOf(input.binding)) &&
          typeof a.billingRequestId === 'string' &&
          /^[A-Za-z0-9_-]{1,64}$/.test(a.billingRequestId),
        'REMOTE_DRIVER_AUTHORITY_MISMATCH',
      )
      const requestId = a.billingRequestId
      need(
        !activeOperations.has(scope.operationId) &&
          !claimedAuthorities.has(a.authorityTurnId) &&
          !claimedRequests.has(requestId) &&
          !claimedTurns.has(input.turnKey),
        'REMOTE_DRIVER_REPLAY_OR_OPERATION_BUSY',
      )
      rememberBounded(claimedAuthorities, a.authorityTurnId)
      rememberBounded(claimedRequests, requestId)
      rememberBounded(claimedTurns, input.turnKey)
      activeOperations.set(scope.operationId, requestId)
      const releaseActive = () => {
        if (activeOperations.get(scope.operationId) === requestId) {
          activeOperations.delete(scope.operationId)
        }
      }

      let gate: Awaited<ReturnType<typeof enforceRemoteNativeModelAuthority>>
      try {
        const fence = () =>
          enforceRemoteNativeModelAuthority({
            catalog: deps.catalog,
            keyring: typeof deps.keyring === 'function' ? deps.keyring() : deps.keyring,
            headers: {
              [AUTHORITY_HEADER]: input.authorityEnvelope,
              [TURN_LEASE_HEADER]: input.leaseEnvelope,
            },
            uid: BigInt(scope.uid),
            containerId: BigInt(scope.containerDbId),
            model: scope.canonicalModel,
            loadUserModelAuthz: deps.loadUserModelAuthz,
            logger: deps.log,
            now: now(),
          })
        gate = await fence()
        need(
          gate.authorityKind === 'bridge_signed' &&
            gate.canonicalModel === scope.canonicalModel &&
            gate.descriptor.engine === scope.authorityEngine &&
            gate.descriptor.placement === 'remote_pool',
        )
        const pricing = gate.snapshot.billingPricingFor(scope.canonicalModel)
        need(pricing)
        const turnPricing = freezeRemoteDriverPricing(pricing, a)

        const client = await deps.pool.connect()
        let dispatch: { dispatch_id: string; attempt_no: number; session_id: string; owner_id?: string | null; client_message_id?: string | null; shutdown_ctx?: unknown; status?: string; lease_epoch?: string | number; turn_key: string | null; authority_turn_key: string | null }
        let acceptedOcpEvent: HeadlessOcpTransitionEvent | null = null
        try {
          await client.query('BEGIN')
          await client.query(
            'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
            [`remote-finance:${scope.uid}:${scope.operationId}`],
          )
          const pending = await client.query(
            `SELECT 1 FROM request_finalize_journal
              WHERE user_id = $1
                AND ctx->>'remoteNativeBillingRecovery' = ANY($2::text[])
                AND (
                  ctx#>>'{remoteNative,scope,operationId}' = $3
                  OR ctx#>>'{remoteDriverV4,scope,operationId}' = $3
                )
                AND state IN ('inflight', 'finalizing')
              LIMIT 1`,
            [
              scope.uid,
              [
                REMOTE_NATIVE_BILLING_RECOVERY_VERSION,
                CODEX_REMOTE_BILLING_RECOVERY_VERSION,
                REMOTE_DRIVER_V4_BILLING_RECOVERY_VERSION,
              ],
              scope.operationId,
            ],
          )
          need(pending.rows.length === 0, 'REMOTE_OPERATION_BILLING_PENDING')

          const selected = (
            await client.query<typeof dispatch>(
              `/* remote-driver-v4:dispatch */
               SELECT d.dispatch_id::text, d.attempt_no, d.session_id, d.owner_id,
                      d.client_message_id, d.shutdown_ctx, d.status, d.lease_epoch::text,
                      d.turn_key, atd.turn_key AS authority_turn_key
                 FROM authority_turn_dispatches atd
                 JOIN turn_dispatches d ON d.dispatch_id = atd.dispatch_id
                WHERE atd.authority_turn_id = $1
                  AND atd.user_id = $2
                  AND d.user_id = atd.user_id
                  AND d.billing_request_id = $3
                  AND d.agent_container_id = $4
                  AND atd.canonical_model = $5
                  AND d.model = $5
                  AND d.attempt_no = atd.attempt_no
                  AND d.session_id = atd.session_id
                  AND d.status IN ('admitted', 'accepted')
                  AND d.terminal_at IS NULL
                  AND d.producer_fenced_at IS NULL
                FOR UPDATE OF atd, d`,
              [a.authorityTurnId, scope.uid, requestId, scope.containerDbId, scope.canonicalModel],
            )
          ).rows[0]
          need(
            selected &&
              UUID_RE.test(selected.dispatch_id) &&
              selected.attempt_no > 0 &&
              typeof selected.session_id === 'string' &&
              (selected.turn_key === null || selected.turn_key === input.turnKey) &&
              (selected.authority_turn_key === null || selected.authority_turn_key === input.turnKey),
            'REMOTE_DISPATCH_BINDING_INVALID',
          )
          // Headless remote-v4 turns (delegate/swarm/roundtable, verification, commissioning) never pass through
          // webchat turnDispatchReceipt; promote admitted -> accepted atomically via canonical ExecutionSpan (OCV5-1019).
          const promoteHeadlessToAccepted = shouldAutoPromoteHeadlessDispatch({
            dispatchId: selected.dispatch_id, sessionId: selected.session_id, ownerId: selected.owner_id,
            clientMessageId: selected.client_message_id, billingRequestId: requestId, turnKey: input.turnKey,
            shutdownCtx: selected.shutdown_ctx, billingAttributionMode: a.billingAttribution?.mode,
          })
          const bound = await client.query(
            `/* remote-driver-v4:bind-turn */
             WITH authority_bound AS (
               UPDATE authority_turn_dispatches
                  SET turn_key = $6
                WHERE authority_turn_id = $1
                  AND user_id = $2
                  AND dispatch_id = $3
                  AND attempt_no = $4
                  AND session_id = $5
                  AND (turn_key IS NULL OR turn_key = $6)
                RETURNING dispatch_id
             )
             UPDATE turn_dispatches
                SET turn_key = $6,
                    status = CASE
                      WHEN $7::boolean AND status = 'admitted' THEN 'accepted'
                      ELSE status
                    END,
                    accepted_at = CASE
                      WHEN $7::boolean AND status = 'admitted' THEN COALESCE(accepted_at, NOW())
                      ELSE accepted_at
                    END
              WHERE dispatch_id = $3
                AND user_id = $2
                AND attempt_no = $4
                AND session_id = $5
                AND (turn_key IS NULL OR turn_key = $6)
                AND EXISTS (SELECT 1 FROM authority_bound WHERE dispatch_id = $3)`,
            [
              a.authorityTurnId,
              scope.uid,
              selected.dispatch_id,
              selected.attempt_no,
              selected.session_id,
              input.turnKey,
              promoteHeadlessToAccepted,
            ],
          )
          need(bound.rowCount === 1, 'REMOTE_DISPATCH_TURN_KEY_CONFLICT')
          acceptedOcpEvent = await maybeSyncHeadlessOcpAccepted(client, promoteHeadlessToAccepted, selected, scope.containerDbId, deps.log)
          await client.query('COMMIT')
          emitHeadlessOcpAccepted(acceptedOcpEvent)
          dispatch = selected
        } catch (err) {
          await client.query('ROLLBACK').catch(() => {})
          throw err
        } finally {
          client.release()
        }

        const c: RemoteDriverJournalContextV4 = {
          v: 4,
          scope,
          requestId,
          turnKey: input.turnKey,
          authorityTurnId: a.authorityTurnId,
          dispatchId: dispatch.dispatch_id,
          attemptNo: dispatch.attempt_no,
          sessionId: dispatch.session_id,
          ...(a.billingAttribution
            ? {
                mode: a.billingAttribution.mode,
                parentTurnKey: a.billingAttribution.parentTurnKey ?? null,
                parentSessionId: a.billingAttribution.parentSessionId ?? null,
                delegateAgentId: a.billingAttribution.delegateAgentId ?? null,
              }
            : {}),
          ...turnPricing,
          billingRevision: gate.snapshot.billingRevision,
          authority: {
            kind: 'bridge_signed',
            executionRevision: gate.executionRevision,
            projectionRevision: null,
            securityEpoch: gate.securityEpoch.toString(),
          },
          usagePolicy,
          hostStartAttempted: false,
          input: null,
          receipt: null,
          reserved: false,
          reservedCredits: '0',
        }

        const started = await startInflightJournal(deps.pool, {
          requestId: c.requestId,
          userId: BigInt(scope.uid),
          containerId: BigInt(scope.containerDbId),
          model: scope.canonicalModel,
          precheckCredits: REMOTE_DRIVER_RESERVATION_CREDITS,
          dispatchId: c.dispatchId,
          attemptNo: c.attemptNo,
          ctxJson: {
            remoteNativeBillingRecovery: REMOTE_DRIVER_V4_BILLING_RECOVERY_VERSION,
            remoteDriverV4: c,
          },
        })
        need(started, 'REMOTE_JOURNAL_START_CONFLICT')

        const prehostAbort = async (
          reason: 'USER_CANCELLED' | 'INTERNAL_ERROR',
          provenNoHostEffect = false,
          diagnostic = 'remote_driver_v4_prehost_stopped',
        ): Promise<boolean> => {
          const row = await deps.pool.query(
            `/* remote-driver-v4:prehost-abort */
             UPDATE request_finalize_journal
                SET state = 'aborted',
                    final_credits = 0,
                    failure_code = $5,
                    error_msg = $7,
                    updated_at = NOW()
              WHERE request_id = $1
                AND user_id = $2
                AND ctx->>'remoteNativeBillingRecovery' = $3
                AND ctx#>>'{remoteDriverV4,scope,operationId}' = $4
                AND state = 'inflight'
                AND (ctx#>>'{remoteDriverV4,hostStartAttempted}' = 'false' OR $6::boolean)
                AND NOT (ctx->'remoteDriverV4' ? 'native')
                AND ctx#>'{remoteDriverV4,input}' = 'null'::jsonb`,
            [
              c.requestId,
              scope.uid,
              REMOTE_DRIVER_V4_BILLING_RECOVERY_VERSION,
              scope.operationId,
              reason,
              provenNoHostEffect,
              diagnostic,
            ],
          )
          if (row.rowCount === 1) {
            await releaseSoftReservation(deps.preCheckRedis, c, deps.log, release)
            releaseActive()
            return true
          }
          return false
        }

        try {
          const pre = await reserve(deps.preCheckRedis, {
            userId: scope.uid,
            requestId: c.requestId,
            maxCost: REMOTE_DRIVER_RESERVATION_CREDITS,
            ttlSeconds: Math.min(
              14_700,
              Math.max(300, Math.ceil((scope.expiresAt - now()) / 1000) + 300),
            ),
          })
          c.reserved = true
          c.reservedCredits = pre.maxCost.toString()
          const reserved = await deps.pool.query(
            `/* remote-driver-v4:reserved */
             UPDATE request_finalize_journal
                SET ctx = jsonb_set(ctx, '{remoteDriverV4}', $4::jsonb),
                    precheck_credits = $5,
                    updated_at = NOW()
              WHERE request_id = $1
                AND user_id = $2
                AND ctx->>'remoteNativeBillingRecovery' = $3
                AND state = 'inflight'
                AND ctx#>>'{remoteDriverV4,hostStartAttempted}' = 'false'`,
            [
              c.requestId,
              scope.uid,
              REMOTE_DRIVER_V4_BILLING_RECOVERY_VERSION,
              JSON.stringify(c),
              c.reservedCredits,
            ],
          )
          need(reserved.rowCount === 1)
        } catch (err) {
          await prehostAbort('INTERNAL_ERROR').catch(() => {})
          throw err
        }

        let hostAttempted = false
        let inputAttempted = false
        let finish: Promise<Cc5FinanceTerminalOutcome> | undefined

        const markHostStart = async () =>
          deps.pool.query(
            `/* remote-driver-v4:host-start */
             UPDATE request_finalize_journal
                SET ctx = jsonb_set(ctx, '{remoteDriverV4,hostStartAttempted}', $5::jsonb),
                    updated_at = NOW()
              WHERE request_id = $1
                AND user_id = $2
                AND ctx->>'remoteNativeBillingRecovery' = $3
                AND ctx#>>'{remoteDriverV4,scope,operationId}' = $4
                AND state = 'inflight'
                AND ctx#>>'{remoteDriverV4,hostStartAttempted}' = 'false'
                AND ctx#>>'{remoteDriverV4,reserved}' = 'true'`,
            [c.requestId, scope.uid, REMOTE_DRIVER_V4_BILLING_RECOVERY_VERSION, scope.operationId, 'true'],
          )

        const markDispatchInput = async (persistedInput: unknown) =>
          deps.pool.query(
            `/* remote-driver-v4:dispatch-input */
             UPDATE request_finalize_journal
                SET ctx = jsonb_set(ctx, '{remoteDriverV4,input}', $5::jsonb),
                    updated_at = NOW()
              WHERE request_id = $1
                AND user_id = $2
                AND ctx->>'remoteNativeBillingRecovery' = $3
                AND ctx#>>'{remoteDriverV4,scope,operationId}' = $4
                AND state = 'inflight'
                AND ctx#>>'{remoteDriverV4,hostStartAttempted}' = 'true'
                AND ctx#>'{remoteDriverV4,input}' = 'null'::jsonb`,
            [
              c.requestId,
              scope.uid,
              REMOTE_DRIVER_V4_BILLING_RECOVERY_VERSION,
              scope.operationId,
              JSON.stringify(persistedInput),
            ],
          )

        return {
          requestId: c.requestId,
          async beforeHostStart() {
            need(!hostAttempted && scope.expiresAt > now())
            hostAttempted = true
            await fence()
            const row = await markHostStart()
            need(row.rowCount === 1)
            c.hostStartAttempted = true
          },
          bindNativeThread(nativeSessionId: string, newlyCreated: boolean) {
            return bindNativeThreadV4(deps.pool, c, nativeSessionId, newlyCreated, deps.log)
          },
          async beforeDispatch(value) {
            need(
              scope.expiresAt > now() &&
                hostAttempted &&
                c.hostStartAttempted &&
                c.native !== undefined &&
                !inputAttempted,
            )
            const persistedInput = prepareRemoteDriverDispatchInput(value)
            assertRemoteDriverDispatchTier(c.serviceTier, persistedInput.serviceTier)
            inputAttempted = true
            await fence()
            const row = await markDispatchInput(persistedInput)
            need(row.rowCount === 1)
            c.input = structuredClone(persistedInput)
          },
          terminal(rawReceipt) {
            const receipt = validateDriverReceiptForScope(rawReceipt, scope, usagePolicy)
            need(
              receipt.authorityTurnId === c.authorityTurnId &&
                receipt.turnKey === c.turnKey &&
                receipt.requestId === c.requestId,
              'REMOTE_RECEIPT_TURN_IDENTITY_MISMATCH',
            )
            need(hostAttempted && inputAttempted && c.input && c.native)
            if (c.receipt) need(isDeepStrictEqual(c.receipt, receipt), 'REMOTE_RECEIPT_CONFLICT')
            if (finish) return finish
            c.receipt = receipt
            const receiptV5 = buildRemoteDriverTurnReceiptV5({
              scope,
              receiptV4: receipt,
              serviceTier: durableServiceTierOf(c, receipt),
              finalizedAt: new Date(now()).toISOString(),
            })
            c.turnReceiptV5 = receiptV5
            finish = runTerminalReceiptSettlement({
              deps,
              c,
              receipt,
              receiptV5,
              settle,
              release,
              releaseActive,
            })
            return finish
          },
          async abandonUndispatched(cause?: { failureCode: 'INTERNAL_ERROR'; diagnostic: string }) {
            need(!inputAttempted && c.input === null && !c.receipt)
            need(
              cause === undefined ||
                (cause.failureCode === 'INTERNAL_ERROR' && /^[a-z0-9_]{1,64}$/.test(cause.diagnostic)),
            )
            const failureCode = cause?.failureCode ?? 'USER_CANCELLED'
            if (!hostAttempted && !c.hostStartAttempted) {
              return (await prehostAbort(failureCode, false, cause?.diagnostic))
                ? { state: 'proven' as const, requestId: c.requestId }
                : { state: 'pending' as const }
            }
            const client = await deps.pool.connect()
            try {
              await client.query('BEGIN')
              const journal = await client.query(
                `/* remote-driver-v4:abandon-undispatched */
                 UPDATE request_finalize_journal
                    SET state = 'aborted',
                        final_credits = 0,
                        failure_code = $5,
                        error_msg = $6,
                        updated_at = NOW()
                  WHERE request_id = $1
                    AND user_id = $2
                    AND ctx->>'remoteNativeBillingRecovery' = $3
                    AND ctx#>>'{remoteDriverV4,scope,operationId}' = $4
                    AND state = 'inflight'
                    AND ctx#>>'{remoteDriverV4,hostStartAttempted}' = 'true'
                    AND ctx#>'{remoteDriverV4,input}' = 'null'::jsonb
                    AND ctx#>'{remoteDriverV4,receipt}' = 'null'::jsonb`,
                [
                  c.requestId,
                  scope.uid,
                  REMOTE_DRIVER_V4_BILLING_RECOVERY_VERSION,
                  scope.operationId,
                  failureCode,
                  cause?.diagnostic ?? 'remote_driver_v4_abandoned_before_dispatch',
                ],
              )
              if (journal.rowCount !== 1) {
                await client.query('ROLLBACK')
                return { state: 'pending' as const }
              }
              if (c.native) {
                const released =
                  c.usagePolicy.mode === 'cumulative'
                    ? await client.query(
                        `UPDATE remote_native_threads
                            SET pending_request_id = NULL,
                                updated_at = NOW()
                          WHERE uid = $1
                            AND operation_id = $2
                            AND native_thread_id = $3
                            AND pending_request_id = $4
                            AND total = $5::jsonb`,
                        [
                          scope.uid,
                          scope.operationId,
                          c.native.sessionId,
                          c.requestId,
                          JSON.stringify(c.native.baseline),
                        ],
                      )
                    : await client.query(
                        `UPDATE remote_native_threads
                            SET pending_request_id = NULL,
                                updated_at = NOW()
                          WHERE uid = $1
                            AND operation_id = $2
                            AND native_thread_id = $3
                            AND pending_request_id = $4`,
                        [scope.uid, scope.operationId, c.native.sessionId, c.requestId],
                      )
                need(released.rowCount === 1)
              }
              await client.query('COMMIT')
            } catch (err) {
              await client.query('ROLLBACK').catch(() => {})
              throw err
            } finally {
              client.release()
            }
            await releaseSoftReservation(deps.preCheckRedis, c, deps.log, release)
            releaseActive()
            return { state: 'proven' as const, requestId: c.requestId }
          },
          async stop(value) {
            if (value.userSubmitted || !value.remoteStopped) return
            if (value.nodeAdmissionRejected && !c.native && !inputAttempted) {
              await prehostAbort(
                'INTERNAL_ERROR',
                true,
                value.nodeAdmissionReason ?? 'REMOTE_NODE_MEMORY_EXHAUSTED',
              )
              return
            }
            const noTurnEffect = !c.native && !inputAttempted
            if ((value.hostStartAttempted || hostAttempted || c.hostStartAttempted) && !noTurnEffect) {
              return
            }
            await prehostAbort('USER_CANCELLED', noTurnEffect)
          },
        }
      } catch (err) {
        releaseActive()
        throw err
      }
    },
  }
}

async function importDriverV4Spool(
  pool: Pool,
  c: RemoteDriverJournalContextV4,
  root: string,
  now: () => number = Date.now,
): Promise<void> {
  if (c.receipt || !c.native || !c.input || !c.hostStartAttempted) return
  need(UUID_RE.test(c.scope.operationId) && /^[1-9][0-9]{0,15}$/.test(c.scope.generation))
  const dir = join(root, c.scope.operationId, c.scope.generation, 'journal')
  let files: string[]
  try {
    files = readdirSync(dir)
      .filter((f) => /^[0-9]{8}-native-terminal\.json$/.test(f))
      .sort()
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return
    throw err
  }
  for (const file of files) {
    const fd = openSync(
      join(dir, file),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    )
    let raw: unknown
    try {
      const st = fstatSync(fd)
      need(
        st.isFile() &&
          st.nlink === 1 &&
          st.size <= 262_144 &&
          !(st.mode & 0o022) &&
          st.uid === process.getuid?.(),
      )
      raw = JSON.parse(readFileSync(fd, 'utf8'))
    } finally {
      closeSync(fd)
    }
    const r = validateDriverReceiptForScope(raw, c.scope, c.usagePolicy)
    if (
      r.authorityTurnId !== c.authorityTurnId ||
      r.turnKey !== c.turnKey ||
      r.requestId !== c.requestId
    ) {
      continue
    }
    const v5 = buildRemoteDriverTurnReceiptV5({
      scope: c.scope,
      receiptV4: r,
      serviceTier: durableServiceTierOf(c, r),
      finalizedAt: new Date(now()).toISOString(),
    })
    const authoritativeV5 = await persistDriverReceiptV4(pool, c, r, v5)
    c.receipt = r
    c.turnReceiptV5 = authoritativeV5 ?? v5
    return
  }
}

function hasDriverV4StoppedJournal(c: RemoteDriverJournalContextV4, root: string): boolean {
  if (!UUID_RE.test(c.scope.operationId) || !/^[1-9][0-9]{0,15}$/.test(c.scope.generation)) {
    return false
  }
  const dir = join(root, c.scope.operationId, c.scope.generation, 'journal')
  let files: string[]
  try {
    files = readdirSync(dir)
      .filter((f) => /^[0-9]{8}-stopped\.json$/.test(f))
      .sort()
  } catch {
    return false
  }
  for (const file of files) {
    let fd: number | undefined
    try {
      fd = openSync(
        join(dir, file),
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      )
      const st = fstatSync(fd)
      if (
        !st.isFile() ||
        st.nlink !== 1 ||
        st.size > 65_536 ||
        Boolean(st.mode & 0o022) ||
        st.uid !== process.getuid?.()
      ) {
        continue
      }
      const raw = JSON.parse(readFileSync(fd, 'utf8')) as { remoteStopped?: unknown }
      if (raw?.remoteStopped === true) return true
    } catch {
      // Ignore unreadable or malformed candidate stop files.
    } finally {
      if (fd !== undefined) {
        try {
          closeSync(fd)
        } catch {}
      }
    }
  }
  return false
}

async function abortDeadNullReceiptDriverV4Turn(
  pool: Pool,
  c: RemoteDriverJournalContextV4,
  hasStoppedJournal: boolean,
  graceMs: number,
): Promise<boolean> {
  if (c.receipt !== null) return false
  const boundedGraceMs = Math.max(0, Math.floor(graceMs))
  const staleVanishedMs = Math.max(boundedGraceMs, NULL_RECEIPT_VANISHED_GRACE_MS)
  const clearPendingOwner =
    c.native !== undefined && (c.usagePolicy.mode === 'per_turn' || c.input === null)
  const expectedBaselineJson =
    clearPendingOwner && c.usagePolicy.mode === 'cumulative'
      ? JSON.stringify(c.native!.baseline)
      : null
  const res = await pool.query<{ aborted_count: number }>(
    `/* remote-driver-v4:null-receipt-abort */
     WITH ev AS (
       SELECT
         CASE
           WHEN d.outcome = 'interrupted' OR d.failure_code = 'USER_CANCELLED' THEN 'USER_CANCELLED'
           ELSE 'INTERNAL_ERROR'
         END AS journal_failure_code,
         CASE
           WHEN NOT $5::boolean AND NOT $6::boolean
             AND (d.dispatch_id IS NULL OR d.outcome IS DISTINCT FROM 'completed')
             AND (
               b.state = 'released' OR b.state = 'unknown' OR b.expires_at <= NOW()
               OR ac.state = 'vanished'
               OR (d.status = 'terminal' AND d.outcome = ANY('{crashed,not_accepted,executed_error,interrupted}'::text[]))
               OR d.producer_fenced_at IS NOT NULL
             ) THEN 'remote_driver_v4_prehost_stopped'
           WHEN NOT $6::boolean
             AND (d.dispatch_id IS NULL OR d.outcome IS DISTINCT FROM 'completed')
             AND (
               (
                 (b.state = 'released' OR b.expires_at <= NOW() OR b.operation_id IS NULL)
                 AND (
                   $7::boolean
                   OR ac.state = 'vanished'
                   OR (d.status = 'terminal' AND d.outcome = ANY('{crashed,not_accepted,executed_error,interrupted}'::text[]))
                   OR d.producer_fenced_at IS NOT NULL
                   OR COALESCE(b.updated_at, j0.created_at) <= NOW() - ($13::bigint * INTERVAL '1 millisecond')
                 )
               )
               OR (
                 b.state = 'unknown'
                 AND COALESCE(b.updated_at, j0.created_at) <= NOW() - ($13::bigint * INTERVAL '1 millisecond')
                 AND (
                   $7::boolean
                   OR ac.state = 'vanished'
                   OR ac.id IS NULL
                   OR (d.status = 'terminal' AND d.outcome = ANY('{crashed,not_accepted,executed_error,interrupted}'::text[]))
                   OR d.producer_fenced_at IS NOT NULL
                 )
               )
               OR (
                 ac.state = 'vanished'
                 AND COALESCE(ac.updated_at, j0.created_at) <= NOW() - ($14::bigint * INTERVAL '1 millisecond')
               )
             ) THEN 'remote_driver_v4_pre_dispatch_stopped'
           WHEN $6::boolean
             AND (d.dispatch_id IS NULL OR d.outcome IS DISTINCT FROM 'completed')
             AND (
               (
                 (
                   b.state = 'released' OR b.expires_at <= NOW() OR b.operation_id IS NULL
                   OR ($7::boolean AND d.status = 'terminal' AND d.outcome = ANY('{crashed,not_accepted,executed_error,interrupted}'::text[]))
                 )
                 AND (
                   $7::boolean
                   OR (d.status = 'terminal' AND d.outcome = ANY('{crashed,not_accepted,executed_error,interrupted}'::text[]))
                   OR (d.producer_fenced_at IS NOT NULL AND d.producer_fenced_at <= NOW() - ($13::bigint * INTERVAL '1 millisecond'))
                   OR (ac.state = 'vanished' AND COALESCE(ac.updated_at, j0.created_at) <= NOW() - ($14::bigint * INTERVAL '1 millisecond'))
                 )
               )
               OR (
                 d.status = 'terminal'
                 AND d.outcome = ANY('{crashed,not_accepted,executed_error,interrupted}'::text[])
                 AND (ac.state = 'vanished' OR ac.id IS NULL OR b.state = 'unknown')
                 AND COALESCE(d.terminal_at, b.updated_at, ac.updated_at, j0.created_at) <= NOW() - ($13::bigint * INTERVAL '1 millisecond')
               )
               OR (
                 ac.state = 'vanished'
                 AND COALESCE(ac.updated_at, j0.created_at) <= NOW() - ($14::bigint * INTERVAL '1 millisecond')
               )
             ) THEN 'remote_driver_v4_terminal_null_receipt'
           ELSE NULL
         END AS reason
       FROM request_finalize_journal j0
       LEFT JOIN turn_dispatches d
         ON d.dispatch_id = $8::uuid AND d.user_id = $2::bigint AND d.attempt_no = $9::integer
       LEFT JOIN agent_containers ac
         ON ac.id = $10::bigint AND ac.user_id = $2::bigint
       LEFT JOIN remote_agent_bindings b
         ON b.operation_id = $11::uuid AND b.generation = $12::bigint AND b.remote_protocol_version = 4
       WHERE j0.request_id = $1
         AND j0.user_id = $2::bigint
         AND (ac.id IS NULL OR (ac.state IN ('active', 'vanished') AND ac.runtime_kind IN ('docker', 'desktop')))
     ),
     aborted AS (
       UPDATE request_finalize_journal j
          SET state = 'aborted',
              final_credits = 0,
              failure_code = ev.journal_failure_code,
              error_msg = ev.reason,
              updated_at = NOW()
         FROM ev
        WHERE j.request_id = $1
          AND j.user_id = $2::bigint
          AND j.ctx->>'remoteNativeBillingRecovery' = $3
          AND j.state = 'inflight'
          AND j.ctx->'remoteDriverV4' = $4::jsonb
          AND j.ctx#>'{remoteDriverV4,receipt}' = 'null'::jsonb
          AND ev.reason IS NOT NULL
          AND NOT EXISTS (
            SELECT 1 FROM usage_records u
             WHERE u.request_id = j.request_id AND u.user_id = j.user_id
          )
        RETURNING j.request_id
     ),
     cleared_thread AS (
       UPDATE remote_native_threads t
          SET pending_request_id = NULL,
              updated_at = NOW()
        WHERE $15::boolean
          AND EXISTS (SELECT 1 FROM aborted)
          AND t.uid = $2::bigint
          AND t.operation_id = $11::uuid
          AND t.native_thread_id = $16::text
          AND t.pending_request_id = $1
          AND ($17::jsonb IS NULL OR t.total = $17::jsonb)
        RETURNING 1
     )
     SELECT (SELECT COUNT(*)::int FROM aborted) AS aborted_count`,
    [
      c.requestId,
      c.scope.uid,
      REMOTE_DRIVER_V4_BILLING_RECOVERY_VERSION,
      JSON.stringify(c),
      c.native !== undefined,
      c.input !== null,
      hasStoppedJournal,
      c.dispatchId,
      c.attemptNo,
      c.scope.containerDbId,
      c.scope.operationId,
      c.scope.generation,
      boundedGraceMs,
      staleVanishedMs,
      clearPendingOwner,
      c.native?.sessionId ?? '',
      expectedBaselineJson,
    ],
  )
  return Number(res.rows[0]?.aborted_count ?? 0) === 1
}

interface RecoverRemoteDriverTurnBillingOptions {
  limit?: number
  settle?: typeof settleUsageAndLedger
  evidenceRoot?: string
  nullReceiptGraceMs?: number
  now?: () => number
  preloadedRows?: Array<JournalRow & { request_id: string; user_id: string }>
}

/**
 * Durable-receipt-only crash recovery for `remote-driver-v4` journals.
 * Never opens an SSH/model port or re-executes a turn.
 */
export async function recoverRemoteDriverTurnBilling(
  deps: Pick<RemoteDriverTurnFinanceDeps, 'pool' | 'preCheckRedis' | 'log'>,
  options: RecoverRemoteDriverTurnBillingOptions = {},
): Promise<{ proven: number; pending: number }> {
  const limit = Math.min(100, Math.max(1, Math.floor(options.limit ?? 25)))
  const evidenceRoot = options.evidenceRoot ?? '/var/lib/openclaude/remote-native'
  const nullReceiptGraceMs = options.nullReceiptGraceMs ?? NULL_RECEIPT_TERMINAL_GRACE_MS
  const rows =
    options.preloadedRows ??
    (
      await deps.pool.query<JournalRow & { request_id: string; user_id: string }>(
        `/* remote-driver-v4:recovery-scan */
         SELECT request_id, user_id::text, state, ctx, updated_at
           FROM request_finalize_journal
          WHERE ctx->>'remoteNativeBillingRecovery' = $1
            AND (
              state IN ('inflight', 'finalizing')
              OR (
                state = 'committed'
                AND EXISTS (
                  SELECT 1 FROM remote_native_threads t
                   WHERE t.uid = user_id AND t.pending_request_id = request_id
                )
              )
            )
          ORDER BY updated_at ASC
          LIMIT $2`,
        [REMOTE_DRIVER_V4_BILLING_RECOVERY_VERSION, limit],
      )
    ).rows

  let proven = 0
  let pending = 0
  const touchTargets: Array<{ requestId: string; uid: string; ctxJson: string }> = []
  for (const row of rows) {
    try {
      const c = parseContextV4(row.ctx.remoteDriverV4)
      need(c.requestId === row.request_id && c.scope.uid === row.user_id)
      await importDriverV4Spool(deps.pool, c, evidenceRoot, options.now)
      if (
        !c.receipt &&
        (await abortDeadNullReceiptDriverV4Turn(
          deps.pool,
          c,
          hasDriverV4StoppedJournal(c, evidenceRoot),
          nullReceiptGraceMs,
        ))
      ) {
        await releaseSoftReservation(deps.preCheckRedis, c, deps.log)
        proven++
        continue
      }
      if (!c.receipt) {
        touchTargets.push({ requestId: c.requestId, uid: c.scope.uid, ctxJson: JSON.stringify(c) })
        pending++
        continue
      }
      if (await proveAndRepairV4(deps.pool, c)) {
        await releaseSoftReservation(deps.preCheckRedis, c, deps.log)
        proven++
        continue
      }
      if (row.state === 'finalizing') {
        // sast-ignore: SEC-SAST-UNBOUNDED-LOOP-AWAIT -- per-row CAS reclaim precedes sequential ledger settlement to avoid per-user lock contention
        const reset = await deps.pool.query(
          `/* remote-driver-v4:reclaim */
           UPDATE request_finalize_journal
              SET state = 'inflight',
                  ctx = ctx - 'settlementClaimId',
                  updated_at = NOW()
            WHERE request_id = $1
              AND user_id = $2
              AND ctx->>'remoteNativeBillingRecovery' = $3
              AND ctx->'remoteDriverV4' = $4::jsonb
              AND state = 'finalizing'
              AND updated_at < NOW() - ($5::bigint * INTERVAL '1 millisecond')
              AND NOT EXISTS (
                SELECT 1 FROM usage_records u WHERE u.request_id = $1 AND u.user_id = $2
              )`,
          [
            c.requestId,
            c.scope.uid,
            REMOTE_DRIVER_V4_BILLING_RECOVERY_VERSION,
            JSON.stringify(c),
            STALE_SETTLEMENT_MS,
          ],
        )
        if (reset.rowCount !== 1) {
          pending++
          continue
        }
      }
      if (await settleDriverReceiptV4(deps.pool, c, options.settle ?? settleUsageAndLedger)) {
        await releaseSoftReservation(deps.preCheckRedis, c, deps.log)
        proven++
      } else {
        pending++
      }
    } catch (err) {
      pending++
      deps.log.warn('remote_driver_v4_billing_recovery_pending', {
        requestId: row.request_id,
        reason: sanitizeBillingDiagnostic(err),
      })
    }
  }
  if (touchTargets.length > 0) {
    try {
      await deps.pool.query(
        `UPDATE request_finalize_journal j
            SET updated_at = NOW()
           FROM unnest($1::text[], $2::bigint[], $3::jsonb[]) AS u(request_id, user_id, remote_ctx)
          WHERE j.request_id = u.request_id
            AND j.user_id = u.user_id
            AND j.state = 'inflight'
            AND j.ctx->'remoteDriverV4' = u.remote_ctx
            AND j.ctx#>'{remoteDriverV4,receipt}' = 'null'::jsonb`,
        [
          touchTargets.map((t) => t.requestId),
          touchTargets.map((t) => t.uid),
          touchTargets.map((t) => t.ctxJson),
        ],
      )
    } catch {
      deps.log.warn('remote_driver_v4_billing_recovery_pending', {})
    }
  }
  return { proven, pending }
}
