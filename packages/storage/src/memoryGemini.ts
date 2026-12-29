import { readFile } from 'node:fs/promises'
import { createLimitRegistry, redactText } from '@openclaude/kernel'
import { MEMORY_EMBED_LOCAL_PATH } from '@openclaude/protocol'
import {
  type EmbeddingKind,
  type MultimodalEmbeddingInput,
  type MultimodalEmbeddingProvider,
  GeminiEmbeddingProvider,
  embeddingBackendId,
} from './embedding.js'
import { embeddingRateLimited } from './embeddingHttp.js'
import { scanMemoryContent } from './memoryShared.js'
import {
  GEMINI_EMBEDDING_BASE_URL,
  personalMemoryEmbeddingConfig,
  personalMemoryManagedGatewayConfig,
  type PersonalMemoryManagedGatewayConfig,
} from './embeddingSettings.js'

export { isPersonalMemoryRuntime } from './embeddingSettings.js'

export type MemoryGeminiProvider = MultimodalEmbeddingProvider & {
  readonly maxBatchSize: number
}

async function resolveManagedGatewayToken(cfg: PersonalMemoryManagedGatewayConfig): Promise<string> {
  if (cfg.tokenFile) {
    try {
      const fromFile = (await readFile(cfg.tokenFile, 'utf8')).trim()
      if (fromFile && !/[\r\n\0]/.test(fromFile)) return fromFile
    } catch {
      // Unreadable token file falls back to direct token when configured.
    }
  }
  return cfg.fallbackToken ?? ''
}

const _managedEmbedLim = createLimitRegistry()
_managedEmbedLim.register({
  id: 'storage.memory_gemini.managed_embed_batch_max_bytes',
  domain: 'storage.memory_gemini',
  tier: 'L2_budget',
  unit: 'bytes',
  rationale: 'Split loopback managed embed batches by serialized UTF-8 size below gateway 32 MiB body cap',
  onHit: 'backpressure',
  owner: 'storage',
  value: 28 * 1024 * 1024,
})
const MANAGED_EMBED_BATCH_MAX_BYTES = _managedEmbedLim.resolve(
  'storage.memory_gemini.managed_embed_batch_max_bytes',
)

function partitionByBatchBudget<T>(items: readonly T[], maxCount: number, maxBytes: number): T[][] {
  const batches: T[][] = []
  let current: T[] = []
  let currentBytes = 64
  for (const item of items) {
    const itemBytes = Buffer.byteLength(JSON.stringify(item), 'utf8') + 2
    if (current.length > 0 && (current.length >= maxCount || currentBytes + itemBytes > maxBytes)) {
      batches.push(current)
      current = []
      currentBytes = 64
    }
    current.push(item)
    currentBytes += itemBytes
  }
  if (current.length > 0) batches.push(current)
  return batches
}

class GatewayManagedGeminiEmbeddingProvider implements MemoryGeminiProvider {
  readonly providerId = 'gemini'
  readonly modelId: string
  readonly dimensions: number
  readonly backendId: string
  readonly maxBatchSize: number

  constructor(private readonly cfg: PersonalMemoryManagedGatewayConfig) {
    this.modelId = cfg.model
    this.dimensions = cfg.dimensions
    this.backendId = embeddingBackendId(GEMINI_EMBEDDING_BASE_URL)
    this.maxBatchSize = cfg.batchSize
  }

  async embed(texts: string[], kind?: EmbeddingKind, signal?: AbortSignal): Promise<Float32Array[]> {
    if (texts.length === 0) return []
    const results: Float32Array[] = []
    for (const batch of partitionByBatchBudget(texts, this.maxBatchSize, MANAGED_EMBED_BATCH_MAX_BYTES)) {
      signal?.throwIfAborted()
      const vectors = await this.postManaged({ kind: kind ?? 'document', texts: batch }, batch.length, signal)
      results.push(...vectors)
    }
    return results
  }

