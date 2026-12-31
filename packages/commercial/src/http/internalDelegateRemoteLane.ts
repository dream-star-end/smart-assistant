/**
 * Master-side internal container endpoint for remote-pool delegate & remote swarm lanes (OCV5-835 / OCV5-1185).
 * Enforces verified v5 deployment gate, container 2FA, ExecutionSpan child sessionKey & billingScope classification,
 * parentTurnKey verification, slotGroup ownership, rolling lease TTL, and full rollback compensation.
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Pool } from 'pg'

import { isRecord, readBoundedJson, sendJson } from '@openclaude/kernel'
import {
  type AuthorityBillingAttribution,
  type Cc5PolicyEnvironment,
  type RemoteExecutionBackend,
  DELEGATE_REMOTE_LANE_ENSURE_PATH,
  DELEGATE_REMOTE_LANE_RELEASE_PATH,
  delegateRemoteLaneWindow,
  TURN_LEASE_TTL_MS,
  isAllowedDelegateModel,
  isDelegateRemoteLaneInternalPath,
  isRemoteDriverChildSessionKey,
  isRemoteDriverExecutionBackend,
} from '@openclaude/protocol'
import { hasSelectedCodexVision, isLegacyCodexVisionTwin } from '../account-pool/codexRemoteProfile.js'
import { computeRemoteSlotGroupId, isReservedVerificationSessionKey } from '../account-pool/remotePool/index.js'
import {
  selectMasterCc5Backend,
  type createMasterCc5Runtime,
} from '../agent-sandbox/cc5Runtime.js'
import {
  type ContainerIdentity,
  ContainerIdentityError,
  type ContainerIdentityRepo,
} from '../auth/containerIdentity.js'
import { admitContainerRequest } from '../middleware/requestAdmission.js'
import type { makeLoadUserModelAuthz } from '../auth/userModelAuthz.js'
import type { ModelCatalogCache } from '../billing/modelCatalog.js'
import {
  lookupSingleOpenTurn,
  verifyAndBindParentTurnFromEvidence,
} from '../billing/openTurnAttribution.js'
import { bindAuthorityTurnDispatch } from '../billing/verificationSponsorship.js'
import {
  deriveRemoteSlotGroupId,
  extractExecutionSpanFromShutdownCtx,
  normalizeSlotGroupId,
  resolveExecutionSpan,
  stampDispatchExecutionSpan,
} from '../dispatch/executionSpanRegistry.js'
import { noteImageTurnEnd } from '../dispatch/imageHandoffGate.js'
import { dispatchOcpLifecycle, recordOcpDispatchTerminal } from '../dispatch/ocpProcessLifecycleHook.js'
import { type Queryable, admitDispatchTx } from '../dispatch/turnDispatchStore.js'
import type { assertFlavorIdentity } from '../flavor/assertFlavor.js'
import { isCommercialDeployment, isCommercialRemotePoolEnabled } from '../configRegistry/modelAvailability.js'
import { getRuntimeChannel } from '../runtimeChannel.js'
import type { AuthoritySigner } from '../ws/authoritySigner.js'
import { REQUEST_ID_HEADER, ensureRequestId, setSecurityHeaders } from './util.js'

export {
  DELEGATE_REMOTE_LANE_ENSURE_PATH,
  DELEGATE_REMOTE_LANE_RELEASE_PATH,
  isDelegateRemoteLaneInternalPath,
}

const MAX_BODY_BYTES = 32 * 1024
const AGENT_ID_RE = /^[A-Za-z0-9_:-]{1,128}$/
const MODEL_ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/
const HEX64_RE = /^[a-f0-9]{64}$/
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const GENERATION_RE = /^[1-9][0-9]{0,15}$/

export type DelegateRemoteLaneHandler = (
  req: IncomingMessage,
  res: ServerResponse,
  ctx: { hostUuid: string; boundIp: string },
  path: string,
) => Promise<void>

export interface DelegateRemoteLaneDeps {
  identityRepo: ContainerIdentityRepo
  verify?: (
    req: IncomingMessage,
    ctx: { hostUuid: string; boundIp: string },
  ) => Promise<ContainerIdentity>
  runtimeKind?: 'docker' | 'desktop'
  pool: Pool
  flavorIdentity: ReturnType<typeof assertFlavorIdentity>
  env: Cc5PolicyEnvironment
  loadUserModelAuthz: ReturnType<typeof makeLoadUserModelAuthz>
  cc5RuntimeRef: { current: ReturnType<typeof createMasterCc5Runtime> }
  getModelAuthoritySigner: () => AuthoritySigner | null | undefined
  getModelCatalog: () => ModelCatalogCache | null | undefined
}

function sendJsonResponse(
  res: ServerResponse,
  status: number,
  body: Record<string, unknown>,
  requestId: string,
): void {
  sendJson(res, status, body, { [REQUEST_ID_HEADER]: requestId })
}

async function readJsonObject(req: IncomingMessage): Promise<Record<string, unknown>> {
  let parsed: unknown
  try {
    parsed = await readBoundedJson(req, MAX_BODY_BYTES, { emptyValue: {} })
  } catch (err) {
    if ((err as { code?: string } | null)?.code === 'PAYLOAD_TOO_LARGE') {
      throw new Error('DELEGATE_REMOTE_LANE_BODY_TOO_LARGE')
    }
    throw new Error('DELEGATE_REMOTE_LANE_INVALID_JSON')
  }
  if (!isRecord(parsed)) {
    throw new Error('DELEGATE_REMOTE_LANE_INVALID_BODY')
  }
  return parsed
}

function statusForError(code: string): number {
  if (code === 'DELEGATE_REMOTE_LANE_DEADLINE') return 504
  if (
    code === 'DELEGATE_REMOTE_LANE_INVALID_JSON' ||
    code === 'DELEGATE_REMOTE_LANE_INVALID_BODY' ||
    code === 'DELEGATE_REMOTE_LANE_INVALID_SESSION_KEY' ||
    code === 'DELEGATE_REMOTE_LANE_INVALID_MODEL' ||
    code === 'DELEGATE_REMOTE_LANE_MODEL_FAMILY_NOT_ALLOWED' ||
    code === 'DELEGATE_REMOTE_LANE_NOT_REMOTE_POOL' ||
    code === 'DELEGATE_REMOTE_LANE_INVALID_RELEASE_SCOPE'
  ) {
    return 400
  }
  if (code === 'DELEGATE_REMOTE_LANE_BODY_TOO_LARGE') return 413
  if (
    code === 'DELEGATE_REMOTE_LANE_MODEL_FORBIDDEN' ||
    code === 'DELEGATE_REMOTE_LANE_PARENT_TURN_INVALID' ||
    code === 'DELEGATE_REMOTE_LANE_SLOT_GROUP_INVALID' ||
    code === 'REMOTE_SESSION_KEY_RESERVED'
  ) {
    return 403
  }
  if (
    code === 'REMOTE_LANE_UNAVAILABLE' ||
    code === 'REMOTE_LANE_CAPACITY_EXHAUSTED' ||
    code === 'REMOTE_NODE_PROFILE_CAPACITY_EXHAUSTED' ||
    code === 'REMOTE_NODE_MEMORY_EXHAUSTED' ||
    code === 'REMOTE_NODE_TASKS_EXHAUSTED' ||
    code === 'REMOTE_POOL_DRAINING_RETRY_LATER' ||
    code === 'DELEGATE_REMOTE_LANE_RUNTIME_UNAVAILABLE'
  ) {
    return 503
  }
  return 500
}

/**
 * Ownership-bound terminal transition on `turn_dispatches`.
 * Distinguishes:
 *   - `'forbidden'`: dispatch does not exist or does not belong to (userId, containerId, sessionId, ownerId)
 *     -> caller MUST abort and MUST NOT stop any lane (B2).
 *   - `'already_terminal'`: dispatch belongs to this exact owner and is already terminal (idempotent).
 *   - `'updated'`: dispatch transitioned cleanly to terminal.
 */
