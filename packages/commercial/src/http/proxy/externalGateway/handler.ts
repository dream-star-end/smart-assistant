/**
 * Unified 3-protocol external Developer API gateway handler (OCV5-1117).
 *
 * Serves ALL endpoints in Section 3.5 of devapi-contracts.md:
 *   - OpenAI / GPT:
 *       GET  /api/v1/models, GET /api/v1/models/:id, GET /api/v1/usage
 *       POST /api/v1/chat/completions
 *       POST /api/v1/responses
 *   - Anthropic / Claude (+ 100% legacy `/api/anthropic/*` aliases):
 *       POST /api/v1/messages, POST /api/v1/messages/count_tokens
 *       POST /api/anthropic/v1/messages, POST /api/anthropic/v1/messages/count_tokens
 *       GET  /api/anthropic/v1/models, GET /api/anthropic/v1/usage
 *   - Google / Gemini (+ `/api/gemini/v1beta/*` aliases):
 *       GET  /api/v1beta/models, GET /api/v1beta/models/:id
 *       POST /api/v1beta/models/{model}:generateContent
 *       POST /api/v1beta/models/{model}:streamGenerateContent (?alt=sse)
 *       POST /api/v1beta/models/{model}:countTokens
 */

import { createHash, randomBytes } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { StaticProviderKeys } from '@openclaude/protocol'
import type { Pool } from 'pg'
import { apiKeyPoolConfiguredServices } from '../../../account-pool/apiKeyPool.js'
import type { AccountHealthTracker } from '../../../account-pool/health.js'
import { IdentityError, type ProxyIdentity } from '../../../auth/proxyIdentity.js'
import type { UserModelAuthzLoader } from '../../../auth/userModelAuthz.js'
import {
  type ApiKeyMessageAuditRow,
  type RequestShape,
  canonicalJson,
  recordApiKeyMessageAudit,
} from '../../../billing/apiKeyMessageAudit.js'
import { computeCost } from '../../../billing/calculator.js'
import type { ModelCatalogSnapshot } from '../../../billing/modelCatalog.js'
import { readTotalSpendableBalance } from '../../../billing/preCheck.js'
import type { PricingCache } from '../../../billing/pricing.js'
import { settleUsageAndLedger } from '../../../billing/proxyBilling.js'
import type { Logger } from '../../../logging/logger.js'
import type { CatalogSource } from '../../internalModelCatalog.js'
import { REQUEST_ID_HEADER, ensureRequestId } from '../../util.js'
import {
  CanonicalProtocolError,
  type CanonicalRequest,
  type CanonicalResponse,
  type CanonicalStreamEvent,
  type CanonicalUsage,
  type ExternalProtocol,
  aggregateCanonicalStream,
  createClientSseEncoder,
  decodeAnthropicRequest,
  decodeGeminiRequest,
  decodeOpenAiChatRequest,
  decodeOpenAiResponsesRequest,
  estimateCanonicalInputTokens,
  extractAuditSummary,
  formatClientJsonResponse,
  formatProtocolError,
} from '../canonicalIr/index.js'
import {
  type ExternalModelsHandler,
  makeExternalModelsHandler,
  projectDeveloperApiModels,
  resolveExternalModel,
} from '../externalModels.js'
import type { ExternalUsageHandler } from '../externalUsage.js'
import { makeAntigravityDriver } from './drivers/antigravityDriver.js'
import { makeCodexDriver } from './drivers/codexDriver.js'
import { makeStaticAndAnthropicDriver } from './drivers/staticAndAnthropicDriver.js'
import type { DriverExecutionContext, DriverResult } from './drivers/types.js'
import { redactApiKeyFromUrl, sanitizeInboundHeaders } from './headerSanitizer.js'
import { ExternalGatewayRateLimiter } from './rateLimiter.js'
import { type MatchedExternalRoute, matchExternalDeveloperRoute } from './routeMatch.js'

export { matchExternalDeveloperRoute, type MatchedExternalRoute }

