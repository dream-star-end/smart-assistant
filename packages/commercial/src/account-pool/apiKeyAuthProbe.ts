/**
 * Upstream auth probe for auth-cooled `pool_api_keys` members.
 *
 * Local KMS decryption only proves ciphertext integrity (`cooldown_reason = 'credential'`).
 * When a member entered cooldown via upstream 401/403 (`cooldown_reason = 'auth'`),
 * reactivating on decrypt alone bounces revoked keys back into `active` every 5-10 min.
 * This module verifies the decrypted key against the service's upstream endpoint before
 * allowing reactivation: confirmed 401/402/403 keeps the key cooled and escalates backoff;
 * transport/429/5xx stays cooled as transient without falsely reactivating.
 */

import { randomUUID } from 'node:crypto'
import { createLimitRegistry } from '@openclaude/kernel'
import { STATIC_KEY_PROVIDERS, type StaticKeyProviderSpec } from '@openclaude/protocol'
import type { request } from 'undici'
import { directEgressDispatcher } from '../transport/directEgress.js'
import { probeApiKeyGet, probeProviderRecovery } from '../transport/egressProbes.js'
import { STATIC_PROVIDER_META } from '../types/staticProviderCommercial.js'
import type { ProbeResult } from './policy/registry.js'

export type ApiKeyAuthProbe = (service: string, apiKey: string) => Promise<ProbeResult>

const limits = createLimitRegistry()
const TIMEOUT_ID = 'commercial.apikey_auth_probe.timeout'
const TOKENS_ID = 'commercial.apikey_auth_probe.max_tokens'
const BODY_ID = 'commercial.apikey_auth_probe.max_body_bytes'
limits.register({
  id: TIMEOUT_ID, domain: 'commercial.apikey_auth_probe', tier: 'L2_budget', unit: 'ms',
  value: 15_000, owner: 'account-pool', onHit: 'fail_loud',
  rationale: 'Bound per-key upstream auth verification probes inside pool recovery actor',
})
limits.register({
  id: TOKENS_ID, domain: 'commercial.apikey_auth_probe', tier: 'L2_budget', unit: 'count',
  value: 512, owner: 'account-pool', onHit: 'backpressure',
  rationale: 'Minimum non-empty completion budget for static-provider auth verification',
})
limits.register({
  id: BODY_ID, domain: 'commercial.apikey_auth_probe', tier: 'L2_budget', unit: 'bytes',
  value: 64 * 1024, owner: 'account-pool', onHit: 'backpressure',
  rationale: 'Cap probe response inspection to avoid buffering oversized upstream payloads',
})

const STATIC_BY_ID = new Map<string, StaticKeyProviderSpec>(
  STATIC_KEY_PROVIDERS.map((spec) => [spec.id, spec]),
)

interface GetAuthProbeTarget {
  endpoint: string
  headers: (apiKey: string) => Record<string, string>
}

const GET_PROBE_TARGETS: Readonly<Record<string, GetAuthProbeTarget>> = {
  claude: {
    endpoint: 'https://api.anthropic.com/v1/models?limit=1',
    headers: (apiKey) => ({
      'x-api-key': apiKey,
      'anthropic-version': '2023-06-01',
    }),
  },
  openai: {
    endpoint: 'https://api.openai.com/v1/models',
    headers: (apiKey) => ({ authorization: `Bearer ${apiKey}` }),
  },
  'platform-openai': {
    endpoint: 'https://api.openai.com/v1/models',
    headers: (apiKey) => ({ authorization: `Bearer ${apiKey}` }),
  },
  gemini: {
    endpoint: 'https://generativelanguage.googleapis.com/v1beta/models?pageSize=1',
    headers: (apiKey) => ({ 'x-goog-api-key': apiKey }),
  },
  'platform-gemini': {
    endpoint: 'https://generativelanguage.googleapis.com/v1beta/models?pageSize=1',
    headers: (apiKey) => ({ 'x-goog-api-key': apiKey }),
  },
}

export function hasApiKeyAuthProbe(service: string): boolean {
  return STATIC_BY_ID.has(service) || Object.hasOwn(GET_PROBE_TARGETS, service)
}

function buildStaticHeaders(spec: StaticKeyProviderSpec, apiKey: string): Record<string, string> {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    'anthropic-version': '2023-06-01',
  }
  if (spec.authScheme === 'x-api-key') headers['x-api-key'] = apiKey
  else headers.authorization = `Bearer ${apiKey}`
  if (spec.sessionIdHeader) headers[spec.sessionIdHeader] = randomUUID()
  return headers
}

function staticCandidateModels(spec: StaticKeyProviderSpec): string[] {
  return [...new Set(spec.inboundModelIds.map((m) => spec.upstreamModelForRequest?.(m) ?? m))]
}

