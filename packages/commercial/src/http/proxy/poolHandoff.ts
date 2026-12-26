import type { request } from 'undici'
import { reportApiKeyOutcome } from '../../account-pool/apiKeyPool.js'
import { isMoonshotBillingQuotaExhausted } from '../../admin/providerQuotaCircuit.js'
import { canHandoffRequest, isQuotaRefusal, isSelfContainedRequest, readHandoffError } from '../../account-pool/policy/requestHandoff.js'

export type KeyMember = { memberId: string; apiKey: string }
type ResponseData = Awaited<ReturnType<typeof request>>
type PoolResponse = ResponseData & { quotaRefusal?: boolean }

/** Only the error branches use a restored Readable; success keeps all undici
 * mixins. Classify the final error too so an exhausted B is not left active. */
async function inspect(res: ResponseData, service: string) {
  if (![429, 402, 403].includes(res.statusCode)) return null
  const { body, preview } = await readHandoffError(res.body)
  const check = {
    status: res.statusCode, body: preview,
    headers: new Headers({ 'content-type': String(res.headers['content-type'] ?? '') }),
    explicitQuota: service === 'moonshot' && isMoonshotBillingQuotaExhausted(res.statusCode, preview),
  }
  return { check, restored: Object.assign(res, { body, quotaRefusal: isQuotaRefusal(check) }) }
}

/** Only the refused HTTP call can move. The caller accounts for the final
 * response. Never change service, admission, destination or request body. */
export async function sendPoolRequest(args: {
  service: string
  first: KeyMember
  payload: unknown
  signal?: AbortSignal
  committed?: () => boolean
  send: (key: string) => Promise<ResponseData>
  select: (exclude: string) => Promise<KeyMember | null>
  report?: typeof reportApiKeyOutcome
  switched: (member: KeyMember) => void
}): Promise<PoolResponse> {
  const { first, signal, service } = args
  const res = await args.send(first.apiKey)
  if (signal?.aborted || args.committed?.()) return res
  const denied = await inspect(res, service)
  if (!denied) return res
  const { check, restored } = denied
  if (!canHandoffRequest({ ...check, signal, attempt: 0, committed: args.committed?.() ?? false }) ||
      !isSelfContainedRequest(args.payload)) return restored
  const next = await args.select(first.memberId).catch(() => null)
  if (!next?.memberId || next.memberId === first.memberId || !next.apiKey || next.apiKey === first.apiKey ||
      /[^!-~]/.test(next.apiKey) || signal?.aborted || args.committed?.()) return restored
  restored.body.destroy()
  void (args.report ?? reportApiKeyOutcome)(first.memberId, {kind:'quota_exhausted', resetAt:null}).catch(() => {})
  args.switched(next)
  const replacement = await args.send(next.apiKey)
  return (await inspect(replacement, service))?.restored ?? replacement
}
