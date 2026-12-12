/**
 * Embedding Provider Abstraction (P1.1)
 *
 * Unified interface for text & multimodal embedding generation. Supports:
 * - OpenAI API (text-embedding-3-small / text-embedding-3-large / DashScope compat)
 * - Google Gemini API (gemini-embedding-2, native REST with multimodal support)
 *
 * Configuration via environment variables:
 *   EMBEDDING_PROVIDER   — "openai" (default) or "gemini"
 *   EMBEDDING_MODEL      — model id (default: "text-embedding-3-small" for openai; "gemini-embedding-2" for gemini)
 *   EMBEDDING_DIMENSIONS — output dimensions (default: 1536)
 *   EMBEDDING_API_KEY    — API key (falls back to OPENAI_API_KEY / GEMINI_API_KEY)
 *   EMBEDDING_BASE_URL   — API base URL (default: OpenAI or Gemini v1beta)
 *   EMBEDDING_BATCH_SIZE — texts per request (default: 100; DashScope compatible-mode caps at 10)
 *   EMBEDDING_TIMEOUT_MS — per-request timeout (default: 30000)
 *
 * text-embedding-3-large at 1024 dimensions is opt-in. Callers switch to it
 * only when an OpenAI key is configured; these defaults stay on 3-small.
 */

import { GEMINI_EMBEDDING_2_MODEL } from '@openclaude/protocol'

export const OPENAI_EMBEDDING_BASE_URL = 'https://api.openai.com/v1'
export const OPENAI_LARGE_EMBEDDING_MODEL = 'text-embedding-3-large'
export const OPENAI_LARGE_EMBEDDING_DIMENSIONS = 1024

export const GEMINI_EMBEDDING_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta'
export { GEMINI_EMBEDDING_2_MODEL }
export const GEMINI_EMBEDDING_2_DIMENSIONS = 1536
export const GEMINI_EMBEDDING_BATCH_SIZE = 100

// ── Interface ────────────────────────────────────

/** Embedding purpose — some models produce different vectors for queries vs documents. */
export type EmbeddingKind = 'query' | 'document'

export type EmbeddingPart = { text: string } | { inlineData: { mimeType: string; data: string } }

export interface MultimodalEmbeddingInput {
  parts: EmbeddingPart[]
  title?: string
}

export interface EmbeddingProvider {
  /** Provider identifier (e.g. "openai", "gemini") */
  readonly providerId: string
  /** Model identifier (e.g. "text-embedding-3-small", "gemini-embedding-2") */
  readonly modelId: string
  /** Embedding vector dimensions */
  readonly dimensions: number
  /**
   * Stable backend identity (URL host). Persistent indexes must not mix
   * vectors from two hosts, even when the model name and dimensions match.
   */
  readonly backendId?: string

  /**
   * Generate embeddings for one or more texts.
   * Implementations handle batching internally.
   * @param texts  Input texts to embed.
   * @param kind   Purpose of the embedding — affects prefix/instruction for
   *               models that distinguish query vs document embeddings (e.g. Gemini 2, BGE-M3).
   *               OpenAI models ignore this parameter.
   * @returns One Float32Array per input text, each of length `dimensions`.
   */
  embed(texts: string[], kind?: EmbeddingKind): Promise<Float32Array[]>
}

export interface MultimodalEmbeddingProvider extends EmbeddingProvider {
  embedMultimodal(inputs: MultimodalEmbeddingInput[], kind?: EmbeddingKind): Promise<Float32Array[]>
}

export function isMultimodalEmbeddingProvider(
  provider: EmbeddingProvider,
): provider is MultimodalEmbeddingProvider {
  return typeof (provider as Partial<MultimodalEmbeddingProvider>).embedMultimodal === 'function'
}

export interface EmbeddingProviderConfig {
  provider?: string
  model?: string
  dimensions?: number
  apiKey?: string
  baseUrl?: string
  /** Max texts per API call (default: 100 for OpenAI) */
  batchSize?: number
  /** Request timeout in ms (default: 30_000) */
  timeoutMs?: number
  /**
   * Optional undici Dispatcher for the fetch call. Lets callers force direct
   * egress (bypassing a process-global EnvHttpProxyAgent) for region-specific
   * endpoints — e.g. China-region DashScope must NOT go through an overseas
   * proxy. Typed loosely to avoid a hard undici dependency in this layer.
   */
  dispatcher?: unknown
}

