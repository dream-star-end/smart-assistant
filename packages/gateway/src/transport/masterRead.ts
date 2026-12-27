import type { request } from 'undici'

/** Bootstrap can be imported before the HTTP runtime exists. Test and embedded
 * transports stay injectable without loading the default client. */
export async function fetchRuntimeRead(
  url: string | URL,
  headers: Record<string, string>,
  signal: AbortSignal,
  injected?: typeof request,
) {
  const send = injected ?? (await import('undici')).request
  return send(url, { method: 'GET', headers, signal })
}
