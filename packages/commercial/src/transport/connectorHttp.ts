import { type Dispatcher, fetch as undiciFetch } from 'undici'

/** Providers validate their fixed domain before entering this transport.
 * Feishu alone selects direct egress. Never follow a redirect with credentials. */
export function sendFixedConnector(
  injected: ((input: string, init: Record<string, unknown>) => Promise<Response>) | undefined,
  url: URL,
  request: { method: string; headers?: Record<string, string>; body?: string; signal: AbortSignal },
  direct?: () => Dispatcher,
): Promise<Response> {
  const init = { ...request, redirect: 'error' as const }
  if (injected) return injected(url.toString(), init)
  return undiciFetch(url.toString(), (direct ? { ...init, dispatcher: direct() } : init) as never) as unknown as Promise<Response>
}