async function terminateOwnedDispatch(
  pool: Queryable,
  args: {
    dispatchId: string
    userId: number
    containerId: number
    sessionId: string
    ownerId: string
    leaseEpoch: number
    outcome: 'completed' | 'interrupted' | 'executed_error' | 'not_accepted'
  },
): Promise<{ status: 'updated' | 'already_terminal' | 'forbidden' }> {
  const existing = await pool.query<{
    user_id: string
    agent_container_id: string | null
    session_id: string
    owner_id: string | null
    status: string
    lease_epoch: string | number
  }>(
    `/* delegate-remote-lane:check-owned */
     SELECT user_id::text, agent_container_id::text, session_id, owner_id, status, lease_epoch
       FROM turn_dispatches
      WHERE dispatch_id = $1::uuid
      LIMIT 1`,
    [args.dispatchId],
  )
  const row = existing.rows[0]
  if (
    !row ||
    row.user_id !== String(args.userId) ||
    row.agent_container_id !== String(args.containerId) ||
    row.session_id !== args.sessionId ||
    row.owner_id !== args.ownerId ||
    Number(row.lease_epoch) !== args.leaseEpoch
  ) {
    return { status: 'forbidden' }
  }
  if (row.status === 'terminal') {
    return { status: 'already_terminal' }
  }
  const clientNotified =
    args.outcome !== 'executed_error' && args.outcome !== 'not_accepted'
  const result = await pool.query(
    `/* delegate-remote-lane:release-owned */
     UPDATE turn_dispatches
        SET status = 'terminal',
            outcome = $7,
            client_notified = $8,
            terminal_at = COALESCE(terminal_at, NOW()),
            lease_until = NULL
      WHERE dispatch_id = $1::uuid
        AND user_id = $2::bigint
        AND agent_container_id = $3::bigint
        AND session_id = $4
        AND owner_id = $5
        AND lease_epoch = $6
        AND status IN ('admitted', 'accepted', 'rejecting')
        AND terminal_at IS NULL
      RETURNING dispatch_id`,
    [
      args.dispatchId,
      String(args.userId),
      String(args.containerId),
      args.sessionId,
      args.ownerId,
      args.leaseEpoch,
      args.outcome,
      clientNotified,
    ],
  )
  if ((result.rowCount ?? 0) > 0) {
    // Headless children have no browser final. Only the winning dispatch CAS
    // signals the boundary; the gate retries if gateway cleanup is still busy.
    noteImageTurnEnd(args.containerId, 'headless')
    await dispatchOcpLifecycle(pool, args.dispatchId, () =>
      recordOcpDispatchTerminal(pool, {
        dispatchId: args.dispatchId, expectedEpoch: args.leaseEpoch, outcome: args.outcome,
      }),
    )
    return { status: 'updated' }
  }
  return { status: 'already_terminal' }
}

