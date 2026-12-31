import { query, type QueryRunner } from '../../db/queries.js'
import { codexExecutionReady } from '../codexRemoteProfile.js'
import { evaluateV4ProfileReadiness, safeLoadRemoteDriverRegistry } from '../remoteBrainPoolAvailability.js'
import {
  buildRemoteNodeV4InstallCommand,
  defaultRemotePythonPath,
  type RemoteAgentBindingView,
  type RemoteAgentNodeView,
  type RemoteAgentProfileView,
  type RemoteBrainEngine,
  type RemoteDiscoveredModel,
  type RemoteModelOfferView,
  type RemoteNodeOs,
  type RemoteNodeStatus,
  type RemoteProfileStatus,
  type RemoteQuotaWindow,
  remoteProfilePolicy,
  toRemotePoolModelId,
} from '../remoteBrainPoolModels.js'
import type { RemoteDriverRegistryEntry } from '../remotePool/registry.js'

export type BuildNodeInstallCommandFn = (input: {
  sshUser: string
  keyId: string
  publicKey?: string
  nodeOs?: RemoteNodeOs
  homeDir?: string | null
  pythonPath?: string | null
}) => string

export type BuildNodeV4InstallCommandFn = typeof buildRemoteNodeV4InstallCommand

export type FormatRemoteDisplayNameFn = (
  baseDisplayName: string,
  placement: 'remote_pool',
  canonicalModelId: string,
) => string

export function mapNodeRow(
  r: Record<string, any>,
  buildInstallCommand: BuildNodeInstallCommandFn,
  buildV4InstallCommand: BuildNodeV4InstallCommandFn = buildRemoteNodeV4InstallCommand,
): RemoteAgentNodeView {
  const nodeOs: RemoteNodeOs = r.node_os === 'darwin' ? 'darwin' : 'linux'
  const homeDir =
    typeof r.home_dir === 'string' && r.home_dir.trim().length > 0 ? r.home_dir.trim() : null
  const pythonPath =
    typeof r.python_path === 'string' && r.python_path.trim().length > 0
      ? r.python_path.trim()
      : defaultRemotePythonPath(nodeOs)
  const sshHost = String(r.ssh_host)
  const sshPort = Number(r.ssh_port ?? 22)
  const sshUser = String(r.ssh_user)
  const keyId = String(r.key_id)
  let v4InstallCommand: string | undefined
  try {
    v4InstallCommand = buildV4InstallCommand({
      sshHost,
      sshPort,
      sshUser,
      keyId,
      nodeOs,
      pythonPath,
    })
  } catch {
    v4InstallCommand = undefined
  }
  return {
    id: String(r.id),
    label: String(r.label),
    ssh_host: sshHost,
    ssh_port: sshPort,
    ssh_user: sshUser,
    node_os: nodeOs,
    home_dir: homeDir,
    python_path: pythonPath,
    host_key_fp: String(r.host_key_fp),
    key_id: keyId,
    controller_sha256: String(r.controller_sha256),
    mux_cap_slots: Number(r.mux_cap_slots ?? 8),
    max_hot_slots: Number(r.max_hot_slots ?? 16),
    max_active_slots: Number(r.max_active_slots ?? 8),
    status: (r.status as RemoteNodeStatus) ?? 'pending_verify',
    disabled_by: r.disabled_by ?? null,
    health_score: Number(r.health_score ?? 100),
    rtt_ms_p50: r.rtt_ms_p50 == null ? null : Number(r.rtt_ms_p50),
    rtt_ms_p95: r.rtt_ms_p95 == null ? null : Number(r.rtt_ms_p95),
    last_probe_at: r.last_probe_at ? new Date(r.last_probe_at).toISOString() : null,
    last_error: r.last_error ?? null,
    install_command: buildInstallCommand({
      sshUser,
      keyId,
      nodeOs,
      homeDir,
      pythonPath,
    }),
    ...(v4InstallCommand ? { v4_install_command: v4InstallCommand } : {}),
    created_at: new Date(r.created_at ?? Date.now()).toISOString(),
    updated_at: new Date(r.updated_at ?? Date.now()).toISOString(),
  }
}

