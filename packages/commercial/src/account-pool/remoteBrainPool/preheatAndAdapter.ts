import type { RemoteLaneRuntimePort } from '@openclaude/gateway/cc5-container-runtime'
import { configRegistry } from '../../configRegistry/index.js'
import { query, type QueryRunner } from '../../db/queries.js'
import { REMOTE_BRAIN_ENGINE_GROK_BUILD } from '../../platformDefaults.js'
import type { CooldownReason } from '../policy/outcome.js'
import type { DueProbe, PoolAdapter, PoolMemberView, ProbeResult } from '../policy/registry.js'
import {
  evaluateV4ProfileReadiness,
  safeLoadRemoteDriverRegistry,
} from '../remoteBrainPoolAvailability.js'
import {
  type PreheatRemotePoolSessionOptions,
  rankRemotePoolCandidates,
  type RemoteAgentNodeView,
  type RemoteAgentProfileView,
  type RemoteBrainEngine,
  type RemoteCandidateMember,
  type RemotePoolPreheatTransport,
  type RemotePoolPreheatTransportResult,
} from '../remoteBrainPoolModels.js'
import { DEFAULT_MAX_PROBE_AGE_MS, verifyProfileReadyForV4 } from '../remotePool/driftCoordinator.js'
import { resolveProbedUpstreamModel } from '../remotePool/modelResolution.js'
import { loadRemoteDriverRegistry } from '../remotePool/registry.js'
import { mapProfileRow } from './rowMappers.js'

let attachedRemotePoolPreheatTransport: RemotePoolPreheatTransport | null = null

export function attachRemotePoolPreheatTransport(
  transport: RemotePoolPreheatTransport | null,
): void {
  attachedRemotePoolPreheatTransport = transport
}

export function getAttachedRemotePoolPreheatTransport(): RemotePoolPreheatTransport | null {
  return attachedRemotePoolPreheatTransport
}

function mapRemoteBrainEngineToLaneEngine(
  engine: RemoteBrainEngine,
): 'ccb' | 'codex' | 'antigravity' | undefined {
  switch (engine) {
    case 'cc':
      return 'ccb'
    case 'codex':
      return 'codex'
    case 'antigravity':
      return 'antigravity'
    default:
      return undefined
  }
}

async function resolveDefaultRunningContainerDbId(
  uid: string,
  runtimeChannel?: string,
  runner?: QueryRunner,
): Promise<string | null> {
  const channel = runtimeChannel?.trim()
  const res = await query<{ id: string }>(
    channel
      ? `SELECT id::text AS id
           FROM agent_containers
          WHERE user_id = $1
            AND state = 'active'
            AND runtime_channel = $2
            AND runtime_kind = 'docker'
            AND update_required = FALSE
          ORDER BY updated_at DESC
          LIMIT 1`
      : `SELECT id::text AS id
           FROM agent_containers
          WHERE user_id = $1
            AND state = 'active'
            AND runtime_kind = 'docker'
            AND update_required = FALSE
          ORDER BY updated_at DESC
          LIMIT 1`,
    channel ? [uid, channel] : [uid],
    runner,
  )
  return res.rows[0]?.id ?? null
}

/**
 * Builds a real `RemotePoolPreheatTransport` backed by `RemoteLaneRuntimePort.ensureLane`
 * (standalone `remote-relay` RPC client or in-process lane runtime). Never provisions a
 * container: if the user has no running container, returns `NO_RUNNING_CONTAINER`.
 */
