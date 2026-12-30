import { directEgressDispatcher } from './directEgress.js'

// Only called with a server-constructed Google operation. Never follow a
// redirect with the provider credential or forward a container header.
export function sendMemoryJson(endpoint: string, body: string, signal: AbortSignal, apiKey: string) {
  const init: RequestInit & { dispatcher: unknown } = {
    method: 'POST', redirect: 'error', body, signal,
    headers: { 'content-type': 'application/json', 'x-goog-api-key': apiKey },
    dispatcher: directEgressDispatcher(),
  }
  return fetch(endpoint, init)
}
