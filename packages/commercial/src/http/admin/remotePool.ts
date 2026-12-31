/**
 * OCV5-721 — Admin HTTP handlers for the Remote Agent Brain Pool (`/api/admin/remote-pool/*`)
 * and session preheat endpoint (`POST /api/sessions/preheat`).
 */

import { existsSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { RemoteLaneRuntimePort } from '@openclaude/gateway/cc5-container-runtime'
import { getChatProjectBindBySessionId } from '@openclaude/storage'
import { writeAdminAuditBestEffort } from '../../admin/audit.js'
import { admitRequest } from '../../middleware/requestAdmission.js'
import {
  hasActiveOfficialOAuthAccountInGroup,
  listEnabledGroupsForModel,
} from '../../account-pool/groups.js'
import {
  createRemoteAgentNode,
  createRemoteLanePreheatTransport,
  getAttachedRemotePoolPreheatTransport,
  getRemoteHostdSha256,
  listRemotePoolOverview,
  preheatRemotePoolSession,
  probeRemoteAgentNodeLive,
  publishRemoteModelOffers,
  revokeRemoteAgentBinding,
  updateRemoteProfileAdminState,
  type RemoteBrainEngine,
  type RemoteNodeOs,
  type RemotePoolPreheatTransport,
} from '../../account-pool/remoteBrainPool.js'
import {
  DEFAULT_REMOTE_RELAY_ACTIVE_SOCKET,
  createRemoteRelayClient,
} from '../../agent-sandbox/remoteRelayClient.js'
import { scopeFromAuthz } from '../../auth/userModelAuthz.js'
import { checkCommercialAccountActiveDb } from '../../auth/activeCommercialUser.js'
import { isCommercialDeployment, isCommercialRemotePoolEnabled } from '../../configRegistry/modelAvailability.js'
import { peekModelCatalogCache } from '../../billing/modelCatalogRuntime.js'
import {
  DEFAULT_VERIFICATION_POLICY,
  loadVerificationPolicy,
  REMOTE_DRIVER_VERIFICATION_POLICY_KEY,
} from '../../account-pool/remotePool/verificationBudget.js'
import type { LogicalModelBindingReader } from '../../account-pool/remotePool/unifiedPlacementRouter.js'
import { getPool } from '../../db/index.js'
import { query } from '../../db/queries.js'
import { PgLogicalModelBindingStore } from '../../db/threeLayerStateStore.js'
import { isContainerStopFenced } from '../../dispatch/containerStopFence.js'
import {
  makeEnginePreheatClient,
  type EnginePreheatRequest,
} from '../../dispatch/enginePreheatClient.js'
import { makeEnginePreheatPreparation } from '../../dispatch/enginePreheatPreparation.js'
import { getRuntimeChannel } from '../../runtimeChannel.js'
import { makeNodeHttpContainerTransport } from '../../wechat/nodeHttpContainerTransport.js'
import type { CommercialHttpDeps, RequestContext } from '../handlers.js'
import { HttpError, readJsonBody, sendJson } from '../util.js'

export async function resolveVerificationProbeModels(
  runner: Pick<ReturnType<typeof getPool>, 'query'> = getPool(),
): Promise<Record<string, string>> {
  const defaults: Record<string, string> = {
    ...DEFAULT_VERIFICATION_POLICY.allowedCanonicalModels,
  }
  try {
    const policy = await loadVerificationPolicy(runner as ReturnType<typeof getPool>)
    return { ...policy.allowedCanonicalModels }
  } catch {
    try {
      const res = await runner.query<{ value: unknown }>(
        'SELECT value FROM system_settings WHERE key = $1 LIMIT 1',
        [REMOTE_DRIVER_VERIFICATION_POLICY_KEY],
      )
      const raw = res.rows[0]?.value
      const rawModels =
        raw && typeof raw === 'object' && !Array.isArray(raw)
          ? (raw as Record<string, unknown>).allowedCanonicalModels
          : undefined
      if (rawModels && typeof rawModels === 'object' && !Array.isArray(rawModels)) {
        for (const [k, v] of Object.entries(rawModels as Record<string, unknown>)) {
          if (typeof k === 'string' && k.trim() && typeof v === 'string' && v.trim()) {
            defaults[k.trim()] = v.trim()
          }
        }
      }
    } catch {
      /* Fallback to built-in verification probe model defaults for admin UI hints. */
    }
    return defaults
  }
}

export async function handleAdminRemotePoolGet(
  req: IncomingMessage,
  res: ServerResponse,
  _ctx: RequestContext,
  deps: CommercialHttpDeps,
): Promise<void> {
  await admitRequest('admin-read', req, deps)
  const [overview, verificationProbeModels] = await Promise.all([
    listRemotePoolOverview(),
    resolveVerificationProbeModels(),
  ])
  sendJson(res, 200, {
    ...overview,
    controller_sha256: getRemoteHostdSha256(),
    verification_probe_models: verificationProbeModels,
    supported_engines: [
      { id: 'cc', label: 'Claude Code (强制交互式 PTY + oc-bridge)', runner_mode: 'interactive' },
      { id: 'codex', label: 'OpenAI Codex (app-server JSON-RPC)', runner_mode: 'interactive' },
      { id: 'antigravity', label: 'Google Antigravity (agy CLI)', runner_mode: 'interactive' },
      { id: 'grok-build', label: 'xAI Grok Build CLI', runner_mode: 'interactive' },
    ],
  })
}

export async function handleAdminRemotePoolNodeCreate(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: RequestContext,
  deps: CommercialHttpDeps,
): Promise<void> {
  const admin = await admitRequest('admin-live', req, deps)
  const body = (await readJsonBody(req)) as Record<string, unknown> | null
  if (!body || typeof body !== 'object') {
    throw new HttpError(400, 'VALIDATION', 'invalid json body')
  }
  try {
    if (body.home_dir !== undefined && body.home_dir !== null && typeof body.home_dir !== 'string') {
      throw new Error('REMOTE_NODE_HOME_DIR_INVALID')
    }
    if (
      body.python_path !== undefined &&
      body.python_path !== null &&
      typeof body.python_path !== 'string'
    ) {
      throw new Error('REMOTE_NODE_PYTHON_PATH_INVALID')
    }
    const { node, initial_probe_status, initial_probe_error } = await createRemoteAgentNode({
      label: typeof body.label === 'string' ? body.label : '',
      ssh_host: typeof body.ssh_host === 'string' ? body.ssh_host : '',
      ssh_port: typeof body.ssh_port === 'number' ? body.ssh_port : 22,
      ssh_user: typeof body.ssh_user === 'string' ? body.ssh_user : 'box',
      host_key_fp: typeof body.host_key_fp === 'string' ? body.host_key_fp : '',
      ssh_password: typeof body.ssh_password === 'string' ? body.ssh_password : '',
      mux_cap_slots: typeof body.mux_cap_slots === 'number' ? body.mux_cap_slots : 8,
      max_hot_slots: typeof body.max_hot_slots === 'number' ? body.max_hot_slots : 16,
      max_active_slots: typeof body.max_active_slots === 'number' ? body.max_active_slots : 8,
      ...(body.node_os !== undefined ? { node_os: body.node_os as RemoteNodeOs } : {}),
      ...(typeof body.home_dir === 'string' ? { home_dir: body.home_dir } : {}),
      ...(typeof body.python_path === 'string' ? { python_path: body.python_path } : {}),
    })
    await writeAdminAuditBestEffort(
      { adminId: admin.id, ip: ctx.clientIp, userAgent: ctx.userAgent },
      'remote_pool.node.create',
      `remote_agent_node:${node.id}`,
      null,
      {
        label: node.label,
        ssh_host: node.ssh_host,
        ssh_port: node.ssh_port,
        ssh_user: node.ssh_user,
        node_os: node.node_os,
        home_dir: node.home_dir,
        python_path: node.python_path,
        initial_probe_status,
        ...(initial_probe_error ? { initial_probe_error } : {}),
      },
    )
    sendJson(res, 201, {
      node,
      initial_probe_status,
      initial_probe_error,
    })
  } catch (err) {
    throw new HttpError(400, 'BAD_REQUEST', (err as Error)?.message ?? 'failed to create remote node')
  }
}

export async function handleAdminRemotePoolNodeAction(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: RequestContext,
  deps: CommercialHttpDeps,
): Promise<void> {
  const admin = await admitRequest('admin-live', req, deps)
  const url = new URL(req.url ?? '/', 'http://localhost')
  const probeMatch = /^\/api\/admin\/remote-pool\/nodes\/([0-9a-f-]{36})\/probe$/.exec(url.pathname)
  if (req.method === 'POST' && probeMatch) {
    const nodeId = probeMatch[1]!
    try {
      const updated = await probeRemoteAgentNodeLive(nodeId)
      await writeAdminAuditBestEffort(
        { adminId: admin.id, ip: ctx.clientIp, userAgent: ctx.userAgent },
        'remote_pool.node.probe',
        `remote_agent_node:${nodeId}`,
        null,
        { profile_count: updated.profiles.length },
      )
      sendJson(res, 200, updated)
      return
    } catch (err) {
      const msg = (err as Error)?.message ?? 'probe failed'
      throw new HttpError(
        msg === 'REMOTE_NODE_NOT_FOUND' ? 404 : 400,
        msg === 'REMOTE_NODE_NOT_FOUND' ? 'NOT_FOUND' : 'BAD_REQUEST',
        msg,
      )
    }
  }

  const idMatch = /^\/api\/admin\/remote-pool\/nodes\/([0-9a-f-]{36})$/.exec(url.pathname)
  if (req.method === 'DELETE' && idMatch) {
    const nodeId = idMatch[1]!
    await query(`DELETE FROM remote_agent_nodes WHERE id = $1`, [nodeId])
    await writeAdminAuditBestEffort(
      { adminId: admin.id, ip: ctx.clientIp, userAgent: ctx.userAgent },
      'remote_pool.node.delete',
      `remote_agent_node:${nodeId}`,
      null,
      null,
    )
    sendJson(res, 200, { ok: true, id: nodeId })
    return
  }

  throw new HttpError(404, 'NOT_FOUND', 'not found')
}

export async function handleAdminRemotePoolOffersPublish(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: RequestContext,
  deps: CommercialHttpDeps,
): Promise<void> {
  const admin = await admitRequest('admin-live', req, deps)
  const body = (await readJsonBody(req)) as Record<string, unknown> | null
  if (!body || typeof body.profile_id !== 'string' || !Array.isArray(body.offers)) {
    throw new HttpError(400, 'VALIDATION', 'profile_id and offers[] are required')
  }
  try {
    const published = await publishRemoteModelOffers({
      profile_id: body.profile_id,
      admin_uid: BigInt(admin.id),
      offers: body.offers.map((o: any) => ({
        upstream_model_id: String(o?.upstream_model_id ?? ''),
        canonical_model_id:
          typeof o?.canonical_model_id === 'string' ? o.canonical_model_id : undefined,
        base_display_name: String(o?.base_display_name ?? o?.upstream_model_id ?? ''),
        enabled: o?.enabled !== false,
      })),
    })
    await peekModelCatalogCache()?.rebuild().catch(() => {})
    await writeAdminAuditBestEffort(
      { adminId: admin.id, ip: ctx.clientIp, userAgent: ctx.userAgent },
      'remote_pool.offers.publish',
      `remote_agent_profile:${body.profile_id}`,
      null,
      { models: published.map((p) => p.canonical_model_id) },
    )
    sendJson(res, 200, { offers: published })
  } catch (err) {
    throw new HttpError(400, 'BAD_REQUEST', (err as Error)?.message ?? 'failed to publish remote model offers')
  }
}

export async function handleAdminRemotePoolProfilePatch(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: RequestContext,
  deps: CommercialHttpDeps,
): Promise<void> {
  const admin = await admitRequest('admin-live', req, deps)
  const url = new URL(req.url ?? '/', 'http://localhost')
  const m = /^\/api\/admin\/remote-pool\/profiles\/([0-9a-f-]{36})$/.exec(url.pathname)
  if (!m) throw new HttpError(404, 'NOT_FOUND', 'not found')
  const profileId = m[1]!
  const body = (await readJsonBody(req)) as Record<string, unknown> | null
  if (!body || typeof body !== 'object') {
    throw new HttpError(400, 'VALIDATION', 'invalid json body')
  }
  try {
    const profile = await updateRemoteProfileAdminState(profileId, {
      status:
        body.status === 'active' || body.status === 'disabled' ? body.status : undefined,
      weight: typeof body.weight === 'number' ? body.weight : undefined,
      max_hot_slots: typeof body.max_hot_slots === 'number' ? body.max_hot_slots : undefined,
      max_active_slots:
        typeof body.max_active_slots === 'number' ? body.max_active_slots : undefined,
    })
    await writeAdminAuditBestEffort(
      { adminId: admin.id, ip: ctx.clientIp, userAgent: ctx.userAgent },
      'remote_pool.profile.patch',
      `remote_agent_profile:${profileId}`,
      null,
      body,
    )
    sendJson(res, 200, { profile })
  } catch (err) {
    throw new HttpError(400, 'BAD_REQUEST', (err as Error)?.message ?? 'failed to update profile')
  }
}

export async function handleAdminRemotePoolBindingRevoke(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: RequestContext,
  deps: CommercialHttpDeps,
): Promise<void> {
  const admin = await admitRequest('admin-live', req, deps)
  const url = new URL(req.url ?? '/', 'http://localhost')
  const m = /^\/api\/admin\/remote-pool\/bindings\/([0-9a-f-]{36})\/revoke$/.exec(url.pathname)
  if (!m) throw new HttpError(404, 'NOT_FOUND', 'not found')
  const operationId = m[1]!
  const result = await revokeRemoteAgentBinding(operationId)
  await writeAdminAuditBestEffort(
    { adminId: admin.id, ip: ctx.clientIp, userAgent: ctx.userAgent },
    'remote_pool.binding.revoke',
    `remote_agent_binding:${operationId}`,
    null,
    result,
  )
  sendJson(res, 200, result)
}

export interface SessionPreheatTargetResolution {
  readonly isRemote: boolean
  readonly canonicalModelId: string
  readonly driverId?: string
  readonly reason?: 'LOCAL_PLACEMENT' | 'MODEL_POOL_BINDING_DISABLED'
}

export interface ResolveSessionPreheatTargetOptions {
  readonly bindingStore?: LogicalModelBindingReader
  readonly resolveCatalogPlacement?: (modelId: string) => string | undefined
}

/**
 * Resolves whether `POST /api/sessions/preheat` should preheat a `remote_pool` lane and
 * which `canonicalModelId` to preheat (OCV5-928 W2-CS1).
 *
 * Checks `PgLogicalModelBindingStore` first so non-`-remote` logical model IDs bound to
 * `remote_pool` (e.g. `claude-sonnet-4-6` -> `claude-sonnet-4-6-remote`) preheat accurately,
 * while Q1 unconfigured / `42P01` deployments fall back cleanly to catalog placement or
 * legacy `-remote` suffix detection.
 */
export async function resolveSessionPreheatTarget(
  model: string,
  opts: ResolveSessionPreheatTargetOptions = {},
): Promise<SessionPreheatTargetResolution> {
  const trimmed = model.trim()
  if (!trimmed) {
    return { isRemote: false, canonicalModelId: '', reason: 'LOCAL_PLACEMENT' }
  }

  try {
    const store = opts.bindingStore ?? new PgLogicalModelBindingStore(getPool())
    if (store.inspectLogicalModelBindings) {
      const inspected = await store.inspectLogicalModelBindings(trimmed)
      if (inspected.status === 'configured' && inspected.hasConfiguredBindings) {
        if (inspected.enabledBindings.length === 0) {
          return {
            isRemote: false,
            canonicalModelId: trimmed,
            reason: 'MODEL_POOL_BINDING_DISABLED',
          }
        }
        const primary = inspected.enabledBindings[0]!
        if (primary.poolKind === 'remote_pool') {
          return {
            isRemote: true,
            canonicalModelId: primary.canonicalModelId,
            driverId: primary.driverId,
          }
        }
        return {
          isRemote: false,
          canonicalModelId: primary.canonicalModelId,
          reason: 'LOCAL_PLACEMENT',
        }
      }
    } else {
      const resolved = await store.resolveBindingsForModel(trimmed)
      if (resolved.bindings.length > 0) {
        const primary = resolved.bindings[0]!
        if (primary.poolKind === 'remote_pool') {
          return {
            isRemote: true,
            canonicalModelId: primary.canonicalModelId,
            driverId: primary.driverId,
          }
        }
        return {
          isRemote: false,
          canonicalModelId: primary.canonicalModelId,
          reason: 'LOCAL_PLACEMENT',
        }
      }
    }
  } catch (err) {
    // Q1 compatibility: missing table (`42P01`/`42703`) or uninitialized pool falls back to catalog/suffix.
    void err
  }

  const catalogPlacement = opts.resolveCatalogPlacement
    ? opts.resolveCatalogPlacement(trimmed)
    : peekModelCatalogCache()?.current()?.resolve(trimmed)?.placement
  const isLegacyRemote =
    catalogPlacement === 'remote_pool' ||
    trimmed.endsWith('-remote') ||
    (trimmed === 'box-claude-sonnet-5' && !isCommercialDeployment())

  return isLegacyRemote
    ? { isRemote: true, canonicalModelId: trimmed }
    : { isRemote: false, canonicalModelId: trimmed, reason: 'LOCAL_PLACEMENT' }
}

const SESSION_KEY_WEBCHAT_RE = /^agent:([A-Za-z0-9._:-]{1,64}):webchat:dm:([a-zA-Z0-9_-]{8,50})$/
const SESSION_ID_RE = /^[a-zA-Z0-9_-]{8,50}$/
const AGENT_ID_RE = /^[A-Za-z0-9._:-]{1,64}$/
const EFFORT_LEVEL_RE = /^[a-z]{1,16}$/
const PREHEAT_REASON_RE = /^[a-zA-Z0-9._:-]{1,64}$/

export interface ParsedSessionPreheatRequest {
  readonly sessionKey: string
  readonly sessionId: string | null
  readonly agentId: string
  readonly model: string
  readonly effortLevel?: string | null
  readonly reason?: string
}

export function parseSessionPreheatRequest(raw: unknown): ParsedSessionPreheatRequest {
  const body =
    raw && typeof raw === 'object' && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : {}
  const rawModelId = typeof body.modelId === 'string' ? body.modelId.trim() : ''
  const rawModelLegacy = typeof body.model === 'string' ? body.model.trim() : ''
  const model = rawModelId || rawModelLegacy

  const rawSessionKey = typeof body.sessionKey === 'string' ? body.sessionKey.trim() : ''
  const keyMatch = SESSION_KEY_WEBCHAT_RE.exec(rawSessionKey)
  const rawAgentId = typeof body.agentId === 'string' ? body.agentId.trim() : ''
  const agentId = AGENT_ID_RE.test(rawAgentId) ? rawAgentId : (keyMatch?.[1] ?? 'main')

  const rawSessionId = typeof body.sessionId === 'string' ? body.sessionId.trim() : ''
  const sessionId = SESSION_ID_RE.test(rawSessionId)
    ? rawSessionId
    : (keyMatch?.[2] ?? null)

  const sessionKey =
    rawSessionKey || (sessionId ? `agent:${agentId}:webchat:dm:${sessionId}` : '')

  let effortLevel: string | null | undefined
  if (body.effortLevel === null) {
    effortLevel = null
  } else if (typeof body.effortLevel === 'string' && EFFORT_LEVEL_RE.test(body.effortLevel.trim())) {
    effortLevel = body.effortLevel.trim()
  }

  let reason: string | undefined
  if (typeof body.reason === 'string' && PREHEAT_REASON_RE.test(body.reason.trim())) {
    reason = body.reason.trim()
  }

  return {
    sessionKey,
    sessionId,
    agentId,
    model,
    ...(effortLevel !== undefined ? { effortLevel } : {}),
    ...(reason ? { reason } : {}),
  }
}

export type SessionPreheatHttpDeps = CommercialHttpDeps & {
  preheatUserContainer?: (args: EnginePreheatRequest) => Promise<void>
  cc5Runtime?: Pick<RemoteLaneRuntimePort, 'ensureLane'>
  remotePoolPreheatTransport?: RemotePoolPreheatTransport
  remoteRelayConfig?: {
    readonly mode?: string
    readonly socketPath?: string
    readonly egressSecret?: string
  }
  resolvePreheatTarget?: (model: string) => Promise<SessionPreheatTargetResolution>
  preheatRemoteSession?: typeof preheatRemotePoolSession
}

let cachedLazyPreheatClient:
  | { secret: string; authz: CommercialHttpDeps['loadUserModelAuthz']; fn: (args: EnginePreheatRequest) => Promise<void> }
  | null = null

let cachedLazyRemoteRelayTransport:
  | { key: string; transport: RemotePoolPreheatTransport }
  | null = null

function resolveContainerPreheatClient(
  deps: SessionPreheatHttpDeps,
): ((args: EnginePreheatRequest) => Promise<void>) | null {
  if (typeof deps.preheatUserContainer === 'function') {
    return deps.preheatUserContainer
  }
  if (!deps.bridgeSecret || !deps.loadUserModelAuthz) {
    return null
  }
  if (
    cachedLazyPreheatClient &&
    cachedLazyPreheatClient.secret === deps.bridgeSecret &&
    cachedLazyPreheatClient.authz === deps.loadUserModelAuthz
  ) {
    return cachedLazyPreheatClient.fn
  }
  const loadAuthz = deps.loadUserModelAuthz
  const fn = makeEnginePreheatClient({
    transport: makeNodeHttpContainerTransport(),
    bridgeSecret: deps.bridgeSecret,
    resolvePreparation: makeEnginePreheatPreparation({
      loadProjectBinding: getChatProjectBindBySessionId,
      resolveAllowedModel: async (uid, modelId) => {
        const active = (
          await getPool().query<{ status: string }>('SELECT status FROM users WHERE id = $1', [
            uid.toString(),
          ])
        ).rows[0]
        if (active?.status !== 'active') return null
        const cache = peekModelCatalogCache()
        if (!cache) return null
        const snapshot = await cache.assertFresh()
        const canonical = snapshot.aliasToCanonical(modelId)
        const authz = await loadAuthz(uid, snapshot.securityEpoch)
        if (!snapshot.canUseModel(scopeFromAuthz(uid, authz), canonical)) return null
        const descriptor = snapshot.resolve(canonical)
        return descriptor
          ? { engine: descriptor.engine, canonicalModel: descriptor.canonicalModel }
          : null
      },
      listGroups: (modelId) => listEnabledGroupsForModel({ modelId, provider: 'codex' }),
      hasOfficial: (groupId) => hasActiveOfficialOAuthAccountInGroup(groupId, 'codex'),
    }),
    resolveRunningEndpoint: async (uid) => {
      const r = await getPool().query<{
        id: string
        bound_ip: string | null
        port: number | null
        host_name: string | null
      }>(
        `SELECT ac.id::text AS id, host(ac.bound_ip) AS bound_ip, ac.port,
                ch.name AS host_name
           FROM agent_containers ac
           LEFT JOIN compute_hosts ch ON ch.id = ac.host_uuid
          WHERE ac.user_id = $1 AND ac.state = 'active' AND ac.runtime_channel = $2
            AND ac.runtime_kind = 'docker' AND ac.update_required = false
            AND ac.bound_ip IS NOT NULL AND ac.port IS NOT NULL
          ORDER BY ac.updated_at DESC LIMIT 1`,
        [uid.toString(), getRuntimeChannel()],
      )
      const row = r.rows[0]
      if (!row || !row.bound_ip || row.port === null || isContainerStopFenced(Number(row.id))) {
        return null
      }
      const isRemoteHost = row.host_name !== null && row.host_name !== 'self'
      return {
        host: row.bound_ip,
        port: Number(row.port),
        containerId: Number(row.id),
        ...(isRemoteHost ? { tunnel: { kind: 'remote-host' as const } } : {}),
      }
    },
  })
  cachedLazyPreheatClient = { secret: deps.bridgeSecret, authz: loadAuthz, fn }
  return fn
}

function resolveRemotePoolTransport(
  deps: SessionPreheatHttpDeps,
): RemotePoolPreheatTransport | undefined {
  if (typeof deps.remotePoolPreheatTransport === 'function') {
    return deps.remotePoolPreheatTransport
  }
  if (deps.cc5Runtime) {
    return createRemoteLanePreheatTransport({
      runtime: deps.cc5Runtime,
      runtimeChannel: getRuntimeChannel(),
    })
  }
  const attached = getAttachedRemotePoolPreheatTransport()
  if (attached) {
    return attached
  }
  const cfg = deps.remoteRelayConfig
  if (!cfg) return undefined
  const rawMode = (cfg.mode ?? '').trim().toLowerCase()
  if (rawMode === 'in-process') return undefined
  const socketPath = cfg.socketPath?.trim() || DEFAULT_REMOTE_RELAY_ACTIVE_SOCKET
  const secret = (cfg.egressSecret ?? '').trim()
  if (!socketPath || !secret || !existsSync(socketPath)) {
    return undefined
  }
  const cacheKey = `${socketPath}:${secret.length}`
  if (cachedLazyRemoteRelayTransport?.key === cacheKey) {
    return cachedLazyRemoteRelayTransport.transport
  }
  const relayClient = createRemoteRelayClient({ socketPath, secret })
  const transport = createRemoteLanePreheatTransport({
    runtime: relayClient,
    runtimeChannel: getRuntimeChannel(),
  })
  cachedLazyRemoteRelayTransport = { key: cacheKey, transport }
  return transport
}

/**
 * Fast preheat endpoint (`POST /api/sessions/preheat`) so picking a model, opening/resuming
 * an existing session, or focusing/typing in the composer warms either the `remote_pool` lane
 * or the user's container-local engine (Codex / CCB / Antigravity) before the user hits Enter.
 */
export async function handleSessionPreheat(
  req: IncomingMessage,
  res: ServerResponse,
  _ctx: RequestContext,
  deps: SessionPreheatHttpDeps,
): Promise<void> {
  const user = await admitRequest('signed-in', req, deps)
  const rawBody = await readJsonBody(req).catch(() => ({}))
  const parsed = parseSessionPreheatRequest(rawBody)
  const target = deps.resolvePreheatTarget
    ? await deps.resolvePreheatTarget(parsed.model)
    : await resolveSessionPreheatTarget(parsed.model)
  const containerPreheat = resolveContainerPreheatClient(deps)

  if (!target.isRemote) {
    if (target.reason === 'MODEL_POOL_BINDING_DISABLED') {
      sendJson(res, 200, {
        ok: true,
        sessionKey: parsed.sessionKey,
        sessionId: parsed.sessionId,
        model: parsed.model,
        canonicalModelId: target.canonicalModelId,
        placement: 'local' as const,
        preheated: false,
        reason: 'MODEL_POOL_BINDING_DISABLED',
      })
      return
    }
    const canDispatchLocal =
      Boolean(containerPreheat) &&
      parsed.sessionId !== null &&
      (Boolean(target.canonicalModelId) || typeof deps.preheatUserContainer === 'function')
    if (canDispatchLocal && containerPreheat && parsed.sessionId) {
      let dispatched = true
      try {
        await containerPreheat({
          userId: `c:${user.id}`,
          sessionId: parsed.sessionId,
          agentId: parsed.agentId,
          ...(target.canonicalModelId ? { modelId: target.canonicalModelId } : {}),
          ...(parsed.effortLevel !== undefined ? { effortLevel: parsed.effortLevel } : {}),
        })
      } catch {
        dispatched = false
      }
      sendJson(res, 200, {
        ok: true,
        sessionKey: parsed.sessionKey,
        sessionId: parsed.sessionId,
        model: parsed.model,
        canonicalModelId: target.canonicalModelId,
        placement: 'local' as const,
        preheated: dispatched,
        reason: dispatched ? null : 'LOCAL_PREHEAT_DISPATCH_FAILED',
      })
      return
    }
    sendJson(res, 200, {
      ok: true,
      sessionKey: parsed.sessionKey,
      sessionId: parsed.sessionId,
      model: parsed.model,
      canonicalModelId: target.canonicalModelId,
      placement: 'local' as const,
      preheated: false,
      reason: !parsed.sessionId
        ? (target.reason ?? 'LOCAL_PLACEMENT')
        : containerPreheat
          ? 'MODEL_REQUIRED'
          : (target.reason ?? 'LOCAL_PLACEMENT'),
    })
    return
  }

  // Fence the resolved physical model before either preheater can run.
  let canonicalModelId = target.canonicalModelId
  if (deps.isSelfhostV5 !== true) {
    if (!isCommercialRemotePoolEnabled(user.id) || !deps.modelCatalog || !deps.loadUserModelAuthz ||
        !await (deps.verifyActiveAccount ?? checkCommercialAccountActiveDb)(user.id)) {
      throw new HttpError(403, 'FORBIDDEN', 'model unavailable')
    }
    const snapshot = await deps.modelCatalog.assertFresh()
    const uid = BigInt(user.id)
    const authz = await deps.loadUserModelAuthz(uid, snapshot.securityEpoch)
    const descriptor = snapshot.resolve(canonicalModelId)
    if (descriptor?.placement !== 'remote_pool' ||
        !snapshot.canUseModel(scopeFromAuthz(uid, authz), descriptor.canonicalModel)) {
      throw new HttpError(403, 'FORBIDDEN', 'model unavailable')
    }
    canonicalModelId = descriptor.canonicalModel
  }
  const transport = resolveRemotePoolTransport(deps)
  const preheatRemote = deps.preheatRemoteSession ?? preheatRemotePoolSession
  // Only after the remote candidate passed selection. Standby warms local
  // tools, not a second model. Its failure must not replace the lane receipt.
  let requested = false
  const warmContainerOnce = async () => {
    if (requested || !containerPreheat || !parsed.sessionId) return
    requested = true
    await containerPreheat({
      userId: `c:${user.id}`,
      sessionId: parsed.sessionId,
      agentId: parsed.agentId,
      modelId: canonicalModelId,
      ...(parsed.effortLevel !== undefined ? { effortLevel: parsed.effortLevel } : {}),
    })
  }
  const selectedTransport: RemotePoolPreheatTransport | undefined =
    transport && deps.isSelfhostV5 === true && canonicalModelId.endsWith('-remote')
      ? input => {
          const pending = transport(input)
          void warmContainerOnce().catch(() => {})
          return pending
        }
      : transport
  const outcome = await preheatRemote(
    {
      uid: String(user.id),
      sessionKey: parsed.sessionKey,
      canonicalModelId,
    },
    undefined,
    selectedTransport ? { transport: selectedTransport } : undefined,
  )
  // Preserve the prior order for other targets and paths without transport.
  if (!requested) void warmContainerOnce().catch(() => {})

  sendJson(res, 200, {
    ok: true,
    sessionKey: parsed.sessionKey,
    sessionId: parsed.sessionId,
    model: parsed.model,
    canonicalModelId,
    placement: 'remote_pool' as const,
    preheated: outcome.preheated,
    reason: outcome.reason ?? null,
    selectedProfileId: outcome.selectedProfileId ?? null,
    selectedNodeId: outcome.selectedNodeId ?? null,
    ...(outcome.operationId ? { operationId: outcome.operationId } : {}),
    ...(outcome.generation ? { generation: outcome.generation } : {}),
    ttftTargetMs: { p50OverNative: 150, p95OverNative: 400 },
  })
}

export type { RemoteBrainEngine }
