import { createLimitRegistry, isRecord, readBoundedJson } from '@openclaude/kernel'
import { currentApiKeySelection, type SelectedApiKey } from '../types/platformApiKeys.js'
import { classifyHttpOutcome, type PoolOutcome } from '../types/poolOutcome.js'
import { GEMINI_PLATFORM_POOL_SERVICE as service } from './geminiPlatformKey.js'

type Pool = NonNullable<ReturnType<typeof currentApiKeySelection>>
type Send = (apiKey: string) => Promise<Response>
type Flight = { active: number; refusal?: Promise<void> }

// Coalesce overlapping refusals, not requests: every payload and cancellation
// belongs to exactly one caller. Never cache the actual key or provider body.
const flights = new Map<string, Flight>()
const limits = createLimitRegistry()
const preview = 'commercial.memory_pool.error_preview'
limits.register({
  id: preview, domain: 'commercial.memory_pool', tier: 'L2_budget', unit: 'bytes',
  value: 64 * 1024, owner: 'commercial', onHit: 'backpressure',
  rationale: 'Classify only a bounded structured Google error, preserving the caller response',
})

async function* inspect(stream: ReadableStream<Uint8Array>) {
  const reader = stream.getReader()
  try {
    for (;;) {
      const part = await reader.read()
      if (part.done) return
      yield part.value
    }
  } finally {
    // Never await cancellation of a tee while its other branch is still unread.
    void reader.cancel().catch(() => undefined)
  }
}

async function credentialRejected(res: Response): Promise<boolean> {
  const max = limits.resolve(preview)
  if (!res.body || Number(res.headers.get('content-length')) > max) return false
  try {
    const body = await readBoundedJson(inspect(res.clone().body!), max)
    if (!isRecord(body) || !isRecord(body.error) || !Array.isArray(body.error.details)) return false
    return body.error.details.some((detail: unknown) =>
      isRecord(detail) && detail['@type'] === 'type.googleapis.com/google.rpc.ErrorInfo' &&
      detail.domain === 'googleapis.com' && typeof detail.reason === 'string' &&
      /^(API_KEY_INVALID|API_KEY_EXPIRED|API_KEY_REVOKED|API_KEY_NOT_FOUND)$/.test(detail.reason))
  } catch {
    return false
  }
}

async function refusal(res: Response): Promise<PoolOutcome | undefined> {
  if (res.status === 401 || res.status === 429) return classifyHttpOutcome(res.status, res.headers, new Date())
  if ((res.status === 400 || res.status === 403) && await credentialRejected(res)) {
    return { kind: 'auth_invalid', detail: 'gemini_key_invalid' }
  }
  return undefined
}

async function choose(pool: Pool, sticky: string, previous?: SelectedApiKey) {
  try {
    const key = await pool.selectKey(service, sticky, previous?.memberId)
    if (key?.service === service && key.memberId && key.apiKey && !/[^!-~]/.test(key.apiKey) &&
        key.memberId !== previous?.memberId && key.apiKey !== previous?.apiKey) return key
  } catch {
    // Neither selection failure nor empty membership authorizes an env fallback.
  }
}

async function attempt(pool: Pool, key: SelectedApiKey, signal: AbortSignal, send: Send) {
  const id = key.memberId
  const flight: Flight = flights.get(id) ?? { active: 0 }
  flights.set(id, flight)
  flight.active++
  try {
    let response: Response
    try {
      response = await send(key.apiKey)
    } catch {
      signal.throwIfAborted()
      return { response: new Response(null, { status: 502 }), retry: false }
    }
    if (signal.aborted) return { response, retry: false }
    const rejected = await refusal(response)
    if (rejected && !signal.aborted) {
      flight.refusal ??= pool.reportOutcome(id, rejected).catch(() => undefined)
      await flight.refusal
      // A credential-specific 400 isn't a bad document. Even when the
      // replacement is unusable the gateway must keep the original eligible.
      if (rejected.kind === 'auth_invalid' && response.status !== 401) {
        void response.body?.cancel().catch(() => undefined)
        response = new Response(null, { status: 401 })
      }
    } else if (response.ok && !flight.refusal) {
      void pool.reportOutcome(id, { kind: 'success' }).catch(() => undefined)
    }
    return { response, retry: !!rejected }
  } finally {
    if (--flight.active === 0) flights.delete(id)
  }
}

/** A single, self-contained personal-memory RPC. The caller owns the fixed
 * endpoint, cancellation, and response redaction. No chat or env fallback. */
export async function withMemoryGemini(userId: string, signal: AbortSignal, send: Send): Promise<Response> {
  signal.throwIfAborted()
  const pool = currentApiKeySelection()
  if (!pool) return new Response(null, { status: 503 })
  const sticky = `core-memory-embed:u:${userId}:${Math.floor(Date.now() / (5 * 60_000))}`
  const key = await choose(pool, sticky)
  signal.throwIfAborted()
  if (!key) return new Response(null, { status: 503 })
  const { response, retry } = await attempt(pool, key, signal, send)
  if (!retry || signal.aborted) return response
  // Passing the first member ID requests fresh active membership, not a stale snapshot.
  const next = await choose(pool, sticky, key)
  if (!next || signal.aborted) return response
  void response.body?.cancel().catch(() => undefined)
  return (await attempt(pool, next, signal, send)).response
}