function classifyEnvelopeError(raw: string): ProbeResult | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  const err = (parsed as Record<string, unknown>).error
  if (err == null) return null
  const text = (typeof err === 'string' ? err : JSON.stringify(err)).toLowerCase()
  if (/(auth|unauthori|invalid[_ -]?api[_ -]?key|permission|forbidden|401|403)/.test(text)) {
    return { ok: false, detail: 'auth_error_envelope' }
  }
  return { ok: false, transient: true, detail: 'probe_error_envelope' }
}

async function readBoundedText(
  body: AsyncIterable<Uint8Array | string> & { destroy?: () => void },
  maxBytes: number,
): Promise<{ text: string; truncated: boolean }> {
  const chunks: Buffer[] = []
  let bytes = 0
  for await (const chunk of body) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    bytes += buf.length
    if (bytes > maxBytes) {
      body.destroy?.()
      return { text: '', truncated: true }
    }
    chunks.push(buf)
  }
  return { text: Buffer.concat(chunks).toString('utf8'), truncated: false }
}

function drainQuietly(body: { destroy?: () => void; dump?: () => Promise<void> }): void {
  if (typeof body.destroy === 'function') body.destroy()
}

async function evaluateOkResponse(
  res: { statusCode: number; body: AsyncIterable<Uint8Array | string> & { destroy?: () => void } },
  maxBodyBytes: number,
): Promise<ProbeResult> {
  try {
    const { text, truncated } = await readBoundedText(res.body, maxBodyBytes)
    if (truncated) return { ok: true }
    return classifyEnvelopeError(text) ?? { ok: true }
  } catch {
    drainQuietly(res.body)
    return { ok: false, transient: true, detail: 'probe_response_read_failed' }
  }
}

async function probeStaticProvider(
  spec: StaticKeyProviderSpec,
  apiKey: string,
  send?: typeof request,
): Promise<ProbeResult> {
  const timeoutMs = limits.resolve(TIMEOUT_ID)
  const maxTokens = limits.resolve(TOKENS_ID)
  const maxBodyBytes = limits.resolve(BODY_ID)
  const meta = STATIC_PROVIDER_META[spec.id]
  const dispatcher = meta.egress === 'direct' ? directEgressDispatcher() : undefined
  const headers = buildStaticHeaders(spec, apiKey)
  let lastModelMiss: number | null = null

  for (const model of staticCandidateModels(spec)) {
    try {
      const res = await probeProviderRecovery(
        send, spec.upstreamEndpoint, dispatcher, headers, model, maxTokens, timeoutMs,
      )
      if (res.statusCode === 401 || res.statusCode === 402 || res.statusCode === 403) {
        drainQuietly(res.body)
        return { ok: false, detail: `auth_http_${res.statusCode}` }
      }
      if (res.statusCode >= 200 && res.statusCode < 300) {
        return await evaluateOkResponse(res, maxBodyBytes)
      }
      drainQuietly(res.body)
      if (res.statusCode === 400 || res.statusCode === 404) {
        lastModelMiss = res.statusCode
        continue
      }
      return { ok: false, transient: true, detail: `probe_http_${res.statusCode}` }
    } catch {
      return { ok: false, transient: true, detail: 'probe_transport_failed' }
    }
  }
  return {
    ok: false,
    transient: true,
    detail: lastModelMiss !== null ? `probe_http_${lastModelMiss}` : 'probe_no_candidates',
  }
}

async function probeGetTarget(
  target: GetAuthProbeTarget,
  apiKey: string,
  send?: typeof request,
): Promise<ProbeResult> {
  const timeoutMs = limits.resolve(TIMEOUT_ID)
  const maxBodyBytes = limits.resolve(BODY_ID)
  try {
    const res = await probeApiKeyGet(send, target.endpoint, undefined, target.headers(apiKey), timeoutMs)
    if (res.statusCode === 401 || res.statusCode === 402 || res.statusCode === 403) {
      drainQuietly(res.body)
      return { ok: false, detail: `auth_http_${res.statusCode}` }
    }
    if (res.statusCode >= 200 && res.statusCode < 300) {
      return await evaluateOkResponse(res, maxBodyBytes)
    }
    drainQuietly(res.body)
    return { ok: false, transient: true, detail: `probe_http_${res.statusCode}` }
  } catch {
    return { ok: false, transient: true, detail: 'probe_transport_failed' }
  }
}

export async function probeApiKeyAuth(
  service: string,
  apiKey: string,
  send?: typeof request,
): Promise<ProbeResult> {
  const staticSpec = STATIC_BY_ID.get(service)
  if (staticSpec) return probeStaticProvider(staticSpec, apiKey, send)
  const getTarget = GET_PROBE_TARGETS[service]
  if (getTarget) return probeGetTarget(getTarget, apiKey, send)
  return { ok: true }
}
