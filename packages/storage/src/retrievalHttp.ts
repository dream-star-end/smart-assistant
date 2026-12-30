// Provider-specific endpoints and wire formats; no ambient key lookup or provider selection.
function sanitizeErrorBody(body: string): string {
  return body.slice(0, 200).replace(/sk-[A-Za-z0-9_-]+/g, 'sk-***')
}

/** The caller owns assignment, validation and the deadline through body consumption. */
export function requestMemoryDecision(
  baseUrl: string,
  apiKey: string,
  payload: { model: string; input: string; questions: Record<string, unknown> },
  signal: AbortSignal,
): Promise<unknown> {
  return postMemory(`${baseUrl}/decisions`, { 'x-goog-api-key': apiKey }, payload, signal)
}

export function requestPooledMemory(
  channel: { url: string; authorization: string },
  op: 'decision' | 'evidence',
  payload: Record<string, unknown>,
  signal: AbortSignal,
) {
  return postMemory(channel.url, { authorization: channel.authorization }, { op, payload }, signal)
}

/** The loopback contract accepts only checked questions, not a model or a provider key. */
export function requestManagedMemoryDecision(
  url: string,
  token: string,
  payload: { input: string; questions: Record<string, unknown> },
  signal: AbortSignal,
): Promise<unknown> {
  return postMemory(url, { authorization: `Bearer ${token}` }, payload, signal)
}

/** The endpoint and payload are assembled only by the assigned memory provider. */
export function postMediaEvidence(
  baseUrl: string,
  model: string,
  apiKey: string,
  payload: Record<string, unknown>,
  signal: AbortSignal,
) {
  return postMemory(
    `${baseUrl}/models/${model}:generateContent`,
    { 'x-goog-api-key': apiKey },
    payload,
    signal,
  )
}

async function postMemory(
  url: string,
  auth: Record<string, string>,
  payload: Record<string, unknown>,
  signal: AbortSignal,
): Promise<unknown> {
  const response = await fetch(url, {
    method: 'POST',
    signal,
    redirect: 'error',
    headers: { 'content-type': 'application/json', ...auth },
    body: JSON.stringify(payload),
  })
  // Never surface provider error bodies or consume a response that arrived after cancellation.
  if (!response.ok || signal.aborted) {
    void response.body?.cancel().catch(() => {})
    return null
  }
  return response.json()
}

interface RerankResponse {
  results: Array<{ index: number; relevance_score: number }>
}

/** Shared Jina / Cohere v2 wire contract. The caller owns the timeout through response validation. */
export async function requestRerank(
  baseUrl: string,
  apiKey: string,
  model: string,
  query: string,
  documents: string[],
  effectiveTopN: number,
  signal: AbortSignal,
): Promise<RerankResponse> {
  const resp = await fetch(`${baseUrl}/rerank`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model,
      query,
      documents,
      top_n: effectiveTopN,
    }),
    signal,
  })

  if (!resp.ok) {
    const body = await resp.text().catch(() => '')
    throw new Error(`Rerank API error ${resp.status}: ${sanitizeErrorBody(body)}`)
  }

  return (await resp.json()) as RerankResponse
}

export async function requestSummaryText(
  baseUrl: string,
  apiKey: string,
  model: string,
  maxTokens: number,
  system: string,
  content: Array<Record<string, unknown>>,
): Promise<string> {
  const resp = await fetch(`${baseUrl}/v1/messages`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': apiKey,
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify({
      model,
      max_tokens: maxTokens,
      system,
      messages: [{ role: 'user', content }],
    }),
  })

  if (!resp.ok) {
    const body = await resp.text().catch(() => '')
    const safeBody = sanitizeErrorBody(body)
    throw new Error(`Summary API error ${resp.status}: ${safeBody}`)
  }

  const json = (await resp.json()) as {
    content: Array<{ type: string; text?: string }>
  }

  const textBlock = json.content?.find((b) => b.type === 'text')
  if (!textBlock?.text) {
    throw new Error('Summary API returned no text content')
  }
  return textBlock.text
}