/**
 * Verify or resolve Master-authoritative parent billing attribution for a child turn.
 * Explicit `parentTurnKey` MUST belong to an ACTIVE (non-terminal, non-fenced) dispatch
 * owned by `(userId, containerId)` — never an arbitrary historical or already-waived turn (B3).
 */
async function resolveMasterChildAttribution(
  pool: Pick<Pool, 'query' | 'connect'>,
  args: {
    userId: number
    containerId: number
    requestedParentTurnKey?: string
    requestedParentSessionId?: string
    delegateAgentId: string
  },
): Promise<{ attribution: AuthorityBillingAttribution; verifiedParentRootTurnId?: string }> {
  let verifiedParentTurnKey: string | undefined
  let verifiedParentSessionId: string | undefined
  let verifiedParentRootTurnId: string | undefined

  if (args.requestedParentTurnKey) {
    const hit = await pool.query<{ session_id: string | null; shutdown_ctx?: unknown }>(
      `/* delegate-remote-lane:verify-parent-turn */
       SELECT session_id, shutdown_ctx
         FROM turn_dispatches
        WHERE user_id = $1::bigint
          AND agent_container_id = $2::bigint
          AND turn_key = $3
          AND status IN ('admitted', 'accepted')
          AND terminal_at IS NULL
          AND producer_fenced_at IS NULL
        ORDER BY admitted_at DESC
        LIMIT 1`,
      [String(args.userId), String(args.containerId), args.requestedParentTurnKey],
    )
    let rowSession = (hit.rowCount ?? 0) > 0 ? hit.rows[0]?.session_id : undefined
    const stampedParentRoot =
      (hit.rowCount ?? 0) > 0
        ? extractExecutionSpanFromShutdownCtx(hit.rows[0]?.shutdown_ctx)?.rootTurnId
        : undefined
    if (stampedParentRoot) {
      verifiedParentRootTurnId = stampedParentRoot
    }
    if ((hit.rowCount ?? 0) === 0) {
      // Positive Master-side evidence fallback ONLY (OCV5-898 R2): accept and backfill
      // `turn_dispatches.turn_key` only when `authority_turn_dispatches` or an inflight
      // `request_finalize_journal` already proves `turnKey` belongs to an active dispatch
      // owned by `(userId, containerId)`. Unverified keys (including old containers with
      // no receipt and no Master evidence) fail closed with 403.
      const bound = await verifyAndBindParentTurnFromEvidence(pool, {
        userId: BigInt(args.userId),
        containerId: BigInt(args.containerId),
        turnKey: args.requestedParentTurnKey,
        ...(args.requestedParentSessionId
          ? { requestedParentSessionId: args.requestedParentSessionId }
          : {}),
      })
      if (!bound) {
        throw new Error('DELEGATE_REMOTE_LANE_PARENT_TURN_INVALID')
      }
      rowSession = bound.sessionId
    }
    if (
      args.requestedParentSessionId &&
      typeof rowSession === 'string' &&
      rowSession.length > 0 &&
      rowSession !== args.requestedParentSessionId &&
      !rowSession.endsWith(`:${args.requestedParentSessionId}`)
    ) {
      throw new Error('DELEGATE_REMOTE_LANE_PARENT_TURN_INVALID')
    }
    verifiedParentTurnKey = args.requestedParentTurnKey
    verifiedParentSessionId =
      (typeof rowSession === 'string' && rowSession.length > 0 ? rowSession : undefined) ??
      args.requestedParentSessionId
  } else {
    const open = await lookupSingleOpenTurn(pool, {
      userId: BigInt(args.userId),
      containerId: BigInt(args.containerId),
    }).catch(() => null)
    if (open?.kind === 'one') {
      verifiedParentTurnKey = open.turn.turnKey
      verifiedParentSessionId = open.turn.sessionId || args.requestedParentSessionId
    } else if (args.requestedParentSessionId) {
      verifiedParentSessionId = args.requestedParentSessionId
    }
  }

  return {
    attribution: {
      mode: 'delegate',
      ...(verifiedParentTurnKey ? { parentTurnKey: verifiedParentTurnKey } : {}),
      ...(verifiedParentSessionId ? { parentSessionId: verifiedParentSessionId.slice(0, 256) } : {}),
      delegateAgentId: args.delegateAgentId.slice(0, 128),
    },
    ...(verifiedParentRootTurnId ? { verifiedParentRootTurnId } : {}),
  }
}

