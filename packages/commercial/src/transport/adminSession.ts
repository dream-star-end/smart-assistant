type FetchLike = (input: string, init?: RequestInit) => Promise<Response>

// Login polling is timed and cancelled by the caller; usage requests have a
// separate timeout per endpoint. Never persist the request or response here.
export function pollCursorLogin(
  injected: FetchLike | undefined, url: string, headers: Record<string, string>, signal: AbortSignal,
) {
  const init = { method: 'GET', headers, signal }
  return injected ? injected(url, init) : fetch(url, init)
}

/** Compact, secret-free reason string for `errors`. */
function describeFailure(err: unknown): string {
  if (err instanceof Error) {
    if (err.name === 'TimeoutError' || err.name === 'AbortError') return 'timeout'
    return err.message.slice(0, 120)
  }
  return 'unknown'
}

export async function fetchCursorUsageJson(
  fetchImpl: FetchLike | undefined,
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<{ ok: true; body: unknown } | { ok: false; reason: string }> {
  try {
    const request = { ...init, signal: AbortSignal.timeout(timeoutMs) }
    const res = await (fetchImpl ? fetchImpl(url, request) : fetch(url, request))
    const text = await res.text()
    if (!res.ok) return { ok: false, reason: `http_${res.status}` }
    try {
      return { ok: true, body: JSON.parse(text) as unknown }
    } catch {
      return { ok: false, reason: 'non_json' }
    }
  } catch (err) {
    return { ok: false, reason: describeFailure(err) }
  }
}
