import type { IncomingMessage, ServerResponse } from 'node:http'
import { createLimitRegistry, isRecord, readBoundedJson, sendJson } from '@openclaude/kernel'
import { ContainerIdentityError, type ContainerIdentityRepo } from '../auth/containerIdentity.js'
import { getAutoDreamPolicy } from '../autoDream/entitlementRuntime.js'
import { isDogfoodEnv, type DeployEnvIdentityLike } from '../flavor/assertFlavor.js'
import type { runMemoryRequest } from '../gemini/memoryRequest.js'
import { checkRateLimit, type RateLimitRedis } from '../middleware/rateLimit.js'
import { admitContainerRequest } from '../middleware/requestAdmission.js'
import { ensureRequestId, REQUEST_ID_HEADER, setSecurityHeaders } from './util.js'

const limits = createLimitRegistry()
const bodyBytes = 'commercial.internal_memory_gemini.body_bytes'
const rpm = 'commercial.internal_memory_gemini.requests_per_minute'
limits.register({
  id: bodyBytes, owner: 'commercial-http', domain: 'commercial.internal_memory_gemini',
  value: 32 * 1024 * 1024, unit: 'bytes', tier: 'L1_protocol', onHit: 'fail_loud',
  rationale: 'Accept a bounded media segment including Base64 expansion and Gemini JSON framing',
})
limits.register({
  id: rpm, owner: 'commercial-http', domain: 'commercial.internal_memory_gemini',
  value: 600, unit: 'requests', tier: 'L2_budget', onHit: 'backpressure',
  rationale: 'Bound runaway per-owner loops while allowing parallel interactive and indexing bursts',
})

type Deps = {
  runtimeChannel: string
  flavorIdentity: DeployEnvIdentityLike
  identityRepo: ContainerIdentityRepo
  rateLimitRedis: RateLimitRedis
  run: typeof runMemoryRequest
  policy?: typeof getAutoDreamPolicy
}

// Neither caller identity, model, destination nor credentials are accepted in the envelope.
// The provider validates each operation's own payload before performing any external I/O.
async function envelope(req: IncomingMessage) {
  const max = limits.resolve(bodyBytes)
  if (Number(req.headers['content-length']) > max) return { status: 413 } as const
  try {
    const body = await readBoundedJson(req, max, { fatalUtf8: true })
    if (isRecord(body) && Object.keys(body).length === 2 && Object.hasOwn(body, 'payload')) {
      const op = body.op
      if (op === 'embed' || op === 'batch' || op === 'decision' || op === 'evidence') {
        return { status: 200, op, payload: body.payload } as const
      }
    }
  } catch (err) {
    if (isRecord(err) && err.code === 'PAYLOAD_TOO_LARGE') return { status: 413 } as const
  }
  return { status: 400 } as const
}

export function makeMemoryGeminiHandler(deps: Deps) {
  if (deps.runtimeChannel !== 'v5' || !isDogfoodEnv(deps.flavorIdentity) ||
    deps.flavorIdentity.flavor !== 'selfhost') return null
  const policy = deps.policy ?? getAutoDreamPolicy

  return async (req: IncomingMessage, res: ServerResponse, ctx: { hostUuid: string; boundIp: string }) => {
    setSecurityHeaders(res)
    res.setHeader(REQUEST_ID_HEADER, ensureRequestId(req))
    res.setHeader('Cache-Control', 'private, no-store')
    const controller = new AbortController()
    const abort = () => controller.abort()
    const stopped = () => controller.signal.aborted || req.aborted || res.destroyed
    const fail = (status: number, retryAfter?: number) => {
      if (stopped()) return
      if (status === 429 && retryAfter && Number.isSafeInteger(retryAfter) && retryAfter > 0) {
        res.setHeader('Retry-After', String(retryAfter))
      }
      sendJson(res, status, { error: { code: 'MEMORY_REQUEST_FAILED' } })
    }
    if (req.method !== 'POST') return fail(405)
    req.once('aborted', abort)
    res.once('close', abort)
    try {
      const identity = await admitContainerRequest(req, ctx, deps.identityRepo)
      if (stopped()) return
      const user = String(identity.userId)
      const limit = await checkRateLimit(deps.rateLimitRedis, {
        scope: 'memory_gemini', windowSeconds: 60, max: limits.resolve(rpm),
      }, user)
      if (!limit.allowed) return fail(429, limit.retryAfterSeconds)
      if (stopped()) return
      const input = await envelope(req)
      if (input.status !== 200) return fail(input.status)
      if (stopped()) return
      if (input.op === 'evidence') {
        const current = await policy(identity.userId)
        if (!current.enabled || current.mode !== 'legacy_memory_v1' || !current.enhanced ||
          !current.authorizationEpoch) return fail(403)
        if (stopped()) return
      }
      const result = await deps.run(user, input.op, input.payload, controller.signal)
      if (stopped()) return
      if (result.status !== 200) {
        return fail(result.status, result.retryAfterMs ? Math.ceil(result.retryAfterMs / 1000) : undefined)
      }
      sendJson(res, 200, result.body)
    } catch (err) {
      fail(err instanceof ContainerIdentityError ? 401 : 503)
    } finally {
      req.off('aborted', abort)
      res.off('close', abort)
    }
  }
}
