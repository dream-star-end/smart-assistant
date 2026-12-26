import type { RemoteMcpClientDeps } from '../mcp/remoteMcpClientHelpers.js'

// Only the explicitly permitted development HTTP lane. Do not follow redirects.
// Caller validates the hostname and chooses the normal pinned HTTPS path otherwise.
export function fetchAllowedMcpHttp(
  url: URL,
  init: { method: string; headers?: Record<string, string>; body?: string },
  injected: RemoteMcpClientDeps['fetchImpl'],
  signal: AbortSignal,
): Promise<Response> {
  const send = injected ?? ((input: string, values: Record<string, unknown>) => fetch(input, values as RequestInit))
  return send(url.toString(), {
    method: init.method, headers: init.headers, body: init.body, redirect: 'error', signal,
  })
}
