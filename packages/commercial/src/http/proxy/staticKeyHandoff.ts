import type { reportApiKeyOutcome } from '../../account-pool/apiKeyPool.js'
import { classifyHttpOutcome } from '../../account-pool/policy/outcome.js'
import { canHandoffRequest, isQuotaRefusal, isSelfContainedRequest, readHandoffPreview } from '../../account-pool/policy/requestHandoff.js'
import { isMoonshotBillingQuotaExhausted } from '../../admin/providerQuotaCircuit.js'
import type { ProxyBody } from './shared.js'
import type { PickUpstreamDeps, PreparedUpstreamSession } from './upstream.js'

type Member = NonNullable<PreparedUpstreamSession['poolMember']>

interface StaticKeyHandoff {
  session: PreparedUpstreamSession
  body: ProxyBody
  uid: bigint
  sessionId: string | null
  signal: AbortSignal
  committed(): boolean
  select: PickUpstreamDeps['selectApiKey']
  report: typeof reportApiKeyOutcome
  onQuota(): void
  onSwitch(next: Member, status: number): void
}

// Below format bridges: their public error discards upstream quota codes.
// Only the authorization header changes. Never run bridge conversion (or a
// local web-search tool) twice, and never lower a disabled pool to an env key.
export function withStaticKeyHandoff(send: typeof fetch, ctx: StaticKeyHandoff): typeof fetch {
  const { session, select, signal } = ctx
  const first = session.poolMember
  if (!select || !first || session.accountId != null || first.service !== session.providerId) return send
  const { service, memberId } = first
  let attempted = false
  const quota = async (res: Response, replacement: boolean) => {
    if (![402, 403, 429].includes(res.status) || signal.aborted || ctx.committed()) return false
    const body = await readHandoffPreview(res)
    const check = {
      status: res.status, headers: res.headers, body,
      explicitQuota: service === 'moonshot' && isMoonshotBillingQuotaExhausted(res.status, body),
    }
    if (replacement) return isQuotaRefusal(check)
    return canHandoffRequest({ ...check, signal, attempt: 0, committed: ctx.committed() })
  }
  return async (input, init) => {
    const response = await send(input, init)
    if (attempted || !(await quota(response, false))) return response
    attempted = true
    ctx.onQuota()
    if (init?.method !== 'POST' || typeof init.body !== 'string' || !isSelfContainedRequest(ctx.body)) return response
    const next = await select(service, ctx.sessionId ?? 'u:' + ctx.uid, ctx.uid, memberId).catch(() => null)
    if (!next || next.service !== service || !next.memberId || next.memberId === memberId ||
        !next.apiKey || /[^!-~]/.test(next.apiKey) || signal.aborted || ctx.committed()) return response
    const headers = new Headers(init.headers)
    const name = headers.has('x-api-key') ? 'x-api-key' : 'authorization'
    const value = name === 'x-api-key' ? next.apiKey : 'Bearer ' + next.apiKey
    if (!headers.has(name) || headers.get(name) === value ||
        (headers.has('authorization') && headers.has('x-api-key'))) return response
    headers.set(name, value)
    void response.body?.cancel().catch(() => {})
    void ctx.report(memberId, classifyHttpOutcome(response.status, response.headers, new Date(), { quotaHint: true }))
    ctx.onSwitch({ service, memberId: next.memberId }, response.status)
    const replacement = await send(input, { ...init, headers })
    if (await quota(replacement, true)) ctx.onQuota()
    return replacement
  }
}