/**
 * Verify that an explicit `slotGroupSessionKey` (e.g. a swarm coordinator's session key)
 * belongs to the authenticated `(userId, containerId)` before allowing the child lane to
 * share that session's remote-pool concurrency slot group.
 */
async function verifyOwnedSlotGroupSessionKey(
  pool: Pick<Pool, 'query'>,
  args: {
    userId: number
    containerId: number
    requestedSlotGroupSessionKey?: string
    verifiedParentSessionId?: string
  },
): Promise<string | undefined> {
  const raw = args.requestedSlotGroupSessionKey
  if (!raw) return undefined
  if (
    raw.length > 512 ||
    /[\x00-\x1f\x7f]/.test(raw) ||
    isReservedVerificationSessionKey(raw) ||
    resolveExecutionSpan({ sessionKey: raw }).billingScope !== 'user_turn'
  ) {
    throw new Error('DELEGATE_REMOTE_LANE_SLOT_GROUP_INVALID')
  }
  if (
    args.verifiedParentSessionId &&
    (raw === args.verifiedParentSessionId || raw.endsWith(`:${args.verifiedParentSessionId}`))
  ) {
    return raw
  }
  const bindingHit = await pool.query(
    `/* delegate-remote-lane:verify-slot-group-binding */
     SELECT 1
       FROM remote_agent_bindings
      WHERE uid = $1
        AND container_db_id = $2
        AND session_key = $3
      LIMIT 1`,
    [String(args.userId), String(args.containerId), raw],
  )
  if ((bindingHit.rowCount ?? 0) > 0) {
    return raw
  }
  const dispatchHit = await pool.query(
    `/* delegate-remote-lane:verify-slot-group-dispatch */
     SELECT 1
       FROM turn_dispatches
      WHERE user_id = $1::bigint
        AND agent_container_id = $2::bigint
        AND (session_id = $3 OR $3 LIKE '%:' || session_id)
      LIMIT 1`,
    [String(args.userId), String(args.containerId), raw],
  )
  if ((dispatchHit.rowCount ?? 0) > 0) {
    return raw
  }
  throw new Error('DELEGATE_REMOTE_LANE_SLOT_GROUP_INVALID')
}

