/**
 * Keep the existing embedding configuration APIs independent of provider construction.
 * The two namespaces never merge. In particular, pool overrides must be checked
 * before any read of that provider's fallback key (including null/blank overrides).
 */
import { MEMORY_GEMINI_PATH } from '@openclaude/protocol/portable'
import { GEMINI_EMBEDDING_2_MODEL } from '@openclaude/protocol/engineModels'

export const OPENAI_EMBEDDING_BASE_URL = 'https://api.openai.com/v1'
export const OPENAI_LARGE_EMBEDDING_MODEL = 'text-embedding-3-large'
export const OPENAI_LARGE_EMBEDDING_DIMENSIONS = 1024

export const GEMINI_EMBEDDING_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta'
export { GEMINI_EMBEDDING_2_MODEL }
export const GEMINI_EMBEDDING_2_DIMENSIONS = 1536
export const GEMINI_EMBEDDING_BATCH_SIZE = 100

/** Never place a container bearer in a provider key field, a URL or a
 * serializable config. The channel is fixed to the supervisor's master. */
export type MemoryPoolChannel = () => { url: string; authorization: string }

function memoryChannel(env: NodeJS.ProcessEnv): MemoryPoolChannel | undefined {
  const base = env.OPENCLAUDE_V3_MASTER_BASE_URL?.trim()
  const token = env.OPENCLAUDE_V3_CONTAINER_TOKEN?.trim()
  if (!base || !token || /[\r\n\0]/.test(token)) return
  if (!URL.canParse(base)) return
  const parsed = new URL(base)
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password ||
    parsed.search || parsed.hash || parsed.pathname !== '/') return
  const url = parsed.origin + MEMORY_GEMINI_PATH
  return () => ({ url, authorization: `Bearer ${token}` })
}