export function createRemoteLanePreheatTransport(deps: {
  readonly runtime: Pick<RemoteLaneRuntimePort, 'ensureLane'>
  readonly runtimeChannel?: string
  readonly resolveRunningContainerId?: (uid: string) => Promise<string | null>
}): RemotePoolPreheatTransport {
  return async (req) => {
    const sessionKey = req.sessionKey.trim()
    if (!sessionKey) {
      return { preheated: false, reason: 'SESSION_KEY_REQUIRED' }
    }
    const uidNum = Number(req.uid)
    if (!Number.isSafeInteger(uidNum) || uidNum <= 0) {
      return { preheated: false, reason: 'INVALID_UID' }
    }
    const containerDbId =
      req.containerId !== undefined && String(req.containerId).trim().length > 0
        ? String(req.containerId).trim()
        : await (deps.resolveRunningContainerId
            ? deps.resolveRunningContainerId(req.uid)
            : resolveDefaultRunningContainerDbId(req.uid, deps.runtimeChannel))
    if (!containerDbId) {
      return { preheated: false, reason: 'NO_RUNNING_CONTAINER' }
    }
    const laneEngine = mapRemoteBrainEngineToLaneEngine(req.engine)
    const backend = await deps.runtime.ensureLane({
      preheatOnly: true,
      uid: uidNum,
      containerDbId,
      sessionKey,
      canonicalModel: req.canonicalModelId,
      ...(laneEngine ? { engine: laneEngine } : {}),
    })
    return {
      preheated: true,
      operationId: backend.operationId,
      ...(backend.kind === 'remote-driver-v4' ? { generation: backend.generation } : {}),
    }
  }
}