function buildDelegateChildExecutionSpan(args: {
  body: Record<string, unknown>
  userId: number
  dispatchId: string
  turnKey: string
  sessionKey: string
  clientMessageId: string
  billingRequestId: string
  ownerId: string
  billingAttribution: AuthorityBillingAttribution
  verifiedParentRootTurnId?: string
  verifiedSlotGroupSessionKey?: string
}) {
  // B5 Trust Boundary: Master derives `dispatchMode`, `billingScope`, `leasePolicy`, `spanId`,
  // `parentSpanId`, and `rootTurnId` strictly from authenticated child session identity,
  // verified parent turn evidence, and signed billing attribution — never from untrusted
  // container `body.executionSpan`, `body.rootTurnId`, or HTTP headers.
  const explicitSlotGroupId = normalizeSlotGroupId(args.body.slotGroupId)
  const resolvedSlotGroupId = args.verifiedSlotGroupSessionKey
    ? isCommercialDeployment()
      ? computeRemoteSlotGroupId(args.userId, args.verifiedSlotGroupSessionKey)
      : (explicitSlotGroupId ?? deriveRemoteSlotGroupId(args.userId, args.verifiedSlotGroupSessionKey))
    : undefined
  const authoritativeRootTurnId =
    args.verifiedParentRootTurnId ?? args.billingAttribution.parentTurnKey ?? args.turnKey
  return resolveExecutionSpan({
    trustExplicit: false,
    spanId: args.dispatchId,
    parentSpanId: args.billingAttribution.parentTurnKey ?? null,
    parentTurnKey: args.billingAttribution.parentTurnKey,
    rootTurnId: authoritativeRootTurnId,
    sessionKey: args.sessionKey,
    clientMessageId: args.clientMessageId,
    billingRequestId: args.billingRequestId,
    ownerId: args.ownerId,
    billingAttributionMode: args.billingAttribution.mode,
    slotGroupId: resolvedSlotGroupId,
  })
}

