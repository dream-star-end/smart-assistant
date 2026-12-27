import { type Dispatcher, request } from 'undici'

type GrantClient = { userAgent: string; language?: string }

function clientHeaders(client: GrantClient) {
  return {
    'user-agent': client.userAgent,
    'accept-language': client.language ?? 'en-US,en;q=0.9',
  }
}

/** The caller selects the account route and owns the overall deadline and
 * retry policy. Requests here never fall back to a different dispatcher. */
export function postProviderGrant(
  injected: typeof request | undefined, endpoint: string, dispatcher: Dispatcher,
  form: URLSearchParams, client?: GrantClient, deadline?: { timeoutMs: number; signal: AbortSignal },
) {
  return (injected ?? request)(endpoint, {
    method: 'POST',
    dispatcher,
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      accept: 'application/json',
      ...(client ? clientHeaders(client) : {}),
    },
    body: form.toString(),
    ...(deadline
      ? { headersTimeout: deadline.timeoutMs, bodyTimeout: deadline.timeoutMs, signal: deadline.signal }
      : {}),
  })
}

export function readGrantUserInfo(
  injected: typeof request | undefined, dispatcher: Dispatcher, token: string, client: GrantClient,
) {
  return (injected ?? request)('https://www.googleapis.com/oauth2/v2/userinfo', {
    method: 'GET',
    dispatcher,
    headers: { authorization: `Bearer ${token}`, accept: 'application/json', ...clientHeaders(client) },
  })
}