// ── Config validation ────────────────────────────

function parsePositiveInt(value: string | undefined, fallback: number): number {
  if (value === undefined) return fallback
  // Strict: reject partial parses like "1536abc" or "1e2"
  if (!/^\d+$/.test(value.trim())) {
    throw new Error(`Invalid positive integer: "${value}"`)
  }
  const n = Number(value.trim())
  if (!Number.isFinite(n) || n <= 0 || !Number.isInteger(n)) {
    throw new Error(`Invalid positive integer: "${value}"`)
  }
  return n
}

function assertPositiveInt(name: string, value: number): void {
  if (!Number.isFinite(value) || value <= 0 || !Number.isInteger(value)) {
    throw new Error(`${name} must be a finite positive integer, got ${value}`)
  }
}

/**
 * DashScope compatible-mode `/embeddings` rejects batches larger than 10
 * (text-embedding-v3/v4). Google Gemini `:batchEmbedContents` supports up to
 * 100 requests per call, matching the OpenAI default.
 */
export function defaultEmbeddingBatchSize(baseUrl: string | undefined): number {
  const url = (baseUrl ?? '').toLowerCase()
  if (url.includes('dashscope.aliyuncs.com') || url.includes('dashscope.aliyun.com')) return 10
  if (url.includes('generativelanguage.googleapis.com')) return GEMINI_EMBEDDING_BATCH_SIZE
  return 100
}

