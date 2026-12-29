/**
 * Container-local warm ONNX embedding endpoint (`POST /internal/v3/qmd-embed-local`).
 *
 * One-shot `oc-memory` CLI calls pay ~2.5s cold ONNX load time if each invocation
 * loads `multilingual-e5-small` (q8) in-process. Hosting a single lazily loaded,
 * idle-evicting pipeline inside the long-lived container gateway lets all CLI calls,
 * subagents, and MCP daemons share one warm ONNX session (1x RAM, ~150-350ms warm
 * search) while staying strictly offline (`allowRemoteModels = false`).
 *
 * Security posture matches `PROJECT_SEARCH_LOCAL_PATH`:
 *   - Loopback-only (`isLoopbackRemoteAddress`)
 *   - Raw gateway bearer token required (`authorized`)
 *   - Not under `/api/*` so neither browser proxy nor external callers can reach it
 *   - Requested `modelDir` is constrained to the known local read-only model dirs
 */
import { isEngineLocalTurnExempt, qmdPathSettings } from './gatewayRuntimeSettings.js'
import { createHash } from 'node:crypto'
import { existsSync, realpathSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createLimitRegistry } from '@openclaude/kernel'
import { QMD_EMBED_LOCAL_PATH } from '@openclaude/protocol'
import { paths } from '@openclaude/storage'

import { isLoopbackRemoteAddress } from './v3CodexRelay.js'

export { QMD_EMBED_LOCAL_PATH }
export const QMD_EMBED_LOCAL_DIMENSIONS = 384

const _qmdGatewayLim = createLimitRegistry()
_qmdGatewayLim.register({
  id: 'gateway.qmd_embed_local.max_body_bytes',
  domain: 'gateway.qmd_embed_local',
  tier: 'L2_budget',
  unit: 'bytes',
  rationale: 'Bound loopback JSON payload size for local qmd ONNX embedding requests',
  onHit: 'fail_loud',
  owner: 'gateway',
  value: 512 * 1024,
})
_qmdGatewayLim.register({
  id: 'gateway.qmd_embed_local.max_batch_size',
  domain: 'gateway.qmd_embed_local',
  tier: 'L2_budget',
  unit: 'chunks',
  rationale: 'Bound per-request text count for container cgroup memory predictability',
  onHit: 'fail_loud',
  owner: 'gateway',
  value: 64,
})
_qmdGatewayLim.register({
  id: 'gateway.qmd_embed_local.max_text_chars',
  domain: 'gateway.qmd_embed_local',
  tier: 'L2_budget',
  unit: 'chars',
  rationale: 'Bound individual text input length passed into multilingual-e5-small tokenizer',
  onHit: 'fail_loud',
  owner: 'gateway',
  value: 4_096,
})
_qmdGatewayLim.register({
  id: 'gateway.qmd_embed_local.onnx_batch_size',
  domain: 'gateway.qmd_embed_local',
  tier: 'L2_budget',
  unit: 'chunks',
  rationale: 'Keep per-forward-pass ONNX tensor memory bounded inside container cgroup',
  onHit: 'backpressure',
  owner: 'gateway',
  value: 24,
})
_qmdGatewayLim.register({
  id: 'gateway.qmd_embed_local.idle_dispose_ms',
  domain: 'gateway.qmd_embed_local',
  tier: 'L2_budget',
  unit: 'ms',
  rationale: 'Auto-dispose warm ONNX pipeline after 10 min idle so idle containers release RAM',
  onHit: 'backpressure',
  owner: 'gateway',
  value: 10 * 60 * 1000,
})

export const QMD_EMBED_LOCAL_MAX_BODY_BYTES = _qmdGatewayLim.resolve(
  'gateway.qmd_embed_local.max_body_bytes',
)
const QMD_EMBED_MAX_BATCH_SIZE = _qmdGatewayLim.resolve('gateway.qmd_embed_local.max_batch_size')
const QMD_EMBED_MAX_TEXT_CHARS = _qmdGatewayLim.resolve('gateway.qmd_embed_local.max_text_chars')
const QMD_EMBED_ONNX_BATCH_SIZE = _qmdGatewayLim.resolve('gateway.qmd_embed_local.onnx_batch_size')
const QMD_EMBED_IDLE_DISPOSE_MS = _qmdGatewayLim.resolve('gateway.qmd_embed_local.idle_dispose_ms')

