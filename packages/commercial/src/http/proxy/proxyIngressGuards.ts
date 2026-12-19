/** Ingress proxy guards: limiters setup, count_tokens, rate limits, body parsing, cursorExternal routing, and model authority gate. */
import type { IncomingMessage, ServerResponse } from 'node:http'
import {
  findRouteProviderForModel,
  isClassifierSideQuery,
  resolveCursorPublicModel,
  usesM4StreamRecovery,
} from '@openclaude/protocol'
import { type ProxyRejectReason, incrAnthropicProxyReject } from '../../admin/metrics.js'
import type { ProxyIdentity } from '../../auth/proxyIdentity.js'
import type { rootLogger } from '../../logging/logger.js'
import { type RateLimitConfig, checkRateLimit } from '../../middleware/rateLimit.js'
import {
  type GateRejectKind,
  type ModelAuthorityDecision,
  ModelGateReject,
  enforceModelAuthority,
} from './modelAuthorityGate.js'
import type { AnthropicProxyDeps } from './proxyDepsTypes.js'
import {
  ConcurrencyLimiter,
  DEFAULT_MAX_CONCURRENT_PER_UID,
  DEFAULT_PROXY_RATE_LIMIT,
  FallbackRateLimiter,
  HttpError,
  MAX_BODY_BYTES_DEFAULT,
  MAX_BODY_BYTES_HARD_CEILING,
  PROXY_BYTE_BUDGET_LEGACY,
  type ProxyBody,
  enforcePreAuthByteCeiling,
  enforceVerifiedProxyBudget,
  errSummary,
  proxyBodySchema,
  readBoundedJsonMeasured,
  sendJsonError,
} from './shared.js'
import { isBoxRouteModelName } from './upstream.js'

type ProxyLog = ReturnType<typeof rootLogger.child>
export type ProxyByteBudget = typeof PROXY_BYTE_BUDGET_LEGACY

/** 模型权威 gate 的拒绝类型 → reject metric 标签(运维仪表盘按这个分流告警)。 */
export const GATE_REJECT_METRIC: Record<GateRejectKind, ProxyRejectReason> = {
  not_available: 'model_not_available',
  authority_invalid: 'model_authority_invalid',
  config_changed: 'model_config_changed',
  catalog_unavailable: 'model_catalog_unavailable',
}

export function createProxyIngressConfig(deps: AnthropicProxyDeps) {
  const rateLimitCfg = deps.rateLimit ?? DEFAULT_PROXY_RATE_LIMIT
  const concurrency =
    deps.concurrencyLimiter ??
    new ConcurrencyLimiter(deps.maxConcurrentPerUid ?? DEFAULT_MAX_CONCURRENT_PER_UID)
  const boxRateCfg = deps.boxRateLimit
  const preReadRateCfg: RateLimitConfig = boxRateCfg
    ? { ...rateLimitCfg, max: rateLimitCfg.max + boxRateCfg.max }
    : rateLimitCfg
  const generalRateCfg: RateLimitConfig = {
    ...rateLimitCfg,
    scope: `${rateLimitCfg.scope}_general`,
  }
  const fallbackCap = Math.max(1, Math.floor(preReadRateCfg.max / 3))
  const fallbackLimiter =
    deps.fallbackLimiter ?? new FallbackRateLimiter(preReadRateCfg.windowSeconds, fallbackCap)
  const boxFallbackLimiter = boxRateCfg
    ? new FallbackRateLimiter(boxRateCfg.windowSeconds, Math.max(1, Math.floor(boxRateCfg.max / 3)))
    : null
  const generalFallbackLimiter = boxRateCfg
    ? new FallbackRateLimiter(
        rateLimitCfg.windowSeconds,
        Math.max(1, Math.floor(rateLimitCfg.max / 3)),
      )
    : null
  const maxBodyBytes = deps.maxBodyBytes ?? MAX_BODY_BYTES_DEFAULT
  const messageReadCeiling = Math.min(
    deps.maxBodyBytes ?? MAX_BODY_BYTES_HARD_CEILING,
    MAX_BODY_BYTES_HARD_CEILING,
  )
  return {
    concurrency,
    boxConcurrency: deps.boxConcurrencyLimiter,
    boxRateCfg,
    preReadRateCfg,
    generalRateCfg,
    fallbackCap,
    fallbackLimiter,
    boxFallbackLimiter,
    generalFallbackLimiter,
    maxBodyBytes,
    messageReadCeiling,
  }
}

