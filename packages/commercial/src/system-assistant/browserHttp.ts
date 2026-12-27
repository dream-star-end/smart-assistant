/** First-party browser surface. Container relay never receives these handlers or credentials. */
import type { IncomingMessage, ServerResponse } from 'node:http'
import { z } from 'zod'
import { SystemActionError } from '@openclaude/storage'
import type { QueryRunner } from '../db/queries.js'
import { admitRequest } from '../middleware/requestAdmission.js'
import { HttpError, sendJson } from '../http/util.js'
import {
  authenticateNativeConfirmationCaller, normalizeConfirmationOrigin, requireBrowserConfirmationPrincipal, requireNativeConfirmationPrincipal,
  type BrowserConfirmationPrincipal,
} from '../auth/browserConfirmation.js'
import { isNativeClientMode } from '../auth/nativeAuth.js'
import { loadNativeDeviceBinding, verifyEnrolledDeviceCertActive } from '../auth/nativeDeviceBinding.js'
import { issueNativeReauthChallenge, type ReauthOperation } from '../auth/nativeReauthProof.js'
import { readSystemActionBody } from './httpLifetime.js'
import { SystemOperationRejected, type SystemOperationRejectedCode } from './operations.js'
import { ProposalKeyringError } from './proposalKeyring.js'
import type { SystemActionsService } from './service.js'

const UUID = '[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}'
const readPath = new RegExp(`^/api/me/system-actions/(${UUID})(/result)?$`)
const writePath = new RegExp(`^/api/auth/system-actions/(${UUID})/(challenge|confirm|deny|reconcile)$`)
const reauthChallengePath = new RegExp(`^/api/auth/system-actions/(${UUID})/reauth-challenge$`)
const challengeSchema = z.object({ deviceId: z.string().uuid(), previewHash: z.string().regex(/^[a-f0-9]{64}$/) }).strict()
const confirmSchema = challengeSchema.extend({ nonce: z.string().regex(/^[A-Za-z0-9_-]{43}$/) }).strict()
const reauthChallengeSchema = z.object({
  deviceId: z.string().uuid(),
  operation: z.enum(['challenge', 'confirm', 'deny', 'reconcile']),
}).strict()
function parse<T>(schema: z.ZodType<T>, raw: unknown): T {
  const result = schema.safeParse(raw)
  if (!result.success) throw new HttpError(400, 'INVALID_INPUT', '请重新打开确认。')
  return result.data
}
function mapRejectedOperationToHttp(code: SystemOperationRejectedCode): { status: number; message: string } {
  switch (code) {
    case 'NOT_FOUND':
      return { status: 404, message: '操作不存在。' }
    case 'INVALID_INPUT':
      return { status: 400, message: '操作不可用或权限已变化，请刷新查看。' }
    case 'FORBIDDEN':
    case 'CONFIRMATION_REQUIRED':
    case 'CLIENT_UPGRADE_REQUIRED':
    case 'AUTHORIZATION_REVOKED':
    case 'EPOCH_MISMATCH':
    case 'SCOPE_INVALIDATED':
      return { status: 403, message: '操作不可用或权限已变化，请刷新查看。' }
    case 'LEGACY_TICKET_UNBOUND':
      return { status: 409, message: '该旧提案缺少受理快照证明，请重新发起操作。' }
    case 'RECONCILIATION_REQUIRED':
      return { status: 409, message: '执行结果待核对，请勿重复执行。' }
    case 'CONFLICT':
      return { status: 409, message: '操作不可用或状态已变化，请刷新查看。' }
    case 'UNAVAILABLE':
      return { status: 503, message: '系统操作暂不可用，请稍后重试。' }
  }
}

export interface SystemActionsBrowserHttpDeps {
  service: SystemActionsService
  jwtSecret: string | Uint8Array
  firstPartyOrigin: string | null
  /** Provided exclusively by the personal master. Has no request input. */
  personalConfirmationOrigin?: () => Promise<string | null>
  runner: QueryRunner
}

