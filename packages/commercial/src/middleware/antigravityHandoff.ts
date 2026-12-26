import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Dispatcher } from 'undici'
import { randomUUID } from 'node:crypto'
import { antigravityModelCoolingUntil } from '../account-pool/antigravityModelCooldown.js'
import { pickAntigravityAccount } from '../account-pool/antigravityPool.js'
import { releaseInflight } from '../account-pool/policy/affinity.js'
import { canHandoffRequest, isQuotaRefusal, isSelfContainedRequest, readHandoffError } from '../account-pool/policy/requestHandoff.js'
import { makeContainerRequestVerifier } from '../auth/containerIdentity.js'
import { resolveAntigravityRelayRoute, type AntigravityRelayRoute } from '../billing/antigravityRouteContext.js'
import type { AntigravityRelayDeps } from '../http/internalAntigravityRelay.js'

/** Only a hint, scoped to the existing per-route reservation. Every reuse must
 * still pass account, model, capacity, owner and live route checks. */
export interface AntigravitySpill {
  accountId: bigint
  project: string
  sourceProject: string
  modelId: string
  trajectory?: { original: string; replacement: string }
}

type Payload = Record<string, unknown>

// Cloud Code's GenerateContentRequest.request.session_id is an optional
// client-created UUID for trajectory correlation (Gemini CLI code_assist/
// converter.ts and server.ts). Never carry it into a different account.
// Exempt ONLY that position; references elsewhere still veto the handoff.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
function independent(payload: Payload) {
  const request = payload.request as Payload | undefined
  if (typeof payload.project !== 'string' || !payload.project || payload.project.length > 256 ||
      request?.project != null || !Array.isArray(request?.contents) || !request.contents.length ||
      !request.contents.every(c => Array.isArray(c?.parts) && c.parts.length > 0)) return null
  const { session_id, sessionId, ...inline } = request
  if (session_id != null && sessionId != null) return null
  const original = session_id ?? sessionId
  if (original != null && (typeof original !== 'string' || !UUID.test(original))) return null
  if (!isSelfContainedRequest({ ...payload, request: inline })) return null
  return { original: typeof original === 'string' ? original : undefined, sourceProject: payload.project, field: session_id != null ? 'session_id' : 'sessionId' }
}

export async function inspectAntigravityRefusal(
  response: Dispatcher.ResponseData, res: ServerResponse, attempt: number,
) {
  const { preview, body } = await readHandoffError(response.body)
  const headers = new Headers()
  for (const [k, v] of Object.entries(response.headers)) {
    if (v !== undefined) headers.set(k, Array.isArray(v) ? v.join(',') : String(v))
  }
  const check = { status: response.statusCode, headers, body: preview, attempt,
    committed: res.headersSent || res.destroyed || res.writableEnded }
  const quota = isQuotaRefusal(check)
  return { quota, retry: quota && canHandoffRequest(check), body }
}

export function createAntigravitySpill(args: {
  route: AntigravityRelayRoute; req: IncomingMessage; res: ServerResponse
  ctx: { hostUuid: string; boundIp: string }; deps: AntigravityRelayDeps
  modelId: string; payload: Payload
}) {
  const { route, req, res, ctx, deps, modelId, payload } = args
  const verifyRequest = makeContainerRequestVerifier(deps.identityRepo)
  let lease: string | undefined
  let checked: ReturnType<typeof independent> | undefined
  const check = () => {
    if (checked === undefined) checked = independent(payload)
    return checked
  }
  const ended = () => req.aborted || res.destroyed || res.headersSent || res.writableEnded
  const release = () => {
    if (lease) releaseInflight(lease)
    lease = undefined
  }
  return {
    release,
    matches: (target: AntigravitySpill) => target.modelId === modelId &&
      target.sourceProject === payload.project && check() !== null,
    async prepare(
      prior: AntigravitySpill | undefined,
      credentials: (id: bigint, cachedProject?: string) =>
        Promise<{ dispatcher: Dispatcher; headers: Record<string, string>; project?: string | null }>,
      failed?: bigint,
    ) {
      const data = check()
      if (ended() || !data) return null
      if (prior && (prior.modelId !== modelId || prior.sourceProject !== payload.project)) return null
      // Do not transfer the master's turn reservation to egress. Reserve the
      // additional call separately and release it after final metering.
      release()
      lease = randomUUID()
      const picked = await (deps.pickReplacement ?? pickAntigravityAccount)({
        userId: route.userId, modelId, reserveToken: lease, handoff: true,
        skip: async id => id === route.accountId || id === failed || (!!prior && id !== prior.accountId) ||
          await (deps.modelCoolingUntil ?? antigravityModelCoolingUntil)(id, modelId) !== null,
      })
      if (!picked || picked.accountId === failed || picked.accountId === route.accountId || (prior && picked.accountId !== prior.accountId) || ended()) return null
      const { accountId } = picked
      const { headers, dispatcher, project } = await credentials(accountId, prior?.project)
      if (!project || project.length > 256 || project === payload.project || ended()) return null
      const identity = await verifyRequest(req, ctx)
      if (identity.containerId !== route.containerId || BigInt(identity.userId) !== route.userId) return null
      const current = await (deps.resolveRoute ?? resolveAntigravityRelayRoute)({
        token: route.token, containerId: route.containerId, userId: route.userId,
      })
      if (!current || current.accountId !== route.accountId || current.requestId !== route.requestId ||
          current.modelId !== route.modelId || current.budgetCredits !== route.budgetCredits ||
          JSON.stringify(current.allowedModelIds) !== JSON.stringify(route.allowedModelIds) || ended()) return null
      const target: AntigravitySpill = { accountId, project, sourceProject: data.sourceProject, modelId }
      const next = { ...payload, project, request: payload.request }
      if (data.original) {
        target.trajectory = prior?.trajectory?.original === data.original ? prior.trajectory :
          { original: data.original, replacement: randomUUID() }
        next.request = { ...(payload.request as Payload), [data.field]: target.trajectory.replacement }
      }
      return { headers, dispatcher, body: Buffer.from(JSON.stringify(next)), target }
    },
  }
}
