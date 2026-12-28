import type {
  AntigravityRelayPricingOverride,
  mintAntigravityRelayRoute,
} from '../billing/antigravityRouteContext.js'
/**
 * Per-turn Antigravity admission on master (OCV5-415 P2): pick a gemini OAuth
 * account, mint the CLI's limited token for it, then mint the relay route
 * bound to that account. The route and limited token travel to the container
 * in the master-owned `__oc_antigravity_route` frame field.
 */
import { antigravityModelCoolingUntil } from './antigravityModelCooldown.js'
import { AntigravityOAuthError, mintAntigravityLimitedToken } from './antigravityOAuth.js'
import {
  antigravityAccountSupportsModel,
  pickAntigravityAccount,
  reportAntigravityOutcome,
} from './antigravityPool.js'
import { releaseInflight } from './policy/affinity.js'

export interface AntigravityRouteGrant {
  token: string
  baseUrl: string
  /** openid/userinfo-only access token for the CLI token file. */
  accessToken: string
  accessTokenExpiresAt: string
  idToken: string | null
  /** Authoritative canonical Antigravity model ids permitted on this route for local native swarm. */
  allowedModelIds?: readonly string[]
}

/**
 * Accounts one admission may try when a stored grant turns out to be dead
 * (OCV5-556): a grant revoked while the user was away must not fail the
 * first message back; the dead account is reported and the turn moves on.
 */
export const ANTIGRAVITY_ADMISSION_MAX_ACCOUNTS = 3

export class AntigravityAdmissionError extends Error {
  readonly code:
    | 'ANTIGRAVITY_NOT_CONFIGURED'
    | 'ANTIGRAVITY_NO_ACCOUNT'
    | 'ANTIGRAVITY_MODEL_COOLING_DOWN'
    | 'ANTIGRAVITY_AUTH_UNAVAILABLE'
  readonly accountId?: bigint
  constructor(
    code: AntigravityAdmissionError['code'],
    opts?: { cause?: unknown; accountId?: bigint },
  ) {
    super(code, opts?.cause !== undefined ? { cause: opts.cause } : undefined)
    this.name = 'AntigravityAdmissionError'
    this.code = code
    if (opts?.accountId !== undefined) this.accountId = opts.accountId
  }
}

function summarizeErrorNode(err: unknown, depth: number): Record<string, unknown> | undefined {
  if (err === undefined || err === null || depth > 3) return undefined
  if (!(err instanceof Error)) {
    return { message: String(err).slice(0, 240) }
  }
  const out: Record<string, unknown> = {
    name: err.name,
    message: err.message.slice(0, 240),
  }
  const withCode = err as Error & { code?: unknown; statusCode?: unknown; oauthCode?: unknown }
  if (typeof withCode.code === 'string' && withCode.code.length > 0) {
    out.code = withCode.code.slice(0, 64)
  }
  if (typeof withCode.statusCode === 'number' && Number.isFinite(withCode.statusCode)) {
    out.statusCode = withCode.statusCode
  }
  if (typeof withCode.oauthCode === 'string' && withCode.oauthCode.length > 0) {
    out.oauthCode = withCode.oauthCode.slice(0, 64)
  }
  const nested = summarizeErrorNode((err as Error & { cause?: unknown }).cause, depth + 1)
  if (nested) out.cause = nested
  return out
}

/**
 * Structured, secret-free diagnostic fields for logging Antigravity admission
 * failures so underlying OAuth/network causes (e.g. UND_ERR_CONNECT_TIMEOUT,
 * HTTP 503, invalid_grant) are preserved alongside the admission code.
 */
export function describeAntigravityAdmissionError(err: unknown): Record<string, unknown> {
  if (err instanceof AntigravityAdmissionError) {
    const cause = summarizeErrorNode((err as Error & { cause?: unknown }).cause, 0)
    return {
      code: err.code,
      ...(err.accountId !== undefined ? { accountId: err.accountId.toString() } : {}),
      ...(cause ? { cause } : {}),
    }
  }
  const detail = summarizeErrorNode(err, 0)
  return {
    code: err instanceof Error ? err.message.slice(0, 120) : 'unknown',
    ...(detail ? { cause: detail } : {}),
  }
}

type AntigravityAdmissionPorts = {
  clientSecret: string
  pick?: typeof pickAntigravityAccount
  modelCoolingUntil?: typeof antigravityModelCoolingUntil
  mintLimited?: typeof mintAntigravityLimitedToken
  /** Bound by the bridge/delegate composition root, never taken from the request. */
  mintRoute: typeof mintAntigravityRelayRoute
}