export interface EmbeddingProviderConfig {
  memoryPool?: MemoryPoolChannel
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

type EmbeddingBackend = {
  baseUrl: string
  model: string
  dimensions: number
  // Pool selection is independent of channel availability: never fall back to a direct key.
  poolEnabled?: (env: NodeJS.ProcessEnv) => boolean
  apiKey: (env: NodeJS.ProcessEnv) => string | undefined
}
const openAiBackend: EmbeddingBackend = {
  baseUrl: OPENAI_EMBEDDING_BASE_URL,
  model: 'text-embedding-3-small',
  dimensions: 1536,
  apiKey: (env) => env.OPENAI_API_KEY,
}
const embeddingBackends = new Map<string, EmbeddingBackend>([
  ['openai', openAiBackend],
  [
    'gemini',
    {
      baseUrl: GEMINI_EMBEDDING_BASE_URL,
      model: GEMINI_EMBEDDING_2_MODEL,
      dimensions: GEMINI_EMBEDDING_2_DIMENSIONS,
      poolEnabled: (env) => env.OC_MEMORY_GEMINI_POOL === '1',
      apiKey: (env) => env.GEMINI_API_KEY,
    },
  ],
])

/**
 * Build config from environment variables.
 * Throws on invalid numeric values.
 */
export function configFromEnv(env: NodeJS.ProcessEnv = process.env): EmbeddingProviderConfig {
  const provider = env.EMBEDDING_PROVIDER ?? 'openai'
  // Preserve legacy defaults for an unknown name, but never construct or
  // advertise such a provider: the original name remains in the config.
  const backend = embeddingBackends.get(provider) ?? openAiBackend
  const baseUrl = env.EMBEDDING_BASE_URL ?? backend.baseUrl
  const pooled = backend.poolEnabled?.(env) ?? false
  const memoryPool = pooled && isPersonalMemoryRuntime(env) && baseUrl === GEMINI_EMBEDDING_BASE_URL &&
    env.OPENCLAUDE_CORE_MEMORY_LOCAL_SEMANTIC !== '0' &&
    (env.EMBEDDING_MODEL ?? backend.model) === GEMINI_EMBEDDING_2_MODEL &&
    parsePositiveInt(env.EMBEDDING_DIMENSIONS, backend.dimensions) === GEMINI_EMBEDDING_2_DIMENSIONS
    ? memoryChannel(env) : undefined
  return {
    ...(memoryPool ? { memoryPool } : {}),
    provider,
    model: env.EMBEDDING_MODEL ?? backend.model,
    dimensions: parsePositiveInt(env.EMBEDDING_DIMENSIONS, backend.dimensions),
    apiKey: pooled ? '' : env.EMBEDDING_API_KEY ?? backend.apiKey(env) ?? '',
    baseUrl,
    batchSize: parsePositiveInt(env.EMBEDDING_BATCH_SIZE, defaultEmbeddingBatchSize(baseUrl)),
    timeoutMs: parsePositiveInt(env.EMBEDDING_TIMEOUT_MS, 30_000),
  }
}

export const DASHSCOPE_COMPAT_BASE = 'https://dashscope.aliyuncs.com/compatible-mode/v1'

function parseDim(value: string | undefined, fallback: number): number {
  if (value === undefined) return fallback
  if (!/^\d+$/.test(value.trim())) return fallback
  const n = Number(value.trim())
  return Number.isInteger(n) && n > 0 ? n : fallback
}

function cleanApiKey(value: string | null | undefined): string {
  const key = (value ?? '').trim()
  if (!key || /[\r\n\0]/.test(key)) return ''
  return key
}

/**
 * Skill embedding config.
 *
 * When unpinned (no SKILL_EMBEDDING_MODEL / SKILL_EMBEDDING_BASE_URL), priority is:
 *   1. Gemini (`gemini-embedding-2`, 1536d on generativelanguage.googleapis.com)
 *   2. OpenAI (`text-embedding-3-large`, 1024d on api.openai.com)
 *   3. DashScope (`text-embedding-v4`, 1024d on dashscope.aliyuncs.com)
 *
 * When `opts` includes `geminiApiKey` or `openAiApiKey`, that value is the only
 * authority for that provider: explicit null or blank (e.g. pool has members but
 * none are usable) does not fall back to env. The env key is read only when the
 * override property is omitted.
 */
export function skillEmbeddingConfigFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  opts: { geminiApiKey?: string | null; openAiApiKey?: string | null } = {},
): EmbeddingProviderConfig {
  const geminiKey = Object.prototype.hasOwnProperty.call(opts, 'geminiApiKey')
    ? cleanApiKey(opts.geminiApiKey)
    : cleanApiKey(env.GEMINI_API_KEY)
  const openAiKey = Object.prototype.hasOwnProperty.call(opts, 'openAiApiKey')
    ? cleanApiKey(opts.openAiApiKey)
    : cleanApiKey(env.OPENAI_API_KEY)
  const pinned =
    env.SKILL_EMBEDDING_MODEL !== undefined || env.SKILL_EMBEDDING_BASE_URL !== undefined
  const rawDimensions = env.SKILL_EMBEDDING_DIMENSIONS
  if (geminiKey && !pinned) {
    return {
      provider: 'gemini',
      model: GEMINI_EMBEDDING_2_MODEL,
      dimensions: parseDim(rawDimensions, GEMINI_EMBEDDING_2_DIMENSIONS),
      apiKey: geminiKey,
      baseUrl: GEMINI_EMBEDDING_BASE_URL,
      batchSize: defaultEmbeddingBatchSize(GEMINI_EMBEDDING_BASE_URL),
      timeoutMs: 3000,
    }
  }
  if (openAiKey && !pinned) {
    return {
      provider: 'openai',
      model: OPENAI_LARGE_EMBEDDING_MODEL,
      dimensions: parseDim(rawDimensions, OPENAI_LARGE_EMBEDDING_DIMENSIONS),
      apiKey: openAiKey,
      baseUrl: OPENAI_EMBEDDING_BASE_URL,
      batchSize: defaultEmbeddingBatchSize(OPENAI_EMBEDDING_BASE_URL),
      timeoutMs: 3000,
    }
  }
  const baseUrl = env.SKILL_EMBEDDING_BASE_URL ?? DASHSCOPE_COMPAT_BASE
  return {
    provider: 'openai', // OpenAI-compatible wire format; real backend tracked via skillEmbeddingBackendId()
    model: env.SKILL_EMBEDDING_MODEL ?? 'text-embedding-v4',
    dimensions: parseDim(rawDimensions, 1024),
    apiKey: env.SKILL_EMBEDDING_API_KEY ?? env.DASHSCOPE_API_KEY ?? '',
    baseUrl,
    batchSize: defaultEmbeddingBatchSize(baseUrl),
    timeoutMs: 3000, // interactive path — fail fast to keyword fallback
  }
}

