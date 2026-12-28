/**
 * Master-side mint/renew/release for container-local delegate Antigravity
 * relay routes (OCV5-738).
 *
 * Browser Antigravity turns get their master-minted route injected per frame
 * by the user chat bridge (`__oc_antigravity_route`). Container-local delegate
 * turns (delegate_task / taskboard patrol / review) bypass the bridge entirely,
 * so the container gateway asks this endpoint for the same kind of route
 * against the same account pool, the same `antigravity_turns` durable record
 * and the same `antigravity_relay_usage` meter.
 *
 * Two-phase on purpose: the delegate engine-billing admit already created the
 * 32-hex requestId, precheck reservation and inflight journal row. Mint reads
 * that row (never a body-supplied model/container/user), so the route can only
 * be issued for a delegate admission this container actually owns, and the
 * budget is the reservation the admission already took.
 *
 * Trust boundary mirrors internalDelegateGrokRoute: verifyContainerIdentity
 * (oc-v3 bearer + (host_uuid, bound_ip) row) decides containerId/userId, and
 * every mint input is read from the journal row — body-supplied identity or
 * model fields can never select another container's admission. Release/
 * renew scope the route to the caller's (containerId, userId), so one
 * container can never expire or slide another container's route.
 *
 * Mount gating: mounted across both selfhost and commercial masters (OCV5-897),
 * aligned with internalDelegateGrokRoute. Every mint requires verified container
 * identity plus an owned inflight `delegate_antigravity` billing journal row,
 * and `antigravityRouteAuthority.ts` re-validates that journal on relay traffic.
 */

import { randomUUID } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Pool } from 'pg'

import { readBoundedJson, sendJson } from '@openclaude/kernel'
import { isAllowedDelegateModel, isAntigravityEngineModel } from '@openclaude/protocol'

import {
  AntigravityAdmissionError,
  admitAntigravityTurn,
  describeAntigravityAdmissionError,
} from '../account-pool/antigravityAdmission.js'
import { releaseInflight, renewInflight } from '../account-pool/policy/affinity.js'
import {
  abandonAntigravityTurn,
  recordAntigravityTurn,
} from '../billing/antigravitySettle.js'
import {
  type AntigravityRelayPricingOverride,
  claimDelegateAntigravityMint,
  expireAntigravityRelayRoute,
  expireAntigravityRelayRouteForRequest,
  mintAntigravityRelayRoute,
  persistDelegateAntigravityRouteToken,
  releaseDelegateAntigravityMintClaim,
  resolveAntigravityRelayRoute,
} from '../billing/antigravityRouteContext.js'
import {
  parseBillingPricing,
  serializeBillingPricing,
} from '../billing/persistedBillingPricing.js'
import { ContainerIdentityError, type ContainerIdentityRepo } from '../auth/containerIdentity.js'
import { admitContainerRequest } from '../middleware/requestAdmission.js'
import {
  DISPATCH_ROUTE_RENEW_LEASE_TTL_MS,
  type TouchDispatchLeaseByBillingRequestIdInput,
  touchDispatchLeaseByBillingRequestId,
} from '../dispatch/turnDispatchStore.js'
import { type Logger, rootLogger } from '../logging/logger.js'
import { REQUEST_ID_HEADER, ensureRequestId, isObj, setSecurityHeaders } from './util.js'

import {
  DELEGATE_ANTIGRAVITY_ROUTE_MINT_PATH,
  DELEGATE_ANTIGRAVITY_ROUTE_RELEASE_PATH,
  DELEGATE_ANTIGRAVITY_ROUTE_RENEW_PATH,
  isDelegateAntigravityRoutePath,
} from '@openclaude/protocol'

export {
  DELEGATE_ANTIGRAVITY_ROUTE_MINT_PATH,
  DELEGATE_ANTIGRAVITY_ROUTE_RELEASE_PATH,
  DELEGATE_ANTIGRAVITY_ROUTE_RENEW_PATH,
  isDelegateAntigravityRoutePath,
}

