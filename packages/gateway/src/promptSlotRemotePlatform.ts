import { randomUUID } from 'node:crypto'
import { PLATFORM_PROMPT_SLOTS_PATH, parsePromptPrivacyPolicy } from '@openclaude/protocol'
import { request as undiciRequest } from 'undici'
import { createLogger } from './logger.js'
import {
  type FetchPlatformSlotsDeps,
  INTELLIGENT_UI_SLOT,
  type PlatformSlotsDetailedResult,
  type PromptSlotContext,
  type RemotePlatformSlot,
  isWebRenderedIuiSessionKey,
  isWebchatSessionKey,
} from './promptSlotTypesAndBudget.js'

const slotsLog = createLogger({ module: 'promptSlots' })

/** v3 supervisor 注入的两个 env。命名故意与 v3MasterSink 一致 —— 是同一条出站通道。 */
const ENV_MASTER_URL = 'OPENCLAUDE_V3_MASTER_BASE_URL'
const ENV_CONTAINER_TOKEN = 'OPENCLAUDE_V3_CONTAINER_TOKEN'

/** 允许容器接受的 slot name 白名单。master 加新 slot 时,旧容器看到不识别的 name
 *  应静默忽略而不是错误地落到 SOUL/USER 之间。 */
const PLATFORM_SLOT_WHITELIST = new Set(['SKILLS_LITERATURE', 'MODEL_HINT', INTELLIGENT_UI_SLOT])

/**
 * In-flight request coalescing for identical `(url, bearer)` fetches.
 * Never caches after settlement — preserves fresh privacy consent on every sequential turn.
 */
const inFlightPlatformSlotFetches = new Map<string, Promise<PlatformSlotsDetailedResult>>()

async function readBoundedText(
  body: { [Symbol.asyncIterator](): AsyncIterableIterator<Buffer | Uint8Array | string> },
  maxBytes: number,
): Promise<string> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of body) {
    const buf =
      typeof chunk === 'string'
        ? Buffer.from(chunk, 'utf-8')
        : Buffer.isBuffer(chunk)
          ? chunk
          : Buffer.from(chunk)
    total += buf.byteLength
    if (total > maxBytes) {
      // 超过 cap 直接丢全部 —— master 不会发这么大,继续读没意义
      return ''
    }
    chunks.push(buf)
  }
  return Buffer.concat(chunks).toString('utf-8')
}

/**
 * 从 master 拉取平台级 prompt slot,区分「master 正常返回(可能为空)」与「拉取失败」:
 * Intelligent UI 开关比对(intelligentUiDesired.ts)要知道失败,失败时不能当成「已关闭」。
 */
