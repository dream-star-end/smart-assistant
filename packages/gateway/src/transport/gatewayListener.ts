import { createServer, type RequestListener } from 'node:http'
import { isIPv4 } from 'node:net'

/** Local CLI streams can run for minutes. Retain idle clients longer than
 * Go's default 90s pool, without changing the header deadline. */
export function createGatewayListener(handle: RequestListener) {
  const server = createServer(handle)
  server.requestTimeout = 0
  server.keepAliveTimeout = 120_000
  server.headersTimeout = 125_000
  return server
}

/** Match only the exact configured bridge or its IPv4-mapped IPv6 form.
 * Keep invalid configuration distinct from a request from a different peer. */
export function bridgePeer(ip: string) {
  if (!isIPv4(ip)) return undefined
  return (remote: string) => remote === ip || remote === `::ffff:${ip}`
}

/** Both listener OAuth operations use the same JSON exchange and timeout.
 * Callers validate the pending state and select provider-specific fields. */
export function exchangeOAuthGrant(url: string, userAgent: string | undefined, grant: object) {
  return fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(userAgent !== undefined ? { 'User-Agent': userAgent } : {}),
    },
    signal: AbortSignal.timeout(30_000),
    body: JSON.stringify(grant),
  })
}
