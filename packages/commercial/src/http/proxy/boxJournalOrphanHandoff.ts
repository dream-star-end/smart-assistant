/** Waiting & orphaned tool handoff lookup and recovery claim/release. */
import {
  clearOrphanRecoveryClaim,
  selectOrphanToolHandoffRows,
  selectWaitingToolHandoffRows,
  updateClaimOrphanRecovery,
} from '../../billing/boxBillingStore.js'
import { parseBoxBillingContext } from './boxBillingContext.js'
import { type BoxJournalPool, rollbackQuietly } from './boxDurableJournalTypes.js'
import { lock } from './boxJournalPrimitives.js'
import {
  orphanRecoveryHolderIsStale,
  resumingParentWithUnsentChildSql,
  sameTurnOrphanStoppedProofValid,
  stoppedUnsentChildCtxSql,
  unsentChildStopInflightSql,
  unsentResumeChildClaimSql,
} from './boxOrphanRecovery.js'
import { parseBoxStoredToolHandoff } from './boxStoredToolHandoff.js'

/** OCV5-322 / OCV5-377: the handoff of this very turn that still waits for
 * exactly these tool results. "waiting" carries the run identity a stop
 * needs; "live" when it cannot be taken over (a Stop or another recovery is
 * already on it, more than one row, or a malformed identity). */
export async function findBoxWaitingToolHandoff(
  pool: BoxJournalPool,
  input: { uid: bigint; sessionId: string; turnKey: string; toolIds: readonly string[] },
): Promise<
  | { kind: 'none' }
  | { kind: 'live' }
  | {
      kind: 'waiting'
      identity: {
        requestId: string
        uid: bigint
        accountId: bigint
        runNonce: string
        leaseEpoch: string
      }
    }
> {
  const want = [...input.toolIds].sort().join(',')
  const rows = await selectWaitingToolHandoffRows(pool, {
    uid: input.uid,
    sessionId: input.sessionId,
    turnKey: input.turnKey,
    unsentChildStopInflightSql: unsentChildStopInflightSql('handoff_row'),
    resumingParentSql: resumingParentWithUnsentChildSql('handoff_row'),
  })
  const matches = rows.filter((row) => {
    const handoff = parseBoxStoredToolHandoff(row.ctx.boxToolHandoff)
    return (
      handoff === null ||
      handoff.toolUses
        .map((use) => use.id)
        .sort()
        .join(',') === want
    )
  })
  if (matches.length === 0) return { kind: 'none' }
  if (matches.length !== 1) return { kind: 'live' }
  const row = matches[0]!
  const ctx = row.ctx
  if (
    parseBoxStoredToolHandoff(ctx.boxToolHandoff) === null ||
    row.unsent_stop_inflight === true ||
    ctx.boxCancelIntent !== undefined ||
    ctx.boxRecoveredBy !== undefined ||
    typeof ctx.boxAccountId !== 'string' ||
    !/^[1-9][0-9]{0,19}$/.test(ctx.boxAccountId) ||
    typeof ctx.boxRunNonce !== 'string' ||
    !/^[a-f0-9]{24}$/.test(ctx.boxRunNonce) ||
    typeof ctx.boxLeaseEpoch !== 'string' ||
    !/^[a-f0-9]{32}$/.test(ctx.boxLeaseEpoch)
  ) {
    return { kind: 'live' }
  }
  return {
    kind: 'waiting',
    identity: {
      requestId: row.request_id,
      uid: input.uid,
      accountId: BigInt(ctx.boxAccountId),
      runNonce: ctx.boxRunNonce,
      leaseEpoch: ctx.boxLeaseEpoch,
    },
  }
}

/** OCV5-304: a recovered dispatch ("从断点继续"/"重新尝试") resends the same
 * tool results under a new turn key. Finds the single record of exactly this
 * tool exchange under another turn key whose dispatch is terminal. */
export async function findBoxOrphanToolHandoff(
  pool: BoxJournalPool,
  input: { uid: bigint; sessionId: string; turnKey: string; toolIds: readonly string[] },
): Promise<
  | { kind: 'none' }
  | { kind: 'live' }
  | { kind: 'claimed' }
  | {
      kind: 'orphan'
      stopped: boolean
      staleClaim?: string
      identity: {
        requestId: string
        uid: bigint
        accountId: bigint
        runNonce: string
        leaseEpoch: string
      }
    }