const MAX_REQUEST_BODY_BYTES = 20 * 1024 * 1024 // 20 MiB

export type ExternalDeveloperApiHandler = (
  req: IncomingMessage,
  res: ServerResponse,
) => Promise<void>

export interface ExternalDeveloperApiDeps {
  pgPool: Pool
  pricing: PricingCache
  modelCatalog?: CatalogSource
  loadUserModelAuthz: UserModelAuthzLoader
  resolveIdentity: (req: IncomingMessage) => Promise<ProxyIdentity>
  /** Read-only identity resolver (no last_used bump) for /models and /usage. */
  resolveReadOnlyIdentity?: (req: IncomingMessage) => Promise<ProxyIdentity>
  externalUsageHandler?: ExternalUsageHandler
  externalModelsHandler?: ExternalModelsHandler
  staticProviderKeys: StaticProviderKeys
  antigravityClientSecret: () => string
  healthTracker?: Pick<AccountHealthTracker, 'onSuccess' | 'applyOutcome'>
  readBalance?: (uid: bigint) => Promise<bigint>
  settleUsage?: typeof settleUsageAndLedger
  recordAudit?: typeof recordApiKeyMessageAudit
  broadcastToUser?: (uid: bigint, payload: unknown) => void
  rateLimiter?: ExternalGatewayRateLimiter
  ownedBy?: string
  isAnthropicApiKeyConfigured?: () => boolean
  /** Test/override seams for the 3 drivers. */
  executeAntigravity?: (ctx: DriverExecutionContext) => Promise<DriverResult>
  executeCodex?: (ctx: DriverExecutionContext) => Promise<DriverResult>
  executeStaticOrAnthropic?: (ctx: DriverExecutionContext) => Promise<DriverResult>
  logger?: Logger
}

class BodyTooLargeError extends Error {}

function readLimitedJsonBody(
  req: IncomingMessage,
  maxBytes: number,
): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let total = 0
    let settled = false
    const finish = (err?: Error, body?: Record<string, unknown>) => {
      if (settled) return
      settled = true
      req.off('data', onData)
      req.off('end', onEnd)
      req.off('error', onError)
      req.off('aborted', onAborted)
      if (err) reject(err)
      else resolve(body!)
    }
    const onData = (chunk: Buffer) => {
      total += chunk.length
      if (total > maxBytes) {
        req.pause()
        finish(new BodyTooLargeError(`Request body exceeds ${maxBytes} bytes`))
        return
      }
      chunks.push(chunk)
    }
    const onEnd = () => {
      const raw = Buffer.concat(chunks, total).toString('utf8').trim()
      if (!raw) {
        finish(
          new CanonicalProtocolError(400, 'INVALID_JSON', 'Request body must be a JSON object'),
        )
        return
      }
      try {
        const parsed = JSON.parse(raw) as unknown
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          finish(
            new CanonicalProtocolError(400, 'INVALID_JSON', 'Request body must be a JSON object'),
          )
          return
        }
        finish(undefined, parsed as Record<string, unknown>)
      } catch {
        finish(new CanonicalProtocolError(400, 'INVALID_JSON', 'Malformed JSON request body'))
      }
    }
    const onError = (err: Error) => finish(err)
    const onAborted = () => finish(new Error('Request body aborted'))
    req.on('data', onData)
    req.once('end', onEnd)
    req.once('error', onError)
    req.once('aborted', onAborted)
  })
}

function sendProtocolError(
  res: ServerResponse,
  protocol: ExternalProtocol,
  status: number,
  code: string,
  message: string,
  requestId: string,
  extraHeaders?: Record<string, string | number>,
): void {
  if (res.headersSent) {
    try {
      res.end()
    } catch {
      /* socket gone */
    }
    return
  }
  const formatted = formatProtocolError(protocol, status, code, message, requestId)
  res.statusCode = formatted.status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  if (extraHeaders) {
    for (const [k, v] of Object.entries(extraHeaders)) {
      res.setHeader(k, String(v))
    }
  }
  res.end(JSON.stringify(formatted.body))
}

