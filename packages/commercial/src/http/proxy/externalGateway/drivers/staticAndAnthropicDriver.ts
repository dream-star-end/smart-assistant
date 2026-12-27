/**
 * Stateless external Developer API driver for:
 *   - Static key providers: `minimax`, `moonshot`, `opencodego` (Anthropic + OpenAI Chat +
 *     OpenAI Responses + Gemini wire formats, always injecting `x-opencode-session` UUID),
 *     `deepseek`, `scnet`, `ark`, `kimi`, `ark-k3`, `bailian`.
 *   - Official `pool_api_keys(service='anthropic')` for Claude models.
 *
 * Security invariant: EXPLICITLY BLOCKS direct external access to `claude_accounts(provider='claude')`
 * OAuth pool! If a Claude model has no official `pool_api_keys(service='anthropic')` key configured,
 * fails closed with 503 `ANTHROPIC_API_KEY_POOL_REQUIRED`.
 */

import { createHash } from 'node:crypto'
import {
  type StaticKeyProviderSpec,
  type StaticProviderId,
  type StaticProviderKeys,
  findRouteProviderForModel,
  getStaticProvider,
  isOpenCodeGoChatUpstream,
  isOpenCodeGoResponsesUpstream,
  staticProviderOutputConfigEfforts,
} from '@openclaude/protocol'
import { providerTransport, type ProviderRequest } from '../../upstreamTransport.js'
import { sendPoolRequest, type KeyMember } from '../../poolHandoff.js'
import {
  apiKeyPoolHasMembers,
  apiKeyPoolShouldQuery,
  reportApiKeyOutcome,
  selectApiKey,
} from '../../../../account-pool/apiKeyPool.js'
import { directEgressDispatcher } from '../../../../account-pool/egressDispatcher.js'
import {
  type CanonicalRequest,
  type CanonicalStreamEvent,
  encodeToAnthropicRequest,
  encodeToGeminiRequest,
  encodeToOpenAiChatRequest,
  encodeToOpenAiResponsesRequest,
  parseAnthropicJson,
  parseAnthropicStream,
  parseGeminiJson,
  parseGeminiStream,
  parseOpenAiChatJson,
  parseOpenAiChatStream,
  parseOpenAiResponsesJson,
  parseOpenAiResponsesStream,
} from '../../canonicalIr/index.js'
import { GEMINI_GO_MODEL } from '../../geminiGoBridge.js'
import { OPENAI_CHAT_GO_ENDPOINT, OPENAI_CHAT_GO_MAX_TOKENS } from '../../openAiChatGoBridge.js'
import {
  OPENAI_RESPONSES_GO_ENDPOINT,
  OPENAI_RESPONSES_GO_MAX_TOKENS,
} from '../../openAiResponsesGoBridge.js'
import { STATIC_PROVIDER_META } from '../../staticProviderMeta.js'
import type { DriverExecutionContext, DriverResult } from './types.js'

const ANTHROPIC_OFFICIAL_ENDPOINT = 'https://api.anthropic.com/v1/messages'
const OPENCODE_GO_GEMINI_BASE = 'https://opencode.ai/inference/go/v1/models'
const STATIC_DEFAULT_USER_AGENT = 'OpenClaude/5'
const STATIC_DEFAULT_ACCEPT_LANGUAGE = 'en-US,en;q=0.9'
const OPENCODE_GO_GEMINI_USER_AGENT = 'OpenClaude/5 GeminiGo'
const OPENCODE_GO_CHAT_USER_AGENT = 'OpenClaude/5 OpenCodeGoChat'
const OPENCODE_GO_RESPONSES_USER_AGENT = 'OpenClaude/5 OpenCodeGoResponses'
const UPSTREAM_HEADERS_TIMEOUT_MS = 120_000
const UPSTREAM_BODY_TIMEOUT_MS = 300_000

export interface StaticAndAnthropicDriverDeps {
  staticProviderKeys: StaticProviderKeys
  requestFn?: ProviderRequest
  selectPoolApiKey?: (
    service: string,
    stickyKey: string,
    userId: bigint,
    excludeMemberId?: string,
  ) => Promise<{ memberId: string; apiKey: string } | null>
  poolHasMembers?: (service: string) => boolean
}