export async function preheatRemotePoolSessionWithDeps(
  deps: { defaultTimeoutMs: number },
  input: {
    uid: string
    sessionKey: string
    canonicalModelId: string
    containerId?: string | number
  },
  runner?: QueryRunner,
  options?: PreheatRemotePoolSessionOptions,
): Promise<{
  preheated: boolean
  reason?: string
  selectedProfileId?: string
  selectedNodeId?: string
  operationId?: string
  generation?: string
}> {
  if (!configRegistry.get<boolean>('remote_pool_execution_enabled')) {
    return { preheated: false, reason: 'REMOTE_POOL_EXECUTION_DISABLED' }
  }
  const candRes = await query(
    `SELECT p.*,
            p.id AS profile_id, p.node_id, p.engine, p.profile_name, p.weight,
            p.health_score, p.hot_slots, p.active_slots, p.max_hot_slots, p.max_active_slots,
            p.driver_id, p.engine_id, p.max_concurrent_lanes,
            o.upstream_model_id,
            n.rtt_ms_p50, n.status AS node_status
       FROM remote_model_offers o
       JOIN remote_agent_profiles p ON p.id = o.profile_id
       JOIN remote_agent_nodes n ON n.id = p.node_id
      WHERE o.canonical_model_id = $1
        AND o.enabled = TRUE
        AND (
          p.driver_id IS NOT NULL
          OR p.engine = 'cc'
          OR (p.engine = 'antigravity' AND (p.probe_snapshot IS NULL OR p.probe_snapshot->>'error_code' IS NULL))
          OR (p.engine = 'codex' AND p.execution_ready = TRUE AND p.runner_mode = 'app-server'
            AND p.execution_manifest->>'backendKind' = 'codex-app-server-v1'
            AND p.execution_manifest->>'authEpoch' = p.auth_epoch
            AND p.execution_manifest->>'snapshotSha256' = p.probe_snapshot->>'snapshot_sha256'
            AND p.execution_manifest->>'controllerSha256' = p.probe_snapshot#>>'{execution_snapshot,controllerSha256}'
            AND p.execution_manifest->>'gatewayRevision' = 'codex-remote-adapter-v1'
            AND p.execution_manifest->>'installed' = 'true' AND p.execution_manifest->>'text' = 'true'
            AND p.execution_manifest->>'e2eReceiptSha256' ~ '^[a-f0-9]{64}$'
            AND p.probe_snapshot->>'auth_present' = 'true' AND p.probe_snapshot->>'account_observed' = 'true'
            AND p.probe_snapshot->>'models_observed' = 'true' AND p.probe_snapshot->>'error_code' IS NULL)
        )
        AND p.status IN ('active', 'degraded')
        AND (p.disabled_by IS NULL OR p.disabled_by <> 'admin')
        AND n.status IN ('active', 'degraded')
        AND (n.disabled_by IS NULL OR n.disabled_by <> 'admin')`,
    [input.canonicalModelId],
    runner,
  )
  const hasV4Rows = candRes.rows.some((r: any) => r.driver_id != null)
  const regMap = hasV4Rows ? loadRemoteDriverRegistry() : null
  const nowMs = Date.now()

  const driverIdByProfileId = new Map<string, string | null>()
  const candidates: RemoteCandidateMember[] = []
  for (const r of candRes.rows as Array<Record<string, any>>) {
    const profileId = String(r.profile_id)
    const driverId = r.driver_id != null ? String(r.driver_id) : null
    let maxHotSlots = Number(r.max_hot_slots ?? 4)
    let maxActiveSlots = Number(r.max_active_slots ?? 2)
    if (driverId !== null) {
      const reg = regMap?.get(driverId)
      if (!reg) continue
      if (r.engine_id && String(r.engine_id) !== reg.engineId) continue
      const check = verifyProfileReadyForV4(
        r,
        reg.driverDigest,
        reg.coreDigest,
        nowMs,
        DEFAULT_MAX_PROBE_AGE_MS,
      )
      if (!check.ready) continue
      if (
        r.upstream_model_id &&
        resolveProbedUpstreamModel(driverId, String(r.upstream_model_id), check.snapshot) === null
      ) {
        continue
      }
      maxHotSlots = Math.max(Number(r.max_hot_slots ?? 8), reg.profileMaxLanes)
      maxActiveSlots = Math.min(
        Number(r.max_concurrent_lanes ?? r.max_active_slots ?? reg.profileMaxLanes),
        reg.profileMaxLanes,
      )
    }
    driverIdByProfileId.set(profileId, driverId)
    candidates.push({
      profileId,
      nodeId: String(r.node_id),
      engine: r.engine as RemoteBrainEngine,
      profileName: String(r.profile_name),
      weight: Number(r.weight ?? 100),
      healthScore:
        r.node_status === 'degraded'
          ? Math.min(Number(r.health_score ?? 100), 60)
          : Number(r.health_score ?? 100),
      hotSlots: Number(r.hot_slots ?? 0),
      activeSlots: Number(r.active_slots ?? 0),
      maxHotSlots,
      maxActiveSlots,
      nodeRttMsP50: r.rtt_ms_p50 == null ? null : Number(r.rtt_ms_p50),
    })
  }

  const ranked = rankRemotePoolCandidates(
    candidates,
    `${input.uid}:${input.sessionKey}:${input.canonicalModelId}`,
  )
  if (ranked.length === 0) {
    return { preheated: false, reason: 'NO_ELIGIBLE_REMOTE_PROFILE' }
  }
  const selected = ranked[0]!
  const transport = options?.transport ?? attachedRemotePoolPreheatTransport
  if (!transport) {
    return {
      preheated: false,
      reason: 'REMOTE_TRANSPORT_NOT_ATTACHED',
      selectedProfileId: selected.profileId,
      selectedNodeId: selected.nodeId,
    }
  }
  const timeoutMs = Math.max(250, options?.timeoutMs ?? deps.defaultTimeoutMs)
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const transportRes = await Promise.race([
      transport({
        uid: input.uid,
        sessionKey: input.sessionKey,
        canonicalModelId: input.canonicalModelId,
        engine: selected.engine,
        driverId: driverIdByProfileId.get(selected.profileId) ?? null,
        selectedProfileId: selected.profileId,
        selectedNodeId: selected.nodeId,
        ...(input.containerId !== undefined ? { containerId: input.containerId } : {}),
      }),
      new Promise<RemotePoolPreheatTransportResult>((resolve) => {
        timer = setTimeout(
          () => resolve({ preheated: false, reason: 'REMOTE_PREHEAT_TIMEOUT' }),
          timeoutMs,
        )
        timer.unref?.()
      }),
    ])
    return {
      preheated: transportRes.preheated,
      ...(transportRes.reason ? { reason: transportRes.reason } : {}),
      selectedProfileId: selected.profileId,
      selectedNodeId: selected.nodeId,
      ...(transportRes.operationId ? { operationId: transportRes.operationId } : {}),
      ...(transportRes.generation ? { generation: transportRes.generation } : {}),
    }
  } catch (err) {
    const code =
      err instanceof Error && /^[A-Z][A-Z0-9_]{2,64}$/.test(err.message)
        ? err.message
        : 'REMOTE_PREHEAT_TRANSPORT_FAILED'
    return {
      preheated: false,
      reason: code,
      selectedProfileId: selected.profileId,
      selectedNodeId: selected.nodeId,
    }
  } finally {
    if (timer) clearTimeout(timer)
  }
}