export function bodyRejectionSize(err: HttpError, bodyBytes: number): Record<string, unknown> {
  const match = /^field '(messages|system|tools)' size ([0-9]+) exceeds ([0-9]+) bytes$/.exec(
    err.message,
  )
  return {
    ...(bodyBytes > 0 ? { bodyBytes } : {}),
    ...(match
      ? {
          field: match[1],
          fieldBytes: Number(match[2]),
          limitBytes: Number(match[3]),
        }
      : {}),
  }
}

export function httpErrToReject(err: HttpError): ProxyRejectReason {
  if (err.status === 413) return 'too_large'
  return 'bad_body'
}

/** 影子双读(方案 §7 步 2 的"零漂移锚"):catalog 判定 vs legacy 判定,只对比、只打日志。 */
export function observeCatalogShadow(
  catalog: NonNullable<AnthropicProxyDeps['modelCatalog']>,
  model: string,
  pricing: AnthropicProxyDeps['pricing'],
  log: ProxyLog,
): void {
  try {
    const snapshot = catalog.peek()
    if (!snapshot) return
    const canonical = snapshot.aliasToCanonical(model)
    const catalogRoutable = snapshot.isRoutable(canonical)
    const legacyRow = pricing.get(model)
    const legacyRoutable = Boolean(legacyRow?.enabled)
    const catalogProvider = catalogRoutable
      ? (snapshot.resolve(canonical)?.providerId ?? null)
      : null
    const legacyProvider = catalogRoutable
      ? (findRouteProviderForModel(model)?.id ?? 'anthropic')
      : null
    if (catalogRoutable !== legacyRoutable || catalogProvider !== legacyProvider) {
      log.warn('model_authority_shadow_drift', {
        model,
        canonical,
        catalogRoutable,
        legacyRoutable,
        catalogProvider,
        legacyProvider,
      })
    }
  } catch (err) {
    log.warn('model_authority_shadow_failed', { err: errSummary(err) })
  }
}

export async function handleCountTokensRequest(args: {
  req: IncomingMessage
  res: ServerResponse
  requestId: string
  maxBodyBytes: number
  userLog: ProxyLog
}): Promise<void> {
  const { req, res, requestId, maxBodyBytes, userLog } = args
  let rawBytes = 0
  try {
    for await (const chunk of req) {
      rawBytes += chunk instanceof Buffer ? chunk.length : Buffer.byteLength(chunk as string)
      if (rawBytes > maxBodyBytes) {
        incrAnthropicProxyReject('too_large')
        sendJsonError(
          res,
          413,
          'PAYLOAD_TOO_LARGE',
          `request body exceeds ${maxBodyBytes} bytes`,
          requestId,
        )
        return
      }
    }
  } catch (err) {
    userLog.warn('proxy_count_tokens_read_failed', { err: errSummary(err) })
    sendJsonError(res, 400, 'BAD_BODY', 'invalid request body', requestId)
    return
  }
  res.statusCode = 200
  res.setHeader('content-type', 'application/json')
  res.end(JSON.stringify({ input_tokens: Math.max(1, Math.ceil(rawBytes / 4)) }))
}