const LOCAL_ONNX_CANDIDATE_FILES = [
  'onnx/model_quantized.onnx',
  'model_quantized.onnx',
  'onnx/model_int8.onnx',
  'onnx/model.onnx',
  'model.onnx',
] as const

const LOCAL_TOKENIZER_CANDIDATE_FILES = [
  'tokenizer.json',
  'tokenizer_config.json',
  'sentencepiece.bpe.model',
] as const

export interface WarmFeatureExtractionTensor {
  tolist(): number[][]
}

export type WarmFeatureExtractionPipeline = ((
  texts: string[],
  options: { pooling: 'mean'; normalize: true; truncation: true },
) => Promise<WarmFeatureExtractionTensor>) & {
  dispose?: () => Promise<void> | void
}

export interface WarmQmdPipelineEntry {
  pipePromise: Promise<WarmFeatureExtractionPipeline>
  queue: Promise<void>
  lastDocuments?: { digest: string; rows: Promise<number[][]> }
  inFlight: number
  idleTimer: ReturnType<typeof setTimeout> | null
  disposed: boolean
  recallWorker?: boolean
}

export interface QmdEmbedLocalRequest {
  method: string
  remoteAddress: string | null | undefined
  /** Gateway token check performed by pre-auth dispatcher. */
  authorized: boolean
  rawBody?: string
  readBody?: () => Promise<string>
}

export interface QmdEmbedLocalResult {
  status: number
  body: unknown
}

export interface QmdEmbedLocalDeps {
  env?: NodeJS.ProcessEnv
  allowedModelDirs?: readonly string[]
  pipelineFactory?: (modelDir: string) => Promise<WarmFeatureExtractionPipeline>
  cache?: Map<string, WarmQmdPipelineEntry>
  idleDisposeMs?: number
}

const defaultWarmCache = new Map<string, WarmQmdPipelineEntry>()

function err(status: number, code: string, message: string): QmdEmbedLocalResult {
  return { status, body: { error: { code, message } } }
}

function safeRealpath(dir: string): string {
  try {
    return realpathSync(dir)
  } catch {
    /* best-effort: directory may not exist yet or be unreadable */
    return resolve(dir)
  }
}

function hasLocalOnnxModelFiles(dir: string): boolean {
  if (!dir) return false
  try {
    if (!statSync(dir).isDirectory()) return false
  } catch {
    /* best-effort: stat fails when path is missing */
    return false
  }
  if (!existsSync(join(dir, 'config.json'))) return false
  if (!LOCAL_ONNX_CANDIDATE_FILES.some((rel) => existsSync(join(dir, rel)))) return false
  if (!LOCAL_TOKENIZER_CANDIDATE_FILES.some((rel) => existsSync(join(dir, rel)))) return false
  return true
}

function getAllowedModelDirs(
  env: NodeJS.ProcessEnv,
  override?: readonly string[],
): string[] {
  if (override) {
    return [...new Set(override.map((d) => resolve(d.trim())).filter(Boolean))]
  }
  const candidates: string[] = []
  const qmdOverride = env.OPENCLAUDE_QMD_MODEL_DIR?.trim()
  const coreOverride = env.OPENCLAUDE_CORE_MEMORY_MODEL_DIR?.trim()
  if (qmdOverride) candidates.push(qmdOverride)
  if (coreOverride) candidates.push(coreOverride)
  const envHome = env.OPENCLAUDE_HOME?.trim() || paths.home
  candidates.push(join(envHome, 'models', 'qmd-e5'))
  candidates.push('/run/oc/qmd-e5')
  candidates.push('/opt/openclaude/models/qmd-e5')
  candidates.push('/run/oc/platform/current/models/qmd-e5')
  candidates.push('/opt/openclaude/.models/core-memory/multilingual-e5-small')
  candidates.push(join(envHome, '.models', 'core-memory', 'multilingual-e5-small'))
  return [...new Set(candidates.map((d) => resolve(d)))]
}