function isStaticProviderId(id: string | null): id is StaticProviderId {
  return id !== null && Object.prototype.hasOwnProperty.call(STATIC_PROVIDER_META, id)
}

function mapStatusToPoolOutcome(status: number, detail: string) {
  if (status === 429) return { kind: 'rate_limited' as const, retryAfterMs: null, detail }
  if (status === 401 || status === 403) return { kind: 'auth_invalid' as const, detail }
  if (status >= 500) return { kind: 'upstream_error' as const, detail: `http_${status}` }
  return { kind: 'client_error' as const, detail }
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
    const parsed = JSON.parse(text) as { error?: { message?: string } | string }
    if (typeof parsed?.error === 'object' && typeof parsed.error?.message === 'string') {
      return parsed.error.message.trim().slice(0, 400)
    }
    if (typeof parsed?.error === 'string') return parsed.error.trim().slice(0, 400)
  } catch {
    /* non-JSON */
  }
  return text.slice(0, 400) || 'upstream error'
}

function deriveStaticSessionId(
  userId: bigint,
  apiKeyId: bigint | null,
  providerId: string,
  publicModel: string,
): string {
  const hex = createHash('sha256')
    .update(
      `ext-static:${userId.toString()}:${(apiKeyId ?? 0n).toString()}:${providerId}:${publicModel}`,
    )
    .digest('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`
}

function filterCanonicalThinkingForStaticProvider(
  req: CanonicalRequest,
  spec: StaticKeyProviderSpec,
  upstreamModel: string,
): CanonicalRequest {
  const allowedEfforts = staticProviderOutputConfigEfforts(spec, upstreamModel)
  if (allowedEfforts === null || !req.thinking) return req

  if (allowedEfforts.length === 0) {
    return { ...req, thinking: undefined }
  }

  if (!req.thinking.enabled) return req

  if (req.thinking.effort !== undefined) {
    if (allowedEfforts.includes(req.thinking.effort)) {
      return req
    }
    if (req.thinking.budgetTokens !== undefined) {
      return {
        ...req,
        thinking: { enabled: req.thinking.enabled, budgetTokens: req.thinking.budgetTokens },
      }
    }
    return { ...req, thinking: undefined }
  }

  return req
}

function applyStaticProviderAnthropicSanitization(
  body: Record<string, unknown>,
  spec: StaticKeyProviderSpec,
  upstreamModel: string,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...body, model: upstreamModel }

  // Strip provider-disallowed fields
  const allowedEfforts = staticProviderOutputConfigEfforts(spec, upstreamModel)
  for (const field of spec.stripBodyFields) {
    if (field === 'output_config' && allowedEfforts && allowedEfforts.length > 0) {
      continue
    }
    delete out[field]
  }

  // Filter output_config.effort against provider/model allowlist
  if (allowedEfforts !== null) {
    if (allowedEfforts.length === 0) {
      out.output_config = undefined
    } else if (
      out.output_config &&
      typeof out.output_config === 'object' &&
      !Array.isArray(out.output_config)
    ) {
      const effort = (out.output_config as { effort?: unknown }).effort
      if (typeof effort === 'string' && allowedEfforts.includes(effort)) {
        out.output_config = { effort }
      } else {
        out.output_config = undefined
      }
    }
  }

  // Strip disabled thinking when upstream rejects thinking:{type:'disabled'}
  const lowerUpstream = upstreamModel.toLowerCase()
  const mustStripDisabled =
    spec.stripDisabledThinking === true ||
    (spec.stripDisabledThinkingModels?.some((m) => m.toLowerCase() === lowerUpstream) ?? false)
  if (
    mustStripDisabled &&
    out.thinking &&
    typeof out.thinking === 'object' &&
    (out.thinking as { type?: unknown }).type === 'disabled'
  ) {
    out.thinking = undefined
  }

  return out
}