  async embedMultimodal(
    inputs: MultimodalEmbeddingInput[],
    kind?: EmbeddingKind,
    signal?: AbortSignal,
  ): Promise<Float32Array[]> {
    if (inputs.length === 0) return []
    const results: Float32Array[] = []
    for (const batch of partitionByBatchBudget(inputs, this.maxBatchSize, MANAGED_EMBED_BATCH_MAX_BYTES)) {
      signal?.throwIfAborted()
      const vectors = await this.postManaged({ kind: kind ?? 'document', inputs: batch }, batch.length, signal)
      results.push(...vectors)
    }
    return results
  }

  private async postManaged(
    payload: Record<string, unknown>,
    expectedCount: number,
    signal?: AbortSignal,
  ): Promise<Float32Array[]> {
    const token = await resolveManagedGatewayToken(this.cfg)
    if (!token) throw new Error('managed memory gateway token unavailable')
    const timeout = AbortSignal.timeout(this.cfg.timeoutMs)
    const active = signal ? AbortSignal.any([signal, timeout]) : timeout
    const response = await fetch(`${this.cfg.baseUrl}${MEMORY_EMBED_LOCAL_PATH}`, {
      method: 'POST',
      redirect: 'error',
      signal: active,
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(payload),
    })
    if (response.status === 429) {
      const info = await response.json().catch(() => null) as { retryAfterMs?: unknown } | null
      throw embeddingRateLimited(info?.retryAfterMs)
    }
    if (!response.ok) {
      void response.body?.cancel().catch(() => undefined)
      throw new Error(`managed memory embed failed with HTTP ${response.status}`)
    }
    const json = (await response.json()) as { vectors?: unknown }
    if (!Array.isArray(json?.vectors) || json.vectors.length !== expectedCount) {
      throw new Error('managed memory embed returned invalid vector count')
    }
    const out = new Array<Float32Array>(expectedCount)
    for (let i = 0; i < expectedCount; i++) {
      const row = json.vectors[i]
      if (
        !Array.isArray(row) ||
        row.length !== this.dimensions ||
        !row.every((v) => typeof v === 'number' && Number.isFinite(v))
      ) {
        throw new Error(`managed memory embed returned invalid vector at index ${i}`)
      }
      out[i] = new Float32Array(row)
    }
    return out
  }
}

/** Direct supervisor-assigned Gemini provider only (requires EMBEDDING_API_KEY; never loops back). */
export function directMemoryGeminiProvider(env?: Readonly<NodeJS.ProcessEnv>): GeminiEmbeddingProvider | null {
  try {
    const cfg = personalMemoryEmbeddingConfig(env)
    return cfg ? new GeminiEmbeddingProvider(cfg) : null
  } catch {
    return null
  }
}

/** Only the provider assigned by the sandbox supervisor, or the container
 * gateway's loopback managed proxy when plaintext API keys are stripped from
 * tool/MCP subprocesses. Never borrow a developer key or process singleton. */
export function memoryGeminiProvider(env?: Readonly<NodeJS.ProcessEnv>): MemoryGeminiProvider | null {
  try {
    const direct = directMemoryGeminiProvider(env)
    if (direct) return direct
    const managed = personalMemoryManagedGatewayConfig(env)
    return managed ? new GatewayManagedGeminiEmbeddingProvider(managed) : null
  } catch {
    return null
  }
}

// Drop the entire unit rather than changing the meaning of a sensitive note.
// Authority, pause, expiry and source checks belong to the retrieval boundary.
export function canEmbedMemoryText(text: string) {
  return !!text.trim() && scanMemoryContent(text).ok && redactText(text, text.length) === text &&
    !/(?:密码|口令|验证码|密钥|私钥|令牌|(?:access|refresh)[_-]?token|password|api[_ -]?key)\s*[:：=是]\s*\S/iu.test(text)
}