function resolveValidatedModelDir(
  requestedModelDir: string | undefined,
  env: NodeJS.ProcessEnv,
  overrideAllowed?: readonly string[],
): { ok: true; modelDir: string } | { ok: false; result: QmdEmbedLocalResult } {
  const allowed = getAllowedModelDirs(env, overrideAllowed)
  if (requestedModelDir !== undefined) {
    const trimmed = requestedModelDir.trim()
    if (!trimmed) {
      return { ok: false, result: err(400, 'INVALID_MODEL_DIR', 'modelDir must be a non-empty string') }
    }
    const resolvedReq = resolve(trimmed)
    const realReq = safeRealpath(resolvedReq)
    const isAllowed = allowed.some((dir) => dir === resolvedReq || safeRealpath(dir) === realReq)
    if (!isAllowed) {
      return {
        ok: false,
        result: err(400, 'INVALID_MODEL_DIR', 'modelDir is not an allowed local qmd model directory'),
      }
    }
    if (!hasLocalOnnxModelFiles(resolvedReq)) {
      return {
        ok: false,
        result: err(503, 'MODEL_UNAVAILABLE', 'local qmd ONNX model files not found'),
      }
    }
    return { ok: true, modelDir: resolvedReq }
  }

  for (const dir of allowed) {
    if (hasLocalOnnxModelFiles(dir)) return { ok: true, modelDir: dir }
  }
  return {
    ok: false,
    result: err(503, 'MODEL_UNAVAILABLE', 'no local qmd ONNX model directory available'),
  }
}

function normalizeUnitVector(raw: ArrayLike<number>): number[] | null {
  if (raw.length !== QMD_EMBED_LOCAL_DIMENSIONS) return null
  const out = new Array<number>(QMD_EMBED_LOCAL_DIMENSIONS)
  let sumSq = 0
  for (let i = 0; i < QMD_EMBED_LOCAL_DIMENSIONS; i++) {
    const v = raw[i]
    if (!Number.isFinite(v)) return null
    out[i] = v
    sumSq += v * v
  }
  if (!(sumSq > 0)) return null
  const inv = 1 / Math.sqrt(sumSq)
  for (let i = 0; i < QMD_EMBED_LOCAL_DIMENSIONS; i++) {
    out[i] = Math.fround(out[i]! * inv)
  }
  return out
}

async function createTransformersPipeline(modelDir: string): Promise<WarmFeatureExtractionPipeline> {
  const transformers = await import('@huggingface/transformers')
  // Hard offline guard: NEVER allow runtime model downloads from HuggingFace Hub.
  transformers.env.allowLocalModels = true
  transformers.env.allowRemoteModels = false
  transformers.env.useBrowserCache = false

  return (await transformers.pipeline('feature-extraction', modelDir, {
    dtype: 'q8',
    local_files_only: true,
    // Match the CLI fallback; leave CPU for concurrent turns and loopback I/O.
    session_options: { intraOpNumThreads: 4, interOpNumThreads: 1 },
  })) as unknown as WarmFeatureExtractionPipeline
}

function disposeEntry(
  cache: Map<string, WarmQmdPipelineEntry>,
  cacheKey: string,
  entry: WarmQmdPipelineEntry,
): void {
  if (entry.idleTimer) {
    clearTimeout(entry.idleTimer)
    entry.idleTimer = null
  }
  entry.disposed = true
  if (cache.get(cacheKey) === entry) {
    cache.delete(cacheKey)
  }
  void entry.pipePromise
    .then((pipe) => pipe.dispose?.())
    .catch(() => {
      /* best-effort: dispose idle ONNX pipeline session */
    })
}

