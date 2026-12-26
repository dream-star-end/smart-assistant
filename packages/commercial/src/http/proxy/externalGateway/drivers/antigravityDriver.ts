/**
 * Stateless external Developer API driver for Gemini / Antigravity models.
 *
 * Routing priority:
 *   1. Official `pool_api_keys(service='gemini')` if configured (hits Google Gemini v1beta API).
 *   2. Antigravity OAuth pool (`gemini_oauth_accounts`):
 *      - `pickAntigravityAccount` (user affinity + inflight reserve + model cooldown skip)
 *      - `resolveAntigravityAccountEgressDispatcher` (fail-closed per-account proxy, zero IP jump)
 *      - `getFreshAntigravityAccessToken` (using the same account egress dispatcher)
 *      - `loadCodeAssist` project cache (per account, 10m TTL)
 *      - `POST https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse`
 *        (always SSE, matching real Antigravity CLI) with fixed Antigravity CLI UA & zero caller headers!
 *      - Reports outcomes via `reportAntigravityOutcome` + `reportAntigravityModelOutcome`.
 */

import { createHash } from 'node:crypto'
import { sendPoolRequest } from '../../poolHandoff.js'
import { inspectExternalQuota } from './quotaHandoff.js'
import { createLimitRegistry, type LimitOnHit, type LimitTier } from '@openclaude/kernel'
import { antigravityCliModelId } from '@openclaude/protocol'
import type { Dispatcher } from 'undici'
import { providerTransport, type ProviderRequest } from '../../upstreamTransport.js'
import {
  AntigravityEgressError,
  resolveAntigravityAccountEgressDispatcher,
} from '../../../../account-pool/antigravityEgress.js'
import {
  antigravityModelCoolingUntil,
  reportAntigravityModelOutcome,
} from '../../../../account-pool/antigravityModelCooldown.js'
import {
  AntigravityOAuthError,
  getFreshAntigravityAccessToken,
} from '../../../../account-pool/antigravityOAuth.js'
import {
  classifyAntigravityUpstream,
  formatAntigravity403ErrorSummary,
  pickAntigravityAccount,
  reportAntigravityOutcome,
} from '../../../../account-pool/antigravityPool.js'
import {
  ANTIGRAVITY_QUOTA_BASE_URL,
  ANTIGRAVITY_QUOTA_USER_AGENT,
  extractSanitizedAntigravityReason,
} from '../../../../account-pool/antigravityQuota.js'
import {
  apiKeyPoolShouldQuery,
  reportApiKeyOutcome,
  selectApiKey,
} from '../../../../account-pool/apiKeyPool.js'
import { directEgressDispatcher } from '../../../../account-pool/egressDispatcher.js'
import { releaseInflight } from '../../../../account-pool/policy/affinity.js'
import {
  type CanonicalStreamEvent,
  encodeToGeminiRequest,
  parseGeminiJson,
  parseGeminiStream,
  wrapGeminiV1InternalEnvelope,
} from '../../canonicalIr/index.js'
import type { DriverExecutionContext, DriverResult } from './types.js'

const _lim = createLimitRegistry()
const reg = (id: string, value: number, unit: string, rationale: string, tier: LimitTier = 'L1_protocol', onHit: LimitOnHit = 'fail_loud') => { _lim.register({ id, domain: 'commercial.antigravity_driver', tier, unit, rationale, onHit, owner: 'commercial-proxy', value }); return _lim.resolve(id) }

const GEMINI_OFFICIAL_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta/models'
const PROJECT_CACHE_TTL_MS = reg('commercial.antigravity_driver.project_cache_ttl_ms', 10 * 60 * 1000, 'ms', 'In-memory TTL for Antigravity loadCodeAssist project ID cache', 'L2_budget')
const LOAD_CODE_ASSIST_TIMEOUT_MS = reg('commercial.antigravity_driver.load_code_assist_timeout_ms', 10_000, 'ms', 'HTTP timeout for Antigravity loadCodeAssist project discovery call')
const UPSTREAM_HEADERS_TIMEOUT_MS = reg('commercial.antigravity_driver.upstream_headers_timeout_ms', 120_000, 'ms', 'Upstream response headers timeout for Antigravity/Gemini requests')
const UPSTREAM_BODY_TIMEOUT_MS = reg('commercial.antigravity_driver.upstream_body_timeout_ms', 300_000, 'ms', 'Upstream streaming body idle timeout for Antigravity/Gemini requests', 'L2_budget')