export function makeDelegateRemoteLaneHandler(
  deps: DelegateRemoteLaneDeps,
): DelegateRemoteLaneHandler {
  return async (req, res, ctx, path) => {
    const deadline = performance.now() + delegateRemoteLaneWindow.masterMs
    const checkReceiver = () => {
      if (res.destroyed || res.writableEnded || performance.now() >= deadline) {
        throw new Error('DELEGATE_REMOTE_LANE_DEADLINE')
      }
    }
    setSecurityHeaders(res)
    const requestId = ensureRequestId(req)
    res.setHeader(REQUEST_ID_HEADER, requestId)

    if (req.method !== 'POST') {
      sendJsonResponse(res, 405, { error: { code: 'METHOD_NOT_ALLOWED', message: 'POST required' } }, requestId)
      return
    }

    const isSelfhost =
      getRuntimeChannel() === 'v5' &&
      deps.flavorIdentity.status === 'ok' &&
      deps.flavorIdentity.flavor === 'selfhost'
    const commercialV4 =
      getRuntimeChannel() === 'v5' && deps.flavorIdentity.status === 'ok' &&
      deps.flavorIdentity.flavor === 'commercial' && isCommercialRemotePoolEnabled()
    if (!isSelfhost && !commercialV4) {
      sendJsonResponse(res, 404, { error: { code: 'NOT_FOUND', message: 'endpoint unavailable' } }, requestId)
      return
    }

    let identity: Awaited<ReturnType<typeof admitContainerRequest>>
    try {
      identity = await (deps.verify
        ? deps.verify(req, ctx)
        : admitContainerRequest(req, ctx, deps.identityRepo))
    } catch (err) {
      if (err instanceof ContainerIdentityError) {
        sendJsonResponse(res, 401, { error: { code: 'UNAUTHORIZED', message: 'identity verification failed' } }, requestId)
        return
      }
      throw err
    }

    try {
      const body = await readJsonObject(req)
      const sessionKey = typeof body.sessionKey === 'string' ? body.sessionKey.trim() : ''
      const preSpan = resolveExecutionSpan({ sessionKey, trustExplicit: false })
      if (
        !isRemoteDriverChildSessionKey(sessionKey) ||
        isReservedVerificationSessionKey(sessionKey) ||
        (preSpan.dispatchMode !== 'delegate' &&
          preSpan.dispatchMode !== 'swarm_worker' &&
          preSpan.dispatchMode !== 'roundtable_seat')
      ) {
        throw new Error('DELEGATE_REMOTE_LANE_INVALID_SESSION_KEY')
      }

      const cc5Runtime = deps.cc5RuntimeRef.current
      if (!cc5Runtime) {
        throw new Error('DELEGATE_REMOTE_LANE_RUNTIME_UNAVAILABLE')
      }

      if (path === DELEGATE_REMOTE_LANE_RELEASE_PATH) {
        const dispatchId = typeof body.dispatchId === 'string' ? body.dispatchId.trim() : ''
        const ownerId = typeof body.ownerId === 'string' ? body.ownerId.trim() : ''
        const leaseEpoch =
          typeof body.leaseEpoch === 'number' && Number.isSafeInteger(body.leaseEpoch) && body.leaseEpoch > 0
            ? body.leaseEpoch
            : 0
        const operationId = typeof body.operationId === 'string' ? body.operationId.trim() : ''
        const generation = typeof body.generation === 'string' ? body.generation.trim() : ''
        const outcomeRaw = typeof body.outcome === 'string' ? body.outcome : 'completed'
        const outcome =
          outcomeRaw === 'interrupted' || outcomeRaw === 'executed_error' || outcomeRaw === 'not_accepted'
            ? outcomeRaw
            : 'completed'
        const releaseLane = body.releaseLane !== false

        if (dispatchId && (!UUID_RE.test(dispatchId) || !ownerId || leaseEpoch <= 0)) {
          throw new Error('DELEGATE_REMOTE_LANE_INVALID_RELEASE_SCOPE')
        }
        if (releaseLane && (!UUID_RE.test(operationId) || (generation && !GENERATION_RE.test(generation)))) {
          throw new Error('DELEGATE_REMOTE_LANE_INVALID_RELEASE_SCOPE')
        }

        let dispatchUpdated = false
        if (dispatchId) {
          try {
            const r = await terminateOwnedDispatch(deps.pool, {
              dispatchId,
              userId: identity.userId,
              containerId: identity.containerId,
              sessionId: sessionKey,
              ownerId,
              leaseEpoch,
              outcome,
            })
            if (r.status === 'forbidden') {
              sendJsonResponse(res, 403, { released: false, state: 'forbidden', dispatchUpdated: false, sessionKey }, requestId)
              return
            }
            dispatchUpdated = r.status === 'updated'
          } catch (dbErr) {
            const message = dbErr instanceof Error ? dbErr.message.slice(0, 160) : 'dispatch release failed'
            sendJsonResponse(res, 503, { released: false, state: 'unknown', error: { code: 'DISPATCH_RELEASE_FAILED', message } }, requestId)
            return
          }
        }

        let laneState: 'released' | 'not_found' | 'mismatch' | 'unknown' | 'skipped' = 'skipped'
        let laneReleased = true
        if (releaseLane && typeof cc5Runtime.releaseSessionKey === 'function') {
          try {
            const r = await cc5Runtime.releaseSessionKey(identity.userId, sessionKey, {
              containerDbId: String(identity.containerId),
              operationId,
              ...(generation ? { generation } : {}),
            })
            laneState = r.state
            laneReleased = r.released
          } catch {
            laneState = 'unknown'
            laneReleased = false
          }
        }

        if (laneState === 'unknown') {
          sendJsonResponse(res, 503, { released: false, state: 'unknown', dispatchUpdated, sessionKey }, requestId)
          return
        }

        sendJsonResponse(res, 200, { released: laneReleased, state: laneState, dispatchUpdated, sessionKey }, requestId)
        return
      }

      if (path !== DELEGATE_REMOTE_LANE_ENSURE_PATH) {
        sendJsonResponse(res, 404, { error: { code: 'NOT_FOUND', message: 'unknown remote-lane path' } }, requestId)
        return
      }

      const signer = deps.getModelAuthoritySigner()
      const catalog = deps.getModelCatalog()
      if (!signer || !catalog) {
        throw new Error('DELEGATE_REMOTE_LANE_RUNTIME_UNAVAILABLE')
      }

      const rawModel = typeof body.model === 'string' ? body.model.trim() : ''
      if (!MODEL_ID_RE.test(rawModel)) {
        throw new Error('DELEGATE_REMOTE_LANE_INVALID_MODEL')
      }
      const rawAgentId = typeof body.agentId === 'string' ? body.agentId.trim() : 'main'
      const agentId = AGENT_ID_RE.test(rawAgentId) ? rawAgentId : 'main'
      const rawDelegateAgentId =
        typeof body.delegateAgentId === 'string' ? body.delegateAgentId.trim() : agentId
      const delegateAgentId = AGENT_ID_RE.test(rawDelegateAgentId) ? rawDelegateAgentId : agentId
      const rawParentTurnKey =
        typeof body.parentTurnKey === 'string' ? body.parentTurnKey.trim() : ''
      if (rawParentTurnKey && !HEX64_RE.test(rawParentTurnKey)) {
        throw new Error('DELEGATE_REMOTE_LANE_PARENT_TURN_INVALID')
      }
      const rawParentSessionId =
        typeof body.parentSessionId === 'string' && body.parentSessionId.trim().length <= 256
          ? body.parentSessionId.trim()
          : undefined
      const rawSlotGroupInput =
        typeof body.slotGroupSessionKey === 'string'
          ? body.slotGroupSessionKey.trim()
          : typeof body.coordinatorSessionKey === 'string'
            ? body.coordinatorSessionKey.trim()
            : ''
      const rawSlotGroupSessionKey = rawSlotGroupInput.length > 0 ? rawSlotGroupInput : undefined
      const rawTurnKey = typeof body.turnKey === 'string' ? body.turnKey.trim() : ''
      const turnKey = HEX64_RE.test(rawTurnKey) ? rawTurnKey : randomBytes(32).toString('hex')

      const snapshot = await catalog.assertFresh()
      const canonical = snapshot.aliasToCanonical(rawModel) ?? rawModel
      const entry = snapshot.resolve(canonical)
      if (
        !entry ||
        entry.placement !== 'remote_pool' ||
        !['ccb', 'codex', 'antigravity'].includes(entry.engine)
      ) {
        throw new Error('DELEGATE_REMOTE_LANE_NOT_REMOTE_POOL')
      }
      if (!isAllowedDelegateModel(entry.canonicalModel)) {
        throw new Error('DELEGATE_REMOTE_LANE_MODEL_FAMILY_NOT_ALLOWED')
      }

      const authz = await deps.loadUserModelAuthz(BigInt(identity.userId), snapshot.securityEpoch)
      const modelScope = { ...authz, uid: authz.uid ?? BigInt(identity.userId) }
      if (!snapshot.canUseModel(modelScope, entry.canonicalModel)) {
        throw new Error('DELEGATE_REMOTE_LANE_MODEL_FORBIDDEN')
      }

      const { attribution: billingAttribution, verifiedParentRootTurnId } =
        await resolveMasterChildAttribution(deps.pool, {
          userId: identity.userId,
          containerId: identity.containerId,
          ...(rawParentTurnKey ? { requestedParentTurnKey: rawParentTurnKey } : {}),
          ...(rawParentSessionId ? { requestedParentSessionId: rawParentSessionId } : {}),
          delegateAgentId,
        })

      const verifiedSlotGroupSessionKey = await verifyOwnedSlotGroupSessionKey(deps.pool, {
        userId: identity.userId,
        containerId: identity.containerId,
        ...(rawSlotGroupSessionKey ? { requestedSlotGroupSessionKey: rawSlotGroupSessionKey } : {}),
        ...(billingAttribution.parentSessionId
          ? { verifiedParentSessionId: billingAttribution.parentSessionId }
          : {}),
      })

      checkReceiver()
      let verifiedVision: RemoteExecutionBackend | undefined
      const executionBackend = await selectMasterCc5Backend(
        cc5Runtime,
        {
          uid: identity.userId,
          containerId: identity.containerId,
          sessionKey,
          ...(verifiedSlotGroupSessionKey
            ? { slotGroupSessionKey: verifiedSlotGroupSessionKey }
            : {}),
          canonicalModel: entry.canonicalModel,
          engine: entry.engine,
          placement: 'remote_pool',
          ...(isLegacyCodexVisionTwin(entry)
            ? { onVerifiedVision: (backend: RemoteExecutionBackend) => { verifiedVision = backend } }
            : {}),
        },
        isSelfhost,
        deps.env,
      )
      if (!executionBackend || !isRemoteDriverExecutionBackend(executionBackend)) {
        throw new Error('REMOTE_LANE_UNAVAILABLE')
      }

      const dispatchId = randomUUID()
      const billingRequestId = randomBytes(16).toString('hex')
      const clientMessageId = `drl-${randomUUID()}`
      const ownerId = `delegate-remote:${identity.containerId}:${dispatchId.slice(0, 8)}`
      const childSpan = buildDelegateChildExecutionSpan({
        body,
        userId: identity.userId,
        dispatchId,
        turnKey,
        sessionKey,
        clientMessageId,
        billingRequestId,
        ownerId,
        billingAttribution,
        verifiedParentRootTurnId,
        verifiedSlotGroupSessionKey,
      })
      const requestHash = createHash('sha256')
        .update(`${identity.userId}:${sessionKey}:${entry.canonicalModel}:${turnKey}`)
        .digest('hex')

      let admittedDispatch: { dispatchId: string; ownerId: string; leaseEpoch: number; attemptNo: number } | null = null
      const runtimeKind = deps.runtimeKind ?? 'docker'
      try {
        // Do not race placement against a timer: its late result carries the
        // exact operation/generation needed for the fenced compensation below.
        checkReceiver()
        const admit = await admitDispatchTx(deps.pool, {
          dispatchId,
          userId: BigInt(identity.userId),
          sessionId: sessionKey,
          clientMessageId,
          agentId,
          model: entry.canonicalModel,
          requestHash,
          billingRequestId,
          ownerId,
          anchorSeq: null,
          leaseTtlMs: TURN_LEASE_TTL_MS,
          agentContainerId: identity.containerId,
          runtimeKind,
        })
        if (admit.kind !== 'admitted') {
          throw new Error(`DELEGATE_REMOTE_LANE_DISPATCH_${admit.kind.toUpperCase()}`)
        }
        admittedDispatch = {
          dispatchId: admit.dispatch.dispatchId,
          ownerId: admit.dispatch.ownerId ?? ownerId,
          leaseEpoch: admit.dispatch.leaseEpoch,
          attemptNo: admit.dispatch.attemptNo,
        }

        checkReceiver()
        const supportsVision = Boolean(entry.capabilityProfile.supportsVision) ||
          hasSelectedCodexVision(executionBackend, verifiedVision)
        const signed = signer.signBundle(
          {
            uid: identity.userId,
            containerId: identity.containerId,
            connectionChallenge: `drl-${randomBytes(16).toString('hex')}`,
            canonicalModel: entry.canonicalModel,
            engine: entry.engine as 'ccb' | 'codex' | 'antigravity',
            auxModels: [],
            executionRevision: snapshot.executionRevision,
            securityEpoch: Number(snapshot.securityEpoch),
            billingRequestId,
            billingAttribution,
            executionBackend,
            executionDescriptor: {
              capabilityProfile: { ...entry.capabilityProfile, supportsVision } as never,
              capabilitySchemaVersion: entry.capabilitySchemaVersion,
              contextWindow: entry.contextWindow,
              supportedEfforts: [...entry.capabilityProfile.reasoning.supported],
              ...(entry.capabilityProfile.reasoning.codexModelDefault === null
                ? {}
                : { codexDefaultEffort: entry.capabilityProfile.reasoning.codexModelDefault }),
              supportsVision,
            },
          },
          { leaseTtlMs: TURN_LEASE_TTL_MS },
        )

        await stampDispatchExecutionSpan(deps.pool, admittedDispatch.dispatchId, childSpan).catch((e) => {
          void e
        })
        await bindAuthorityTurnDispatch(deps.pool, {
          authorityTurnId: signed.payload.authorityTurnId,
          dispatchId: admittedDispatch.dispatchId,
          userId: BigInt(identity.userId),
          sessionId: sessionKey,
          dispatchModel: entry.canonicalModel,
          canonicalModel: entry.canonicalModel,
          attemptNo: admittedDispatch.attemptNo,
          ownerId: admittedDispatch.ownerId,
          leaseEpoch: admittedDispatch.leaseEpoch,
          agentContainerId: identity.containerId,
          runtimeKind,
        })
        checkReceiver()
        sendJsonResponse(res, 200, {
          canonicalModel: entry.canonicalModel,
          engine: entry.engine,
          executionBackend,
          modelAuthority: signed.bundle,
          executionDescriptor: {
            canonicalModel: entry.canonicalModel,
            contextWindow: entry.contextWindow,
            capabilityZero: Boolean(entry.capabilityProfile.ccb.capabilityZero),
            supportsThinking: Boolean(entry.capabilityProfile.ccb.supportsThinking),
            supportsVision,
            supportedEfforts: [...entry.capabilityProfile.reasoning.supported],
            ...(entry.capabilityProfile.ccb.contextOwner === 'box-native-v1'
              ? { contextOwner: 'box-native-v1' }
              : {}),
          },
          turnKey,
          billingRequestId,
          dispatchId: admittedDispatch.dispatchId,
          ownerId: admittedDispatch.ownerId,
          leaseEpoch: admittedDispatch.leaseEpoch,
          executionSpan: childSpan,
        }, requestId)
      } catch (postLaneErr) {
        if (admittedDispatch) {
          await terminateOwnedDispatch(deps.pool, {
            dispatchId: admittedDispatch.dispatchId,
            userId: identity.userId,
            containerId: identity.containerId,
            sessionId: sessionKey,
            ownerId: admittedDispatch.ownerId,
            leaseEpoch: admittedDispatch.leaseEpoch,
            outcome: 'not_accepted',
          }).catch(() => {})
        }
        if (typeof cc5Runtime.releaseSessionKey === 'function') {
          await cc5Runtime
            .releaseSessionKey(identity.userId, sessionKey, {
              containerDbId: String(identity.containerId),
              operationId: executionBackend.operationId,
              generation: executionBackend.generation,
            })
            .catch(() => {})
        }
        throw postLaneErr
      }
    } catch (err) {
      if (res.destroyed || res.writableEnded) return
      const code = err instanceof Error ? err.message : String(err)
      const status = statusForError(code)
      sendJsonResponse(
        res,
        status,
        { error: { code: code.slice(0, 120), message: code.slice(0, 200) } },
        requestId,
      )
    }
  }
}
