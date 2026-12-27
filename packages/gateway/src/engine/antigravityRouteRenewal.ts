// Route renewal is shared by the main runner and delegated turns. It may
// check an existing token but does not acquire a route or start any timers.
import { createLimitRegistry } from '@openclaude/kernel'
import { DELEGATE_ANTIGRAVITY_ROUTE_RENEW_PATH as RENEW_PATH } from '@openclaude/protocol'
import { masterRequestSettings } from '../settings/containerRuntime.js'
import { type MasterRequest, postMasterJson } from '../transport/masterRpc.js'

const limits = createLimitRegistry()
limits.register({
  id: 'gateway.antigravity_route.renew_release_ms', domain: 'gateway.antigravity_route',
  tier: 'L1_protocol', unit: 'ms', value: 5_000, owner: 'gateway',
  rationale: 'Bound inactivity of a renewal or release attempt, not the logical turn',
  onHit: 'fail_loud',
})
limits.register({
  id: 'gateway.antigravity_route.response_bytes', domain: 'gateway.antigravity_route',
  tier: 'L1_protocol', unit: 'bytes', value: 32 * 1024, owner: 'gateway',
  rationale: 'Bound master route responses before decoding JSON',
  onHit: 'fail_loud',
})
export const RENEW_RELEASE_TIMEOUT_MS = limits.resolve('gateway.antigravity_route.renew_release_ms')
const MAX_RESPONSE_BYTES = limits.resolve('gateway.antigravity_route.response_bytes')
export const ROUTE_TOKEN_RE = /^[0-9a-f]{64}$/

export interface FetchResult {
  statusCode: number
  text: string
}

export async function postAntigravityRouteJson(
  fetcher: MasterRequest | undefined,
  url: string,
  bearer: string,
  body: Record<string, unknown>,
  timeoutMs: number,
): Promise<FetchResult> {
  const response = await postMasterJson(url, {
    bearer,
    utf8: true,
    body: JSON.stringify(body),
    inactivityMs: timeoutMs,
  }, fetcher)
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of response.body) {
    const bytes = chunk instanceof Buffer ? chunk : Buffer.from(chunk as string)
    total += bytes.length
    if (total > MAX_RESPONSE_BYTES) {
      throw new Error('delegate antigravity route response too large')
    }
    chunks.push(bytes)
  }
  return { statusCode: response.statusCode, text: Buffer.concat(chunks, total).toString('utf8') }
}

/** Detailed outcome for Antigravity route lease renewal (OCV5-887 P2-03). */
export type AntigravityRouteRenewResult = 'ok' | 'revoked' | 'transient_error' | 'unconfigured'

type RouteRenewTransportResult =
  | { kind: 'unconfigured' }
  | { kind: 'invalid_token' }
  | { kind: 'response'; result: FetchResult }

async function requestAntigravityRouteRenew(
  routeToken: string,
  opts: { env?: NodeJS.ProcessEnv; fetcher?: MasterRequest } = {},
): Promise<RouteRenewTransportResult> {
  const env = opts.env ?? masterRequestSettings()
  const base = env.OPENCLAUDE_V3_MASTER_BASE_URL?.replace(/\/+$/, '')
  const bearer = env.OPENCLAUDE_V3_CONTAINER_TOKEN
  if (!base || !bearer) return { kind: 'unconfigured' }
  if (!ROUTE_TOKEN_RE.test(routeToken)) return { kind: 'invalid_token' }
  const result = await postAntigravityRouteJson(
    opts.fetcher,
    `${base}${RENEW_PATH}`,
    bearer,
    { routeToken },
    RENEW_RELEASE_TIMEOUT_MS,
  )
  return { kind: 'response', result }
}

/**
 * Renew a minted Antigravity relay route lease, explicitly distinguishing
 * authoritative revocation (`revoked`) from transient master/network failures
 * (`transient_error`) so queued healthy swarms are not killed by a brief 503.
 */
export async function renewAntigravityRouteLeaseDetailed(
  routeToken: string,
  opts: { env?: NodeJS.ProcessEnv; fetcher?: MasterRequest } = {},
): Promise<AntigravityRouteRenewResult> {
  let outcome: RouteRenewTransportResult
  try {
    outcome = await requestAntigravityRouteRenew(routeToken, opts)
  } catch {
    return 'transient_error'
  }
  if (outcome.kind === 'unconfigured') return 'unconfigured'
  if (outcome.kind === 'invalid_token') return 'revoked'
  const { result } = outcome
  if (result.statusCode === 200) {
    try {
      const parsed = JSON.parse(result.text) as { ok?: unknown }
      if (parsed?.ok === true) return 'ok'
      if (parsed?.ok === false) return 'revoked'
      return 'transient_error'
    } catch {
      return 'transient_error'
    }
  }
  if (
    result.statusCode === 401 ||
    result.statusCode === 403 ||
    result.statusCode === 404 ||
    result.statusCode === 410
  ) {
    return 'revoked'
  }
  return 'transient_error'
}

/** Main turns use the same identity-scoped renew endpoint, never the mint endpoint.
 *  B8: Works across both Selfhost and Commercial containers; returns `true` when
 *  the master renew endpoint explicitly confirmed liveness (`HTTP 200` + `{ ok: true }`),
 *  `'unconfigured'` when master internal transport is absent, and `false` on invalid token. */
export async function renewAntigravityRouteLease(
  routeToken: string,
  opts: { env?: NodeJS.ProcessEnv; fetcher?: MasterRequest } = {},
): Promise<boolean | 'unconfigured'> {
  const outcome = await requestAntigravityRouteRenew(routeToken, opts)
  if (outcome.kind === 'unconfigured') return 'unconfigured'
  if (outcome.kind === 'invalid_token') return false
  const { result } = outcome
  if (result.statusCode !== 200) throw new Error(`Antigravity route renewal HTTP ${result.statusCode}`)
  if (JSON.parse(result.text)?.ok !== true) throw new Error('Antigravity route renewal rejected')
  return true
}
