import type { Dispatcher } from 'undici'

/** Media workers always use the direct route even with a process proxy. */
export function requestMediaWorker(url: string, init: RequestInit, direct: Dispatcher) {
  return fetch(url, { ...init, dispatcher: direct } as RequestInit & { dispatcher: Dispatcher })
}

export async function fetchVoicePreview(url: string, maxBytes: number): Promise<Buffer | null> {
  const res = await fetch(url, { signal: AbortSignal.timeout(60_000) })
  if (!res.ok) return null
  const buf = Buffer.from(await res.arrayBuffer())
  return buf.length > 0 && buf.length <= maxBytes ? buf : null
}
