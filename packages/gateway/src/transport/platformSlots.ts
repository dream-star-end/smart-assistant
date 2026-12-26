import { request } from 'undici'
import type { FetchPlatformSlotsDeps } from '../promptSlotTypesAndBudget.js'

// Never add a request identity to a normal request. The privacy reload
// controls its own per-attempt request ID.
export function platformSlotRequest(
  url: string, bearer: string, requestId: string | undefined, signal: AbortSignal,
  supplied: FetchPlatformSlotsDeps['fetcher'],
) {
  const fetcher = supplied ?? request
  return fetcher(url, {
    method: 'GET',
    headers: { authorization: `Bearer ${bearer}`, ...(requestId ? { 'x-request-id': requestId } : {}) },
    signal,
  })
}
