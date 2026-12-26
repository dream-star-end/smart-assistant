/**
 * Stateless external Developer API driver for OpenAI / Codex models.
 *
 * Routing priority:
 *   1. Official `pool_api_keys(service='openai')` if configured (hits `https://api.openai.com/v1/*`).
 *   2. Codex OAuth pool (`claude_accounts(provider='codex')`):
 *      - `pickCodexAccountForBinding(codexBindingAffinityKey(userId))`
 *      - `getCodexTokenSnapshot(accountId)` + `extractChatGptAccountId(token)`
 *      - `resolveCodexAccountEgressDispatcher(accountId)` (fail-closed per-account proxy + region-aligned acceptLanguage)
 *      - `buildExternalCodexHeaders(...)` (zero-trust fixed codex_cli_rs UA, proxy-aligned Accept-Language, gateway-derived sessionId)
 *      - `POST https://chatgpt.com/backend-api/codex/responses` (`store: false`, `stream: true`)
 *      - Reports outcomes back to `AccountHealthTracker` (`applyOutcome`).
 */

import { createHash } from 'node:crypto'
import { sendPoolRequest } from '../../poolHandoff.js'
import { inspectExternalQuota } from './quotaHandoff.js'
import { providerTransport, type ProviderRequest } from '../../upstreamTransport.js'
import {
  apiKeyPoolShouldQuery,
  reportApiKeyOutcome,
  selectApiKey,
} from '../../../../account-pool/apiKeyPool.js'
import {
  CodexEgressError,
  resolveCodexAccountEgressDispatcher,
} from '../../../../account-pool/codexEgress.js'
import type { AccountHealthTracker } from '../../../../account-pool/health.js'
import {
  DEFAULT_REFRESH_SKEW_MS,
  refreshCodexAccountToken,
} from '../../../../account-pool/refresh.js'
import { query } from '../../../../db/queries.js'
import { getCodexAccountRuntimeChannel } from '../../../../configRegistry/runtimeChannel.js'
import { pickCodexAccountForBinding } from '../../../../account-pool/scheduler.js'
import { getCodexTokenSnapshot } from '../../../../account-pool/store.js'
import { extractChatGptAccountId } from '../../../../codex-auth/extractAccountId.js'
import { zeroBuffer } from '../../../../crypto/keys.js'
import { codexBindingAffinityKey } from '../../../../configRegistry/runtimeChannel.js'
import { buildExternalCodexHeaders } from '../../upstreamCodexHeaders.js'
import {
  type CanonicalStreamEvent,
  encodeToOpenAiChatRequest,
  encodeToOpenAiResponsesRequest,
  parseOpenAiChatJson,
  parseOpenAiChatStream,
  parseOpenAiResponsesJson,
  parseOpenAiResponsesStream,
} from '../../canonicalIr/index.js'
import type { DriverExecutionContext, DriverResult } from './types.js'

const OPENAI_OFFICIAL_BASE_URL = 'https://api.openai.com/v1'
const CODEX_BACKEND_RESPONSES_URL = 'https://chatgpt.com/backend-api/codex/responses'
const UPSTREAM_HEADERS_TIMEOUT_MS = 120_000
const UPSTREAM_BODY_TIMEOUT_MS = 300_000

export interface CodexDriverDeps {
  healthTracker?: Pick<AccountHealthTracker, 'onSuccess' | 'applyOutcome'>
  requestFn?: ProviderRequest
  pickAccount?: (userId: bigint) => Promise<bigint | null>
  pickAlternative?: (ctx: DriverExecutionContext, prior: bigint) => Promise<bigint | null>
  getTokenSnapshot?: typeof getCodexTokenSnapshot
  refreshAccountToken?: typeof refreshCodexAccountToken
  now?: () => number
  resolveEgress?: typeof resolveCodexAccountEgressDispatcher
  selectOpenAiApiKey?: (
    stickyKey: string,
    userId: bigint,
    excludeMemberId?: string,
  ) => Promise<{ memberId: string; apiKey: string } | null>
}

