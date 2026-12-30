import { createHash } from 'node:crypto'
import {
  SYSTEM_ACTIONS_INTERNAL_PATH,
  SYSTEM_HELP_CAPABILITY,
  SYSTEM_HELP_CAPABILITY_V2,
  SYSTEM_HELP_V2_FEATURES,
  sanitizeSystemHelpInvalidFields,
  type SystemHelpCapabilities,
  type SystemHelpInvalidField,
} from '@openclaude/protocol'
/** Container authentication + dedicated scoped help grants. There is deliberately no execute/confirm command. */
import type { IncomingMessage, ServerResponse } from 'node:http'
import { z } from 'zod'
import { SystemActionError } from '@openclaude/storage'
import { ContainerIdentityError, type ContainerIdentity, type ContainerIdentityRepo } from '../auth/containerIdentity.js'
import { admitContainerRequest } from '../middleware/requestAdmission.js'
import { signCatalogCursor, verifyCatalogCursor } from '../auth/policyEngine.js'
import type { QueryRunner } from '../db/queries.js'
import { HttpError, sendJson, setSecurityHeaders } from '../http/util.js'
import { readSystemActionBody } from './httpLifetime.js'
import { resolveCurrentSystemHelpActor } from './helpActor.js'
import { isCommandKindAllowedByGrant, SystemHelpGrantError, type SystemHelpGrantSigner } from './helpGrant.js'
import {
  getSystemOperationRejectedFields,
  type SystemOperationCatalogFilter,
  SystemOperationRejected,
} from './operations.js'
import type { SystemActionsService } from './service.js'

export const INTERNAL_SYSTEM_ACTIONS_PATH = SYSTEM_ACTIONS_INTERNAL_PATH

const token = z.string().min(1).max(4096)
const operationId = z.string().regex(/^[a-z][a-z0-9.-]{1,99}$/)
const idempotencyKey = z.string().min(1).max(128).regex(/^[A-Za-z0-9._:-]+$/)
const clientProtocolVersion = z.union([z.literal(1), z.literal(2)]).optional()
const catalogCursor = z.string().min(1).max(1024).optional()

const command = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('refresh'), bootstrap: token }).strict(),
  z.object({ kind: z.literal('capabilities'), grant: token, clientProtocolVersion }).strict(),
  z.object({
    kind: z.literal('catalog'),
    grant: token,
    after: z.string().max(100).optional(),
    limit: z.number().int().min(1).max(50).optional(),
    cursor: catalogCursor,
    topic: z.string().min(1).max(100).optional(),
    effect: z.enum(['read', 'write']).optional(),
    query: z.string().min(1).max(200).optional(),
    clientProtocolVersion,
  }).strict(),
  z.object({ kind: z.literal('read'), grant: token, operationId, args: z.unknown().optional(), clientProtocolVersion }).strict(),
  z.object({ kind: z.literal('prepare'), grant: token, operationId, args: z.unknown().optional(), idempotencyKey, clientProtocolVersion }).strict(),
  z.object({ kind: z.literal('apply'), grant: token, operationId, args: z.unknown().optional(), idempotencyKey, clientProtocolVersion }).strict(),
  z.object({ kind: z.literal('result'), grant: token, proposalId: z.string().uuid(), clientProtocolVersion }).strict(),
  z.object({ kind: z.literal('lookup-by-key'), grant: token, idempotencyKey, clientProtocolVersion }).strict(),
])

const MASTER_CAPABILITIES: SystemHelpCapabilities = Object.freeze({
  protocolVersion: 2,
  capabilities: Object.freeze([
    SYSTEM_HELP_CAPABILITY,
    SYSTEM_HELP_CAPABILITY_V2,
    ...SYSTEM_HELP_V2_FEATURES,
  ]),
})