/** OCV5-424 `PoolAdapter` implementation for `remote_agent_profiles`. */
export function createRemoteBrainPoolAdapterWithDeps(
  deps: {
    probeNodeLive: (
      nodeId: string,
    ) => Promise<{ node: RemoteAgentNodeView; profiles: RemoteAgentProfileView[] }>
  },
  runner?: QueryRunner,
): PoolAdapter {
  return {
    name: 'remote-brain-pool',
    memberKind: 'remote_profile',
    async halfOpenDue(): Promise<number> {
      try {
        const res = await query(
          `UPDATE remote_agent_profiles
              SET status = 'active',
                  cooldown_reason = NULL,
                  cooldown_until = NULL,
                  updated_at = NOW()
            WHERE status = 'cooldown'
              AND cooldown_until IS NOT NULL
              AND cooldown_until <= NOW()
              AND (disabled_by IS NULL OR disabled_by <> 'admin')`,
          [],
          runner,
        )
        return res.rowCount ?? 0
      } catch {
        return 0
      }
    },
    async listDueProbes(limit: number): Promise<DueProbe[]> {
      try {
        const res = await query(
          `SELECT id, engine, COALESCE(cooldown_reason, 'upstream') AS reason
             FROM remote_agent_profiles
            WHERE status IN ('cooldown', 'degraded')
              AND next_probe_at IS NOT NULL
              AND next_probe_at <= NOW()
            ORDER BY next_probe_at ASC
            LIMIT $1`,
          [limit],
          runner,
        )
        return res.rows.map((r: any) => ({
          id: String(r.id),
          service: `remote-${String(r.engine)}`,
          reason: (r.reason as CooldownReason) ?? 'upstream',
        }))
      } catch {
        return []
      }
    },
    async probe(member: DueProbe): Promise<ProbeResult> {
      try {
        const res = await query<{ node_id: string; profile_name: string; engine: string }>(
          'SELECT node_id, profile_name, engine FROM remote_agent_profiles WHERE id = $1',
          [member.id],
          runner,
        )
        const row = res.rows[0]
        if (!row?.node_id) {
          return { ok: false, detail: 'REMOTE_PROFILE_NOT_FOUND' }
        }
        const live = await deps.probeNodeLive(String(row.node_id))
        const matched = live.profiles.find(
          (p) =>
            p.id === member.id || (p.engine === row.engine && p.profile_name === row.profile_name),
        )
        if (!matched || matched.status !== 'active') {
          return { ok: false, detail: 'REMOTE_PROFILE_NOT_ACTIVE_AFTER_PROBE' }
        }
        return { ok: true }
      } catch (err: any) {
        return {
          ok: false,
          transient: true,
          detail: String(err?.message ?? 'REMOTE_SSH_PROBE_FAILED'),
        }
      }
    },
    async applyProbeResult(member: DueProbe, result: ProbeResult): Promise<void> {
      if (result.ok) {
        await query(
          `UPDATE remote_agent_profiles
              SET status = 'active',
                  cooldown_reason = NULL,
                  cooldown_until = NULL,
                  next_probe_at = NULL,
                  probe_failures = 0,
                  updated_at = NOW()
            WHERE id = $1`,
          [member.id],
          runner,
        )
      }
    },
    async listMembers(): Promise<PoolMemberView[]> {
      try {
        const res = await query(
          `SELECT p.*, n.label AS node_label, n.ssh_host, n.rtt_ms_p50
             FROM remote_agent_profiles p
             JOIN remote_agent_nodes n ON n.id = p.node_id
            ORDER BY n.label ASC, p.engine ASC, p.profile_name ASC`,
          [],
          runner,
        )
        const hasV4Rows = res.rows.some(
          (r: any) => typeof r.driver_id === 'string' && r.driver_id.trim().length > 0,
        )
        const regMap = hasV4Rows ? safeLoadRemoteDriverRegistry() : null
        const nowMs = Date.now()
        const serviceMap: Record<RemoteBrainEngine, string> = {
          cc: 'claude',
          codex: 'codex',
          antigravity: 'gemini',
          [REMOTE_BRAIN_ENGINE_GROK_BUILD]: 'grok',
        }
        return res.rows.map((r: any) => {
          const prof = mapProfileRow(r, regMap)
          const v4Readiness = evaluateV4ProfileReadiness(r, regMap, nowMs)
          let memberStatus: string = prof.status
          let memberLastError: string | null = prof.last_error
          const readinessHints: Record<string, string | number | null> = {}

          if (v4Readiness.isV4) {
            if (v4Readiness.ready) {
              readinessHints.readiness = 'ready'
              readinessHints.execution_ready = 'true'
            } else {
              readinessHints.readiness = v4Readiness.reason
              readinessHints.execution_ready = 'false'
              if (prof.status === 'active') {
                memberStatus = 'degraded'
              }
              if ((prof.status === 'active' || prof.status === 'degraded') && !memberLastError) {
                memberLastError =
                  v4Readiness.reason === 'reverify'
                    ? 'REMOTE_DRIVER_REVERIFY_REQUIRED（远端驱动待重验或驱动包摘要未同步）'
                    : `REMOTE_DRIVER_PROBE_STALE（远端探针已过期超过 ${DEFAULT_MAX_PROBE_AGE_MS / 60_000} 分钟）`
              }
            }
          }

          return {
            service: serviceMap[prof.engine] ?? prof.engine,
            memberKind: 'remote_profile',
            id: prof.id,
            credentialType: 'subscription',
            label: `[远端:${String(r.node_label)}] ${prof.engine}/${prof.profile_name}`,
            status: memberStatus,
            disabledBy: prof.disabled_by,
            healthScore: prof.health_score,
            cooldownReason: (prof.cooldown_reason as CooldownReason | null) ?? null,
            cooldownUntil: prof.cooldown_until,
            nextProbeAt: prof.next_probe_at,
            lastError: memberLastError,
            lastUsedAt: prof.last_used_at,
            hints: {
              node: String(r.node_label),
              engine: prof.engine,
              runner_mode: prof.runner_mode,
              account: prof.account_hint,
              plan: prof.plan_type,
              hot_slots: `${prof.hot_slots}/${prof.max_hot_slots}`,
              active_slots: `${prof.active_slots}/${prof.max_active_slots}`,
              rtt_ms: r.rtt_ms_p50 == null ? null : Number(r.rtt_ms_p50),
              ...readinessHints,
            },
            quota: {
              windows: prof.quota_windows,
              updatedAt: prof.quota_updated_at,
              note: prof.quota_windows.length === 0 ? '待节点首次上报额度窗口' : null,
            },
          }
        })
      } catch {
        return []
      }
    },
  }
}