export async function checkPreReadRateLimit(args: {
  rateLimitRedis: AnthropicProxyDeps['rateLimitRedis']
  preReadRateCfg: RateLimitConfig
  fallbackLimiter: FallbackRateLimiter
  fallbackCap: number
  uid: bigint
  res: ServerResponse
  requestId: string
  userLog: ProxyLog
}): Promise<boolean> {
  const {
    rateLimitRedis,
    preReadRateCfg,
    fallbackLimiter,
    fallbackCap,
    uid,
    res,
    requestId,
    userLog,
  } = args
  try {
    const decision = await checkRateLimit(rateLimitRedis, preReadRateCfg, `uid:${uid.toString()}`)
    if (!decision.allowed) {
      userLog.warn('proxy_rate_limited', { count: decision.count })
      incrAnthropicProxyReject('rate_limited')
      sendJsonError(res, 429, 'RATE_LIMITED', 'too many requests, slow down', requestId, {
        'Retry-After': String(decision.retryAfterSeconds),
      })
      return false
    }
    return true
  } catch (err) {
    userLog.error('proxy_rate_limit_redis_failed', { err: errSummary(err) })
    if (!fallbackLimiter.tryAcquire(`uid:${uid.toString()}`)) {
      userLog.warn('proxy_rate_limit_fallback_blocked', {
        fallbackCap,
        fallbackCount: fallbackLimiter.count(`uid:${uid.toString()}`),
      })
      incrAnthropicProxyReject('rate_limited')
      sendJsonError(
        res,
        429,
        'RATE_LIMITED',
        'rate limit fallback engaged (redis degraded)',
        requestId,
        { 'Retry-After': String(preReadRateCfg.windowSeconds) },
      )
      return false
    }
    return true
  }
}

export async function passProxyClassRate(args: {
  rateLimitRedis: AnthropicProxyDeps['rateLimitRedis']
  cfg: RateLimitConfig
  fallback: FallbackRateLimiter
  label: string
  uid: bigint
  res: ServerResponse
  requestId: string
  userLog: ProxyLog
}): Promise<boolean> {
  const { rateLimitRedis, cfg, fallback, label, uid, res, requestId, userLog } = args
  try {
    const decision = await checkRateLimit(rateLimitRedis, cfg, `uid:${uid.toString()}`)
    if (decision.allowed) return true
    userLog.warn('proxy_rate_limited', { count: decision.count, class: label })
    incrAnthropicProxyReject('rate_limited')
    sendJsonError(res, 429, 'RATE_LIMITED', 'too many requests, slow down', requestId, {
      'Retry-After': String(decision.retryAfterSeconds),
    })
    return false
  } catch (err) {
    userLog.error('proxy_rate_limit_redis_failed', { err: errSummary(err), class: label })
    if (fallback.tryAcquire(`uid:${uid.toString()}`)) return true
    incrAnthropicProxyReject('rate_limited')
    sendJsonError(
      res,
      429,
      'RATE_LIMITED',
      'rate limit fallback engaged (redis degraded)',
      requestId,
      { 'Retry-After': String(cfg.windowSeconds) },
    )
    return false
  }
}

export async function readAndValidateProxyBody(args: {
  req: IncomingMessage
  res: ServerResponse
  requestId: string
  messageReadCeiling: number
  userLog: ProxyLog
}): Promise<{ ok: true; body: ProxyBody; rawBodyBytes: number } | { ok: false }> {
  const { req, res, requestId, messageReadCeiling, userLog } = args
  let rawBodyBytes = 0
  try {
    const measured = await readBoundedJsonMeasured(req, messageReadCeiling)
    rawBodyBytes = measured.byteLength
    const parsed = proxyBodySchema.safeParse(measured.value)
    if (!parsed.success) {
      userLog.warn('proxy_body_schema_failed', { issues: parsed.error.issues })
      incrAnthropicProxyReject('bad_body')
      sendJsonError(res, 400, 'BAD_BODY', 'invalid request body', requestId)
      return { ok: false }
    }
    const body = parsed.data
    enforcePreAuthByteCeiling(body, rawBodyBytes)
    return { ok: true, body, rawBodyBytes }
  } catch (err) {
    if (err instanceof HttpError) {
      userLog.warn('proxy_body_rejected', {
        status: err.status,
        code: err.code,
        ...bodyRejectionSize(err, rawBodyBytes),
      })
      incrAnthropicProxyReject(httpErrToReject(err))
      sendJsonError(res, err.status, err.code, err.message, requestId)
      return { ok: false }
    }
    throw err
  }
}