/** Project only the supervisor-selected personal embedding configuration.
 * An explicit session environment is exclusive: never fill gaps from the host. */
export function isPersonalMemoryRuntime(env: Readonly<NodeJS.ProcessEnv> = process.env): boolean {
  return env.OC_SELFHOST_ENGINE_LOCAL_TURNS === '1'
}

export function personalMemoryEmbeddingConfig(
  env: Readonly<NodeJS.ProcessEnv> = process.env,
): EmbeddingProviderConfig | null {
  if (!isPersonalMemoryRuntime(env) || env.EMBEDDING_PROVIDER !== 'gemini' ||
    env.OPENCLAUDE_CORE_MEMORY_LOCAL_SEMANTIC === '0') return null
  if (env.OC_MEMORY_GEMINI_POOL !== '1' && !env.EMBEDDING_API_KEY?.trim()) return null
  const cfg = configFromEnv(env)
  if (!cfg.memoryPool && !cfg.apiKey?.trim()) return null
  if (cfg.model !== GEMINI_EMBEDDING_2_MODEL || cfg.dimensions !== GEMINI_EMBEDDING_2_DIMENSIONS ||
    cfg.baseUrl !== GEMINI_EMBEDDING_BASE_URL) return null
  return { ...cfg, batchSize: Math.min(cfg.batchSize ?? GEMINI_EMBEDDING_BATCH_SIZE, GEMINI_EMBEDDING_BATCH_SIZE) }
}

export interface PersonalMemoryManagedGatewayConfig {
  readonly baseUrl: string
  readonly tokenFile?: string
  readonly fallbackToken?: string
  readonly model: string
  readonly dimensions: number
  readonly batchSize: number
  readonly timeoutMs: number
}

function parseLoopbackGatewayPort(raw: string | undefined): number | null {
  const trimmed = raw?.trim()
  if (!trimmed) return 18789
  const n = Number(trimmed)
  return Number.isInteger(n) && n > 0 && n <= 65535 ? n : null
}

/**
 * Managed loopback gateway bridge for personal memory CLI / MCP processes that
 * intentionally do not hold plaintext `EMBEDDING_API_KEY` (OCV5-1729).
 * Requires an explicit gateway token/file in the caller's environment and the
 * same personal Gemini 2 runtime settings; never falls back to process.env.
 */
export function personalMemoryManagedGatewayConfig(
  env: Readonly<NodeJS.ProcessEnv> = process.env,
): PersonalMemoryManagedGatewayConfig | null {
  if (
    !isPersonalMemoryRuntime(env) ||
    env.EMBEDDING_PROVIDER !== 'gemini' ||
    env.OPENCLAUDE_CORE_MEMORY_LOCAL_SEMANTIC === '0'
  ) {
    return null
  }
  const tokenFile = env.OPENCLAUDE_GATEWAY_TOKEN_FILE?.trim() || undefined
  const rawFallback = env.OPENCLAUDE_GATEWAY_TOKEN?.trim()
  const fallbackToken = rawFallback && !/[\r\n\0]/.test(rawFallback) ? rawFallback : undefined
  if (!tokenFile && !fallbackToken) return null
  const port = parseLoopbackGatewayPort(env.OPENCLAUDE_GATEWAY_PORT)
  if (!port) return null
  const cfg = configFromEnv(env)
  if (
    cfg.model !== GEMINI_EMBEDDING_2_MODEL ||
    cfg.dimensions !== GEMINI_EMBEDDING_2_DIMENSIONS ||
    cfg.baseUrl !== GEMINI_EMBEDDING_BASE_URL
  ) {
    return null
  }
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    ...(tokenFile ? { tokenFile } : {}),
    ...(fallbackToken ? { fallbackToken } : {}),
    model: GEMINI_EMBEDDING_2_MODEL,
    dimensions: GEMINI_EMBEDDING_2_DIMENSIONS,
    batchSize: Math.min(cfg.batchSize ?? GEMINI_EMBEDDING_BATCH_SIZE, GEMINI_EMBEDDING_BATCH_SIZE),
    timeoutMs: cfg.timeoutMs ?? 30_000,
  }
}