function deriveCodexSessionId(userId: bigint, apiKeyId: bigint | null, accountId: bigint): string {
  const hex = createHash('sha256')
    .update(`ext-codex:${userId.toString()}:${(apiKeyId ?? 0n).toString()}:${accountId.toString()}`)
    .digest('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`
}

function headersToRecord(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {}
  headers.forEach((value, key) => {
    out[key] = value
  })
  return out
}

function parseRetryAfterSec(value: string | string[] | undefined): number | undefined {
  const raw = Array.isArray(value) ? value[0] : value
  if (!raw) return undefined
  const trimmed = raw.trim()
  if (/^\d+$/.test(trimmed)) return Math.max(1, Number(trimmed))
  const ms = Date.parse(trimmed) - Date.now()
  return Number.isFinite(ms) && ms > 0 ? Math.max(1, Math.ceil(ms / 1000)) : undefined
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
    /* ignore */
  }
  const text = Buffer.concat(chunks).toString('utf8').trim()
  try {
    const parsed = JSON.parse(text) as { error?: { message?: string } | string; detail?: string }
    if (typeof parsed?.error === 'object' && typeof parsed.error?.message === 'string') {
      return parsed.error.message.trim().slice(0, 400)
    }
    if (typeof parsed?.error === 'string') return parsed.error.trim().slice(0, 400)
    if (typeof parsed?.detail === 'string') return parsed.detail.trim().slice(0, 400)
  } catch {
    /* non-JSON */
  }
  return text.slice(0, 400) || 'upstream error'
}

function mapStatusToPoolOutcome(status: number, detail: string, retryAfterSec?: number) {
  if (status === 429) {
    return {
      kind: 'rate_limited' as const,
      retryAfterMs: retryAfterSec !== undefined ? retryAfterSec * 1000 : null,
      detail,
    }
  }
  if (status === 401 || status === 403) {
    return { kind: 'auth_invalid' as const, detail }
  }
  if (status >= 500) {
    return { kind: 'upstream_error' as const, detail: `http_${status}` }
  }
  return { kind: 'client_error' as const, detail }
}

async function pickSameGroup(ctx: DriverExecutionContext, prior: bigint): Promise<bigint | null> {
  const result = await query<{group_id: string}>(
    `SELECT a.group_id::text AS group_id FROM claude_accounts a
       JOIN account_groups g ON g.id = a.group_id AND g.enabled AND g.kind = 'official_oauth'
       JOIN account_group_models m ON m.group_id = g.id
      WHERE a.id = $1 AND a.provider = 'codex' AND g.provider = a.provider
        AND a.runtime_channel = $2 AND m.model_id = $3`,
    [String(prior), getCodexAccountRuntimeChannel(), ctx.canonicalModel],
  )
  const groupId = result.rows[0]?.group_id
  if (!groupId) return null
  return (await pickCodexAccountForBinding(codexBindingAffinityKey(ctx.userId), {
    groupId, excludeAccountId: prior,
  }))?.account_id ?? null
}

