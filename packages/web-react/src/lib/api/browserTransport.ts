/**
 * Browser-only transport seam. No auth state, retries, implicit headers, or React dependencies:
 * signed public assets must not pull login/refresh code into their lazy import path.
 */
export type RequestExecutionGuard = { signal?: AbortSignal; assertCurrent: () => void }

/** The execution capability, when supplied, belongs to the caller, never to an HTTP body. */
export function fetchWithExecutionGuard(
  input: RequestInfo | URL,
  init?: RequestInit,
  guard?: RequestExecutionGuard,
): Promise<Response> {
  guard?.assertCurrent()
  if (guard?.signal?.aborted) throw new DOMException('aborted', 'AbortError')
  // Read fetch lazily so SSR, embedded hosts and browser instrumentation see the current adapter.
  if (guard) return fetch(input, { ...init, signal: guard.signal })
  return init === undefined ? fetch(input) : fetch(input, init)
}