function mergeUsage(target: CanonicalUsage, patch: Partial<CanonicalUsage> | undefined): void {
  if (!patch) return
  if (typeof patch.inputTokens === 'number' && Number.isFinite(patch.inputTokens)) {
    target.inputTokens = Math.max(target.inputTokens, Math.floor(patch.inputTokens))
  }
  if (typeof patch.outputTokens === 'number' && Number.isFinite(patch.outputTokens)) {
    target.outputTokens = Math.max(target.outputTokens, Math.floor(patch.outputTokens))
  }
  if (typeof patch.cacheReadTokens === 'number' && Number.isFinite(patch.cacheReadTokens)) {
    target.cacheReadTokens = Math.max(target.cacheReadTokens, Math.floor(patch.cacheReadTokens))
  }
  if (typeof patch.cacheWriteTokens === 'number' && Number.isFinite(patch.cacheWriteTokens)) {
    target.cacheWriteTokens = Math.max(target.cacheWriteTokens, Math.floor(patch.cacheWriteTokens))
  }
  if (typeof patch.thoughtsTokens === 'number' && Number.isFinite(patch.thoughtsTokens)) {
    target.thoughtsTokens = Math.max(target.thoughtsTokens, Math.floor(patch.thoughtsTokens))
  }
}

function buildAuditShape(
  rawBody: Record<string, unknown>,
  summary: { messageCount: number; toolCount: number; stream: boolean },
): RequestShape {
  const canonical = canonicalJson(rawBody)
  return {
    bodySha256: createHash('sha256').update(canonical).digest('hex'),
    bodyBytes: Buffer.byteLength(canonical, 'utf8'),
    messageCount: summary.messageCount,
    toolCount: summary.toolCount,
    stream: summary.stream,
  }
}

