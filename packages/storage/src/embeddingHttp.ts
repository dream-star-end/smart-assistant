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
  if (/^\d+(?:\.\d+)?$/.test(raw)) return Math.ceil(Number(raw) * 1000)
  // Only canonical HTTP dates: Date.parse also accepts fractions, ISO dates and
  // out-of-range calendar days, which could defer a query for years.
  const date = new Date(raw)
  if (raw.length === 29 && date.toUTCString() === raw) return date.getTime() - Date.now()
}

function parseGeminiRetryDelay(body: string): number | undefined {
  const m = /"retryDelay"\s*:\s*"(\d+(?:\.\d+)?)s"/u.exec(body.slice(0, 4096))
  if (!m) return
  const ms = Math.ceil(Number(m[1]) * 1000)
  return Number.isSafeInteger(ms) && ms > 0 && ms <= 300_000 ? ms : undefined
}

/** Both direct and gateway-managed paths expose numbers only for throttles. */
function embeddingRateLimited(retryAfterMs: unknown) {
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
    let retryAfterMs = parseRetryAfter(resp.headers?.get('retry-after')?.trim())
    if (retryAfterMs === undefined) {
      const body = await resp.text().catch(() => '')
      retryAfterMs = parseGeminiRetryDelay(body)
    } else {
      void resp.body?.cancel().catch(() => undefined)
    }
    throw embeddingRateLimited(retryAfterMs)
  }
  if (!resp.ok) {
    const body = await resp.text().catch(() => '')
    const error = new Error(`Embedding API error ${resp.status}: ${sanitizeEmbeddingErrorBody(body)}`)
    throw Object.assign(error, { status: resp.status })
  }
  return resp
}

/** Managed errors expose only status and a numeric throttle delay. Never read the error body. */
export async function requestManagedEmbedding(
  url: string,
  token: string,
  payload: Record<string, unknown>,
  signal: AbortSignal,
): Promise<unknown> {
  const response = await fetch(url, {
    method: 'POST',
    redirect: 'error',
    signal,
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify(payload),
  })
  if (!response.ok) {
    void response.body?.cancel().catch(() => undefined)
    if (response.status === 429) {
      const delay = response.headers?.get('retry-after-ms')
      throw embeddingRateLimited(delay && /^\d+$/.test(delay) ? Number(delay) : undefined)
    }
    throw new Error(`managed memory embed failed with HTTP ${response.status}`)
  }
  return response.json()
}
