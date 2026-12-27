function sanitizeEmbeddingErrorBody(body: string): string {
  return body
    .slice(0, 512)
    .replace(/AIza[A-Za-z0-9_-]+/g, 'AIza***')
    .replace(/sk-[A-Za-z0-9_-]+/g, 'sk-***')
    .replace(/key=[^&\s"']+/gi, 'key=***')
    .slice(0, 200)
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
  if (!resp.ok) {
    const body = await resp.text().catch(() => '')
    throw new Error(`Embedding API error ${resp.status}: ${sanitizeEmbeddingErrorBody(body)}`)
  }
  return resp
}