export async function admitAntigravityTurn(
  args: {
    containerId: number
    userId: bigint
    requestId: string
    modelId: string
    budgetCredits: bigint
    relayPort: number
    /** Optional canonical Antigravity model ids additionally allowed for local native swarm members. */
    allowedModelIds?: readonly string[]
    /** Optional admission-frozen pricing override for delegate relay budget checks (OCV5-897 B2). */
    pricingOverride?: AntigravityRelayPricingOverride
    /** Delegate admission: hard per-minute limit; only commercial also hard-limits concurrent turns. */
    strictCapacity?: boolean
  },
  deps: AntigravityAdmissionPorts,
): Promise<AntigravityRouteGrant> {
  if (!deps.clientSecret) throw new AntigravityAdmissionError('ANTIGRAVITY_NOT_CONFIGURED')
  let cooled = false
  const coolingUntil = deps.modelCoolingUntil ?? antigravityModelCoolingUntil
  const deadGrants = new Set<bigint>()
  let lastAuthErr: unknown = undefined
  let lastAccountId: bigint | undefined = undefined
  let account: Awaited<ReturnType<typeof pickAntigravityAccount>>
  let limited: Awaited<ReturnType<typeof mintAntigravityLimitedToken>>
  for (;;) {
    account = await (deps.pick ?? pickAntigravityAccount)({
      userId: args.userId,
      modelId: args.modelId,
      reserveToken: args.requestId,
      ...(args.strictCapacity ? { strictCapacity: true } : {}),
      skip: async (accountId) => {
        if (deadGrants.has(accountId)) return true
        // A KV hiccup must not block admission: treat the model as usable.
        const until = await coolingUntil(accountId, args.modelId).catch(() => null)
        if (until !== null) cooled = true
        return until !== null
      },
    })
    if (!account) {
      if (deadGrants.size > 0) {
        throw new AntigravityAdmissionError('ANTIGRAVITY_AUTH_UNAVAILABLE', {
          cause: lastAuthErr,
          accountId: lastAccountId,
        })
      }
      throw new AntigravityAdmissionError(
        cooled ? 'ANTIGRAVITY_MODEL_COOLING_DOWN' : 'ANTIGRAVITY_NO_ACCOUNT',
      )
    }
    try {
      limited = await (deps.mintLimited ?? mintAntigravityLimitedToken)(account.accountId, {
        clientSecret: deps.clientSecret,
        onAuthFailure: async (id, err) => {
          await reportAntigravityOutcome(id, { kind: 'auth_invalid' }, err.message)
        },
      })
      break
    } catch (err) {
      // Not admitted: give back the in-flight unit the pick reserved for this turn.
      releaseInflight(args.requestId)
      lastAuthErr = err
      lastAccountId = account.accountId
      // Only this account's grant is dead (reported above): try another one.
      // invalid_client is the shared OAuth client, so every account would fail.
      const accountGrantDead =
        err instanceof AntigravityOAuthError && err.authInvalid && err.oauthCode !== 'invalid_client'
      if (!accountGrantDead || deadGrants.size + 1 >= ANTIGRAVITY_ADMISSION_MAX_ACCOUNTS) {
        throw new AntigravityAdmissionError('ANTIGRAVITY_AUTH_UNAVAILABLE', {
          cause: err,
          accountId: account.accountId,
        })
      }
      deadGrants.add(account.accountId)
    }
  }
  let effectiveAllowedModelIds: string[] | undefined
  if (args.allowedModelIds && args.allowedModelIds.length > 0 && account.availableModels) {
    const now = Date.now()
    const filtered: string[] = [args.modelId]
    const seen = new Set<string>([args.modelId])
    for (const candidate of args.allowedModelIds) {
      if (!candidate || seen.has(candidate)) continue
      seen.add(candidate)
      if (!antigravityAccountSupportsModel(account.availableModels, candidate, now)) {
        continue
      }
      const memberCooling = await coolingUntil(account.accountId, candidate).catch(() => null)
      if (memberCooling !== null) continue
      filtered.push(candidate)
    }
    if (filtered.length > 1) effectiveAllowedModelIds = filtered
  }
  let route: Awaited<ReturnType<typeof mintAntigravityRelayRoute>>
  try {
    const { mintRoute } = deps
    route = await mintRoute({
      containerId: args.containerId,
      userId: args.userId,
      requestId: args.requestId,
      modelId: args.modelId,
      accountId: account.accountId,
      budgetCredits: args.budgetCredits,
      relayPort: args.relayPort,
      ...(effectiveAllowedModelIds ? { allowedModelIds: effectiveAllowedModelIds } : {}),
      ...(args.pricingOverride ? { pricingOverride: args.pricingOverride } : {}),
    })
  } catch (err) {
    releaseInflight(args.requestId)
    throw err
  }
  const grantAllowedModelIds =
    effectiveAllowedModelIds ??
    (args.allowedModelIds && args.allowedModelIds.length > 0 ? [args.modelId] : undefined)
  return {
    token: route.token,
    baseUrl: route.baseUrl,
    accessToken: limited.accessToken,
    accessTokenExpiresAt: limited.expiresAt.toISOString(),
    idToken: limited.idToken,
    ...(grantAllowedModelIds ? { allowedModelIds: grantAllowedModelIds } : {}),
  }
}