export function rejectProxyOverBudget(args: {
  body: ProxyBody
  rawBodyBytes: number
  budget: ProxyByteBudget
  res: ServerResponse
  requestId: string
  userLog: ProxyLog
}): boolean {
  const { body, rawBodyBytes, budget, res, requestId, userLog } = args
  try {
    enforceVerifiedProxyBudget(body, rawBodyBytes, budget)
    return false
  } catch (err) {
    if (err instanceof HttpError) {
      userLog.warn('proxy_body_rejected', {
        status: err.status,
        code: err.code,
        ...bodyRejectionSize(err, rawBodyBytes),
      })
      incrAnthropicProxyReject(httpErrToReject(err))
      sendJsonError(res, err.status, err.code, err.message, requestId)
      return true
    }
    throw err
  }
}

type CursorExternalIdentity = Parameters<
  NonNullable<AnthropicProxyDeps['cursorExternal']>['handle']
>[0]['identity']

export async function tryDispatchCursorExternal(args: {
  deps: AnthropicProxyDeps
  req: IncomingMessage
  res: ServerResponse
  requestId: string
  uid: bigint
  identity: CursorExternalIdentity
  body: ProxyBody
  userLog: ProxyLog
}): Promise<boolean> {
  const { deps, req, res, requestId, uid, identity, body, userLog } = args
  if (!deps.cursorExternal) return false
  const outputConfig = body.output_config
  const requestedEffort =
    outputConfig !== null && typeof outputConfig === 'object' && !Array.isArray(outputConfig)
      ? (outputConfig as Record<string, unknown>).effort
      : undefined
  const sideQuery = isClassifierSideQuery(body)
  const resolved = resolveCursorPublicModel(
    body.model,
    requestedEffort,
    (internalId: string) => deps.pricing.get(internalId)?.enabled === true,
    { sideQuery },
  )
  if (!resolved) return false
  const requestedModel = body.model
  body.model = resolved.internalId
  if (resolved.effortSource !== 'pinned') {
    userLog.info('proxy_cursor_effort_resolved', {
      requestedModel,
      model: resolved.internalId,
      effort: resolved.effort,
      effortSource: resolved.effortSource,
    })
  }
  await deps.cursorExternal.handle({
    req,
    res,
    requestId,
    uid,
    identity,
    body,
    requestedModel,
    effort: resolved.effort,
    effortSource: resolved.effortSource,
    authorize: (p) => deps.identity.authorize(identity, p, body.model),
    appendCostCredits: deps.appendCostCredits,
    broadcastToUser: deps.broadcastToUser,
    userLog,
  })
  return true
}

