// Provider-specific endpoints and wire formats; no ambient key lookup or provider selection.
function sanitizeErrorBody(body: string): string {
  return body.slice(0, 200).replace(/sk-[A-Za-z0-9_-]+/g, 'sk-***')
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