const SAFE_ERROR_TEMPLATES: Readonly<Record<string, { status: number; message: string }>> = Object.freeze({
  INVALID_INPUT: { status: 400, message: '无效的系统帮助请求。' },
  UNAUTHORIZED: { status: 401, message: '容器身份无法核验。' },
  FORBIDDEN: { status: 403, message: '当前身份无权执行该系统操作。' },
  CONFIRMATION_REQUIRED: { status: 403, message: '该操作属于中/高风险，需要用户确认，请改用 prepare 生成确认卡。' },
  CLIENT_UPGRADE_REQUIRED: { status: 403, message: '请升级系统帮助客户端后再发起该写操作。' },
  INVALID_CONTEXT: { status: 403, message: '当前回合的系统帮助凭证已失效，请重新核验。' },
  CONTEXT_EXPIRED: { status: 403, message: '当前回合的系统帮助凭证已过期，请重新核验。' },
  AUTHORIZATION_REVOKED: { status: 403, message: '当前授权已撤销，请刷新状态后重新核验。' },
  SCOPE_INVALIDATED: { status: 403, message: '当前操作作用域已失效，请重新核验。' },
  EPOCH_MISMATCH: { status: 403, message: '当前权限状态已变化，请刷新后重新核验。' },
  NOT_FOUND: { status: 404, message: '未找到对应的系统操作记录。' },
  METHOD_NOT_ALLOWED: { status: 405, message: 'POST required' },
  CONFLICT: { status: 409, message: '操作不可用或状态已变化，请重新查看。' },
  EXPIRED: { status: 409, message: '该系统操作提案已过期，请重新发起。' },
  INVALID_PROOF: { status: 409, message: '确认凭证无效或已失效，请重新核验。' },
  RECONCILIATION_REQUIRED: { status: 409, message: '执行结果待核对，请勿重复执行。' },
  LEGACY_TICKET_UNBOUND: { status: 409, message: '该旧提案缺少受理快照证明，请重新发起操作。' },
  UPSTREAM_V2_UNSUPPORTED: { status: 501, message: '当前服务端暂不支持该 V2 系统帮助能力。' },
  UNAVAILABLE: { status: 503, message: '系统操作暂不可用。' },
})

function sendSafeError(
  res: ServerResponse,
  code: string,
  fallbackStatus?: number,
  fields?: readonly SystemHelpInvalidField[],
): void {
  const entry = SAFE_ERROR_TEMPLATES[code]
  if (entry) {
    const safeFields = code === 'INVALID_INPUT' && fields ? sanitizeSystemHelpInvalidFields(fields) : []
    sendJson(res, entry.status, {
      error: {
        code,
        message: entry.message,
        ...(safeFields.length > 0 ? { fields: safeFields } : {}),
      },
    })
    return
  }
  if (fallbackStatus !== undefined && fallbackStatus >= 400 && fallbackStatus < 500) {
    sendJson(res, fallbackStatus === 413 ? 413 : 400, {
      error: { code: 'INVALID_INPUT', message: '无效的系统帮助请求。' },
    })
    return
  }
  sendJson(res, 503, { error: { code: 'UNAVAILABLE', message: '系统操作暂不可用。' } })
}