export function makeStaticAndAnthropicDriver(deps: StaticAndAnthropicDriverDeps) {
  const requestFn = providerTransport(deps.requestFn)
  const poolHasMembers = deps.poolHasMembers ?? apiKeyPoolHasMembers
  const selectPoolApiKey =
    deps.selectPoolApiKey ??
    (async (service: string, stickyKey: string, userId: bigint, excludeMemberId?: string) => {
      if (!apiKeyPoolShouldQuery(service)) return null
      const picked = await selectApiKey(service, stickyKey, undefined, { userId, excludeMemberId })
      return picked ? { memberId: picked.memberId, apiKey: picked.apiKey } : null
    })

  async function resolveStaticKey(
    providerId: StaticProviderId,
    userId: bigint,
  ): Promise<{ apiKey: string; memberId: string | null } | null> {
    const pooled = await selectPoolApiKey(
      providerId,
      `ext-${providerId}:u:${userId.toString()}`,
      userId,
    ).catch(() => null)
    if (pooled) {
      return { apiKey: pooled.apiKey, memberId: pooled.memberId }
    }
    if (poolHasMembers(providerId)) {
      // Pool is authoritative when it has members (all cooling/disabled → fail closed)
      return null
    }
    const envKey = deps.staticProviderKeys[providerId]
    if (typeof envKey === 'string' && envKey.trim().length > 0) {
      return { apiKey: envKey.trim(), memberId: null }
    }
    return null
  }

  return async function executeStaticOrAnthropic(
    ctx: DriverExecutionContext,
  ): Promise<DriverResult> {
    // Resolve static provider spec
    let spec: StaticKeyProviderSpec | undefined
    if (isStaticProviderId(ctx.providerId)) {
      spec = getStaticProvider(ctx.providerId)
    } else {
      spec = findRouteProviderForModel(ctx.canonicalModel)
    }

    const service = spec?.id ?? 'anthropic'
    const dispatchUpstream = (opts: Parameters<typeof sendPrepared>[0]) =>
      sendPrepared(opts, service, ctx, exclude => selectPoolApiKey(
        service, 'ext-' + service + ':u:' + ctx.userId, ctx.userId, exclude,
      ))

    // Explicitly block direct external access to Claude OAuth pool!
    if (!spec) {
      const anthropicKey = await selectPoolApiKey(
        'anthropic',
        `ext-anthropic:u:${ctx.userId.toString()}`,
        ctx.userId,
      ).catch(() => null)

      if (!anthropicKey) {
        return {
          ok: false,
          status: 503,
          code: 'ANTHROPIC_API_KEY_POOL_REQUIRED',
          message:
            'Direct external access to the Claude OAuth account pool is blocked; configure an official Anthropic API key pool member to serve this model',
        }
      }

      const bodyPayload = encodeToAnthropicRequest(ctx.canonicalRequest, ctx.upstreamModel, {
        stream: ctx.stream,
        defaultMaxTokens: 8192,
        allowXhighEffort: false,
      })

      return dispatchUpstream({
        requestFn,
        url: ANTHROPIC_OFFICIAL_ENDPOINT,
        headers: {
          'x-api-key': anthropicKey.apiKey,
          'anthropic-version': '2023-06-01',
          'content-type': 'application/json',
          accept: ctx.stream ? 'text/event-stream' : 'application/json',
          'user-agent': STATIC_DEFAULT_USER_AGENT,
          'accept-language': STATIC_DEFAULT_ACCEPT_LANGUAGE,
        },
        body: bodyPayload,
        dispatcher: undefined,
        stream: ctx.stream,
        publicModel: ctx.publicModel,
        wireProtocol: 'anthropic',
        memberId: anthropicKey.memberId,
        signal: ctx.signal,
      })
    }

    // Static provider execution
    const meta = STATIC_PROVIDER_META[spec.id]
    const resolvedKey = await resolveStaticKey(spec.id, ctx.userId)
    if (!resolvedKey) {
      return {
        ok: false,
        status: 503,
        code: meta.notConfiguredHttpCode,
        message: `Provider '${spec.id}' is not configured or has no available API keys`,
      }
    }

    const dispatcher = meta.egress === 'direct' ? directEgressDispatcher() : undefined
    const upstreamModel =
      ctx.upstreamModel || spec.upstreamModelForRequest?.(ctx.canonicalModel) || ctx.canonicalModel

    // OpenCode Go multi-wire dispatch (always injects deterministic x-opencode-session UUID!)
    if (spec.id === 'opencodego') {
      const sessionHeaderName = spec.sessionIdHeader ?? 'x-opencode-session'
      const opencodeSessionId = deriveStaticSessionId(
        ctx.userId,
        ctx.apiKeyId,
        spec.id,
        ctx.publicModel,
      )
      const allowedEfforts = staticProviderOutputConfigEfforts(spec, upstreamModel)

      if (upstreamModel.toLowerCase() === GEMINI_GO_MODEL) {
        const rpc = ctx.stream ? 'streamGenerateContent?alt=sse' : 'generateContent'
        const url = `${OPENCODE_GO_GEMINI_BASE}/${encodeURIComponent(upstreamModel)}:${rpc}`
        const effectiveCanonicalReq = filterCanonicalThinkingForStaticProvider(
          ctx.canonicalRequest,
          spec,
          upstreamModel,
        )
        const bodyPayload = encodeToGeminiRequest(effectiveCanonicalReq, {
          includeThinkingConfig: true,
        })
        return dispatchUpstream({
          requestFn,
          url,
          headers: {
            authorization: `Bearer ${resolvedKey.apiKey}`,
            [sessionHeaderName]: opencodeSessionId,
            'content-type': 'application/json',
            accept: ctx.stream ? 'text/event-stream' : 'application/json',
            'user-agent': OPENCODE_GO_GEMINI_USER_AGENT,
            'accept-language': STATIC_DEFAULT_ACCEPT_LANGUAGE,
          },
          body: bodyPayload,
          dispatcher,
          stream: ctx.stream,
          publicModel: ctx.publicModel,
          wireProtocol: 'gemini',
          memberId: resolvedKey.memberId,
          signal: ctx.signal,
        })
      }

      if (isOpenCodeGoChatUpstream(upstreamModel)) {
        const effectiveCanonicalReq = filterCanonicalThinkingForStaticProvider(
          ctx.canonicalRequest,
          spec,
          upstreamModel,
        )
        const bodyPayload = encodeToOpenAiChatRequest(effectiveCanonicalReq, upstreamModel, {
          stream: ctx.stream,
          maxTokensCap: OPENAI_CHAT_GO_MAX_TOKENS,
        })
        if (
          allowedEfforts !== null &&
          typeof bodyPayload.reasoning_effort === 'string' &&
          !allowedEfforts.includes(bodyPayload.reasoning_effort)
        ) {
          bodyPayload.reasoning_effort = undefined
        }
        return dispatchUpstream({
          requestFn,
          url: OPENAI_CHAT_GO_ENDPOINT,
          headers: {
            authorization: `Bearer ${resolvedKey.apiKey}`,
            [sessionHeaderName]: opencodeSessionId,
            'content-type': 'application/json',
            accept: ctx.stream ? 'text/event-stream' : 'application/json',
            'user-agent': OPENCODE_GO_CHAT_USER_AGENT,
            'accept-language': STATIC_DEFAULT_ACCEPT_LANGUAGE,
          },
          body: bodyPayload,
          dispatcher,
          stream: ctx.stream,
          publicModel: ctx.publicModel,
          wireProtocol: 'openai_chat',
          memberId: resolvedKey.memberId,
          signal: ctx.signal,
        })
      }

      if (isOpenCodeGoResponsesUpstream(upstreamModel)) {
        const effectiveCanonicalReq = filterCanonicalThinkingForStaticProvider(
          ctx.canonicalRequest,
          spec,
          upstreamModel,
        )
        const bodyPayload = encodeToOpenAiResponsesRequest(effectiveCanonicalReq, upstreamModel, {
          codexBackend: false,
          stream: ctx.stream,
        })
        if (
          allowedEfforts !== null &&
          bodyPayload.reasoning &&
          typeof bodyPayload.reasoning === 'object' &&
          !Array.isArray(bodyPayload.reasoning) &&
          typeof (bodyPayload.reasoning as { effort?: unknown }).effort === 'string' &&
          !allowedEfforts.includes((bodyPayload.reasoning as { effort: string }).effort)
        ) {
          bodyPayload.reasoning = undefined
        }
        if (
          typeof bodyPayload.max_output_tokens === 'number' &&
          bodyPayload.max_output_tokens > OPENAI_RESPONSES_GO_MAX_TOKENS
        ) {
          bodyPayload.max_output_tokens = OPENAI_RESPONSES_GO_MAX_TOKENS
        }
        return dispatchUpstream({
          requestFn,
          url: OPENAI_RESPONSES_GO_ENDPOINT,
          headers: {
            authorization: `Bearer ${resolvedKey.apiKey}`,
            [sessionHeaderName]: opencodeSessionId,
            'content-type': 'application/json',
            accept: ctx.stream ? 'text/event-stream' : 'application/json',
            'user-agent': OPENCODE_GO_RESPONSES_USER_AGENT,
            'accept-language': STATIC_DEFAULT_ACCEPT_LANGUAGE,
          },
          body: bodyPayload,
          dispatcher,
          stream: ctx.stream,
          publicModel: ctx.publicModel,
          wireProtocol: 'openai_responses',
          memberId: resolvedKey.memberId,
          signal: ctx.signal,
        })
      }

      // OpenCode Go Anthropic /v1/messages endpoint
      const rawAnthropic = encodeToAnthropicRequest(ctx.canonicalRequest, upstreamModel, {
        stream: ctx.stream,
        defaultMaxTokens: 8192,
        allowXhighEffort: Boolean(spec),
      })
      const bodyPayload = applyStaticProviderAnthropicSanitization(
        rawAnthropic,
        spec,
        upstreamModel,
      )
      return dispatchUpstream({
        requestFn,
        url: spec.upstreamEndpoint,
        headers: {
          'x-api-key': resolvedKey.apiKey,
          'anthropic-version': '2023-06-01',
          [sessionHeaderName]: opencodeSessionId,
          'content-type': 'application/json',
          accept: ctx.stream ? 'text/event-stream' : 'application/json',
          'user-agent': STATIC_DEFAULT_USER_AGENT,
          'accept-language': STATIC_DEFAULT_ACCEPT_LANGUAGE,
        },
        body: bodyPayload,
        dispatcher,
        stream: ctx.stream,
        publicModel: ctx.publicModel,
        wireProtocol: 'anthropic',
        memberId: resolvedKey.memberId,
        signal: ctx.signal,
      })
    }

    // Standard Anthropic-compatible static providers (minimax, moonshot, deepseek, scnet, ark, kimi, ark-k3, bailian)
    const rawAnthropic = encodeToAnthropicRequest(ctx.canonicalRequest, upstreamModel, {
      stream: ctx.stream,
      defaultMaxTokens: 8192,
      allowXhighEffort: Boolean(spec),
    })
    const bodyPayload = applyStaticProviderAnthropicSanitization(rawAnthropic, spec, upstreamModel)

    const headers: Record<string, string> = {
      'anthropic-version': '2023-06-01',
      'content-type': 'application/json',
      accept: ctx.stream ? 'text/event-stream' : 'application/json',
      'user-agent': STATIC_DEFAULT_USER_AGENT,
      'accept-language': STATIC_DEFAULT_ACCEPT_LANGUAGE,
    }
    if (spec.authScheme === 'x-api-key') {
      headers['x-api-key'] = resolvedKey.apiKey
    } else {
      headers.authorization = `Bearer ${resolvedKey.apiKey}`
    }
    if (spec.sessionIdHeader) {
      headers[spec.sessionIdHeader] = deriveStaticSessionId(
        ctx.userId,
        ctx.apiKeyId,
        spec.id,
        ctx.publicModel,
      )
    }

    return dispatchUpstream({
      requestFn,
      url: spec.upstreamEndpoint,
      headers,
      body: bodyPayload,
      dispatcher,
      stream: ctx.stream,
      publicModel: ctx.publicModel,
      wireProtocol: 'anthropic',
      memberId: resolvedKey.memberId,
      signal: ctx.signal,
    })
  }
}