const MAX_BODY_BYTES = 8 * 1024
const REQUEST_ID_RE = /^[0-9a-f]{32}$/
const ROUTE_TOKEN_RE = /^[0-9a-f]{64}$/

export interface DelegateAntigravityRouteDeps {
  identityRepo: ContainerIdentityRepo
  logger?: Logger
  /** Loopback relay port the minted route must target (V3_CONTAINER_PORT). */
  relayPort: number
  /** OC_ANTIGRAVITY_OAUTH_CLIENT_SECRET; empty → 503 ANTIGRAVITY_NOT_CONFIGURED. */
  clientSecret: string
  /** Journal + turn-record pool used to bind mint to an owned delegate admission. */
  pool: Pick<Pool, 'query'>
  admit?: typeof admitAntigravityTurn
  recordTurn?: typeof recordAntigravityTurn
  abandonTurn?: typeof abandonAntigravityTurn
  expireRoute?: (token: string) => Promise<void>
  expireRequest?: typeof expireAntigravityRelayRouteForRequest
  resolveRoute?: typeof resolveAntigravityRelayRoute
  releaseInflightFn?: typeof releaseInflight
  renewInflightFn?: typeof renewInflight
  touchDispatchLease?: (input: TouchDispatchLeaseByBillingRequestIdInput) => Promise<boolean>
  /** Optional live spendable balance lookup; falls back to journal antigravityBudgetCredits / precheck_credits. */
  readBalance?: (userId: bigint) => Promise<bigint>
}

export interface DelegateAntigravityRouteHandlerCtx {
  hostUuid: string
  boundIp: string
}

export type DelegateAntigravityRouteHandler = (
  req: IncomingMessage,
  res: ServerResponse,
  ctx: DelegateAntigravityRouteHandlerCtx,
) => Promise<void>

interface JournalAdmissionRow {
  user_id: string
  container_id: string | null
  state: string
  ctx: Record<string, unknown> | null
  precheck_credits: string | null
}