export function mapProfileRow(
  r: Record<string, any>,
  regMap?: ReadonlyMap<string, RemoteDriverRegistryEntry> | null,
): RemoteAgentProfileView {
  const discoveredRaw = Array.isArray(r.discovered_models) ? r.discovered_models : []
  const discovered: RemoteDiscoveredModel[] = discoveredRaw.map((m: any) => ({
    ...m,
    upstream_model_id: String(m?.upstream_model_id ?? ''),
    display_name: String(m?.display_name ?? m?.upstream_model_id ?? ''),
    recommended_remote_slug: m?.upstream_model_id
      ? toRemotePoolModelId(String(m.upstream_model_id))
      : undefined,
  }))
  const windowsRaw = Array.isArray(r.quota_windows) ? r.quota_windows : []
  const windows: RemoteQuotaWindow[] = windowsRaw.map((w: any) => ({
    label: String(w?.label ?? '5h'),
    usedPct: typeof w?.usedPct === 'number' ? w.usedPct : null,
    resetsAt: typeof w?.resetsAt === 'string' ? w.resetsAt : null,
  }))
  const v4Readiness = evaluateV4ProfileReadiness(r, regMap)
  const executionReady = v4Readiness.isV4
    ? v4Readiness.ready
    : remoteProfilePolicy(r.engine)?.probe === 'snapshot'
      ? codexExecutionReady(r)
      : undefined
  return {
    id: String(r.id),
    node_id: String(r.node_id),
    ...(r.node_label ? { node_label: String(r.node_label) } : {}),
    engine: r.engine as RemoteBrainEngine,
    profile_name: String(r.profile_name),
    account_fingerprint: String(r.account_fingerprint),
    account_hint: r.account_hint ?? null,
    plan_type: r.plan_type ?? null,
    cli_version: r.cli_version ?? null,
    runner_mode: r.runner_mode,
    probe_snapshot: r.probe_snapshot ?? null,
    execution_ready: executionReady,
    mod_digest: r.mod_digest ?? null,
    discovered_models: discovered,
    quota_windows: windows,
    quota_updated_at: r.quota_updated_at ? new Date(r.quota_updated_at).toISOString() : null,
    status: (r.status as RemoteProfileStatus) ?? 'active',
    disabled_by: r.disabled_by ?? null,
    cooldown_reason: r.cooldown_reason ?? null,
    cooldown_until: r.cooldown_until ? new Date(r.cooldown_until).toISOString() : null,
    next_probe_at: r.next_probe_at ? new Date(r.next_probe_at).toISOString() : null,
    probe_failures: Number(r.probe_failures ?? 0),
    health_score: Number(r.health_score ?? 100),
    weight: Number(r.weight ?? 100),
    hot_slots: Number(r.hot_slots ?? 0),
    active_slots: Number(r.active_slots ?? 0),
    max_hot_slots: Number(r.max_hot_slots ?? 4),
    max_active_slots: Number(r.max_active_slots ?? 2),
    last_used_at: r.last_used_at ? new Date(r.last_used_at).toISOString() : null,
    last_error: r.last_error ?? null,
  }
}