function scheduleIdleDispose(
  cache: Map<string, WarmQmdPipelineEntry>,
  cacheKey: string,
  entry: WarmQmdPipelineEntry,
  idleDisposeMs: number,
): void {
  if (entry.disposed || entry.inFlight > 0) return
  if (entry.idleTimer) clearTimeout(entry.idleTimer)
  entry.idleTimer = setTimeout(() => {
    entry.idleTimer = null
    if (entry.inFlight === 0) {
      disposeEntry(cache, cacheKey, entry)
    }
  }, idleDisposeMs)
  entry.idleTimer.unref()
}

function runSerialized<T>(entry: WarmQmdPipelineEntry, task: () => Promise<T>): Promise<T> {
  const next = entry.queue.then(task, task)
  entry.queue = next.then(
    () => undefined,
    () => undefined,
  )
  return next
}

/** A foreground deadline closes the client, not the native ONNX operation.
 * Join its work on an authorized retry instead of queueing it all over again.
 * Keep at most the latest document batch per loaded model, never query text,
 * rankings, source paths or SQLite handles. Admission and source checks still
 * run for each caller. The exact batch (including order) affects q8 output. */
async function embedBatch(
  entry: WarmQmdPipelineEntry,
  kind: 'document' | 'query',
  texts: string[],
  infer: () => Promise<number[][]>,
): Promise<number[][]> {
  if (kind === 'query') return runSerialized(entry, infer)
  const digest = createHash('sha256').update(JSON.stringify(texts)).digest('hex')
  let batch = entry.lastDocuments
  if (batch?.digest !== digest) {
    batch = { digest, rows: runSerialized(entry, infer) }
    entry.lastDocuments = batch
  }
  try {
    return (await batch.rows).map(row => row.slice())
  } catch (error) {
    if (entry.lastDocuments === batch) entry.lastDocuments = undefined
    throw error
  }
}

export async function disposeWarmQmdEmbedders(
  cache: Map<string, WarmQmdPipelineEntry> = defaultWarmCache,
): Promise<void> {
  const entries = [...cache.entries()]
  cache.clear()
  await Promise.all(
    entries.map(async ([, entry]) => {
      if (entry.idleTimer) {
        clearTimeout(entry.idleTimer)
        entry.idleTimer = null
      }
      entry.disposed = true
      try {
        const pipe = await entry.pipePromise
        await pipe.dispose?.()
      } catch {
        /* best-effort: pipeline may have failed to initialize or already disposed */
      }
    }),
  )
}

export async function handleQmdEmbedLocal(
  req: QmdEmbedLocalRequest,
  deps: QmdEmbedLocalDeps = {},
): Promise<QmdEmbedLocalResult> {
  if (!isLoopbackRemoteAddress(req.remoteAddress)) {
    return err(403, 'FORBIDDEN', 'qmd embed is loopback-only')
  }
  if (!req.authorized) {
    return err(401, 'UNAUTHORIZED', 'gateway token required')
  }
  if (req.method !== 'POST') {
    return err(405, 'METHOD_NOT_ALLOWED', 'POST required')
  }

  let rawBody = req.rawBody
  if (rawBody === undefined) {
    if (!req.readBody) {
      return err(400, 'INVALID_JSON', 'request body required')
    }
    try {
      rawBody = await req.readBody()
    } catch (readErr: unknown) {
      if (
        readErr &&
        typeof readErr === 'object' &&
        (readErr as { status?: number }).status === 413
      ) {
        return err(413, 'BODY_TOO_LARGE', 'request body too large')
      }
      throw readErr
    }
  }
  if (Buffer.byteLength(rawBody, 'utf8') > QMD_EMBED_LOCAL_MAX_BODY_BYTES) {
    return err(413, 'BODY_TOO_LARGE', 'request body too large')
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(rawBody)
  } catch {
    /* best-effort: invalid JSON from local caller returns 400 */
    return err(400, 'INVALID_JSON', 'body must be valid JSON')
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return err(400, 'INVALID_BODY', 'body must be a JSON object')
  }

  const body = parsed as Record<string, unknown>
  const kind = body.kind
  if (kind !== 'query' && kind !== 'document') {
    return err(400, 'INVALID_KIND', 'kind must be "query" or "document"')
  }
  if (body.modelDir !== undefined && typeof body.modelDir !== 'string') {
    return err(400, 'INVALID_MODEL_DIR', 'modelDir must be a string when provided')
  }
  const rawTexts = body.texts
  if (!Array.isArray(rawTexts) || rawTexts.length === 0) {
    return err(400, 'INVALID_TEXTS', 'texts must be a non-empty string array')
  }
  if (rawTexts.length > QMD_EMBED_MAX_BATCH_SIZE) {
    return err(400, 'BATCH_TOO_LARGE', `texts cannot exceed ${QMD_EMBED_MAX_BATCH_SIZE} items`)
  }
  const texts: string[] = []
  for (const item of rawTexts) {
    if (typeof item !== 'string') {
      return err(400, 'INVALID_TEXTS', 'every entry in texts must be a string')
    }
    if (item.length > QMD_EMBED_MAX_TEXT_CHARS) {
      return err(
        400,
        'TEXT_TOO_LONG',
        `individual text cannot exceed ${QMD_EMBED_MAX_TEXT_CHARS} chars`,
      )
    }
    texts.push(item)
  }

  return embedLocal(kind, texts, body.modelDir as string | undefined, deps)
}