async function sendPrepared(opts: {
  requestFn: ProviderRequest
  url: string
  headers: Record<string, string>
  body: Record<string, unknown>
  dispatcher: ReturnType<typeof directEgressDispatcher> | undefined
  stream: boolean
  publicModel: string
  wireProtocol: 'anthropic' | 'openai_chat' | 'openai_responses' | 'gemini'
  memberId: string | null
  signal?: AbortSignal
}, service: string, ctx: DriverExecutionContext, select: (exclude: string) => Promise<KeyMember | null>): Promise<DriverResult> {
  try {
    const body = JSON.stringify(opts.body)
    const useKey = 'x-api-key' in opts.headers
    const raw = useKey ? opts.headers['x-api-key'] : opts.headers.authorization?.replace(/^Bearer /, '')
    const send = (key: string) => opts.requestFn(opts.url, {
      method: 'POST',
      ...(opts.dispatcher ? { dispatcher: opts.dispatcher } : {}),
      headers: key === raw ? opts.headers : {
        ...opts.headers, ...(useKey ? { 'x-api-key': key } : { authorization: 'Bearer ' + key }),
      },
      body, headersTimeout: UPSTREAM_HEADERS_TIMEOUT_MS, bodyTimeout: UPSTREAM_BODY_TIMEOUT_MS,
      signal: opts.signal,
    })
    const res = opts.memberId && raw ? await sendPoolRequest({
      service, payload: ctx.rawBody, first: { memberId: opts.memberId, apiKey: raw },
      signal: opts.signal, send, select, switched: next => { opts.memberId = next.memberId },
    }) : await send(raw)

    if (res.statusCode < 200 || res.statusCode >= 300) {
      const detail = await readErrorBodyShort(res.body)
      if (opts.memberId) {
        void reportApiKeyOutcome(opts.memberId, "quotaRefusal" in res && res.quotaRefusal ? {kind:'quota_exhausted',resetAt:null} : mapStatusToPoolOutcome(res.statusCode, detail))
      }
      return {
        ok: false,
        status: res.statusCode === 429 ? 429 : res.statusCode >= 500 ? 502 : res.statusCode,
        code: res.statusCode === 429 ? 'UPSTREAM_RATE_LIMITED' : 'UPSTREAM_ERROR',
        message: detail,
        accountId: null,
      }
    }

    if (opts.stream) {
      const inner =
        opts.wireProtocol === 'anthropic'
          ? parseAnthropicStream(res.body, opts.publicModel)
          : opts.wireProtocol === 'openai_chat'
            ? parseOpenAiChatStream(res.body, opts.publicModel)
            : opts.wireProtocol === 'openai_responses'
              ? parseOpenAiResponsesStream(res.body, opts.publicModel)
              : parseGeminiStream(res.body, opts.publicModel, { unwrapV1Internal: false })

      async function* wrappedStream(): AsyncGenerator<CanonicalStreamEvent> {
        try {
          for await (const ev of inner) yield ev
          if (opts.memberId) {
            void reportApiKeyOutcome(opts.memberId, { kind: 'success' })
          }
        } catch (err) {
          if (opts.memberId) {
            void reportApiKeyOutcome(opts.memberId, {
              kind: 'network',
              detail: err instanceof Error ? err.message : String(err),
            })
          }
          throw err
        }
      }

      return {
        ok: true,
        mode: 'canonical_stream',
        events: wrappedStream(),
        accountId: null,
        upstreamProtocol: opts.wireProtocol,
      }
    }

    const json = (await res.body.json()) as Record<string, unknown>
    if (opts.memberId) {
      void reportApiKeyOutcome(opts.memberId, { kind: 'success' })
    }
    const response =
      opts.wireProtocol === 'anthropic'
        ? parseAnthropicJson(json, opts.publicModel)
        : opts.wireProtocol === 'openai_chat'
          ? parseOpenAiChatJson(json, opts.publicModel)
          : opts.wireProtocol === 'openai_responses'
            ? parseOpenAiResponsesJson(json, opts.publicModel)
            : parseGeminiJson(json, opts.publicModel, { unwrapV1Internal: false })

    return {
      ok: true,
      mode: 'canonical_response',
      response,
      accountId: null,
      upstreamProtocol: opts.wireProtocol,
    }
  } catch (err) {
    if (opts.memberId) {
      void reportApiKeyOutcome(opts.memberId, {
        kind: 'network',
        detail: err instanceof Error ? err.message : String(err),
      })
    }
    return {
      ok: false,
      status: 502,
      code: 'UPSTREAM_NETWORK_ERROR',
      message: err instanceof Error ? err.message : 'Upstream provider request failed',
      accountId: null,
    }
  }
}