export function makeDelegateAntigravityRouteHandler(
  deps: DelegateAntigravityRouteDeps,
): DelegateAntigravityRouteHandler {
  const log = (deps.logger ?? rootLogger).child({ subsys: 'internalDelegateAntigravityRoute' })
  const runAdmit = deps.admit ?? admitAntigravityTurn
  const runRecord = deps.recordTurn ?? recordAntigravityTurn
  const runAbandon = deps.abandonTurn ?? abandonAntigravityTurn
  const runResolve = deps.resolveRoute ?? resolveAntigravityRelayRoute
  const runExpire = deps.expireRoute ?? expireAntigravityRelayRoute
  const runReleaseInflight = deps.releaseInflightFn ?? releaseInflight
  const runRenewInflight = deps.renewInflightFn ?? renewInflight
  const runTouchDispatchLease =
    deps.touchDispatchLease ??
    ((input: TouchDispatchLeaseByBillingRequestIdInput) =>
      touchDispatchLeaseByBillingRequestId(deps.pool, input))
  const mintInFlight = new Set<string>()

  return async (req, res, ctx) => {
    setSecurityHeaders(res)
    const requestId = ensureRequestId(req)
    res.setHeader(REQUEST_ID_HEADER, requestId)
    const path = (req.url ?? '/').split('?')[0]
    if (req.method !== 'POST') {
      sendJson(res, 405, { error: { code: 'METHOD_NOT_ALLOWED', message: 'POST required' } })
      return
    }

    let identity: Awaited<ReturnType<typeof admitContainerRequest>>
    try {
      identity = await admitContainerRequest(req, ctx, deps.identityRepo)
    } catch (err) {
      if (err instanceof ContainerIdentityError) {
        log.warn('delegate_antigravity_route_identity_failed', {
          requestId,
          path,
          errcode: err.code,
        })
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
    if (!isObj(raw)) {
      sendJson(res, 400, { error: { code: 'INVALID_BODY', message: 'object body required' } })
      return
    }

    if (path === DELEGATE_ANTIGRAVITY_ROUTE_MINT_PATH) {
      if (typeof raw.requestId !== 'string' || !REQUEST_ID_RE.test(raw.requestId)) {
        sendJson(res, 400, {
          error: { code: 'INVALID_BODY', message: 'requestId malformed' },
        })
        return
      }
      const journalRequestId = raw.requestId
      // OCV5-738 blocker 4: serialize concurrent mint attempts for the same
      // admission before allocating shared requestId resources (turn row and
      // account in-flight slot), so a racing loser cannot roll back the winner.
      if (mintInFlight.has(journalRequestId)) {
        sendJson(res, 409, {
          error: {
            code: 'DELEGATE_ANTIGRAVITY_ROUTE_ALREADY_MINTED',
            message: 'route mint already in progress for this admission',
          },
        })
        return
      }
      mintInFlight.add(journalRequestId)
      try {
        let row: JournalAdmissionRow | undefined
        try {
          const result = await deps.pool.query(
            `SELECT user_id::text AS user_id, container_id::text AS container_id, state,
                    ctx, precheck_credits::text AS precheck_credits
               FROM request_finalize_journal WHERE request_id=$1`,
            [journalRequestId],
          )
          row = result.rows[0] as JournalAdmissionRow | undefined
        } catch (err) {
          log.error('delegate_antigravity_route_journal_lookup_failed', {
            requestId,
            err: (err as Error).message,
          })
          sendJson(res, 503, {
            error: { code: 'ANTIGRAVITY_ROUTE_JOURNAL_UNAVAILABLE', message: 'journal unavailable' },
          })
          return
        }
        const invalid = validateAdmissionRow(row, identity)
        if (invalid) {
          log.warn('delegate_antigravity_route_journal_rejected', {
            requestId,
            reason: invalid,
            userId: String(identity.userId),
            containerId: identity.containerId,
          })
          sendJson(res, 409, {
            error: { code: 'DELEGATE_ANTIGRAVITY_ROUTE_JOURNAL_INVALID', message: invalid },
          })
          return
        }
        const claim = row as JournalAdmissionRow
        const ctxJson = claim.ctx ?? {}
        if (
          typeof ctxJson.antigravityRouteToken === 'string' ||
          typeof ctxJson.antigravityMintClaim === 'string'
        ) {
          // A retry whose response was lost or a concurrent cross-instance mint.
          // The route itself cannot be replayed (access tokens are not stored),
          // so fail closed; caller must NOT abandon an active winner's admission.
          sendJson(res, 409, {
            error: {
              code: 'DELEGATE_ANTIGRAVITY_ROUTE_ALREADY_MINTED',
              message: 'route already minted for this admission',
            },
          })
          return
        }
        const modelId = ctxJson.model
        if (typeof modelId !== 'string' || !isAntigravityEngineModel(modelId)) {
          sendJson(res, 409, {
            error: {
              code: 'DELEGATE_ANTIGRAVITY_ROUTE_JOURNAL_INVALID',
              message: 'admission model is not an Antigravity model',
            },
          })
          return
        }
        if (!isAllowedDelegateModel(modelId)) {
          sendJson(res, 409, {
            error: {
              code: 'DELEGATE_ANTIGRAVITY_ROUTE_MODEL_FAMILY_NOT_ALLOWED',
              message: 'admission model family is not allowed for delegation',
            },
          })
          return
        }
        const userId = BigInt(identity.userId)
        const ctxBudgetCredits =
          typeof ctxJson.antigravityBudgetCredits === 'string' &&
          /^\d+$/.test(ctxJson.antigravityBudgetCredits)
            ? BigInt(ctxJson.antigravityBudgetCredits)
            : 0n
        const precheckCredits =
          typeof claim.precheck_credits === 'string' && /^\d+$/.test(claim.precheck_credits)
            ? BigInt(claim.precheck_credits)
            : 0n
        // Live spendable balance is the authoritative budget ceiling when available:
        // if balance has dropped to 0, fail closed with 402 instead of falling back
        // to stale precheck_credits. Only fall back when live read is absent/errors.
        let budgetCredits: bigint
        if (deps.readBalance) {
          try {
            budgetCredits = await deps.readBalance(userId)
          } catch (err) {
            log.warn('delegate_antigravity_route_balance_lookup_failed', {
              requestId,
              userId: String(identity.userId),
              err: (err as Error).message,
            })
            budgetCredits = ctxBudgetCredits > precheckCredits ? ctxBudgetCredits : precheckCredits
          }
        } else {
          budgetCredits = ctxBudgetCredits > precheckCredits ? ctxBudgetCredits : precheckCredits
        }
        if (budgetCredits <= 0n) {
          sendJson(res, 402, {
            error: {
              code: 'ANTIGRAVITY_BUDGET_UNAVAILABLE',
              message: 'insufficient spendable balance for antigravity delegate',
            },
          })
          return
        }
        const parsedBillingPricing = parseBillingPricing(ctxJson.billingPricing, modelId)
        const pricingOverride: AntigravityRelayPricingOverride | undefined = parsedBillingPricing
          ? (() => {
              const s = serializeBillingPricing(parsedBillingPricing)
              return {
                modelId: s.modelId,
                displayName: s.displayName,
                inputPerMtok: s.inputPerMtok,
                outputPerMtok: s.outputPerMtok,
                cacheReadPerMtok: s.cacheReadPerMtok,
                cacheWritePerMtok: s.cacheWritePerMtok,
                multiplier: s.multiplier,
              }
            })()
          : undefined

        // Cross-instance atomic mint claim BEFORE touching pool/Redis (OCV5-897 B4):
        // in-process mintInFlight cannot serialize two master replicas, so claim
        // the journal row in PG first; a racing replica sees 0 rows and returns 409
        // without allocating slots or clobbering the winner's Redis route key.
        const mintClaimId = randomUUID()
        const releaseMintClaim = async (): Promise<void> => {
          try {
            await releaseDelegateAntigravityMintClaim(deps.pool, {
              requestId: journalRequestId,
              claimId: mintClaimId,
              userId: identity.userId,
              containerId: identity.containerId,
            })
          } catch (err) {
            log.warn('delegate_antigravity_route_claim_release_failed', {
              requestId,
              err: (err as Error).message,
            })
          }
        }
        let claimed: boolean
        try {
          claimed = await claimDelegateAntigravityMint(deps.pool, {
            requestId: journalRequestId,
            claimId: mintClaimId,
            userId: identity.userId,
            containerId: identity.containerId,
          })
        } catch (err) {
          log.error('delegate_antigravity_route_claim_failed', {
            requestId,
            err: (err as Error).message,
          })
          sendJson(res, 503, {
            error: {
              code: 'ANTIGRAVITY_ROUTE_JOURNAL_UNAVAILABLE',
              message: 'journal claim failed',
            },
          })
          return
        }
        if (!claimed) {
          sendJson(res, 409, {
            error: {
              code: 'DELEGATE_ANTIGRAVITY_ROUTE_ALREADY_MINTED',
              message: 'route mint already in progress or minted for this admission',
            },
          })
          return
        }

        let minted: Awaited<ReturnType<typeof admitAntigravityTurn>>
        try {
          minted = await runAdmit(
            {
              containerId: identity.containerId,
              userId,
              requestId: journalRequestId,
              modelId,
              budgetCredits,
              relayPort: deps.relayPort,
              strictCapacity: true,
              ...(pricingOverride ? { pricingOverride } : {}),
            },
            { clientSecret: deps.clientSecret, mintRoute: mintAntigravityRelayRoute },
          )
        } catch (err) {
          await releaseMintClaim()
          const code = err instanceof AntigravityAdmissionError ? err.code : 'ANTIGRAVITY_UNAVAILABLE'
          log.warn('delegate_antigravity_route_mint_failed', {
            requestId,
            userId: String(identity.userId),
            containerId: identity.containerId,
            modelId,
            ...describeAntigravityAdmissionError(err),
            code,
          })
          sendJson(res, 503, { error: { code, message: code } })
          return
        }

        // Durable before the container can spend: settlement is claimed from
        // this row by the delegate settle path (same authority as chat turns).
        try {
          await runRecord(deps.pool, {
            requestId: journalRequestId,
            userId,
            modelId,
            sessionId: typeof ctxJson.parentSessionId === 'string' ? ctxJson.parentSessionId : null,
            traceId: null,
          })
        } catch (err) {
          await cleanupMinted({ deps, runExpire, runAbandon, runReleaseInflight, log, requestId, userId, journalRequestId, token: minted.token })
          await releaseMintClaim()
          sendJson(res, 503, {
            error: { code: 'ANTIGRAVITY_ROUTE_RECORD_FAILED', message: 'turn record failed' },
          })
          return
        }

        // Persist the opaque token into the admission journal before returning:
        // settle/abandon read it even after a gateway restart.
        let persisted: boolean
        try {
          persisted = await persistDelegateAntigravityRouteToken(deps.pool, {
            requestId: journalRequestId,
            token: minted.token,
            claimId: mintClaimId,
            userId: identity.userId,
            containerId: identity.containerId,
          })
        } catch (err) {
          await cleanupMinted({ deps, runExpire, runAbandon, runReleaseInflight, log, requestId, userId, journalRequestId, token: minted.token })
          await releaseMintClaim()
          sendJson(res, 503, {
            error: { code: 'ANTIGRAVITY_ROUTE_PERSIST_FAILED', message: 'journal persist failed' },
          })
          return
        }
        if (!persisted) {
          // If another process won the persist race and already bound a
          // routeToken onto this journal — or if the verification query fails
          // so ownership is unknown — only expire our own orphan token so we
          // never abandon the winner's turn or release the winner's in-flight slot.
          let shouldCleanupShared = false
          let lookupFailed = false
          try {
            const latest = await deps.pool.query(
              'SELECT ctx FROM request_finalize_journal WHERE request_id=$1',
              [journalRequestId],
            )
            const latestCtx = (latest.rows[0] as { ctx?: Record<string, unknown> } | undefined)?.ctx
            const winnerMinted =
              typeof latestCtx?.antigravityRouteToken === 'string' &&
              latestCtx.antigravityRouteToken !== minted.token
            shouldCleanupShared = !winnerMinted
          } catch {
            lookupFailed = true
            shouldCleanupShared = false
          }
          if (shouldCleanupShared) {
            await cleanupMinted({ deps, runExpire, runAbandon, runReleaseInflight, log, requestId, userId, journalRequestId, token: minted.token })
          } else {
            await runExpire(minted.token).catch(() => {})
          }
          await releaseMintClaim()
          if (lookupFailed) {
            sendJson(res, 503, {
              error: {
                code: 'ANTIGRAVITY_ROUTE_PERSIST_FAILED',
                message: 'journal persist verification failed',
              },
            })
            return
          }
          sendJson(res, 409, {
            error: {
              code: 'DELEGATE_ANTIGRAVITY_ROUTE_ALREADY_MINTED',
              message: 'admission already holds a route',
            },
          })
          return
        }

        log.info('delegate_antigravity_route_minted', {
          requestId,
          userId: String(identity.userId),
          containerId: identity.containerId,
          modelId,
        })
        // Deliberately omit account ids and the OAuth client secret: the
        // container only consumes the route + limited token.
        sendJson(res, 200, {
          ok: true,
          route: {
            baseUrl: minted.baseUrl,
            routeToken: minted.token,
            accessToken: minted.accessToken,
            accessTokenExpiresAt: minted.accessTokenExpiresAt,
            ...(minted.idToken ? { idToken: minted.idToken } : {}),
          },
        })
        return
      } finally {
        mintInFlight.delete(journalRequestId)
      }
    }

    if (typeof raw.routeToken !== 'string' || !ROUTE_TOKEN_RE.test(raw.routeToken)) {
      sendJson(res, 400, { error: { code: 'INVALID_BODY', message: 'routeToken malformed' } })
      return
    }
    const routeToken = raw.routeToken
    const userId = BigInt(identity.userId)

    if (path === DELEGATE_ANTIGRAVITY_ROUTE_RELEASE_PATH) {
      let ownedRequestId: string | undefined
      // Idempotent terminal cleanup: unknown/already-expired is success.
      let owned = false
      try {
        const route = await runResolve({
          token: routeToken,
          containerId: identity.containerId,
          userId,
          ownershipOnly: true,
        })
        ownedRequestId = route?.requestId
        owned = route !== null
      } catch (err) {
        log.error('delegate_antigravity_route_release_lookup_failed', {
          requestId,
          err: (err as Error).message,
        })
        sendJson(res, 500, {
          error: { code: 'INTERNAL', message: 'route release failed' },
        })
        return
      }
      if (!owned) {
        sendJson(res, 200, { ok: true, expired: false })
        return
      }
      try {
        if (ownedRequestId) await (deps.expireRequest ?? expireAntigravityRelayRouteForRequest)(ownedRequestId)
        await runExpire(routeToken)
      } catch (err) {
        log.error('delegate_antigravity_route_release_failed', {
          requestId,
          err: (err as Error).message,
        })
        sendJson(res, 500, { error: { code: 'INTERNAL', message: 'route release failed' } })
        return
      }
      sendJson(res, 200, { ok: true, expired: true })
      return
    }

    if (path === DELEGATE_ANTIGRAVITY_ROUTE_RENEW_PATH) {
      // Relay calls already renew the KV TTL; this endpoint keeps the delegate
      // lease contract symmetric with grok, proves liveness, and slides the
      // account-pool in-flight slot TTL for long-running delegations (OCV5-897 B3).
      let live = false
      try {
        const route = await runResolve({
          token: routeToken,
          containerId: identity.containerId,
          userId,
        })
        live = route !== null
        if (route?.requestId) {
          runRenewInflight(route.requestId)
          try {
            await runTouchDispatchLease({
              billingRequestId: route.requestId,
              userId,
              containerId: identity.containerId,
              leaseTtlMs: DISPATCH_ROUTE_RENEW_LEASE_TTL_MS,
            })
          } catch (err) {
            log.warn('delegate_antigravity_route_dispatch_lease_renew_failed', {
              requestId,
              turnRequestId: route.requestId,
              userId: String(identity.userId),
              containerId: identity.containerId,
              err: err instanceof Error ? err.message : String(err),
            })
          }
        }
      } catch (err) {
        log.error('delegate_antigravity_route_renew_failed', {
          requestId,
          err: (err as Error).message,
        })
        sendJson(res, 503, { error: { code: 'ANTIGRAVITY_AUTHORITY_UNAVAILABLE', message: 'route renew unavailable' } })
        return
      }
      sendJson(res, 200, { ok: live, ...(live ? {} : { expired: true }) })
      return
    }

    sendJson(res, 404, {
      error: { code: 'NOT_FOUND', message: 'unknown delegate antigravity route path' },
    })
  }
}

function validateAdmissionRow(
  row: JournalAdmissionRow | undefined,
  identity: { userId: number; containerId: number },
): string | null {
  if (!row) return 'journal not found'
  if (row.user_id !== String(identity.userId)) return 'journal user mismatch'
  if (row.container_id !== String(identity.containerId)) return 'journal container mismatch'
  if (row.state !== 'inflight') return `journal state is ${row.state}`
  const source = row.ctx?.source
  if (source !== 'delegate_antigravity') return 'not a delegate antigravity admission'
  return null
}

async function cleanupMinted(args: {
  deps: DelegateAntigravityRouteDeps
  runExpire: (token: string) => Promise<void>
  runAbandon: typeof abandonAntigravityTurn
  runReleaseInflight: typeof releaseInflight
  log: Pick<Logger, 'warn'>
  requestId: string
  userId: bigint
  journalRequestId: string
  token: string
}): Promise<void> {
  await args.runExpire(args.token).catch(() => {})
  await args.runAbandon(args.deps.pool, args.journalRequestId, args.userId).catch(() => {})
  // Admission reserved one account in-flight unit; a route that never reaches
  // the container must not slowly fill ANTIGRAVITY_MAX_INFLIGHT_PER_ROUTE.
  args.runReleaseInflight(args.journalRequestId)
  args.log.warn('delegate_antigravity_route_mint_rolled_back', {
    requestId: args.requestId,
  })
}


