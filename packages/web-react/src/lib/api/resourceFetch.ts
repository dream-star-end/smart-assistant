import { fetchWithExecutionGuard } from './browserTransport'
/**
 * Lightweight F1 fetch helpers for signed/static resources (no auth/http.ts dependency so entry chunks stay slim).
 */

export function fetchResource(url: string, init?: RequestInit): Promise<Response> {
  return fetchWithExecutionGuard(url, init);
}

// limit-registered: web.signed_media.max_retries
const MAX_RETRIES = 3
// limit-registered: web.signed_media.retry_window_ms
const RETRY_WINDOW_MS = 15_000

function retryDelay(response: Response, retries: number): number {
  const hint = response.headers?.get('retry-after')?.trim()
  let ms = 400 * 2 ** retries
  if (hint) {
    const requested = /^\d+$/.test(hint) ? Number(hint) * 1000 : Date.parse(hint) - Date.now()
    if (!Number.isNaN(requested)) ms = Math.max(ms, requested)
  }
  // Jitter never undercuts Retry-After. Oversized hints stop the loop instead
  // of being clipped into a premature retry.
  return ms + Math.floor(Math.random() * 250)
}

function backoff(ms: number, signal?: AbortSignal | null): Promise<void> {
  return new Promise((resolve, reject) => {
    const cancel = () => {
      clearTimeout(timer)
      reject(new DOMException('aborted', 'AbortError'))
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', cancel)
      resolve()
    }, ms)
    if (signal?.aborted) cancel()
    else signal?.addEventListener('abort', cancel, { once: true })
  })
}

/** One shared retry window for signed GETs, including the re-signed URL.
 * Never replay a body transfer after reading it, or retry arbitrary failures. */
export async function fetchMediaResponse(
  initialUrl: string,
  init?: RequestInit,
  options?: { resign?: () => Promise<string | null>; maxRetries?: number },
): Promise<{ response: Response; resigned: boolean; url: string }> {
  let url = initialUrl
  let resigned = false
  const isRead = (init?.method ?? 'GET').toUpperCase() === 'GET' && init?.body == null
  const maxRetries = Math.min(MAX_RETRIES, Math.max(0, Math.floor(options?.maxRetries ?? MAX_RETRIES))) || 0
  const deadline = Date.now() + RETRY_WINDOW_MS
  const request = () => {
    if (init?.signal?.aborted) throw new DOMException('aborted', 'AbortError')
    return fetchResource(url, init)
  }
  let response = await request()
  let retries = 0
  // In addition to the initial GET, allow at most three retries and one renewal.
  for (let attempt = 0; isRead && attempt <= maxRetries; attempt++) {
    if ((response.status === 403 || response.status === 410) && !resigned && options?.resign) {
      if (init?.signal?.aborted) throw new DOMException('aborted', 'AbortError')
      const next = await options.resign()
      if (!next) break
      url = next
      resigned = true
    } else {
      if ((response.status !== 429 && response.status !== 503) || retries >= maxRetries) break
      const delay = retryDelay(response, retries++)
      if (Date.now() + delay > deadline) break
      await backoff(delay, init?.signal)
      if (Date.now() > deadline) break
    }
    void response.body?.cancel?.().catch(() => {})
    response = await request()
  }
  return { response, resigned, url }
}

export async function fetchSignedResource(
  resolveUrl: (opts?: { forceResign?: boolean }) => Promise<string | null>,
  init?: RequestInit,
): Promise<{ response: Response; resigned: boolean; url: string } | null> {
  const first = await resolveUrl();
  if (!first) return null;
  return fetchMediaResponse(first, init, { resign: () => resolveUrl({ forceResign: true }) });
}

export async function fetchResourceText(url: string, init?: RequestInit): Promise<string> {
  const res = await fetchResource(url, init);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.text();
}

export async function fetchResourceJson<T = unknown>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetchResource(url, init);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return (await res.json()) as T;
}

export async function fetchResourceArrayBuffer(url: string, init?: RequestInit): Promise<ArrayBuffer> {
  const res = await fetchResource(url, init);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.arrayBuffer();
}
