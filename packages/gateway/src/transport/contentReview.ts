/** Direct review traffic uses an isolated dispatcher, allocated only on demand. */
export const CONTENT_REVIEW_URL = 'https://ai-gateway.vercel.sh/v1/evaluate'

type ReviewResponse = { status: number; json: () => Promise<unknown> }

export interface ContentReviewDeps {
  fetchImpl?: (
    url: string,
    init: {
      method: string
      headers: Record<string, string>
      body: string
      signal: AbortSignal
      dispatcher: object
    },
  ) => Promise<ReviewResponse>
  timeoutMs?: number
  undici?: {
    Agent: new (opts?: { connections?: number; pipelining?: number; keepAliveTimeout?: number }) => object
    fetch: (
      url: string,
      init: {
        method: string
        headers: Record<string, string>
        body: string
        signal: AbortSignal
        dispatcher: object
      },
    ) => Promise<ReviewResponse>
  }
}

let cachedAgent: object | null = null

export function resetReviewConnection(): void {
  cachedAgent = null
}

export async function reviewFetch(
  key: string, body: string, signal: AbortSignal, connections: number, dependencies: () => ContentReviewDeps | null,
): Promise<ReviewResponse> {
  const dispatcher = dependencies()?.fetchImpl ? { direct: true } : await directDispatcher(connections, dependencies())
  const init = {
    method: 'POST',
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    body,
    signal,
    dispatcher,
  }
  const testDeps = dependencies()
  if (testDeps?.fetchImpl) return testDeps.fetchImpl(CONTENT_REVIEW_URL, init)
  const undici = testDeps?.undici ?? ((await import('undici')) as NonNullable<ContentReviewDeps['undici']>)
  return undici.fetch(CONTENT_REVIEW_URL, init)
}

async function directDispatcher(connections: number, testDeps: ContentReviewDeps | null): Promise<object> {
  if (cachedAgent) return cachedAgent
  const undici = testDeps?.undici ?? ((await import('undici')) as NonNullable<ContentReviewDeps['undici']>)
  cachedAgent = new undici.Agent({ connections, pipelining: 1, keepAliveTimeout: 30_000 })
  return cachedAgent
}