export function makeInternalSystemActionsHandler(deps: {
  identityRepo: ContainerIdentityRepo
  runner: QueryRunner
  service: SystemActionsService
  grants: SystemHelpGrantSigner
  /** The runtime tracks the entire authentication/body/PG/business-read lifecycle before pool close. */
  track<T>(operation: (signal: AbortSignal) => Promise<T>): Promise<T>
  verify?: (req: IncomingMessage, ctx: { hostUuid: string; boundIp: string }) => Promise<ContainerIdentity>
}): (req: IncomingMessage, res: ServerResponse, ctx: { hostUuid: string; boundIp: string }) => Promise<void> {
  return async (req, res, ctx) => {
    setSecurityHeaders(res); res.setHeader('Cache-Control', 'no-store')
    if (req.method !== 'POST') { sendSafeError(res, 'METHOD_NOT_ALLOWED'); return }
    try {
      await deps.track(async signal => {
        const identity = await (deps.verify ? deps.verify(req, ctx) : admitContainerRequest(req, ctx, deps.identityRepo))
        const parsed = command.safeParse(await readSystemActionBody(req, 4 * 1024 * 1024, signal))
        if (!parsed.success) throw new HttpError(400, 'INVALID_INPUT', '无效的系统帮助请求。')
        const input = parsed.data
        if (input.kind === 'refresh') {
          const original = deps.grants.verifyBootstrap(input.bootstrap)
          const current = await resolveCurrentSystemHelpActor(deps.runner, identity, original)
          // Strictly return `{ token, expiresAt }` to preserve Old Relay `.strict()` compatibility.
          sendJson(res, 200, deps.grants.issue(current.scope))
          return
        }
        const proof = deps.grants.verify(input.grant)
        if (input.kind === 'capabilities') {
          // Any valid grant (including legacy v1 grants) may query read-only protocol capabilities.
          await resolveCurrentSystemHelpActor(deps.runner, identity, proof, proof.securityEpoch)
          sendJson(res, 200, MASTER_CAPABILITIES)
          return
        }
        if (!isCommandKindAllowedByGrant(proof, input.kind)) {
          throw new SystemHelpGrantError('INVALID_CONTEXT')
        }
        const { actor } = await resolveCurrentSystemHelpActor(deps.runner, identity, proof, proof.securityEpoch)
        switch (input.kind) {
          case 'catalog': {
            if (input.cursor !== undefined && input.after !== undefined) {
              throw new HttpError(400, 'INVALID_INPUT', '无效的系统帮助请求。')
            }
            const effectiveLimit = input.limit ?? 30
            const userAuthzEpoch = proof.admission?.userAuthzEpoch ?? proof.securityEpoch
            const catalogFilter: SystemOperationCatalogFilter | undefined =
              input.topic !== undefined || input.effect !== undefined || input.query !== undefined
                ? {
                    ...(input.topic !== undefined ? { topic: input.topic } : {}),
                    ...(input.effect !== undefined ? { effect: input.effect } : {}),
                    ...(input.query !== undefined ? { query: input.query } : {}),
                  }
                : undefined
            const filterHash = createHash('sha256')
              .update(
                JSON.stringify({
                  limit: effectiveLimit,
                  role: actor.role,
                  ...(catalogFilter?.topic !== undefined ? { topic: catalogFilter.topic } : {}),
                  ...(catalogFilter?.effect !== undefined ? { effect: catalogFilter.effect } : {}),
                  ...(catalogFilter?.query !== undefined ? { query: catalogFilter.query } : {}),
                }),
              )
              .digest('hex')
            const catalogVersion = deps.service.registry.catalogVersion
            let after = input.after
            if (input.cursor !== undefined) {
              const verified = verifyCatalogCursor(
                input.cursor,
                { subjectId: actor.userId, userAuthzEpoch, filterHash, catalogVersion },
                deps.service.catalogCursorSecret,
              )
              if (!verified.ok) {
                throw new HttpError(400, 'INVALID_INPUT', '无效的系统帮助请求。')
              }
              after = verified.after
            }
            const page = await deps.service.registry.catalog(actor, after, input.limit, catalogFilter)
            const wantsV2Cursor = input.clientProtocolVersion === 2 || input.cursor !== undefined
            if (!wantsV2Cursor) {
              sendJson(res, 200, page)
              return
            }
            const nextCursor = page.next !== null
              ? signCatalogCursor(
                  {
                    subjectId: actor.userId,
                    userAuthzEpoch,
                    filterHash,
                    catalogVersion,
                    after: page.next,
                  },
                  deps.service.catalogCursorSecret,
                )
              : null
            sendJson(res, 200, { ...page, nextCursor })
            return
          }
          case 'read':
            sendJson(res, 200, await deps.service.registry.read(actor, input.operationId, input.args === undefined ? {} : input.args))
            return
          case 'prepare': {
            const descriptor = deps.service.registry.getOperationDescriptor(input.operationId)
            if (
              descriptor &&
              descriptor.effect === 'write' &&
              deps.service.registry.isRoleAllowedForOperation(actor.role, input.operationId) &&
              descriptor.minProtocolVersion === 2 &&
              input.clientProtocolVersion !== 2
            ) {
              sendSafeError(res, 'CLIENT_UPGRADE_REQUIRED')
              return
            }
            sendJson(
              res,
              200,
              await deps.service.prepare(
                actor,
                input.operationId,
                input.args === undefined ? {} : input.args,
                input.idempotencyKey,
                {
                  admission: proof.admission ?? null,
                  tenantOrgId: proof.admission?.orgScopeCap?.orgId ?? null,
                  sourceScope: proof.admission?.source ?? 'legacy_v1',
                },
              ),
            )
            return
          }
          case 'apply': {
            const descriptor = deps.service.registry.getOperationDescriptor(input.operationId)
            if (
              descriptor &&
              descriptor.effect === 'write' &&
              deps.service.registry.isRoleAllowedForOperation(actor.role, input.operationId) &&
              descriptor.minProtocolVersion === 2 &&
              input.clientProtocolVersion !== 2
            ) {
              sendSafeError(res, 'CLIENT_UPGRADE_REQUIRED')
              return
            }
            sendJson(
              res,
              200,
              await deps.service.applyDirect(
                actor,
                input.operationId,
                input.args === undefined ? {} : input.args,
                input.idempotencyKey,
                {
                  admission: proof.admission ?? null,
                  tenantOrgId: proof.admission?.orgScopeCap?.orgId ?? null,
                  sourceScope: proof.admission?.source ?? 'legacy_v1',
                },
              ),
            )
            return
          }
          case 'result':
            sendJson(res, 200, await deps.service.result(actor.userId, input.proposalId, actor.role, { sessionId: actor.sessionId }))
            return
          case 'lookup-by-key':
            sendJson(res, 200, await deps.service.lookupByKey(actor, input.idempotencyKey))
            return
        }
      })
    } catch (e) {
      if (e instanceof ContainerIdentityError) { sendSafeError(res, 'UNAUTHORIZED'); return }
      if (e instanceof SystemHelpGrantError) { sendSafeError(res, e.code); return }
      if (e instanceof SystemOperationRejected || e instanceof SystemActionError) {
        const fields = e instanceof SystemOperationRejected ? getSystemOperationRejectedFields(e) : undefined
        sendSafeError(res, e.code, undefined, fields)
        return
      }
      if (e instanceof HttpError) {
        sendSafeError(res, e.code, e.status)
        return
      }
      sendSafeError(res, 'UNAVAILABLE')
    }
  }
}