export async function fetchPlatformSlotsFromMasterDetailedWithTimeout(
  ctx: PromptSlotContext,
  deps: FetchPlatformSlotsDeps,
  defaultTimeoutMs: number,
): Promise<PlatformSlotsDetailedResult | null> {
  const env = deps.env ?? process.env
  const baseUrl = env[ENV_MASTER_URL]
  const bearer = env[ENV_CONTAINER_TOKEN]
  if (!baseUrl || !bearer) return null
  const normalized = baseUrl.replace(/\/+$/, '')

  const fetcher = deps.fetcher ?? undiciRequest
  const timeoutMs = deps.timeoutMs ?? defaultTimeoutMs

  let url = `${normalized}${PLATFORM_PROMPT_SLOTS_PATH}`
  const query = new URLSearchParams()
  if (deps.privacyOnly) query.set('privacyOnly', '1')
  if (ctx.model) query.set('model', ctx.model)
  if (ctx.sessionId) query.set('sessionId', ctx.sessionId)
  if (isWebRenderedIuiSessionKey(ctx.sessionKey) && !isWebchatSessionKey(ctx.sessionKey)) {
    query.set('surface', 'taskboard')
  }
  if (query.size) url += `?${query}`

  const coalesceKey = deps.fetcher === undefined ? `${url}\0${bearer}` : undefined
  if (coalesceKey !== undefined) {
    const existing = inFlightPlatformSlotFetches.get(coalesceKey)
    if (existing) {
      return structuredClone(await existing)
    }
  }

  const attempt = async (
    budgetMs: number,
  ): Promise<PlatformSlotsDetailedResult & { transient?: true }> => {
    const started = performance.now()
    const controller = new AbortController()
    const requestId = deps.privacyOnly ? randomUUID() : undefined
    const timer = setTimeout(() => controller.abort(), budgetMs)
    let status: number
    let bodyText: string
    try {
      const res = await fetcher(url, {
        method: 'GET',
        headers: {
          authorization: `Bearer ${bearer}`,
          ...(requestId ? { 'x-request-id': requestId } : {}),
        },
        signal: controller.signal,
      })
      status = res.statusCode
      bodyText = await readBoundedText(res.body, 256 * 1024)
    } catch (err) {
      const code = (err as { code?: unknown } | null)?.code
      const transient =
        controller.signal.aborted ||
        (typeof code === 'string' &&
          [
            'ECONNRESET',
            'ECONNREFUSED',
            'ETIMEDOUT',
            'EAI_AGAIN',
            'UND_ERR_SOCKET',
            'UND_ERR_CONNECT_TIMEOUT',
            'UND_ERR_HEADERS_TIMEOUT',
            'UND_ERR_BODY_TIMEOUT',
          ].includes(code))
      slotsLog.warn('platform slot fetch failed', {
        requestId,
        privacyOnly: !!deps.privacyOnly,
        timeout: controller.signal.aborted,
        budgetMs,
        elapsedMs: Math.round(performance.now() - started),
      })
      return {
        ok: false,
        slots: [],
        ...(deps.privacyOnly && transient ? { transient: true as const } : {}),
      }
    } finally {
      clearTimeout(timer)
    }

    if (status !== 200) {
      // 401/403 = 容器 token 不对或 bound_ip 不匹配(env 注错 / 容器迁移),
      // 5xx = master 本身出问题。两种都不在 spawn 路径上做花式重试。
      slotsLog.warn('platform slot fetch non-200', {
        requestId,
        status,
        privacyOnly: !!deps.privacyOnly,
      })
      if (deps.privacyOnly && [502, 503, 504].includes(status)) {
        return { ok: false, slots: [], transient: true }
      }
      return { ok: false, slots: [] }
    }

    let parsed: unknown
    try {
      parsed = JSON.parse(bodyText)
    } catch {
      slotsLog.warn('platform slot response JSON parse failed')
      return { ok: false, slots: [] }
    }

    // 防御性 shape 校验:必须是 `{ slots: [...] }`。
    if (
      parsed === null ||
      typeof parsed !== 'object' ||
      !Array.isArray((parsed as { slots: unknown }).slots)
    ) {
      return { ok: false, slots: [] }
    }

    const out: RemotePlatformSlot[] = []
    for (const raw of (parsed as { slots: unknown[] }).slots) {
      if (raw === null || typeof raw !== 'object') continue
      const r = raw as Record<string, unknown>
      const name = typeof r.name === 'string' ? r.name : null
      const content = typeof r.content === 'string' ? r.content : null
      if (!name || !PLATFORM_SLOT_WHITELIST.has(name)) continue
      if (content === null) continue
      const trimmed = content.trim()
      if (!trimmed) continue
      // MODEL_HINT 必须带 canonicalModelId(provider 已 canonicalize 的 model id),
      // 否则容器侧 metric label 防线会失效 —— 直接丢弃这条 slot 比注入但缺 meta 安全。
      if (name === 'MODEL_HINT') {
        const cid = typeof r.canonicalModelId === 'string' ? r.canonicalModelId : null
        if (!cid || cid.length === 0) continue
        out.push({ name, content: trimmed, canonicalModelId: cid })
      } else {
        out.push({ name, content: trimmed })
      }
    }
    const promptPolicy = parsePromptPrivacyPolicy((parsed as Record<string, unknown>).promptPolicy)
    return { ok: true, slots: out, ...(promptPolicy ? { promptPolicy } : {}) }
  }

  // One fresh GET after a transient failure only. No retry of authorization,
  // malformed policy or the actual user turn. Coalesced readers share both attempts.
  const runFetch = async (): Promise<PlatformSlotsDetailedResult> => {
    const first = await attempt(timeoutMs)
    if (!first.transient) return first
    const retry = await attempt(Math.min(timeoutMs, 2_000))
    slotsLog.info('prompt privacy verification retry', { verified: !!retry.promptPolicy })
    return retry
  }

  if (coalesceKey === undefined) {
    return runFetch()
  }
  const promise = runFetch()
  inFlightPlatformSlotFetches.set(coalesceKey, promise)
  try {
    return structuredClone(await promise)
  } finally {
    if (inFlightPlatformSlotFetches.get(coalesceKey) === promise) {
      inFlightPlatformSlotFetches.delete(coalesceKey)
    }
  }
}