export function makeExternalDeveloperApiHandler(
  deps: ExternalDeveloperApiDeps,
): ExternalDeveloperApiHandler {
  const rateLimiter = deps.rateLimiter ?? new ExternalGatewayRateLimiter()
  const readBalance = deps.readBalance ?? ((uid: bigint) => readTotalSpendableBalance(uid))
  const settleUsage = deps.settleUsage ?? settleUsageAndLedger
  const recordAudit = deps.recordAudit ?? recordApiKeyMessageAudit
  const isAnthropicApiKeyConfigured =
    deps.isAnthropicApiKeyConfigured ?? (() => apiKeyPoolConfiguredServices().has('anthropic'))

  const modelsHandler: ExternalModelsHandler =
    deps.externalModelsHandler ??
    makeExternalModelsHandler({
      resolveIdentity: deps.resolveReadOnlyIdentity ?? deps.resolveIdentity,
      pricing: deps.pricing,
      modelCatalog: deps.modelCatalog,
      loadUserModelAuthz: deps.loadUserModelAuthz,
      ownedBy: deps.ownedBy ?? 'clarvy',
      isAnthropicApiKeyConfigured,
      includeCursor: false,
      logger: deps.logger?.child({ subsys: 'externalModels' }),
    })

  const executeAntigravity =
    deps.executeAntigravity ??
    makeAntigravityDriver({
      clientSecret: deps.antigravityClientSecret,
    })
  const executeCodex =
    deps.executeCodex ??
    makeCodexDriver({
      healthTracker: deps.healthTracker,
    })
  const executeStaticOrAnthropic =
    deps.executeStaticOrAnthropic ??
    makeStaticAndAnthropicDriver({
      staticProviderKeys: deps.staticProviderKeys,
    })

  return async function handleExternalDeveloperApi(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    const traceRequestId = ensureRequestId(req)
    // Server-generated execution ID used uniformly for admission, upstream driver,
    // audit, and ledgerWriter idempotency. Client-supplied x-request-id is kept
    // strictly for HTTP/log trace correlation so repeating it cannot deduplicate
    // separate paid executions into a single billing record.
    const executionId = randomBytes(16).toString('hex')
    res.setHeader(REQUEST_ID_HEADER, traceRequestId)

    const parsedUrl = new URL(req.url ?? '/', `http://${req.headers.host ?? 'x.invalid'}`)
    const route = matchExternalDeveloperRoute(
      req.method ?? 'GET',
      parsedUrl.pathname,
      parsedUrl.searchParams,
    )

    const log = deps.logger?.child({
      requestId: traceRequestId,
      executionId,
      route: '__external_devapi__',
      protocol: route.protocol,
      path: redactApiKeyFromUrl(parsedUrl.pathname),
    })

    if (route.kind === 'models') {
      await modelsHandler(req, res)
      return
    }

    if (route.kind === 'usage') {
      if (!deps.externalUsageHandler) {
        sendProtocolError(
          res,
          route.protocol,
          503,
          'EXTERNAL_PROXY_UNAVAILABLE',
          'Usage endpoint is not available',
          traceRequestId,
        )
        return
      }
      await deps.externalUsageHandler(req, res)
      return
    }

    if (route.kind === 'method_not_allowed') {
      sendProtocolError(
        res,
        route.protocol,
        405,
        'METHOD_NOT_ALLOWED',
        `Use ${route.allow}`,
        traceRequestId,
        { allow: route.allow },
      )
      return
    }

    if (route.kind === 'not_found') {
      sendProtocolError(
        res,
        route.protocol,
        404,
        'NOT_FOUND',
        'Unknown Developer API endpoint',
        traceRequestId,
      )
      return
    }

    // 1. Authenticate API key (supports Bearer, x-api-key, x-goog-api-key, ?key=; zero UA restriction)
    let identity: ProxyIdentity
    try {
      identity = await deps.resolveIdentity(req)
    } catch (err) {
      if (err instanceof IdentityError) {
        log?.warn('external_devapi_identity_failed', {
          errcode: err.code,
          detail: err.message,
        })
        sendProtocolError(
          res,
          route.protocol,
          401,
          'UNAUTHORIZED',
          'API key verification failed',
          traceRequestId,
        )
        return
      }
      throw err
    }

    const apiKey = identity.apiKey
    if (!apiKey) {
      sendProtocolError(
        res,
        route.protocol,
        503,
        'EXTERNAL_PROXY_UNAVAILABLE',
        'External API key identity unavailable',
        traceRequestId,
      )
      return
    }

    // Capture caller UA strictly for local audit before enforcing the zero-trust header boundary.
    const clientUa =
      typeof req.headers['user-agent'] === 'string'
        ? req.headers['user-agent'].slice(0, 200)
        : null
    req.headers = sanitizeInboundHeaders(req.headers)

    // 2. Per-key RPM & concurrency guard
    const acquired = rateLimiter.tryAcquire(apiKey.id, {
      rpmLimit: apiKey.rpmLimit ?? null,
    })
    if (!acquired.allowed) {
      log?.warn('external_devapi_rate_limited', {
        uid: identity.uid.toString(),
        apiKeyId: apiKey.id.toString(),
        reason: acquired.reason,
        limit: acquired.limit,
      })
      sendProtocolError(
        res,
        route.protocol,
        429,
        'RATE_LIMITED',
        acquired.reason === 'concurrency_exceeded'
          ? `Too many concurrent requests (max ${acquired.limit})`
          : `Rate limit exceeded (${acquired.limit} requests/min)`,
        traceRequestId,
        { 'Retry-After': acquired.retryAfterSec },
      )
      return
    }

    const abortController = new AbortController()
    // Node.js 16+ emits 'close' on IncomingMessage as soon as the POST body stream
    // finishes reading ('end' -> 'close'), NOT on client disconnect. Track client
    // disconnect on ServerResponse ('close' before writableEnded) instead.
    const onResClose = () => {
      if (!res.writableEnded) {
        abortController.abort()
      }
    }
    res.once('close', onResClose)

    try {
      // 3. Read & parse JSON body
      let rawBody: Record<string, unknown>
      try {
        rawBody = await readLimitedJsonBody(req, MAX_REQUEST_BODY_BYTES)
      } catch (err) {
        if (err instanceof BodyTooLargeError) {
          sendProtocolError(res, route.protocol, 413, 'BODY_TOO_LARGE', err.message, traceRequestId)
          return
        }
        if (err instanceof CanonicalProtocolError) {
          sendProtocolError(res, route.protocol, err.status, err.code, err.message, traceRequestId)
          return
        }
        sendProtocolError(
          res,
          route.protocol,
          400,
          'INVALID_BODY',
          'Failed to read request body',
          traceRequestId,
        )
        return
      }

      // 4. Decode into Canonical IR
      let canonicalReq: CanonicalRequest
      try {
        if (route.protocol === 'openai_chat') {
          canonicalReq = decodeOpenAiChatRequest(rawBody)
        } else if (route.protocol === 'openai_responses') {
          canonicalReq = decodeOpenAiResponsesRequest(rawBody)
        } else if (route.protocol === 'anthropic') {
          canonicalReq = decodeAnthropicRequest(rawBody)
        } else {
          canonicalReq = decodeGeminiRequest(
            rawBody,
            route.geminiModel ?? '',
            route.kind === 'inference' ? route.geminiStream === true : false,
          )
        }
      } catch (err) {
        if (err instanceof CanonicalProtocolError) {
          sendProtocolError(res, route.protocol, err.status, err.code, err.message, traceRequestId)
          return
        }
        sendProtocolError(
          res,
          route.protocol,
          400,
          'INVALID_REQUEST',
          err instanceof Error ? err.message : 'Invalid request payload',
          traceRequestId,
        )
        return
      }

      // 5. Dynamic model discovery + allowed_models + canUseModel authorization
      let catalogSnapshot: ModelCatalogSnapshot | null = null
      if (deps.modelCatalog) {
        try {
          catalogSnapshot = deps.modelCatalog.assertFreshCached
            ? await deps.modelCatalog.assertFreshCached(2_000)
            : await deps.modelCatalog.assertFresh()
        } catch (err) {
          log?.warn('external_devapi_catalog_fallback', {
            err: err instanceof Error ? err.message : String(err),
          })
        }
      }

      const authz = await deps.loadUserModelAuthz(identity.uid, catalogSnapshot?.securityEpoch)
      const userModels = projectDeveloperApiModels({
        pricing: deps.pricing,
        catalogSnapshot,
        authz,
        uid: identity.uid,
        anthropicApiKeyConfigured: isAnthropicApiKeyConfigured(),
        includeCursor: false,
      })

      const resolved = resolveExternalModel({
        requestedModel: canonicalReq.model,
        models: userModels,
        allowedModels: apiKey.allowedModels ?? null,
      })

      if (!resolved.ok) {
        if (resolved.reason === 'MODEL_NOT_ALLOWED_FOR_KEY') {
          sendProtocolError(
            res,
            route.protocol,
            403,
            'MODEL_NOT_ALLOWED',
            `API key is not permitted to use model '${canonicalReq.model}'`,
            traceRequestId,
          )
          return
        }
        sendProtocolError(
          res,
          route.protocol,
          404,
          'MODEL_NOT_FOUND',
          `Model '${canonicalReq.model}' is not available`,
          traceRequestId,
        )
        return
      }

      const targetModel = resolved.model

      // 6. Token counting endpoints (free, no upstream call, no billing)
      if (route.kind === 'count_tokens') {
        const estimated = estimateCanonicalInputTokens(canonicalReq)
        res.statusCode = 200
        res.setHeader('content-type', 'application/json; charset=utf-8')
        res.setHeader('cache-control', 'no-store')
        if (route.protocol === 'gemini') {
          res.end(JSON.stringify({ totalTokens: estimated }))
        } else {
          res.end(JSON.stringify({ input_tokens: estimated }))
        }
        return
      }

      // 7. Pre-check balance & per-key credit_limit
      if (apiKey.creditLimit !== null && apiKey.spentCredits >= apiKey.creditLimit) {
        sendProtocolError(
          res,
          route.protocol,
          402,
          'API_KEY_LIMIT_EXCEEDED',
          'API key credit limit reached',
          traceRequestId,
        )
        return
      }
      const spendable = await readBalance(identity.uid)
      if (spendable <= 0n) {
        sendProtocolError(
          res,
          route.protocol,
          402,
          'INSUFFICIENT_BALANCE',
          'Insufficient credit balance',
          traceRequestId,
        )
        return
      }

      // 8. Dispatch to appropriate stateless upstream driver
      const startedAt = Date.now()
      const driverCtx: DriverExecutionContext = {
        requestId: executionId,
        userId: identity.uid,
        apiKeyId: apiKey.id,
        canonicalModel: targetModel.info.canonical_id,
        publicModel: targetModel.info.id,
        upstreamModel: targetModel.upstreamModelId,
        providerId: targetModel.providerId,
        engine: targetModel.engine,
        inboundProtocol: route.protocol,
        canonicalRequest: canonicalReq,
        rawBody,
        stream: canonicalReq.stream,
        signal: abortController.signal,
        logger: log,
      }

      let driverResult: DriverResult
      if (targetModel.engine === 'antigravity') {
        driverResult = await executeAntigravity(driverCtx)
      } else if (targetModel.engine === 'codex') {
        driverResult = await executeCodex(driverCtx)
      } else {
        driverResult = await executeStaticOrAnthropic(driverCtx)
      }

      const auditSummary = extractAuditSummary(route.protocol, rawBody)
      const auditShape = buildAuditShape(rawBody, auditSummary)

      const fireAudit = (args: {
        status: 'success' | 'error'
        terminalCode: string | null
        errorMessage: string | null
        accountId: bigint | null
        ttftMs: number | null
        usage: CanonicalUsage
      }) => {
        const auditRow: ApiKeyMessageAuditRow = {
          requestId: executionId,
          userId: identity.uid,
          apiKeyId: apiKey.id,
          requestedModel: canonicalReq.model,
          model: targetModel.info.canonical_id,
          effort: canonicalReq.thinking?.effort ?? targetModel.defaultEffort ?? null,
          effortSource: canonicalReq.thinking?.effort
            ? 'request'
            : targetModel.defaultEffort
              ? 'default'
              : null,
          accountId: args.accountId,
          shape: auditShape,
          lastUserMessage: auditSummary.lastUserMessage,
          status: args.status,
          terminalCode: args.terminalCode,
          errorMessage: args.errorMessage,
          durationMs: Date.now() - startedAt,
          usage: {
            inputTokens: args.usage.inputTokens,
            outputTokens: args.usage.outputTokens + args.usage.thoughtsTokens,
            cacheReadTokens: args.usage.cacheReadTokens,
            cacheWriteTokens: args.usage.cacheWriteTokens,
          },
          clientUserAgent: clientUa,
          protocol: route.protocol,
          ttftMs: args.ttftMs,
        }
        void recordAudit(deps.pgPool, auditRow).catch((err) => {
          log?.warn('external_devapi_audit_failed', {
            err: err instanceof Error ? err.message : String(err),
          })
        })
      }

      const emptyUsage = (): CanonicalUsage => ({
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        thoughtsTokens: 0,
      })

      if (!driverResult.ok) {
        sendProtocolError(
          res,
          route.protocol,
          driverResult.status,
          driverResult.code,
          driverResult.message,
          traceRequestId,
          driverResult.retryAfterSec !== undefined
            ? { 'Retry-After': driverResult.retryAfterSec }
            : undefined,
        )
        fireAudit({
          status: 'error',
          terminalCode: driverResult.code,
          errorMessage: driverResult.message,
          accountId: driverResult.accountId ?? null,
          ttftMs: null,
          usage: emptyUsage(),
        })
        return
      }

      // 9. Stream or aggregate response, measuring TTFT & accumulating usage
      const usage = emptyUsage()
      let ttftMs: number | null = null
      let status: 'success' | 'error' = 'success'
      let terminalCode: string | null = null
      let errorMessage: string | null = null

      try {
        if (canonicalReq.stream) {
          const encoder = createClientSseEncoder(route.protocol, {
            model: targetModel.info.id,
            requestId: executionId,
            includeUsage: canonicalReq.streamIncludeUsage,
            geminiAltSse: route.geminiAltSse,
          })

          const startSseHeaders = () => {
            if (res.headersSent) return
            res.statusCode = 200
            res.setHeader('content-type', encoder.contentType)
            res.setHeader('cache-control', 'no-cache, no-store')
            res.setHeader('connection', 'keep-alive')
            res.setHeader('x-accel-buffering', 'no')
          }

          if (driverResult.mode === 'canonical_stream') {
            for await (const ev of driverResult.events) {
              if (ev.type === 'usage') {
                mergeUsage(usage, ev.usage)
              } else if (ev.type === 'message_end') {
                mergeUsage(usage, ev.usage)
              } else if (
                ttftMs === null &&
                (ev.type === 'text_delta' ||
                  ev.type === 'thinking_delta' ||
                  ev.type === 'tool_call_start')
              ) {
                ttftMs = Date.now() - startedAt
              }

              if (ev.type === 'error') {
                status = 'error'
                terminalCode = ev.code
                errorMessage = ev.message
                if (!res.headersSent) {
                  sendProtocolError(
                    res,
                    route.protocol,
                    ev.status ?? 502,
                    ev.code,
                    ev.message,
                    traceRequestId,
                  )
                  break
                }
              }

              startSseHeaders()
              const chunks = encoder.push(ev)
              for (const chunk of chunks) {
                if (!res.writableEnded) {
                  res.write(chunk)
                }
              }
            }
            if (res.headersSent && !res.writableEnded) {
              for (const chunk of encoder.finish()) {
                res.write(chunk)
              }
              res.end()
            } else if (!res.headersSent && status === 'success') {
              startSseHeaders()
              for (const chunk of encoder.finish()) {
                res.write(chunk)
              }
              res.end()
            }
          } else {
            // Driver returned a complete non-stream response for a streaming request: emit synthetic SSE events
            const r = driverResult.response
            ttftMs = Date.now() - startedAt
            mergeUsage(usage, r.usage)
            startSseHeaders()
            const syntheticEvents: CanonicalStreamEvent[] = [
              { type: 'message_start', id: r.id, model: r.model },
            ]
            let toolIdx = 0
            for (const part of r.content) {
              if (part.type === 'thinking') {
                syntheticEvents.push({ type: 'thinking_delta', text: part.text })
                if (part.signature) {
                  syntheticEvents.push({ type: 'thinking_signature', signature: part.signature })
                }
              } else if (part.type === 'text') {
                syntheticEvents.push({ type: 'text_delta', text: part.text })
              } else if (part.type === 'tool_use') {
                const idx = toolIdx++
                syntheticEvents.push({
                  type: 'tool_call_start',
                  index: idx,
                  id: part.id,
                  name: part.name,
                  thoughtSignature: part.thoughtSignature,
                })
                syntheticEvents.push({
                  type: 'tool_call_delta',
                  index: idx,
                  argumentsDelta: JSON.stringify(part.input),
                })
                syntheticEvents.push({ type: 'tool_call_end', index: idx })
              }
            }
            syntheticEvents.push({
              type: 'message_end',
              stopReason: r.stopReason,
              usage: r.usage,
            })
            for (const ev of syntheticEvents) {
              for (const chunk of encoder.push(ev)) {
                if (!res.writableEnded) res.write(chunk)
              }
            }
            for (const chunk of encoder.finish()) {
              if (!res.writableEnded) res.write(chunk)
            }
            if (!res.writableEnded) res.end()
          }
        } else {
          // Non-streaming JSON response
          let finalResp: CanonicalResponse
          if (driverResult.mode === 'canonical_response') {
            finalResp = driverResult.response
            ttftMs = Date.now() - startedAt
          } else {
            // Measure TTFT while aggregating stream
            const tapped = (async function* () {
              for await (const ev of driverResult.events) {
                if (
                  ttftMs === null &&
                  (ev.type === 'text_delta' ||
                    ev.type === 'thinking_delta' ||
                    ev.type === 'tool_call_start')
                ) {
                  ttftMs = Date.now() - startedAt
                }
                yield ev
              }
            })()
            finalResp = await aggregateCanonicalStream(tapped, targetModel.info.id)
            if (ttftMs === null) ttftMs = Date.now() - startedAt
          }

          mergeUsage(usage, finalResp.usage)
          const payload = formatClientJsonResponse(route.protocol, {
            ...finalResp,
            model: targetModel.info.id,
          })
          res.statusCode = 200
          res.setHeader('content-type', 'application/json; charset=utf-8')
          res.setHeader('cache-control', 'no-store')
          res.end(JSON.stringify(payload))
        }
      } catch (err) {
        status = 'error'
        terminalCode = 'STREAM_FAILED'
        errorMessage = err instanceof Error ? err.message : 'Upstream stream interrupted'
        log?.warn('external_devapi_stream_error', {
          err: errorMessage,
          model: targetModel.info.canonical_id,
        })
        if (!res.headersSent) {
          sendProtocolError(res, route.protocol, 502, 'STREAM_FAILED', errorMessage, traceRequestId)
        } else if (!res.writableEnded) {
          try {
            res.end()
          } catch {
            /* ignore */
          }
        }
      } finally {
        if (driverResult.cleanup) {
          try {
            await driverResult.cleanup()
          } catch {
            /* ignore */
          }
        }
      }

      // 10. Unified settlement (`settleUsageAndLedger` atomically inserts usage_records, debits wallet, and updates user_api_keys.spent_credits)
      const totalOutputTokens = usage.outputTokens + usage.thoughtsTokens
      const tokenUsage = {
        input_tokens: usage.inputTokens,
        output_tokens: totalOutputTokens,
        cache_read_tokens: usage.cacheReadTokens,
        cache_write_tokens: usage.cacheWriteTokens,
      }
      const { cost_credits, snapshot } = computeCost(tokenUsage, targetModel.pricingRow)
      const waivedNoOutput = status === 'success' && totalOutputTokens === 0 && cost_credits > 0n
      const effectiveCost = status === 'success' && !waivedNoOutput ? cost_credits : 0n
      const snapshotJson = JSON.stringify({
        ...snapshot,
        external_protocol: route.protocol,
        client_request_id: traceRequestId,
        ...(waivedNoOutput
          ? { waived: 'no_output', wouldHaveCharged: cost_credits.toString() }
          : {}),
      })

      try {
        const settled = await settleUsage(deps.pgPool, {
          userId: identity.uid,
          accountId: driverResult.accountId,
          requestId: executionId,
          model: targetModel.info.canonical_id,
          usage: tokenUsage,
          snapshotJson,
          costCredits: effectiveCost,
          status,
          sessionId: null,
          mode: 'chat',
          apiKeyId: apiKey.id,
        })
        if (
          settled.debitedCredits !== null &&
          settled.debitedCredits > 0n &&
          deps.broadcastToUser
        ) {
          deps.broadcastToUser(identity.uid, {
            type: 'outbound.cost_charged',
            costCredits: settled.debitedCredits.toString(),
            balanceAfter: settled.balanceAfter !== null ? settled.balanceAfter.toString() : null,
          })
        }
      } catch (err) {
        log?.error('external_devapi_settle_failed', {
          uid: identity.uid.toString(),
          apiKeyId: apiKey.id.toString(),
          model: targetModel.info.canonical_id,
          err: err instanceof Error ? err.message : String(err),
        })
      }

      // 11. Fire-and-forget audit record with protocol & ttftMs
      fireAudit({
        status,
        terminalCode,
        errorMessage,
        accountId: driverResult.accountId,
        ttftMs,
        usage,
      })
    } finally {
      res.off('close', onResClose)
      acquired.release()
    }
  }
}