export async function listRemotePoolOverviewWithDeps(
  deps: {
    buildInstallCommand: BuildNodeInstallCommandFn
    buildV4InstallCommand?: BuildNodeV4InstallCommandFn
    formatRemoteDisplayName: FormatRemoteDisplayNameFn
  },
  runner?: QueryRunner,
): Promise<{
  nodes: RemoteAgentNodeView[]
  profiles: RemoteAgentProfileView[]
  offers: RemoteModelOfferView[]
  bindings: RemoteAgentBindingView[]
}> {
  const nodesRes = await query(
    'SELECT * FROM remote_agent_nodes ORDER BY created_at DESC',
    [],
    runner,
  )
  const profilesRes = await query(
    `SELECT p.*, n.label AS node_label
       FROM remote_agent_profiles p
       JOIN remote_agent_nodes n ON n.id = p.node_id
      ORDER BY n.label ASC, p.engine ASC, p.profile_name ASC`,
    [],
    runner,
  )
  const offersRes = await query(
    `SELECT o.*, p.node_id, p.engine, p.profile_name, n.label AS node_label,
            mc.state AS catalog_state
       FROM remote_model_offers o
       JOIN remote_agent_profiles p ON p.id = o.profile_id
       JOIN remote_agent_nodes n ON n.id = p.node_id
       LEFT JOIN model_catalog mc ON mc.model_id = o.canonical_model_id AND mc.state = 'active'
      ORDER BY o.created_at DESC`,
    [],
    runner,
  )
  const bindingsRes = await query(
    `SELECT b.*, n.label AS node_label, p.profile_name, p.engine
       FROM remote_agent_bindings b
       JOIN remote_agent_nodes n ON n.id = b.node_id
       JOIN remote_agent_profiles p ON p.id = b.profile_id
      WHERE b.state NOT IN ('released')
      ORDER BY b.updated_at DESC
      LIMIT 100`,
    [],
    runner,
  )
  const hasV4Profiles = profilesRes.rows.some(
    (r: any) => typeof r.driver_id === 'string' && r.driver_id.trim().length > 0,
  )
  const regMap = hasV4Profiles ? safeLoadRemoteDriverRegistry() : null
  return {
    nodes: nodesRes.rows.map((r: any) =>
      mapNodeRow(r, deps.buildInstallCommand, deps.buildV4InstallCommand),
    ),
    profiles: profilesRes.rows.map((r: any) => mapProfileRow(r, regMap)),
    offers: offersRes.rows.map((r: any) => ({
      id: String(r.id),
      profile_id: String(r.profile_id),
      node_id: r.node_id ? String(r.node_id) : undefined,
      node_label: r.node_label ? String(r.node_label) : undefined,
      engine: r.engine as RemoteBrainEngine | undefined,
      profile_name: r.profile_name ? String(r.profile_name) : undefined,
      upstream_model_id: String(r.upstream_model_id),
      canonical_model_id: String(r.canonical_model_id),
      base_display_name: String(r.base_display_name),
      remote_display_name: deps.formatRemoteDisplayName(
        String(r.base_display_name),
        'remote_pool',
        String(r.canonical_model_id),
      ),
      enabled: Boolean(r.enabled),
      catalog_state: r.catalog_state ? String(r.catalog_state) : null,
      placement: 'remote_pool',
      created_at: new Date(r.created_at ?? Date.now()).toISOString(),
      updated_at: new Date(r.updated_at ?? Date.now()).toISOString(),
    })),
    bindings: bindingsRes.rows.map((r: any) => ({
      operation_id: String(r.operation_id),
      run_id: String(r.run_id),
      uid: String(r.uid),
      container_db_id: String(r.container_db_id),
      docker_id: String(r.docker_id),
      session_key: String(r.session_key),
      node_id: String(r.node_id),
      node_label: r.node_label ? String(r.node_label) : undefined,
      profile_id: String(r.profile_id),
      profile_name: r.profile_name ? String(r.profile_name) : undefined,
      engine: r.engine ? String(r.engine) : undefined,
      canonical_model_id: String(r.canonical_model_id),
      native_session_id: r.native_session_id ?? null,
      generation: Number(r.generation ?? 1),
      state: String(r.state),
      last_acked_seq: Number(r.last_acked_seq ?? 0),
      expires_at: new Date(r.expires_at ?? Date.now()).toISOString(),
      created_at: new Date(r.created_at ?? Date.now()).toISOString(),
      updated_at: new Date(r.updated_at ?? Date.now()).toISOString(),
    })),
  }
}