function sanitizeEmbeddingErrorBody(body: string): string {
  return body
    .slice(0, 512)
    .replace(/AIza[A-Za-z0-9_-]+/g, 'AIza***')
    .replace(/sk-[A-Za-z0-9_-]+/g, 'sk-***')
    .replace(/key=[^&\s"']+/gi, 'key=***')
    .slice(0, 200)
}

/** Host of an embedding base URL. Used to keep persistent indexes model-specific. */
export function embeddingBackendId(baseUrl: string | undefined): string {
  const url = (baseUrl ?? '').trim()
  if (!url) return 'unknown'
  try {
    return new URL(url).host || 'unknown'
  } catch {
    return 'unknown'
  }
}

// ── OpenAI Provider ──────────────────────────────

interface OpenAIEmbeddingResponse {
  data: Array<{ embedding: number[]; index: number }>
  usage: { prompt_tokens: number; total_tokens: number }
}

export class OpenAIEmbeddingProvider implements EmbeddingProvider {
  readonly providerId = 'openai'
  readonly modelId: string
  readonly dimensions: number
  readonly backendId: string

  private readonly apiKey: string
  private readonly baseUrl: string
  private readonly batchSize: number
  private readonly timeoutMs: number
  private readonly dispatcher: unknown

  constructor(config: EmbeddingProviderConfig = {}) {
    this.modelId = config.model ?? 'text-embedding-3-small'
    this.dimensions = config.dimensions ?? 1536
    this.apiKey = config.apiKey ?? ''
    this.baseUrl = (config.baseUrl ?? 'https://api.openai.com/v1').replace(/\/+$/, '')
    this.backendId = embeddingBackendId(this.baseUrl)
    this.batchSize = config.batchSize ?? defaultEmbeddingBatchSize(this.baseUrl)
    this.timeoutMs = config.timeoutMs ?? 30_000
    this.dispatcher = config.dispatcher

    if (!this.apiKey) {
      throw new Error(
        'OpenAIEmbeddingProvider: apiKey is required (set EMBEDDING_API_KEY or OPENAI_API_KEY)',
      )
    }
    assertPositiveInt('dimensions', this.dimensions)
    assertPositiveInt('batchSize', this.batchSize)
    assertPositiveInt('timeoutMs', this.timeoutMs)
  }

  async embed(texts: string[], _kind?: EmbeddingKind): Promise<Float32Array[]> {
    if (texts.length === 0) return []

    // Process in batches (serial to respect API rate limits)
    const results = new Array<Float32Array>(texts.length)
    for (let i = 0; i < texts.length; i += this.batchSize) {
      const batch = texts.slice(i, i + this.batchSize)
      const batchResults = await this.embedBatch(batch)
      for (let j = 0; j < batchResults.length; j++) {
        results[i + j] = batchResults[j]
      }
    }
    return results
  }

  private async embedBatch(texts: string[]): Promise<Float32Array[]> {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), this.timeoutMs)

    try {
      const init: RequestInit & { dispatcher?: unknown } = {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${this.apiKey}`,
        },
        body: JSON.stringify({
          model: this.modelId,
          input: texts,
          dimensions: this.dimensions,
          encoding_format: 'float',
        }),
        signal: controller.signal,
      }
      if (this.dispatcher) init.dispatcher = this.dispatcher
      const resp = await fetch(`${this.baseUrl}/embeddings`, init)

      if (!resp.ok) {
        const status = resp.status
        const body = await resp.text().catch(() => '')
        const safeBody = sanitizeEmbeddingErrorBody(body)
        throw new Error(`Embedding API error ${status}: ${safeBody}`)
      }

      const json = (await resp.json()) as OpenAIEmbeddingResponse
      return this.validateAndExtract(json, texts.length)
    } catch (err) {
      // Only wrap fetch/abort errors — let validation and API errors pass through
      if (err instanceof TypeError || (err instanceof DOMException && err.name === 'AbortError')) {
        const kind = err instanceof DOMException ? 'timeout' : 'network'
        throw new Error(
          `Embedding ${kind} error [${this.providerId}/${this.modelId}]: ${err.message}`,
        )
      }
      throw err
    } finally {
      clearTimeout(timer)
    }
  }

  /**
   * Validate API response shape and extract Float32Array embeddings.
   * Ensures: correct count, valid indices, correct dimensions.
   */
  private validateAndExtract(json: OpenAIEmbeddingResponse, expectedCount: number): Float32Array[] {
    if (!json.data || json.data.length !== expectedCount) {
      throw new Error(
        `Embedding response count mismatch: expected ${expectedCount}, got ${json.data?.length ?? 0}`,
      )
    }

    const results = new Array<Float32Array>(expectedCount)
    const seen = new Set<number>()

    for (const item of json.data) {
      if (item.index < 0 || item.index >= expectedCount) {
        throw new Error(`Embedding response has out-of-range index: ${item.index}`)
      }
      if (seen.has(item.index)) {
        throw new Error(`Embedding response has duplicate index: ${item.index}`)
      }
      seen.add(item.index)

      if (item.embedding.length !== this.dimensions) {
        throw new Error(
          `Embedding dimension mismatch at index ${item.index}: expected ${this.dimensions}, got ${item.embedding.length}`,
        )
      }

      results[item.index] = new Float32Array(item.embedding)
    }

    return results
  }
}

// ── Gemini Provider ──────────────────────────────

interface GeminiRestPart {
  text?: string
  inline_data?: {
    mime_type: string
    data: string
  }
}

interface GeminiEmbedContentRequest {
  model: string
  content: { parts: GeminiRestPart[] }
  output_dimensionality: number
}

interface GeminiEmbedContentResponse {
  embedding?: { values?: number[] }
}

interface GeminiBatchEmbedContentsResponse {
  embeddings?: Array<{ values?: number[] }>
}

export class GeminiEmbeddingProvider implements MultimodalEmbeddingProvider {
  readonly providerId = 'gemini'
  readonly modelId: string
  readonly dimensions: number
  readonly backendId: string

  private readonly bareModel: string
  private readonly apiKey: string
  private readonly baseUrl: string
  private readonly batchSize: number
  private readonly timeoutMs: number
  private readonly dispatcher: unknown

  constructor(config: EmbeddingProviderConfig = {}) {
    this.modelId = config.model ?? GEMINI_EMBEDDING_2_MODEL
    this.bareModel = this.modelId.replace(/^models\//, '')
    this.dimensions = config.dimensions ?? GEMINI_EMBEDDING_2_DIMENSIONS
    this.apiKey = config.apiKey ?? ''
    this.baseUrl = (config.baseUrl ?? GEMINI_EMBEDDING_BASE_URL).replace(/\/+$/, '')
    this.backendId = embeddingBackendId(this.baseUrl)
    this.batchSize = config.batchSize ?? GEMINI_EMBEDDING_BATCH_SIZE
    this.timeoutMs = config.timeoutMs ?? 30_000
    this.dispatcher = config.dispatcher

    if (!this.apiKey) {
      throw new Error(
        'GeminiEmbeddingProvider: apiKey is required (set EMBEDDING_API_KEY or GEMINI_API_KEY)',
      )
    }
    assertPositiveInt('dimensions', this.dimensions)
    assertPositiveInt('batchSize', this.batchSize)
    assertPositiveInt('timeoutMs', this.timeoutMs)
  }

  async embed(texts: string[], kind?: EmbeddingKind): Promise<Float32Array[]> {
    if (texts.length === 0) return []
    return this.embedMultimodal(
      texts.map((text) => ({ parts: [{ text }] })),
      kind,
    )
  }

  async embedMultimodal(
    inputs: MultimodalEmbeddingInput[],
    kind?: EmbeddingKind,
  ): Promise<Float32Array[]> {
    if (inputs.length === 0) return []

    const results = new Array<Float32Array>(inputs.length)
    for (let i = 0; i < inputs.length; i += this.batchSize) {
      const batch = inputs.slice(i, i + this.batchSize)
      const batchResults = await this.embedBatch(batch, kind)
      for (let j = 0; j < batchResults.length; j++) {
        results[i + j] = batchResults[j]
      }
    }
    return results
  }

  private buildRequest(
    input: MultimodalEmbeddingInput,
    kind?: EmbeddingKind,
  ): GeminiEmbedContentRequest {
    const hasInlineData = input.parts.some((part) => 'inlineData' in part)
    const applyPrefix = this.bareModel.startsWith(GEMINI_EMBEDDING_2_MODEL) && !hasInlineData
    const parts: GeminiRestPart[] = input.parts.map((part, idx) => {
      if ('inlineData' in part) {
        return {
          inline_data: {
            mime_type: part.inlineData.mimeType,
            data: part.inlineData.data,
          },
        }
      }
      if (applyPrefix && idx === 0) {
        const text =
          kind === 'query'
            ? `task: search result | query: ${part.text}`
            : `title: ${input.title ?? 'none'} | text: ${part.text}`
        return { text }
      }
      return { text: part.text }
    })

    return {
      model: `models/${this.bareModel}`,
      content: { parts },
      output_dimensionality: this.dimensions,
    }
  }

  private async embedBatch(
    batch: MultimodalEmbeddingInput[],
    kind?: EmbeddingKind,
  ): Promise<Float32Array[]> {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), this.timeoutMs)

    try {
      const encodedModel = encodeURIComponent(this.bareModel)
      const isSingle = batch.length === 1
      const url = isSingle
        ? `${this.baseUrl}/models/${encodedModel}:embedContent`
        : `${this.baseUrl}/models/${encodedModel}:batchEmbedContents`
      const payload = isSingle
        ? this.buildRequest(batch[0], kind)
        : { requests: batch.map((input) => this.buildRequest(input, kind)) }

      const init: RequestInit & { dispatcher?: unknown } = {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': this.apiKey,
        },
        body: JSON.stringify(payload),
        signal: controller.signal,
      }
      if (this.dispatcher) init.dispatcher = this.dispatcher
      const resp = await fetch(url, init)

      if (!resp.ok) {
        const status = resp.status
        const body = await resp.text().catch(() => '')
        const safeBody = sanitizeEmbeddingErrorBody(body)
        throw new Error(`Embedding API error ${status}: ${safeBody}`)
      }

      if (isSingle) {
        const json = (await resp.json()) as GeminiEmbedContentResponse
        const values = json?.embedding?.values
        if (!Array.isArray(values)) {
          throw new Error('Embedding response missing embedding.values')
        }
        if (values.length !== this.dimensions) {
          throw new Error(
            `Embedding dimension mismatch at index 0: expected ${this.dimensions}, got ${values.length}`,
          )
        }
        return [new Float32Array(values)]
      }

      const json = (await resp.json()) as GeminiBatchEmbedContentsResponse
      const embeddings = json?.embeddings
      if (!Array.isArray(embeddings) || embeddings.length !== batch.length) {
        throw new Error(
          `Embedding response count mismatch: expected ${batch.length}, got ${embeddings?.length ?? 0}`,
        )
      }

      const results = new Array<Float32Array>(batch.length)
      for (let i = 0; i < batch.length; i++) {
        const values = embeddings[i]?.values
        if (!Array.isArray(values)) {
          throw new Error(`Embedding response missing values at index ${i}`)
        }
        if (values.length !== this.dimensions) {
          throw new Error(
            `Embedding dimension mismatch at index ${i}: expected ${this.dimensions}, got ${values.length}`,
          )
        }
        results[i] = new Float32Array(values)
      }
      return results
    } catch (err) {
      if (err instanceof TypeError || (err instanceof DOMException && err.name === 'AbortError')) {
        const errKind = err instanceof DOMException ? 'timeout' : 'network'
        throw new Error(
          `Embedding ${errKind} error [${this.providerId}/${this.modelId}]: ${err.message}`,
        )
      }
      throw err
    } finally {
      clearTimeout(timer)
    }
  }
}

// ── Factory ──────────────────────────────────────

let _provider: EmbeddingProvider | null = null

/**
 * Create an embedding provider instance from explicit config.
 */
export function createEmbeddingProvider(cfg: EmbeddingProviderConfig): EmbeddingProvider {
  const providerType = cfg.provider ?? 'openai'
  switch (providerType) {
    case 'openai':
      return new OpenAIEmbeddingProvider(cfg)
    case 'gemini':
      return new GeminiEmbeddingProvider(cfg)
    default:
      throw new Error(`Unknown embedding provider: ${providerType}`)
  }
}

/**
 * Build config from environment variables.
 * Throws on invalid numeric values.
 */
export function configFromEnv(env: NodeJS.ProcessEnv = process.env): EmbeddingProviderConfig {
  const provider = env.EMBEDDING_PROVIDER ?? 'openai'
  const isGemini = provider === 'gemini'
  const baseUrl =
    env.EMBEDDING_BASE_URL ?? (isGemini ? GEMINI_EMBEDDING_BASE_URL : OPENAI_EMBEDDING_BASE_URL)
  return {
    provider,
    model: env.EMBEDDING_MODEL ?? (isGemini ? GEMINI_EMBEDDING_2_MODEL : 'text-embedding-3-small'),
    dimensions: parsePositiveInt(
      env.EMBEDDING_DIMENSIONS,
      isGemini ? GEMINI_EMBEDDING_2_DIMENSIONS : 1536,
    ),
    apiKey: env.EMBEDDING_API_KEY ?? (isGemini ? env.GEMINI_API_KEY : env.OPENAI_API_KEY) ?? '',
    baseUrl,
    batchSize: parsePositiveInt(env.EMBEDDING_BATCH_SIZE, defaultEmbeddingBatchSize(baseUrl)),
    timeoutMs: parsePositiveInt(env.EMBEDDING_TIMEOUT_MS, 30_000),
  }
}

/**
 * Get or create the singleton embedding provider.
 * The singleton is initialized once from the first call's config (or env).
 * Use `resetEmbeddingProvider()` in tests to clear it.
 */
export function getEmbeddingProvider(config?: EmbeddingProviderConfig): EmbeddingProvider {
  if (_provider) return _provider

  const cfg = config ?? configFromEnv()
  _provider = createEmbeddingProvider(cfg)
  return _provider
}

/**
 * Check if an embedding provider can be constructed from current config.
 * Provider-aware: validates that the provider type is known and has required credentials.
 */
export function isEmbeddingAvailable(): boolean {
  try {
    const cfg = configFromEnv()
    const providerType = cfg.provider ?? 'openai'
    switch (providerType) {
      case 'openai':
      case 'gemini':
        return (cfg.apiKey ?? '').length > 0
      default:
        return false
    }
  } catch {
    return false
  }
}

/** Reset the singleton (for testing). */
export function resetEmbeddingProvider(): void {
  _provider = null
}

/**
 * The process singleton, if one has already been created.
 * Does not read env or construct a provider, so a vector-store init cannot
 * accidentally open a paid client from leftover environment variables.
 */
export function currentEmbeddingProvider(): EmbeddingProvider | null {
  return _provider
}
