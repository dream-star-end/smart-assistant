type FetchLike = (input: string, init?: RequestInit) => Promise<Response>

// Login polling is timed and cancelled by the caller.
export function pollCursorLogin(
  injected: FetchLike | undefined, url: string, headers: Record<string, string>, signal: AbortSignal,
) {
  const init = { method: 'GET', headers, signal }
  return injected ? injected(url, init) : fetch(url, init)
}
