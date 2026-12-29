import { type Dispatcher, request } from 'undici'

// Latency probes intentionally send no credentials or body. Recovery probes
// are separate, bounded requests; only the caller evaluates the response.
export function probeProviderLatency(endpoint: string, dispatcher: Dispatcher | undefined, timeoutMs: number) {
  return request(endpoint, {
    method: 'GET', dispatcher, headersTimeout: timeoutMs, bodyTimeout: timeoutMs,
  })
}

export function probeProviderRecovery(
  injected: typeof request | undefined, endpoint: string, dispatcher: Dispatcher | undefined,
  headers: Record<string, string>, model: string, maxTokens: number, timeoutMs: number,
) {
  return (injected ?? request)(endpoint, {
    method: 'POST',
    dispatcher,
    headers,
    body: JSON.stringify({
      model,
      max_tokens: maxTokens,
      messages: [{ role: 'user', content: 'ping' }],
    }),
    headersTimeout: timeoutMs,
    bodyTimeout: timeoutMs,
  })
}

export function probeApiKeyGet(
  injected: typeof request | undefined, endpoint: string, dispatcher: Dispatcher | undefined,
  headers: Record<string, string>, timeoutMs: number,
) {
  return (injected ?? request)(endpoint, {
    method: 'GET',
    dispatcher,
    headers,
    headersTimeout: timeoutMs,
    bodyTimeout: timeoutMs,
  })
}

// Master → private egress. A direct dispatcher is mandatory even when the
// process has a global proxy. Stats failure and fallback belong to the caller.
export function fetchEgressStats(endpoint: string, signal: AbortSignal, dispatcher: Dispatcher) {
  const request: RequestInit & { dispatcher: Dispatcher } = { signal, dispatcher }
  return fetch(endpoint, request)
}