async function browserPrincipal(req: IncomingMessage, deps: SystemActionsBrowserHttpDeps) {
  const origin = deps.firstPartyOrigin
  if (!origin || !deps.personalConfirmationOrigin || !req.headers.origin || req.headers.origin === origin ||
      normalizeConfirmationOrigin(origin) !== origin) {
    return requireBrowserConfirmationPrincipal(req, deps)
  }
  // Same browser proof and operation policy for both exact configured sites.
  // Recheck the local service identity for each POST, including the final one.
  const pin = await deps.personalConfirmationOrigin()
  if (!pin || req.headers.origin !== pin) {
    throw new HttpError(403, 'BROWSER_CONFIRMATION_REQUIRED', '请在本人登录的第一方页面重新打开确认。')
  }
  return requireBrowserConfirmationPrincipal(req, { ...deps, firstPartyOrigin: pin })
}
export function makeSystemActionsBrowserHandler(deps: SystemActionsBrowserHttpDeps): (req: IncomingMessage, res: ServerResponse, signal?: AbortSignal) => Promise<void> {
  return async (req, res, signal) => {
    res.setHeader('Cache-Control', 'no-store')
    const path = new URL(req.url ?? '/', 'http://system-actions.invalid').pathname
    const read = readPath.exec(path)
    const write = writePath.exec(path)
    const reauthChallenge = reauthChallengePath.exec(path)
    if (!read && !write && !reauthChallenge) throw new HttpError(404, 'NOT_FOUND', '操作不存在。')
    const authenticateActiveCaller = async () => {
      const user = await admitRequest('signed-in', req, deps)
      const active = await deps.runner.query<{ role: string }>("SELECT role FROM users WHERE id=$1 AND status='active' AND deleted_at IS NULL", [user.id])
      if (active.rows[0]?.role !== user.role) throw new HttpError(403, 'FORBIDDEN', '请重新登录后查看。')
      return user
    }
    try {
      if (read) {
        if (req.method !== 'GET') throw new HttpError(405, 'METHOD_NOT_ALLOWED', 'GET required')
        const user = await authenticateActiveCaller()
        const callerRole = user.role === 'admin' ? 'admin' : 'user'
        sendJson(
          res,
          200,
          read[2]
            ? await deps.service.result(user.id, read[1]!, callerRole)
            : await deps.service.detail(user.id, read[1]!, callerRole),
        )
        return
      }
      if (reauthChallenge) {
        if (!isNativeClientMode(req)) throw new HttpError(404, 'NOT_FOUND', '操作不存在。')
        if (req.method !== 'POST') throw new HttpError(405, 'METHOD_NOT_ALLOWED', 'POST required')
        const user = await authenticateActiveCaller()
        const rawBody = await readSystemActionBody(req, 4 * 1024, signal)
        const input = parse(reauthChallengeSchema, rawBody)
        const binding = await loadNativeDeviceBinding(user.id, input.deviceId, { runner: deps.runner })
        if (!binding || binding.trustTier !== 'enrolled_cert' || !binding.certFp) {
          throw new HttpError(403, 'REAUTH_PROOF_REQUIRED', '请在本机重新验证身份后再确认。')
        }
        const certLive = await verifyEnrolledDeviceCertActive(user.id, binding.deviceId, binding.certFp, deps.runner)
        if (!certLive) {
          throw new HttpError(403, 'REAUTH_PROOF_REQUIRED', '请在本机重新验证身份后再确认。')
        }
        const actionId = reauthChallenge[1]!
        const callerRole = user.role === 'admin' ? 'admin' : 'user'
        const isRescueOp = input.operation === 'deny' || input.operation === 'reconcile'
        const { previewHash } = isRescueOp
          ? await deps.service.rescueBinding(user.id, actionId, callerRole)
          : await deps.service.detail(user.id, actionId, callerRole)
        const issued = await issueNativeReauthChallenge(
          { userId: user.id, actionId, previewHash, deviceId: input.deviceId, operation: input.operation },
          { runner: deps.runner },
        )
        sendJson(res, 200, { ...issued, previewHash, operation: input.operation })
        return
      }
      if (req.method !== 'POST') throw new HttpError(405, 'METHOD_NOT_ALLOWED', 'POST required')
      const id = write![1]!
      const action = write![2]! as ReauthOperation
      const nativeMode = isNativeClientMode(req)
      let principal: BrowserConfirmationPrincipal
      let body: unknown
      if (nativeMode) {
        // OCV5-1168 native path: Bearer + device-key ReauthProof bound to operation + serverChallenge + action/preview/device.
        const caller = await authenticateNativeConfirmationCaller(req, deps)
        body = await readSystemActionBody(req, 16 * 1024, signal)
        const bodyObj = body && typeof body === 'object' ? (body as Record<string, unknown>) : null
        const bodyDevice = bodyObj?.deviceId
        const bodyNonce = action === 'confirm' ? bodyObj?.nonce : undefined
        const callerRole = caller.claims.role === 'admin' ? 'admin' : 'user'
        const isRescueAction = action === 'deny' || action === 'reconcile'
        const { previewHash } = isRescueAction
          ? await deps.service.rescueBinding(caller.claims.sub, id, callerRole)
          : await deps.service.detail(caller.claims.sub, id, callerRole)
        principal = await requireNativeConfirmationPrincipal(caller, {
          operation: action,
          actionId: id,
          previewHash,
          ...(typeof bodyDevice === 'string' ? { deviceId: bodyDevice } : {}),
          ...(typeof bodyNonce === 'string' ? { serverChallenge: bodyNonce } : {}),
        }, deps)
      } else {
        principal = await browserPrincipal(req, deps)
        body = await readSystemActionBody(req, 16 * 1024, signal)
      }
      if (action === 'reconcile') {
        parse(z.object({}).strict(), body)
        sendJson(res, 200, await deps.service.reconcile(principal.id, id, principal.role))
        return
      }
      if (action === 'deny') {
        parse(z.object({}).strict(), body)
        sendJson(res, 200, await deps.service.deny(principal, id))
        return
      }
      // Browser/control executors require their own claim and receipt adapters before exposure.
      if ((await deps.service.detail(principal.id, id, principal.role)).executor !== 'master') {
        throw new HttpError(503, 'UNAVAILABLE', '此操作尚不能在当前设备执行。')
      }
      if (action === 'challenge') {
        const input = parse(challengeSchema, body)
        const challenged = await deps.service.challenge(principal, id, input.deviceId, input.previewHash)
        if (nativeMode) {
          // Bind the ledger-issued nonce as the single-use serverChallenge for the subsequent native `confirm`.
          await issueNativeReauthChallenge(
            { userId: principal.id, actionId: id, previewHash: input.previewHash, deviceId: input.deviceId, operation: 'confirm', challenge: challenged.nonce },
            { runner: deps.runner },
          )
        }
        sendJson(res, 200, challenged)
      } else {
        sendJson(res, 200, await deps.service.confirm(principal, id, parse(confirmSchema, body)))
      }
    } catch (e) {
      if (e instanceof SystemActionError) {
        const status = e.code === 'NOT_FOUND' ? 404 : e.code === 'INVALID_INPUT' ? 400 : 409
        throw new HttpError(status, e.code, e.code === 'RECONCILIATION_REQUIRED' ? '执行结果待核对，请勿重复执行。' : '操作不可用或状态已变化，请刷新查看。')
      }
      if (e instanceof SystemOperationRejected) {
        const mapped = mapRejectedOperationToHttp(e.code)
        throw new HttpError(mapped.status, e.code, mapped.message)
      }
      if (e instanceof ProposalKeyringError) {
        throw new HttpError(503, 'UNAVAILABLE', '系统操作暂不可用，请稍后重试。')
      }
      throw e
    }
  }
}

/** Router adapter retains its common maintenance, request-id and error handling. */
export async function dispatchSystemActionsBrowserRoute(
  req: IncomingMessage, res: ServerResponse,
  _ctx: import('../http/handlers.js').RequestContext,
  deps: import('../http/handlers.js').CommercialHttpDeps,
): Promise<void> {
  if (!deps.systemActionsHttp) throw new HttpError(503, 'UNAVAILABLE', '系统操作暂不可用。')
  await deps.systemActionsHttp(req, res)
}
