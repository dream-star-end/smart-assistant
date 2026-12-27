import { request, type Dispatcher } from 'undici'

type ReviewFetch = (url: string, init: RequestInit) => Promise<Response>
type ReviewChannel = (send: ReviewFetch, input: {
  goKey?: string
  body: Record<string, unknown>
  init: { signal: AbortSignal; dispatcher?: Dispatcher }
}) => Promise<Response>

/** Both review workers use the same platform text channel. Callers own
 * review decisions and retry state; the platform flash client remains
 * authoritative for routes, keys and fallback. */
export function requestTextReview(
  platform: ReviewChannel,
  input: {
    goKey?: string; body: Record<string, unknown>; signal: AbortSignal; dispatcher?: Dispatcher
    fetchImpl?: ReviewFetch
  },
) {
  const { goKey, body, signal, dispatcher } = input
  return platform(input.fetchImpl ?? ((url, init) => fetch(url, init)), {
    goKey, body, init: { signal, ...(dispatcher ? { dispatcher } : {}) },
  })
}

export function requestVisionReview(
  endpoint: string,
  input: { dispatcher: Dispatcher; timeoutMs: number; headers: Record<string, string>; body: string },
) {
  return request(endpoint, {
    method: 'POST',
    dispatcher: input.dispatcher,
    headersTimeout: input.timeoutMs,
    bodyTimeout: input.timeoutMs,
    headers: input.headers,
    body: input.body,
  })
}