export interface AntigravityDriverDeps {
  clientSecret: () => string
  requestFn?: ProviderRequest
  pickAccount?: typeof pickAntigravityAccount
  resolveEgress?: typeof resolveAntigravityAccountEgressDispatcher
  freshToken?: (
    accountId: bigint,
    opts: { clientSecret: string; dispatcher?: Dispatcher; acceptLanguage?: string },
  ) => Promise<Buffer>
  reportOutcome?: typeof reportAntigravityOutcome
  reportModelOutcome?: typeof reportAntigravityModelOutcome
  modelCoolingUntil?: typeof antigravityModelCoolingUntil
  releaseInflightFn?: typeof releaseInflight
  selectGeminiApiKey?: (
    stickyKey: string,
    userId: bigint,
    excludeMemberId?: string,
  ) => Promise<{ memberId: string; apiKey: string } | null>
  now?: () => number
}

function deriveAntigravitySessionId(
  userId: bigint,
  apiKeyId: bigint | null,
  accountId: bigint,
): string {
  const hex = createHash('sha256')
    .update(`ext-ag:${userId.toString()}:${(apiKeyId ?? 0n).toString()}:${accountId.toString()}`)
    .digest('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`
}

async function readErrorBodyShort(
  body: AsyncIterable<Buffer | Uint8Array | string>,
): Promise<string> {
  const chunks: Buffer[] = []
  let total = 0
  try {
    for await (const chunk of body) {
      const buf = typeof chunk === 'string' ? Buffer.from(chunk) : Buffer.from(chunk)
      if (total + buf.length > 4096) {
        chunks.push(buf.subarray(0, Math.max(0, 4096 - total)))
        break
      }
      chunks.push(buf)
      total += buf.length
    }
  } catch {
    /* ignore stream read error on error body */
  }
  const text = Buffer.concat(chunks).toString('utf8').trim()
  try {
    const parsed = JSON.parse(text) as { error?: { message?: string } }
    if (typeof parsed?.error?.message === 'string' && parsed.error.message.trim()) {
      return parsed.error.message.trim().slice(0, 400)
    }
  } catch {
    /* non-JSON */
  }
  return text.slice(0, 400) || 'upstream error'
}

function mapHttpStatusToApiKeyOutcome(status: number, detail: string) {
  if (status === 429) return { kind: 'rate_limited' as const, retryAfterMs: null, detail }
  if (status === 401 || status === 403) return { kind: 'auth_invalid' as const, detail }
  if (status >= 500) return { kind: 'upstream_error' as const, detail: `http_${status}` }
  return { kind: 'client_error' as const, detail }
}

export function makeAntigravityDriver(deps: AntigravityDriverDeps) {
  const requestFn = providerTransport(deps.requestFn)
  const pickAccount = deps.pickAccount ?? pickAntigravityAccount
  const resolveEgress = deps.resolveEgress ?? resolveAntigravityAccountEgressDispatcher
  const freshToken =
    deps.freshToken ??
    ((
      accountId: bigint,
      opts: { clientSecret: string; dispatcher?: Dispatcher; acceptLanguage?: string },
    ) => getFreshAntigravityAccessToken(accountId, opts))
  const reportOutcome = deps.reportOutcome ?? reportAntigravityOutcome
  const reportModelOutcome = deps.reportModelOutcome ?? reportAntigravityModelOutcome
  const modelCoolingUntil = deps.modelCoolingUntil ?? antigravityModelCoolingUntil
  const releaseInflightFn = deps.releaseInflightFn ?? releaseInflight
  const nowFn = deps.now ?? Date.now

  /** Per-account cached cloudaicompanionProject from loadCodeAssist. */
  const projectCache = new Map<string, { project: string; expiresAt: number }>()

  async function resolveAccountProject(
    accountId: bigint,
    accessToken: string,
    dispatcher: Dispatcher,
    acceptLanguage: string,
  ): Promise<string | undefined> {
    const cacheKey = accountId.toString()
    const now = nowFn()
    const hit = projectCache.get(cacheKey)
    if (hit && hit.expiresAt > now) {
      return hit.project
    }
    try {
      const res = await requestFn(`${ANTIGRAVITY_QUOTA_BASE_URL}/v1internal:loadCodeAssist`, {
        method: 'POST',
        dispatcher,
        headers: {
          authorization: `Bearer ${accessToken}`,
          'content-type': 'application/json',
          accept: 'application/json',
          'user-agent': ANTIGRAVITY_QUOTA_USER_AGENT,
          'accept-language': acceptLanguage,
        },
        body: JSON.stringify({ metadata: { ideType: 'ANTIGRAVITY' } }),
        headersTimeout: LOAD_CODE_ASSIST_TIMEOUT_MS,
        bodyTimeout: LOAD_CODE_ASSIST_TIMEOUT_MS,
      })
      const text = await res.body.text()
      if (res.statusCode === 200) {
        const parsed = JSON.parse(text) as {
          cloudaicompanionProject?: string | { id?: string }
        }
        const p = parsed?.cloudaicompanionProject
        const project = typeof p === 'string' ? p : p?.id
        if (project) {
          projectCache.set(cacheKey, { project, expiresAt: now + PROJECT_CACHE_TTL_MS })
          return project
        }
      }
    } catch {
      /* best-effort; if cached value existed earlier it expired, proceed without project */
    }
    return undefined
  }

  return async function executeAntigravity(ctx: DriverExecutionContext): Promise<DriverResult> {
    // 1. Prefer official Gemini API key pool if configured
    const selectOfficialKey =
      deps.selectGeminiApiKey ??
      (async (stickyKey: string, userId: bigint, excludeMemberId?: string) => {
        if (!apiKeyPoolShouldQuery('gemini')) return null
        const picked = await selectApiKey('gemini', stickyKey, undefined, { userId, excludeMemberId })
        return picked ? { memberId: picked.memberId, apiKey: picked.apiKey } : null
      })

    let officialKey = await selectOfficialKey(
      `ext-gemini:u:${ctx.userId.toString()}`,
      ctx.userId,
    ).catch(() => null)

    const geminiBody = encodeToGeminiRequest(ctx.canonicalRequest, { includeThinkingConfig: true })

    if (officialKey) {
      const officialModel = ctx.publicModel
      const rpc = ctx.stream ? 'streamGenerateContent?alt=sse' : 'generateContent'
      const url = `${GEMINI_OFFICIAL_BASE_URL}/${encodeURIComponent(officialModel)}:${rpc}`
      try {
        const send = (key: string) => requestFn(url, {
          method: 'POST',
          dispatcher: directEgressDispatcher(),
          headers: {
            'x-goog-api-key': key,
            'content-type': 'application/json',
            accept: ctx.stream ? 'text/event-stream' : 'application/json',
            'user-agent': 'OpenClaude/5',
            'accept-language': 'en-US,en;q=0.9',
          },
          body: JSON.stringify(geminiBody),
          headersTimeout: UPSTREAM_HEADERS_TIMEOUT_MS,
          bodyTimeout: UPSTREAM_BODY_TIMEOUT_MS,
          signal: ctx.signal,
        })

        const res = await sendPoolRequest({
          first: officialKey, service: 'gemini', signal: ctx.signal, payload: ctx.rawBody, send,
          select: exclude => selectOfficialKey('ext-gemini:u:' + ctx.userId, ctx.userId, exclude),
          switched: next => { officialKey = next },
        })

        if (res.statusCode < 200 || res.statusCode >= 300) {
          const detail = await readErrorBodyShort(res.body)
          void reportApiKeyOutcome(
            officialKey.memberId,
            res.quotaRefusal ? {kind:'quota_exhausted',resetAt:null} : mapHttpStatusToApiKeyOutcome(res.statusCode, detail),
          )
          return {
            ok: false,
            status: res.statusCode === 429 ? 429 : res.statusCode >= 500 ? 502 : res.statusCode,
            code: res.statusCode === 429 ? 'UPSTREAM_RATE_LIMITED' : 'UPSTREAM_ERROR',
            message: detail,
            accountId: null,
          }
        }

        if (ctx.stream) {
          const inner = parseGeminiStream(res.body, ctx.publicModel, { unwrapV1Internal: false })
          async function* wrappedStream(): AsyncGenerator<CanonicalStreamEvent> {
            try {
              for await (const ev of inner) {
                yield ev
              }
              void reportApiKeyOutcome(officialKey!.memberId, { kind: 'success' })
            } catch (err) {
              void reportApiKeyOutcome(officialKey!.memberId, {
                kind: 'network',
                detail: err instanceof Error ? err.message : String(err),
              })
              throw err
            }
          }
          return {
            ok: true,
            mode: 'canonical_stream',
            events: wrappedStream(),
            accountId: null,
            upstreamProtocol: 'gemini',
          }
        }

        const json = (await res.body.json()) as Record<string, unknown>
        void reportApiKeyOutcome(officialKey.memberId, { kind: 'success' })
        return {
          ok: true,
          mode: 'canonical_response',
          response: parseGeminiJson(json, ctx.publicModel, { unwrapV1Internal: false }),
          accountId: null,
          upstreamProtocol: 'gemini',
        }
      } catch (err) {
        void reportApiKeyOutcome(officialKey.memberId, {
          kind: 'network',
          detail: err instanceof Error ? err.message : String(err),
        })
        return {
          ok: false,
          status: 502,
          code: 'UPSTREAM_NETWORK_ERROR',
          message: err instanceof Error ? err.message : 'Gemini upstream request failed',
          accountId: null,
        }
      }
    }

    // 2. Antigravity OAuth account pool
    const clientSecret = deps.clientSecret()
    if (!clientSecret) {
      return {
        ok: false,
        status: 503,
        code: 'ANTIGRAVITY_NOT_CONFIGURED',
        message: 'Antigravity OAuth backend is not configured',
      }
    }

    const picked = await pickAccount({
      userId: ctx.userId,
      modelId: ctx.canonicalModel,
      reserveToken: ctx.requestId,
      skip: async (aid) =>
        (await modelCoolingUntil(aid, ctx.canonicalModel).catch(() => null)) !== null,
    })
    if (!picked) {
      return {
        ok: false,
        status: 503,
        code: 'UPSTREAM_POOL_UNAVAILABLE',
        message: 'No available account for this model right now; please retry shortly',
      }
    }

    return runAccount(ctx, picked.accountId, clientSecret, geminiBody, 0)
  }

  async function runAccount(ctx: DriverExecutionContext, accountId: bigint, clientSecret: string,
    geminiBody: ReturnType<typeof encodeToGeminiRequest>, attempt: number): Promise<DriverResult> {
    let released = false
    const releaseSlot = (): void => {
      if (released) return
      released = true
      releaseInflightFn(ctx.requestId)
    }

    try {
      let egress: Awaited<ReturnType<typeof resolveAntigravityAccountEgressDispatcher>>
      try {
        egress = await resolveEgress(accountId)
      } catch (err) {
        releaseSlot()
        const code = err instanceof AntigravityEgressError ? err.code : 'egress_error'
        ctx.logger?.warn('external_antigravity_egress_failed', {
          accountId: accountId.toString(),
          code,
        })
        return {
          ok: false,
          status: 503,
          code: 'UPSTREAM_EGRESS_UNAVAILABLE',
          message: 'Upstream account egress is temporarily unavailable',
          accountId,
        }
      }

      let accessToken: string
      try {
        const tokenBuf = await freshToken(accountId, {
          clientSecret,
          dispatcher: egress.dispatcher,
          acceptLanguage: egress.acceptLanguage,
        })
        accessToken = tokenBuf.toString('utf8')
        tokenBuf.fill(0)
      } catch (err) {
        releaseSlot()
        if (err instanceof AntigravityOAuthError && err.authInvalid) {
          void reportOutcome(accountId, { kind: 'auth_invalid' }, err.message).catch(() => {})
        } else {
          void reportOutcome(
            accountId,
            { kind: 'network' },
            err instanceof Error ? err.message : String(err),
          ).catch(() => {})
        }
        return {
          ok: false,
          status: 503,
          code: 'UPSTREAM_AUTH_UNAVAILABLE',
          message: 'Upstream account authentication failed; please retry',
          accountId,
        }
      }

      const project = await resolveAccountProject(
        accountId,
        accessToken,
        egress.dispatcher,
        egress.acceptLanguage,
      )

      if (attempt > 0 && !project) {
        releaseSlot()
        return {ok:false, status:503, code:'UPSTREAM_AUTH_UNAVAILABLE', message:'Account project unavailable', accountId}
      }
      ctx.signal?.throwIfAborted()
      const upstreamModel =
        antigravityCliModelId(ctx.canonicalModel, ctx.canonicalRequest.thinking?.effort) ??
        ctx.upstreamModel

      const sessionId = deriveAntigravitySessionId(ctx.userId, ctx.apiKeyId, accountId)
      const envelope = wrapGeminiV1InternalEnvelope(geminiBody, {
        upstreamModel,
        ...(project ? { project } : {}),
        sessionId,
        requestType: 'agent',
      })

      const url = `${ANTIGRAVITY_QUOTA_BASE_URL}/v1internal:streamGenerateContent?alt=sse`

      const res = await requestFn(url, {
        method: 'POST',
        dispatcher: egress.dispatcher,
        headers: {
          authorization: `Bearer ${accessToken}`,
          'content-type': 'application/json',
          accept: 'text/event-stream',
          'user-agent': ANTIGRAVITY_QUOTA_USER_AGENT,
          'accept-language': egress.acceptLanguage,
        },
        body: JSON.stringify(envelope),
        headersTimeout: UPSTREAM_HEADERS_TIMEOUT_MS,
        bodyTimeout: UPSTREAM_BODY_TIMEOUT_MS,
        signal: ctx.signal,
      })

      if (res.statusCode < 200 || res.statusCode >= 300) {
        const refused = await inspectExternalQuota(ctx, res, attempt)
        const detail = await readErrorBodyShort(refused.body)
        const outcome = classifyAntigravityUpstream(
          res.statusCode,
          res.headers as Record<string, string | string[] | undefined>,
          nowFn(),
        )
        if (res.statusCode >= 500) {
          void reportOutcome(accountId, { kind: 'model_unavailable' }, detail).catch(() => {})
          void reportModelOutcome(accountId, ctx.canonicalModel, false).catch(() => {})
        } else {
          const outcomeDetail =
            !refused.quota && res.statusCode === 403 && outcome.kind === 'auth_invalid'
              ? formatAntigravity403ErrorSummary({
                  rpc: 'streamGenerateContent',
                  reason: extractSanitizedAntigravityReason(detail, 403),
                })
              : detail
          void reportOutcome(
            accountId,
            refused.quota ? { kind: 'quota_exhausted', resetAt: null } : outcome,
            outcomeDetail,
          ).catch(() => {})
        }
        releaseSlot()
        if (refused.retry && !ctx.signal?.aborted) {
          const next = await pickAccount({
            userId:ctx.userId, modelId:ctx.canonicalModel, reserveToken:ctx.requestId, handoff:true,
            skip:async id => id === accountId || (await modelCoolingUntil(id, ctx.canonicalModel)) !== null,
          }).catch(() => null)
          if (next) {
            if (next.accountId !== accountId && !ctx.signal?.aborted) {
              return runAccount(ctx, next.accountId, clientSecret, geminiBody, 1)
            }
            releaseInflightFn(ctx.requestId)
          }
        }
        const retryAfterSec =
          outcome.kind === 'rate_limited' && outcome.retryAfterMs !== null
            ? Math.max(1, Math.ceil(outcome.retryAfterMs / 1000))
            : undefined
        return {
          ok: false,
          status: res.statusCode === 429 ? 429 : res.statusCode >= 500 ? 502 : res.statusCode,
          code: res.statusCode === 429 ? 'UPSTREAM_RATE_LIMITED' : 'UPSTREAM_ERROR',
          message: detail,
          accountId,
          ...(retryAfterSec !== undefined ? { retryAfterSec } : {}),
        }
      }

      const inner = parseGeminiStream(res.body, ctx.publicModel, { unwrapV1Internal: true })
      async function* wrappedStream(): AsyncGenerator<CanonicalStreamEvent> {
        let succeeded = false
        try {
          for await (const ev of inner) {
            yield ev
          }
          succeeded = true
        } finally {
          releaseSlot()
          if (succeeded) {
            void reportOutcome(accountId, { kind: 'success' }, null).catch(() => {})
            void reportModelOutcome(accountId, ctx.canonicalModel, true).catch(() => {})
          } else {
            void reportOutcome(accountId, { kind: 'network' }, 'stream_interrupted').catch(() => {})
          }
        }
      }
      return {
        ok: true,
        mode: 'canonical_stream',
        events: wrappedStream(),
        accountId,
        upstreamProtocol: 'gemini',
        cleanup: releaseSlot,
      }
    } catch (err) {
      releaseSlot()
      void reportOutcome(
        accountId,
        { kind: 'network' },
        err instanceof Error ? err.message : String(err),
      ).catch(() => {})
      return {
        ok: false,
        status: 502,
        code: 'UPSTREAM_NETWORK_ERROR',
        message: err instanceof Error ? err.message : 'Antigravity upstream request failed',
        accountId,
      }
    }
  }
}
