import { TURN_LEASE_RENEW_PATH } from '@openclaude/protocol/portable'
import { request } from 'undici'

export type MasterRequest = typeof request

/** Container → Master RPCs. Callers select the operation and own cancellation,
 * response limits, drains and retries. Never retry (or buffer a response) here.
 * The caller's serialized bytes may already be an idempotency envelope. */
type MasterPost = {
  bearer: string
  body: string
  signal?: AbortSignal
  utf8?: boolean
  withLength?: boolean
  /** Zero disables both inactivity timers; it is not the same as omission. */
  inactivityMs?: number
}

export function postMasterJson(url: string, input: MasterPost, injected?: MasterRequest) {
  const { bearer, body, signal, utf8, withLength, inactivityMs } = input
  const send = injected ?? request
  return send(url, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${bearer}`,
      'content-type': utf8 ? 'application/json; charset=utf-8' : 'application/json',
      ...(withLength ? { 'content-length': String(Buffer.byteLength(body)) } : {}),
    },
    body,
    ...(signal ? { signal } : {}),
    ...(inactivityMs !== undefined ? { headersTimeout: inactivityMs, bodyTimeout: inactivityMs } : {}),
  })
}

export function readMasterStream(url: string, bearer: string, signal: AbortSignal, injected?: MasterRequest) {
  const send = injected ?? request
  return send(url, { method: 'GET', headers: { authorization: `Bearer ${bearer}` }, signal })
}

/** One bound renewal attempt. Only remote-driver owners request the stronger
 * journal/epoch proof. Interpret the reply and decide whether to retry outside I/O. */
export function postTurnLease(
  endpoint: { baseUrl: string; bearer: string },
  request: { turnKey: string; lease: string; remote?: boolean; signal?: AbortSignal },
  inactivityMs: number,
  injected?: MasterRequest,
) {
  const { turnKey, lease, remote, signal } = request
  return postMasterJson(endpoint.baseUrl + TURN_LEASE_RENEW_PATH, {
    bearer: endpoint.bearer,
    utf8: true,
    body: JSON.stringify({ turnKey, lease, ...(remote ? { remote: true } : {}) }),
    signal,
    inactivityMs,
  }, injected)
}