/** Internal-only hot path: same validated local model and warm cache. It
 * cannot select a remote provider or accept an untrusted model location. */
const QMD_RECALL_FAILURE_COOLDOWN_MS = 60_000
const QMD_RECALL_CONCURRENCY_LIMIT = 2 // limit-registered: gateway.qmd_recall.concurrency_limit
const QMD_RECALL_WAIT_TIMEOUT_MS = 1_500 // limit-registered: gateway.qmd_recall.wait_timeout_ms

export interface EmbedLocalForRecallDeps {
  env?: NodeJS.ProcessEnv
  cache?: Map<string, WarmQmdPipelineEntry>
  allowedModelDirs?: readonly string[]
  pipelineFactory?: (modelDir: string) => Promise<WarmFeatureExtractionPipeline>
  waitTimeoutMs?: number
  cooldownMs?: number
  now?: () => number
  exempt?: boolean
}

let nextRecallStart = 0
export function resetRecallCooldownForTest() {
  nextRecallStart = 0
}

async function waitWithTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<undefined>(resolve => {
        timer = setTimeout(() => resolve(undefined), timeoutMs)
        timer.unref?.()
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

export async function embedLocalForRecall(
  kind: 'query' | 'document',
  texts: string[],
  deps?: EmbedLocalForRecallDeps,
) {
  if (!texts.length || texts.length > QMD_EMBED_MAX_BATCH_SIZE) return
  // Truncate oversized single entries instead of discarding the entire batch.
  const boundedTexts = texts.map(t => (t.length > QMD_EMBED_MAX_TEXT_CHARS ? t.slice(0, QMD_EMBED_MAX_TEXT_CHARS) : t))
  const env = deps?.env ?? qmdPathSettings()
  if (env.OPENCLAUDE_QMD_WARM_EMBED === '0') return
  const check = resolveValidatedModelDir(undefined, env, deps?.allowedModelDirs)
  if (!check.ok) return
  const key = safeRealpath(check.modelDir)
  const cache = deps?.cache ?? defaultWarmCache
  const now = deps?.now ?? Date.now
  const cooldownMs = deps?.cooldownMs ?? QMD_RECALL_FAILURE_COOLDOWN_MS
  const waitTimeoutMs = deps?.waitTimeoutMs ?? QMD_RECALL_WAIT_TIMEOUT_MS
  let entry = cache.get(key)
  if (entry && !entry.disposed && (entry.inFlight > 0 || !entry.idleTimer)) {
    if (entry.inFlight > QMD_RECALL_CONCURRENCY_LIMIT) return
    const settled = await waitWithTimeout(
      Promise.all([entry.pipePromise.catch(() => {}), entry.queue.catch(() => {})]).then(() => true),
      waitTimeoutMs,
    )
    if (!settled) return
    entry = cache.get(key)
  }
  if (entry?.disposed) return
  const exempt = deps?.exempt ?? isEngineLocalTurnExempt()
  if (!entry && (!exempt || now() < nextRecallStart || cache.size)) return
  const result = await embedLocal(kind, boundedTexts, check.modelDir, {
    env,
    cache,
    allowedModelDirs: deps?.allowedModelDirs,
    pipelineFactory: deps?.pipelineFactory ?? (async dir => {
      const { openRecallProcess } = await import('./qmdRecallProcess.js')
      return openRecallProcess(dir)
    }),
  })
  if (!entry && result.status !== 200) nextRecallStart = now() + cooldownMs
  if (result.status === 200) return result.body as { modelId: string; vectors: number[][] }
}

async function embedLocal(
  kind: 'query' | 'document', texts: string[], requestedModel: string | undefined, deps: QmdEmbedLocalDeps,
): Promise<QmdEmbedLocalResult> {
  const env = deps.env ?? qmdPathSettings()
  const modelCheck = resolveValidatedModelDir(
    requestedModel,
    env,
    deps.allowedModelDirs,
  )
  if (!modelCheck.ok) return modelCheck.result

  const modelDir = modelCheck.modelDir
  const cacheKey = safeRealpath(modelDir)
  const cache = deps.cache ?? defaultWarmCache
  const factory = deps.pipelineFactory ?? createTransformersPipeline
  const idleDisposeMs = deps.idleDisposeMs ?? QMD_EMBED_IDLE_DISPOSE_MS

  let entry = cache.get(cacheKey)
  if (!entry || entry.disposed) {
    const created: WarmQmdPipelineEntry = {
      pipePromise: factory(modelDir),
      recallWorker: !!deps.pipelineFactory && cache === defaultWarmCache,
      queue: Promise.resolve(),
      inFlight: 0,
      idleTimer: null,
      disposed: false,
    }
    cache.set(cacheKey, created)
    created.pipePromise.catch(() => {
      if (cache.get(cacheKey) === created) {
        cache.delete(cacheKey)
      }
      created.disposed = true
    })
    entry = created
  }

  if (entry.idleTimer) {
    clearTimeout(entry.idleTimer)
    entry.idleTimer = null
  }
  entry.inFlight++

  try {
    const pipe = await entry.pipePromise
    const prefix = kind === 'query' ? 'query: ' : 'passage: '
    const vectors = await embedBatch(entry, kind, texts, async () => {
      const out: number[][] = []
      for (let at = 0; at < texts.length; at += QMD_EMBED_ONNX_BATCH_SIZE) {
        const batch = texts.slice(at, at + QMD_EMBED_ONNX_BATCH_SIZE).map((t) => `${prefix}${t}`)
        const tensor = await pipe(batch, {
          pooling: 'mean',
          normalize: true,
          truncation: true,
        })
        const rows = tensor.tolist()
        if (rows.length !== batch.length) {
          throw new Error(`local ONNX embed count mismatch: expected ${batch.length}, got ${rows.length}`)
        }
        for (const row of rows) {
          const norm = normalizeUnitVector(row)
          if (!norm) {
            throw new Error('local ONNX embed produced invalid or mismatched vector')
          }
          out.push(norm)
        }
      }
      return out
    })

    return {
      status: 200,
      body: {
        modelId: `local-onnx:multilingual-e5-small-q8:${modelDir}`,
        dimensions: QMD_EMBED_LOCAL_DIMENSIONS,
        vectors,
      },
    }
  } catch (embedErr: unknown) {
    if (entry.recallWorker) {
      disposeEntry(cache, cacheKey, entry)
      nextRecallStart = Date.now() + QMD_RECALL_FAILURE_COOLDOWN_MS
    }
    const message = embedErr instanceof Error ? embedErr.message : String(embedErr)
    return err(503, 'EMBEDDER_UNAVAILABLE', `local qmd embedder failed: ${message}`)
  } finally {
    entry.inFlight = Math.max(0, entry.inFlight - 1)
    scheduleIdleDispose(cache, cacheKey, entry, idleDisposeMs)
  }
}