> {
  if (
    input.toolIds.length < 1 ||
    input.toolIds.length > 32 ||
    input.toolIds.some((id) => !/^toolu_[A-Za-z0-9_-]{1,120}$/.test(id))
  ) {
    return { kind: 'none' }
  }
  const want = [...input.toolIds].sort().join(',')
  const rows = await selectOrphanToolHandoffRows(pool, {
    uid: input.uid,
    sessionId: input.sessionId,
    turnKey: input.turnKey,
    unsentChildStopInflightSql: unsentChildStopInflightSql('handoff_row'),
    stoppedUnsentChildCtxSql: stoppedUnsentChildCtxSql('handoff_row'),
    resumingParentSql: resumingParentWithUnsentChildSql('handoff_row'),
  })
  const matches = rows.filter((row) => {
    const handoff = parseBoxStoredToolHandoff(row.ctx.boxToolHandoff)
    return (
      handoff !== null &&
      handoff.toolUses
        .map((use) => use.id)
        .sort()
        .join(',') === want
    )
  })
  if (matches.length === 0) return { kind: 'none' }
  if (matches.length !== 1) return { kind: 'live' }
  const row = matches[0]!
  const ctx = row.ctx
  const sameTurn = ctx.boxTurnKey === input.turnKey
  const stopped = ctx.boxState === 'failed_stopped'
  // Same-turn live handoff belongs to claimToolResume; a user Stop (or
  // supersedeWaiting stop) on this turn must not be resurrected by late tool
  // results. Only a remote worker failure/keeper stop already proven while
  // the container waited on the tool (e.g. AskUserQuestion) continues fresh.
  if (sameTurn && !sameTurnOrphanStoppedProofValid(ctx, row.stopped_unsent_child_ctx)) {
    return { kind: 'none' }
  }
  // A failed recovery gives the exchange back only before admission or
  // after its admitted invocation is proven stopped without a successor.
  let staleClaim: string | undefined
  if (ctx.boxRecoveredBy !== undefined) {
    if (typeof ctx.boxRecoveredBy !== 'string') return { kind: 'claimed' }
    const claimer = await pool.query<{ state: string; ctx: Record<string, unknown> }>(
      'SELECT state, ctx FROM request_finalize_journal WHERE request_id=$1 AND user_id=$2',
      [ctx.boxRecoveredBy, input.uid.toString()],
    )
    const holder = claimer.rows[0]
    if (!(await orphanRecoveryHolderIsStale(pool.query.bind(pool), input.uid, ctx, holder))) {
      return { kind: 'claimed' }
    }
    staleClaim = ctx.boxRecoveredBy
  }
  // A Stop already in flight (cancel intent, not yet proven) is not ours.
  if (!stopped && (ctx.boxCancelIntent !== undefined || row.unsent_stop_inflight === true)) {
    return { kind: 'live' }
  }
  const billing = parseBoxBillingContext(ctx.boxBillingContext)
  if (
    !billing?.dispatchId ||
    typeof ctx.boxAccountId !== 'string' ||
    !/^[1-9][0-9]{0,19}$/.test(ctx.boxAccountId) ||
    typeof ctx.boxRunNonce !== 'string' ||
    !/^[a-f0-9]{24}$/.test(ctx.boxRunNonce) ||
    typeof ctx.boxLeaseEpoch !== 'string' ||
    !/^[a-f0-9]{32}$/.test(ctx.boxLeaseEpoch)
  ) {
    return { kind: 'live' }
  }
  const dispatch = await pool.query<{ status: string }>(
    'SELECT status FROM turn_dispatches WHERE user_id=$1 AND dispatch_id::text=$2',
    [input.uid.toString(), billing.dispatchId],
  )
  const dispatchStatus = dispatch.rows[0]?.status
  if (
    sameTurn
      ? !dispatchStatus || !['admitted', 'accepted', 'running', 'terminal'].includes(dispatchStatus)
      : dispatchStatus !== 'terminal'
  ) {
    return { kind: 'live' }
  }
  return {
    kind: 'orphan',
    stopped,
    ...(staleClaim ? { staleClaim } : {}),
    identity: {
      requestId: row.request_id,
      uid: input.uid,
      accountId: BigInt(ctx.boxAccountId),
      runNonce: ctx.boxRunNonce,
      leaseEpoch: ctx.boxLeaseEpoch,
    },
  }
}

/** OCV5-304: exactly one recovery may continue an orphaned exchange. Taken
 * under the same session advisory lock as recordUserCancelIntent. */
export async function claimBoxOrphanRecovery(
  pool: BoxJournalPool,
  input: { requestId: string; uid: bigint; by: string; replacing?: string },
): Promise<boolean> {
  const client = await pool.connect()
  let committed = false
  try {
    await client.query('BEGIN')
    const peek = await client.query<{ ctx: Record<string, unknown> }>(
      'SELECT ctx FROM request_finalize_journal WHERE request_id=$1 AND user_id=$2',
      [input.requestId, input.uid.toString()],
    )
    const sessionId = peek.rows[0]?.ctx?.boxSessionId
    if (
      peek.rowCount !== 1 ||
      typeof sessionId !== 'string' ||
      !/^[A-Za-z0-9._:-]{1,256}$/.test(sessionId)
    ) {
      await client.query('ROLLBACK')
      committed = true
      return false
    }
    await lock(client, [`box:session:${input.uid}:${sessionId}`])
    if (input.replacing !== undefined) {
      const parent = await client.query<{ ctx: Record<string, unknown> }>(
        'SELECT ctx FROM request_finalize_journal WHERE request_id=$1 AND user_id=$2 FOR UPDATE',
        [input.requestId, input.uid.toString()],
      )
      const ctx = parent.rows[0]?.ctx
      if (!ctx || ctx.boxRecoveredBy !== input.replacing) {
        await client.query('ROLLBACK')
        committed = true
        return false
      }
      const holder = await client.query<{ state: string; ctx: Record<string, unknown> }>(
        'SELECT state,ctx FROM request_finalize_journal WHERE request_id=$1 AND user_id=$2 FOR UPDATE',
        [input.replacing, input.uid.toString()],
      )
      if (
        !(await orphanRecoveryHolderIsStale(
          client.query.bind(client),
          input.uid,
          ctx,
          holder.rows[0],
        ))
      ) {
        await client.query('ROLLBACK')
        committed = true
        return false
      }
    }
    const changed = await updateClaimOrphanRecovery(client, {
      requestId: input.requestId,
      uid: input.uid,
      by: input.by,
      sessionId,
      replacing: input.replacing ?? null,
      resumingParentSql: resumingParentWithUnsentChildSql(
        'handoff_row',
        unsentResumeChildClaimSql('resume_child'),
      ),
    })
    await client.query('COMMIT')
    committed = true
    return changed
  } finally {
    if (!committed) await rollbackQuietly(client)
    client.release()
  }
}

/** Give the exchange back when the claimed recovery could not stop it. */
export async function releaseBoxOrphanRecovery(
  pool: BoxJournalPool,
  input: { requestId: string; uid: bigint; by: string },
): Promise<void> {
  await clearOrphanRecoveryClaim(pool, input)
}
