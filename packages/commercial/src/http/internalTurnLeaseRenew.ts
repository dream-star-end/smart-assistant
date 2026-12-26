/** Rolling signed turn-lease renewal for active long CCB turns. */

import type { IncomingMessage, ServerResponse } from 'node:http'

import { readBoundedJson, sendJson } from '@openclaude/kernel'
import {
  ModelAuthorityError,
  TURN_LEASE_TTL_MS,
  type TurnLease,
  verifyTurnLease,
} from '@openclaude/protocol'
import type { Pool } from 'pg'

import { ContainerIdentityError, type ContainerIdentityRepo } from '../auth/containerIdentity.js'
import { admitContainerRequest } from '../middleware/requestAdmission.js'
import {
  bindLegacyCodexTurnKeyInTx,
  inspectLeaseRenewFinalizeJournalInTx,
} from '../billing/requestFinalizeJournal.js'
import { lockTurnBillingKeys } from '../billing/turnLock.js'
import { hasExtendableHeadlessLease, resolveDispatchRowExecutionSpan } from '../dispatch/executionSpanRegistry.js'
import { type Logger, rootLogger } from '../logging/logger.js'
import type { AuthoritySigner } from '../ws/authoritySigner.js'
import { proveUnrelatedActiveTurnEpochs, proveUnrelatedRemoteEpochs } from '../middleware/remoteLeaseScope.js'
import { REQUEST_ID_HEADER, ensureRequestId, isObj, setSecurityHeaders } from './util.js'

export { TURN_LEASE_RENEW_PATH } from '@openclaude/protocol'
const MAX_BODY_BYTES = 24 * 1024
const TURN_KEY_RE = /^[0-9a-f]{64}$/

export interface TurnLeaseRenewHandlerDeps {
  identityRepo: ContainerIdentityRepo
  pgPool: Pool
  getSigner: () => AuthoritySigner | undefined
  selfhostRemoteScopes?: boolean
  now?: () => number
  logger?: Logger
  verify?: (
    req: IncomingMessage,
    ctx: { hostUuid: string; boundIp: string },
  ) => Promise<import('../auth/containerIdentity.js').ContainerIdentity>
}

export interface TurnLeaseRenewHandlerCtx {
  hostUuid: string
  boundIp: string
}

export type TurnLeaseRenewHandler = (
  req: IncomingMessage,
  res: ServerResponse,
  ctx: TurnLeaseRenewHandlerCtx,
) => Promise<void>

