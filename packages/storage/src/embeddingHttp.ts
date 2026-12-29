function sanitizeEmbeddingErrorBody(body: string): string {
  return body
    .slice(0, 512)
    .replace(/AIza[A-Za-z0-9_-]+/g, 'AIza***')
    .replace(/sk-[A-Za-z0-9_-]+/g, 'sk-***')
    .replace(/key=[^&\s"']+/gi, 'key=***')
    .slice(0, 200)
}

function parseRetryAfter(raw: string | undefined) {
  if (!raw) return
  if (/^\d+$/.test(raw)) return Number(raw) * 1000
  // Only canonical HTTP dates: Date.parse also accepts fractions, ISO dates and
  // out-of-range calendar days, which could defer a query for years.
  const date = new Date(raw)
  if (raw.length === 29 && date.toUTCString() === raw) return date.getTime() - Date.now()
}

/** Both direct and gateway-managed paths expose numbers only for throttles. */
export function embeddingRateLimited(retryAfterMs: unknown) {
  const error = Object.assign(new Error('Embedding API error 429: rate limited'), { status: 429 })
  if (typeof retryAfterMs !== 'number' || !Number.isSafeInteger(retryAfterMs) || retryAfterMs <= 0) return error
  return Object.assign(error, { retryAfterMs })
}

// The two provider codecs own authorization headers and payload shape.
// Keep transport error truncation and dispatcher attachment identical for both.
export async function sendEmbeddingRequest(
  url: string,
  init: RequestInit & { dispatcher?: unknown },
  dispatcher: unknown,
): Promise<Response> {
  if (dispatcher) init.dispatcher = dispatcher
  const resp = await fetch(url, init)
  if (resp.status === 429) {
    void resp.body?.cancel().catch(() => undefined)
    throw embeddingRateLimited(parseRetryAfter(resp.headers?.get('retry-after')?.trim()))
  }
  if (!resp.ok) {
    const body = await resp.text().catch(() => '')
    const error = new Error(`Embedding API error ${resp.status}: ${sanitizeEmbeddingErrorBody(body)}`)
    throw Object.assign(error, { status: resp.status })
  }
  return resp
}
