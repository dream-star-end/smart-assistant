import type { Dispatcher } from 'undici'
import {
  canHandoffRequest, isQuotaRefusal, isSelfContainedRequest, readHandoffError,
} from '../../../../account-pool/policy/requestHandoff.js'
import type { DriverExecutionContext } from './types.js'

// Only stateless developer API traffic. In-process consumers can be pinned to a
// specific subscription (review/vision/director), not an interchangeable pool.
export async function inspectExternalQuota(ctx: DriverExecutionContext, res: Dispatcher.ResponseData, attempt: number) {
  if (ctx.apiKeyId === null || (res.statusCode !== 429 && res.statusCode !== 402)) {
    return {body: res.body, retry: false, quota: false}
  }
  const {preview,body} = await readHandoffError(res.body)
  const check = {status: res.statusCode, body:preview, signal: ctx.signal, attempt, committed:false,
    headers:new Headers({'content-type':String(res.headers['content-type'] ?? '')})}
  const quota = isQuotaRefusal(check)
  return {body, quota, retry: quota && canHandoffRequest(check) && isSelfContainedRequest(ctx.rawBody)}
}