export function makeCodexDriver(deps: CodexDriverDeps = {}) {
  const requestFn = providerTransport(deps.requestFn)
  const pickAccount =
    deps.pickAccount ??
    (async (userId: bigint) =>
      (await pickCodexAccountForBinding(codexBindingAffinityKey(userId)))?.account_id ?? null)
  const getTokenSnapshot = deps.getTokenSnapshot ?? getCodexTokenSnapshot
  const refreshAccountToken = deps.refreshAccountToken ?? refreshCodexAccountToken
  const nowFn = deps.now ?? (() => Date.now())
  const resolveEgress = deps.resolveEgress ?? resolveCodexAccountEgressDispatcher

  return async function executeCodex(ctx: DriverExecutionContext): Promise<DriverResult> {
    // 1. Prefer official OpenAI API key pool if configured
    const selectOfficialKey =
      deps.selectOpenAiApiKey ??
      (async (stickyKey: string, userId: bigint, excludeMemberId?: string) => {
        if (!apiKeyPoolShouldQuery('openai')) return null
        const picked = await selectApiKey('openai', stickyKey, undefined, { userId, excludeMemberId })
        return picked ? { memberId: picked.memberId, apiKey: picked.apiKey } : null
      })

    let officialKey = await selectOfficialKey(
      `ext-openai:u:${ctx.userId.toString()}`,
      ctx.userId,
    ).catch(() => null)

    if (officialKey) {
      const useChat = ctx.inboundProtocol === 'openai_chat'
      const url = useChat
        ? `${OPENAI_OFFICIAL_BASE_URL}/chat/completions`
        : `${OPENAI_OFFICIAL_BASE_URL}/responses`
      const bodyPayload = useChat
        ? encodeToOpenAiChatRequest(ctx.canonicalRequest, ctx.upstreamModel, { stream: ctx.stream })
        : encodeToOpenAiResponsesRequest(ctx.canonicalRequest, ctx.upstreamModel, {
            codexBackend: false,
            stream: ctx.stream,
          })
      try {
        const send = (key: string) => requestFn(url, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${key}`,
            'content-type': 'application/json',
            accept: ctx.stream ? 'text/event-stream' : 'application/json',
            'accept-encoding': 'identity',
            'accept-language': 'en-US,en;q=0.9',
            'user-agent': 'OpenClaude/5',
          },
          body: JSON.stringify(bodyPayload),
          headersTimeout: UPSTREAM_HEADERS_TIMEOUT_MS,
          bodyTimeout: UPSTREAM_BODY_TIMEOUT_MS,
          signal: ctx.signal,
        })

        const res = await sendPoolRequest({
          first: officialKey, service: 'openai', signal: ctx.signal, payload: ctx.rawBody, send,
          select: exclude => selectOfficialKey('ext-openai:u:' + ctx.userId, ctx.userId, exclude),
          switched: next => { officialKey = next },
        })

        if (res.statusCode < 200 || res.statusCode >= 300) {
          const detail = await readErrorBodyShort(res.body)
          const retryAfterSec = parseRetryAfterSec(
            res.headers['retry-after'] as string | string[] | undefined,
          )
          void reportApiKeyOutcome(
            officialKey.memberId,
            res.quotaRefusal ? {kind:'quota_exhausted',resetAt:null} : mapStatusToPoolOutcome(res.statusCode, detail, retryAfterSec),
          )
          return {
            ok: false,
            status: res.statusCode === 429 ? 429 : res.statusCode >= 500 ? 502 : res.statusCode,
            code: res.statusCode === 429 ? 'UPSTREAM_RATE_LIMITED' : 'UPSTREAM_ERROR',
            message: detail,
            accountId: null,
            ...(retryAfterSec !== undefined ? { retryAfterSec } : {}),
          }
        }

        if (ctx.stream) {
          const inner = useChat
            ? parseOpenAiChatStream(res.body, ctx.publicModel)
            : parseOpenAiResponsesStream(res.body, ctx.publicModel)
          async function* wrapped(): AsyncGenerator<CanonicalStreamEvent> {
            try {
              for await (const ev of inner) yield ev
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
            events: wrapped(),
            accountId: null,
            upstreamProtocol: useChat ? 'openai_chat' : 'openai_responses',
          }
        }

        const json = (await res.body.json()) as Record<string, unknown>
        void reportApiKeyOutcome(officialKey.memberId, { kind: 'success' })
        return {
          ok: true,
          mode: 'canonical_response',
          response: useChat
            ? parseOpenAiChatJson(json, ctx.publicModel)
            : parseOpenAiResponsesJson(json, ctx.publicModel),
          accountId: null,
          upstreamProtocol: useChat ? 'openai_chat' : 'openai_responses',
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
          message: err instanceof Error ? err.message : 'OpenAI upstream request failed',
          accountId: null,
        }
      }
    }

    // 2. Codex OAuth account pool (`claude_accounts(provider='codex')`)
    const first = await pickAccount(ctx.userId)
    if (first === null) {
      return {
        ok: false,
        status: 503,
        code: 'UPSTREAM_POOL_UNAVAILABLE',
        message: 'No active Codex account available right now; please retry shortly',
      }
    }

    return runAccount(ctx, first, 0)
  }

  async function runAccount(ctx: DriverExecutionContext, accountId: bigint, attempt: number): Promise<DriverResult> {
    let egress: Awaited<ReturnType<typeof resolveCodexAccountEgressDispatcher>>
    try {
      egress = await resolveEgress(accountId)
    } catch (err) {
      const code = err instanceof CodexEgressError ? err.code : 'egress_error'
      ctx.logger?.warn('external_codex_egress_failed', {
        accountId: accountId.toString(),
        code,
      })
      return {
        ok: false,
        status: 503,
        code: 'UPSTREAM_EGRESS_UNAVAILABLE',
        message: 'Upstream Codex egress proxy is temporarily unavailable',
        accountId,
      }
    }

    let snap = await getTokenSnapshot(accountId)
    if (!snap) {
      return {
        ok: false,
        status: 503,
        code: 'UPSTREAM_AUTH_UNAVAILABLE',
        message: 'Codex account credentials unavailable',
        accountId,
      }
    }
    const needsRefresh =
      snap.expires_at !== null &&
      snap.expires_at.getTime() <= nowFn() + DEFAULT_REFRESH_SKEW_MS &&
      snap.refresh !== null &&
      snap.refresh.length > 0
    if (needsRefresh) {
      zeroBuffer(snap.token)
      if (snap.refresh) zeroBuffer(snap.refresh)
      try {
        const refreshed = await refreshAccountToken(accountId)
        zeroBuffer(refreshed.token)
        if (refreshed.refresh) zeroBuffer(refreshed.refresh)
      } catch (err) {
        ctx.logger?.warn('external_codex_token_refresh_failed', {
          accountId: accountId.toString(),
          err: err instanceof Error ? err.message : String(err),
        })
        return {
          ok: false,
          status: 503,
          code: 'UPSTREAM_AUTH_UNAVAILABLE',
          message: 'Codex account token refresh failed; please retry',
          accountId,
        }
      }
      snap = await getTokenSnapshot(accountId)
      if (!snap) {
        return {
          ok: false,
          status: 503,
          code: 'UPSTREAM_AUTH_UNAVAILABLE',
          message: 'Codex account credentials unavailable after refresh',
          accountId,
        }
      }
    }
    let accessToken = ''
    try {
      accessToken = snap.token.toString('utf8')
    } finally {
      zeroBuffer(snap.token)
      if (snap.refresh) zeroBuffer(snap.refresh)
    }
    const chatgptAccountId = extractChatGptAccountId(accessToken)
    const sessionId = deriveCodexSessionId(ctx.userId, ctx.apiKeyId, accountId)

    // Zero-trust header synthesis (never copies caller headers!)
    const headers = buildExternalCodexHeaders({
      upstreamAuth: `Bearer ${accessToken}`,
      chatgptAccountId,
      acceptLanguage: egress.acceptLanguage ?? 'en-US,en;q=0.9',
      sessionId,
    })
    headers.set('accept', 'text/event-stream')
    headers.set('content-type', 'application/json')

    // ChatGPT Codex backend requires store: false & stream: true (non-stream clients aggregate in handler.ts)
    const codexBody = encodeToOpenAiResponsesRequest(ctx.canonicalRequest, ctx.upstreamModel, {
      codexBackend: true,
      stream: true,
      instructionsFallback: 'You are a helpful assistant.',
    })
    codexBody.parallel_tool_calls = true
    codexBody.prompt_cache_key = sessionId
    codexBody.include = ['reasoning.encrypted_content']

    try {
      ctx.signal?.throwIfAborted()
      const res = await requestFn(CODEX_BACKEND_RESPONSES_URL, {
        method: 'POST',
        dispatcher: egress.dispatcher,
        headers: headersToRecord(headers),
        body: JSON.stringify(codexBody),
        headersTimeout: UPSTREAM_HEADERS_TIMEOUT_MS,
        bodyTimeout: UPSTREAM_BODY_TIMEOUT_MS,
        signal: ctx.signal,
      })

      if (res.statusCode < 200 || res.statusCode >= 300) {
        const refused = await inspectExternalQuota(ctx, res, attempt)
        const detail = await readErrorBodyShort(refused.body)
        const retryAfterSec = parseRetryAfterSec(res.headers['retry-after'] as string | string[] | undefined)
        if (deps.healthTracker && res.statusCode !== 400) {
          void deps.healthTracker.applyOutcome(accountId, refused.quota
            ? {kind:'quota_exhausted',resetAt:null}
            : mapStatusToPoolOutcome(res.statusCode, detail, retryAfterSec)).catch(() => {})
        }
        // Do not escape a caller-pinned director account or switch to paid API keys.
        const select = deps.pickAlternative ?? (deps.pickAccount ? undefined : pickSameGroup)
        if (refused.retry && select && !ctx.signal?.aborted) {
          const next = await select(ctx, accountId).catch(() => null)
          if (next && next !== accountId && !ctx.signal?.aborted) return runAccount(ctx, next, 1)
        }
        return {
          ok: false,
          status: res.statusCode === 429 ? 429 : res.statusCode >= 500 ? 502 : res.statusCode,
          code: res.statusCode === 429 ? 'UPSTREAM_RATE_LIMITED' : 'UPSTREAM_ERROR',
          message: detail,
          accountId,
          ...(retryAfterSec !== undefined ? { retryAfterSec } : {}),
        }
      }

      const resolvedAccountId = accountId
      const inner = parseOpenAiResponsesStream(res.body, ctx.publicModel)
      async function* wrappedStream(): AsyncGenerator<CanonicalStreamEvent> {
        let succeeded = false
        try {
          for await (const ev of inner) {
            yield ev
          }
          succeeded = true
        } finally {
          if (deps.healthTracker) {
            if (succeeded) {
              void deps.healthTracker.onSuccess(resolvedAccountId).catch(() => {})
            } else {
              void deps.healthTracker
                .applyOutcome(resolvedAccountId, { kind: 'network', detail: 'stream_interrupted' })
                .catch(() => {})
            }
          }
        }
      }

      return {
        ok: true,
        mode: 'canonical_stream',
        events: wrappedStream(),
        accountId,
        upstreamProtocol: 'openai_responses',
      }
    } catch (err) {
      if (deps.healthTracker) {
        void deps.healthTracker
          .applyOutcome(accountId, {
            kind: 'network',
            detail: err instanceof Error ? err.message : String(err),
          })
          .catch(() => {})
      }
      return {
        ok: false,
        status: 502,
        code: 'UPSTREAM_NETWORK_ERROR',
        message: err instanceof Error ? err.message : 'Codex upstream request failed',
        accountId,
      }
    }
  }
}
