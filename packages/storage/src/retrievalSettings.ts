// Existing provider configuration APIs. Never cache environment reads at import.
// Availability intentionally does not parse or validate the summary token limit.
export interface RerankerConfig {
  provider?: string
  model?: string
  apiKey?: string
  baseUrl?: string
  timeoutMs?: number
}

export function rerankerConfigFromEnv(): RerankerConfig {
  return {
    provider: process.env.RERANK_PROVIDER ?? 'jina',
    model: process.env.RERANK_MODEL,
    apiKey: process.env.RERANK_API_KEY ?? '',
    baseUrl: process.env.RERANK_BASE_URL,
  }
}

export interface SummaryProviderConfig {
  apiKey?: string
  baseUrl?: string
  model?: string
  maxTokens?: number
}

export function summaryConfigFromEnv(): SummaryProviderConfig {
  const raw = process.env.SUMMARY_MAX_TOKENS
  let maxTokens = 300
  if (raw !== undefined) {
    if (!/^\d+$/.test(raw.trim())) {
      throw new Error(`Invalid SUMMARY_MAX_TOKENS: "${raw}"`)
    }
    const parsed = Number(raw.trim())
    if (!Number.isFinite(parsed) || parsed <= 0 || !Number.isInteger(parsed)) {
      throw new Error(`Invalid SUMMARY_MAX_TOKENS: "${raw}"`)
    }
    maxTokens = parsed
  }

  return {
    apiKey: process.env.SUMMARY_API_KEY ?? process.env.ANTHROPIC_API_KEY ?? '',
    baseUrl: process.env.SUMMARY_BASE_URL,
    model: process.env.SUMMARY_MODEL,
    maxTokens,
  }
}

export function isSummaryAvailable(): boolean {
  const key = process.env.SUMMARY_API_KEY ?? process.env.ANTHROPIC_API_KEY ?? ''
  return key.length > 0
}