export async function evaluateProxyModelAuthorityGate(args: {
  deps: AnthropicProxyDeps
  req: IncomingMessage
  res: ServerResponse
  requestId: string
  uid: bigint
  containerIdBig: bigint | null
  body: ProxyBody
  deferLegacyUntilVerifiedBox: boolean
  rejectOverBudget: (budget: ProxyByteBudget) => boolean
  userLog: ProxyLog
}): Promise<{ rejected: true } | { rejected: false; gate: ModelAuthorityDecision | null }> {
  const {
    deps,
    req,
    res,
    requestId,
    uid,
    containerIdBig,
    body,
    deferLegacyUntilVerifiedBox,
    rejectOverBudget,
    userLog,
  } = args
  let gate: ModelAuthorityDecision | null = null
  if (deps.modelCatalog && deps.modelAuthorityEnforce) {
    try {
      gate = await enforceModelAuthority({
        catalog: deps.modelCatalog,
        keyring: deps.authorityKeyring?.() ?? null,
        headers: req.headers,
        uid,
        containerId: containerIdBig,
        model: body.model,
        loadUserModelAuthz: deps.loadUserModelAuthz,
      })
    } catch (err) {
      if (err instanceof ModelGateReject) {
        if (deferLegacyUntilVerifiedBox && rejectOverBudget(PROXY_BYTE_BUDGET_LEGACY)) {
          return { rejected: true }
        }
        userLog.warn('proxy_model_authority_rejected', {
          kind: err.kind,
          code: err.code,
          detail: err.detail,
          model: body.model,
        })
        incrAnthropicProxyReject(GATE_REJECT_METRIC[err.kind])
        sendJsonError(res, err.status, err.code, err.clientMessage, requestId)
        return { rejected: true }
      }
      throw err
    }
    body.model = gate.canonicalModel
  } else if (deps.modelCatalog) {
    observeCatalogShadow(deps.modelCatalog, body.model, deps.pricing, userLog)
  }
  return { rejected: false, gate }
}

export function validateProxyBodyConstraints(args: {
  deps: AnthropicProxyDeps
  req: IncomingMessage
  res: ServerResponse
  requestId: string
  isContextStage: boolean
  identity: ProxyIdentity
  body: ProxyBody
  rawBodyBytes: number
  userLog: ProxyLog
}):
  | {
      rejected: true
    }
  | {
      rejected: false
      deferLegacyUntilVerifiedBox: boolean
      contextRequest: boolean
      rejectOverBudget: (budget: ProxyByteBudget) => boolean
    } {
  const { deps, req, res, requestId, isContextStage, identity, body, rawBodyBytes, userLog } = args
  const deferLegacyUntilVerifiedBox =
    deps.modelCatalog != null &&
    deps.modelAuthorityEnforce === true &&
    isBoxRouteModelName(body.model)
  const rejectOverBudget = (budget: ProxyByteBudget): boolean =>
    rejectProxyOverBudget({ body, rawBodyBytes, budget, res, requestId, userLog })
  if (!deferLegacyUntilVerifiedBox && rejectOverBudget(PROXY_BYTE_BUDGET_LEGACY)) {
    return { rejected: true }
  }
  const contextRequest = isContextStage || body.oc_context_transport !== undefined
  if (contextRequest && (identity.apiKey != null || !isBoxRouteModelName(body.model))) {
    sendJsonError(
      res,
      400,
      'BOX_CONTEXT_TRANSPORT_UNAVAILABLE',
      '当前模型不支持完整历史分块传输。文件与对话已保留。',
      requestId,
    )
    return { rejected: true }
  }
  const legacyM4Fallback =
    identity.containerId !== null &&
    req.headers['x-app'] === 'cli' &&
    body.stream === undefined &&
    usesM4StreamRecovery(body.model)
  if (legacyM4Fallback || (body.stream === false && !isBoxRouteModelName(body.model))) {
    incrAnthropicProxyReject('bad_body')
    sendJsonError(res, 400, 'BAD_BODY', 'invalid request body', requestId)
    return { rejected: true }
  }
  if (
    identity.apiKey &&
    identity.apiKey.creditLimit !== null &&
    identity.apiKey.spentCredits >= identity.apiKey.creditLimit
  ) {
    userLog.warn('proxy_api_key_limit_exceeded', {
      apiKeyId: identity.apiKey.id.toString(),
      creditLimit: identity.apiKey.creditLimit.toString(),
      spentCredits: identity.apiKey.spentCredits.toString(),
    })
    incrAnthropicProxyReject('api_key_limit')
    sendJsonError(
      res,
      402,
      'API_KEY_LIMIT_EXCEEDED',
      'this API key has reached its credit limit',
      requestId,
    )
    return { rejected: true }
  }
  return { rejected: false, deferLegacyUntilVerifiedBox, contextRequest, rejectOverBudget }
}