export function makeTurnLeaseRenewHandler(deps: TurnLeaseRenewHandlerDeps): TurnLeaseRenewHandler {
  const log = (deps.logger ?? rootLogger).child({ subsys: 'internalTurnLeaseRenew' })
  return async (req, res, ctx) => {
    setSecurityHeaders(res)
    const requestId = ensureRequestId(req)
    res.setHeader(REQUEST_ID_HEADER, requestId)
    if (req.method !== 'POST') {
      sendJson(res, 405, { error: { code: 'METHOD_NOT_ALLOWED', message: 'POST required' } })
      return
    }

    let identity: Awaited<ReturnType<typeof admitContainerRequest>>
    try {
      identity = await (deps.verify
        ? deps.verify(req, ctx)
        : admitContainerRequest(req, ctx, deps.identityRepo))
    } catch (err) {
      if (err instanceof ContainerIdentityError) {
        log.warn('turn_lease_renew_identity_failed', { requestId, errcode: err.code })
        sendJson(res, 401, {
          error: { code: 'UNAUTHORIZED', message: 'container identity verification failed' },
        })
        return
      }
      throw err
    }

    let raw: unknown
    try {
      raw = await readBoundedJson(req, MAX_BODY_BYTES)
    } catch {
      sendJson(res, 400, { error: { code: 'INVALID_BODY', message: 'invalid JSON body' } })
      return
    }
    if (
      !isObj(raw) ||
      typeof raw.turnKey !== 'string' ||
      !TURN_KEY_RE.test(raw.turnKey) ||
      typeof raw.lease !== 'string' ||
      raw.lease.length > 20_000 ||
      (raw.remote !== undefined && typeof raw.remote !== 'boolean')
    ) {
      sendJson(res, 400, { error: { code: 'INVALID_BODY', message: 'turnKey or lease malformed' } })
      return
    }

    const signer = deps.getSigner()
    if (!signer) {
      sendJson(res, 503, {
        error: { code: 'SIGNER_UNAVAILABLE', message: 'lease signer unavailable' },
      })
      return
    }
    const now = (deps.now ?? Date.now)()
    const remoteTurn = raw.remote === true
    const remoteHintPresent = raw.remote !== undefined
    let lease: TurnLease
    try {
      lease = verifyTurnLease(raw.lease, signer.reader().keyring(), now, { allowExpired: true })
    } catch (err) {
      const code = err instanceof ModelAuthorityError ? err.code : 'INVALID'
      log.warn('turn_lease_renew_verify_failed', { requestId, code })
      sendJson(res, 403, {
        error: { code: 'LEASE_INVALID', message: 'signed turn lease rejected' },
      })
      return
    }
    if (lease.uid !== identity.userId || lease.containerId !== identity.containerId) {
      sendJson(res, 403, {
        error: { code: 'LEASE_IDENTITY_MISMATCH', message: 'lease identity mismatch' },
      })
      return
    }

    const client = await deps.pgPool.connect()
    try {
      await client.query('BEGIN')
      await lockTurnBillingKeys(client, BigInt(identity.userId), [raw.turnKey])

      const terminal = await client.query(
        `SELECT 1 FROM server_authored_turn_anchor_map
          WHERE user_id=$1 AND turn_key=$2 LIMIT 1`,
        [`c:${identity.userId}`, raw.turnKey],
      )
      const waived = await client.query(
        'SELECT 1 FROM turn_waivers WHERE user_id=$1 AND turn_key=$2 LIMIT 1',
        [identity.userId, raw.turnKey],
      )
      if (terminal.rowCount || waived.rowCount) {
        await client.query('ROLLBACK')
        sendJson(res, 409, { error: { code: 'TURN_FINALIZED', message: 'turn already finalized' } })
        return
      }

      // This immutable mapping follows open-dispatch retention (never GC).
      // Once turn_key is bound, renewal is a constant-size point lookup and
      // remains valid across arbitrarily long tools and journal retention.
      const dispatch = await client.query<{
        turn_key: string | null
        canonical_model: string
        attempt_no: number
        dispatch_id: string
        dispatch_attempt_no: number
        status: string
        terminal_at: Date | null
        producer_fenced_at: Date | null
        agent_container_id: string | null
        session_id?: string | null
        owner_id?: string | null
        client_message_id?: string | null
        billing_request_id?: string | null
        shutdown_ctx?: unknown
      }>(
        `SELECT atd.turn_key, atd.canonical_model, atd.attempt_no,
                td.dispatch_id::text, td.attempt_no AS dispatch_attempt_no, td.status, td.terminal_at,
                td.producer_fenced_at, td.agent_container_id::text,
                td.session_id, td.owner_id, td.client_message_id, td.billing_request_id, td.shutdown_ctx
           FROM authority_turn_dispatches atd
           JOIN turn_dispatches td ON td.dispatch_id=atd.dispatch_id
          WHERE atd.authority_turn_id=$1 AND atd.user_id=$2
          FOR UPDATE OF atd, td`,
        [lease.authorityTurnId, identity.userId],
      )
      const active = dispatch.rows[0]
      if (active && (
        !['admitted', 'accepted'].includes(active.status) ||
        active.terminal_at !== null || active.producer_fenced_at !== null ||
        active.attempt_no !== active.dispatch_attempt_no ||
        active.canonical_model !== lease.canonicalModel ||
        (active.agent_container_id !== null && active.agent_container_id !== String(identity.containerId))
      )) {
        await client.query('ROLLBACK')
        sendJson(res, 409, { error: { code: 'TURN_NOT_ACTIVE', message: 'active turn identity rejected' } })
        return
      }
      if (active && active.agent_container_id === null) {
        // Pre-carrier cron-origin rows were admitted before a container id was
        // stamped on turn_dispatches, while the Master-signed lease already
        // binds (uid, containerId, authorityTurnId). Heal the row under lock.
        await client.query(
          `UPDATE turn_dispatches td
              SET agent_container_id = $3,
                  runtime_kind = COALESCE(runtime_kind, 'docker')
             FROM authority_turn_dispatches atd
            WHERE atd.authority_turn_id = $1
              AND atd.user_id = $2
              AND td.dispatch_id = atd.dispatch_id
              AND td.agent_container_id IS NULL`,
          [lease.authorityTurnId, identity.userId, identity.containerId],
        )
      }
      if (
        active &&
        hasExtendableHeadlessLease(
          resolveDispatchRowExecutionSpan(active, {
            connectionChallenge: lease.connectionChallenge,
            turnKey: raw.turnKey,
          }),
        )
      ) {
        // Extend lease_until for active extendable headless ExecutionSpans (delegate, swarm_worker,
        // roundtable_seat, verification, commissioning) alongside rolling turn lease renewal (OCV5-835 / OCV5-1185).
        await client.query(
          `UPDATE turn_dispatches td
              SET lease_until = GREATEST(
                    COALESCE(td.lease_until, NOW()),
                    NOW() + ($3::bigint * INTERVAL '1 millisecond')
                  )
             FROM authority_turn_dispatches atd
            WHERE atd.authority_turn_id = $1
              AND atd.user_id = $2
              AND td.dispatch_id = atd.dispatch_id
              AND td.status IN ('admitted', 'accepted')
              AND td.terminal_at IS NULL`,
          [lease.authorityTurnId, identity.userId, TURN_LEASE_TTL_MS],
        )
      }
      // Expired signatures authenticate identity only. A historical journal
      // can never reactivate a completed/revoked dispatch.
      if (!active && lease.expiresAt <= now) {
        await client.query('ROLLBACK')
        sendJson(res, 409, { error: { code: 'TURN_NOT_ACTIVE', message: 'active dispatch not found' } })
        return
      }
      if (active?.turn_key !== null && active?.turn_key !== undefined && active.turn_key !== raw.turnKey) {
        await client.query('ROLLBACK')
        sendJson(res, 409, { error: { code: 'TURN_KEY_MISMATCH', message: 'turn key does not match active dispatch' } })
        return
      }

      const evidenceSource: 'journal' | 'dispatch' = active ? 'dispatch' : 'journal'
      if (!active || active.turn_key === null) {
        // First-bind compatibility only: bounded time window, scalar existence
        // checks, and at most two Codex candidate ids. Never load the complete
        // request history or derive a total task deadline from journal age.
        const proof = await inspectLeaseRenewFinalizeJournalInTx(client, {
          userId: identity.userId,
          containerId: identity.containerId,
          authorityTurnId: lease.authorityTurnId,
          turnKey: raw.turnKey,
          sinceMs: now - 13 * 60 * 60_000,
        })
        if (!proof || proof.conflicting) {
          await client.query('ROLLBACK')
          sendJson(res, 409, { error: { code: 'TURN_KEY_MISMATCH', message: 'turn key conflicts with active evidence' } })
          return
        }
        if (!active && !proof.matching) {
          // Legacy Codex admissions precede gateway turn-key derivation.
          // Preserve the one-row inflight first binding for unexpired leases.
          if (proof.bindable.length !== 1) {
            await client.query('ROLLBACK')
            sendJson(res, 409, { error: { code: 'TURN_NOT_ACTIVE', message: 'active turn evidence not found' } })
            return
          }
          const bound = await bindLegacyCodexTurnKeyInTx(client, {
            requestId: proof.bindable[0]!,
            turnKey: raw.turnKey,
          })
          if (!bound) {
            await client.query('ROLLBACK')
            sendJson(res, 409, { error: { code: 'TURN_NOT_ACTIVE', message: 'active turn key binding lost' } })
            return
          }
        }
        if (active) {
          // Lease-only Cursor has no proxy journals. Authenticated exact
          // dispatch identity permits its first binding, atomically once.
          const bound = await client.query(
            `UPDATE authority_turn_dispatches SET turn_key=$3
              WHERE authority_turn_id=$1 AND user_id=$2 AND turn_key IS NULL`,
            [lease.authorityTurnId, identity.userId, raw.turnKey],
          )
          if (bound.rowCount !== 1) {
            await client.query('ROLLBACK')
            sendJson(res, 409, { error: { code: 'TURN_KEY_MISMATCH', message: 'durable turn key binding lost' } })
            return
          }
        }
      }

      const epoch = await client.query<{ epoch: string }>(
        'SELECT epoch::text AS epoch FROM model_security_epoch WHERE id',
      )
      const current = epoch.rowCount ? BigInt(epoch.rows[0]!.epoch) : null
      if (current === null || current !== BigInt(lease.securityEpoch)) {
        let allowed: boolean | null = null
        let remoteScopeRevoked = false
        let rejectReason = 'epoch_mismatch'
        if (current === null) {
          rejectReason = 'epoch_missing'
        } else if (!deps.selfhostRemoteScopes) {
          rejectReason = 'scoped_revalidation_disabled'
        } else if (!active) {
          rejectReason = 'dispatch_missing'
        } else if (active.status !== 'accepted' && active.status !== 'admitted') {
          rejectReason = 'dispatch_status_ineligible'
        } else if (active.turn_key !== raw.turnKey) {
          rejectReason = 'turn_key_unbound'
        } else if (active.agent_container_id !== String(identity.containerId)) {
          rejectReason = 'container_unbound'
        } else {
          // Remote-v4 uses the stronger journal + binding proof.  During the
          // rolling upgrade, old containers omit `remote`; try that proof
          // first, then use the model-scoped proof only when no remote journal
          // exists. Explicit remote=true never takes the weaker path.
          try {
            if ((!remoteHintPresent || remoteTurn) && active.billing_request_id && active.dispatch_id) {
              allowed = await proveUnrelatedRemoteEpochs(client, lease, current, raw.turnKey,
                active.billing_request_id, active.dispatch_id, active.attempt_no)
              remoteScopeRevoked = allowed === false
              if (allowed === false) rejectReason = 'remote_scope_touched_or_global_bump'
              else if (allowed === null && remoteTurn) rejectReason = 'remote_binding_or_journal_unproven'
            } else if (remoteTurn) {
              rejectReason = 'remote_dispatch_billing_unbound'
            }
            if (!remoteTurn && allowed === null) {
              allowed = await proveUnrelatedActiveTurnEpochs(
                client,
                lease,
                current,
                [lease.canonicalModel, ...(lease.auxModels ?? [])],
                active.billing_request_id && active.dispatch_id
                  ? {
                      requestId: active.billing_request_id,
                      dispatchId: active.dispatch_id,
                      attempt: active.attempt_no,
                      turnKey: raw.turnKey,
                    }
                  : undefined,
              )
              if (allowed === false) rejectReason = 'turn_model_scope_touched_or_global_bump'
            }
          } catch (err) {
            // Older selfhost databases may not have the additive scope table
            // yet.  Do not turn that compatibility gap into a 500; fail closed
            // as a config change and let the caller start a fresh turn.
            log.warn('turn_lease_scope_proof_unavailable', {
              requestId,
              error: err instanceof Error ? err.message : String(err),
            })
            allowed = null
            rejectReason = 'scope_proof_unavailable'
          }
        }
        if (allowed !== true || current === null) {
          await client.query('ROLLBACK')
          const code = remoteScopeRevoked ? 'REMOTE_LEASE_REVOKED' : 'MODEL_CONFIG_CHANGED'
          const currentEpochNum =
            current !== null && current <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(current) : undefined
          log.warn('turn_lease_renew_rejected', {
            requestId,
            dispatchId: active?.dispatch_id ?? null,
            code,
            reason: rejectReason,
            fromEpoch: lease.securityEpoch,
            currentEpoch: current?.toString() ?? null,
            canonicalModel: lease.canonicalModel,
            remote: remoteTurn,
          })
          sendJson(res, 409, {
            error: {
              code,
              message: 'model security epoch changed',
              reason: rejectReason,
              fromEpoch: lease.securityEpoch,
              ...(currentEpochNum !== undefined ? { currentEpoch: currentEpochNum } : {}),
            },
          })
          return
        }
        log.info('remote_turn_scope_revalidated', {
          requestId, dispatchId: active?.dispatch_id, from: lease.securityEpoch, current: current.toString(),
        })
      }

      const expiresAt = now + TURN_LEASE_TTL_MS
      const { originalIssuedAt: _legacyOriginalIssuedAt, ...legacyWireLease } = lease
      const renewed = {
        ...legacyWireLease,
        keyId: signer.activeKeyId,
        issuedAt: now,
        expiresAt,
      }
      const envelope = signer.signTurnLease(renewed)
      const responseSecurityEpoch =
        current !== null && current <= BigInt(Number.MAX_SAFE_INTEGER)
          ? Number(current)
          : lease.securityEpoch
      await client.query('COMMIT')
      log.info('turn_lease_renewed', {
        requestId,
        userId: String(identity.userId),
        containerId: identity.containerId,
        turnKey: raw.turnKey,
        authorityTurnId: lease.authorityTurnId,
        evidence: evidenceSource,
        expiresAt,
        securityEpoch: responseSecurityEpoch,
      })
      sendJson(res, 200, { ok: true, lease: envelope, expiresAt, securityEpoch: responseSecurityEpoch })
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {})
      log.error('turn_lease_renew_failed', {
        requestId,
        turnKey: raw.turnKey,
        err: (err as Error).message,
      })
      sendJson(res, 500, { error: { code: 'INTERNAL', message: 'lease renewal failed' } })
    } finally {
      client.release()
    }
  }
}


