import type { RemoteCcTarget, CodexLaneSpec } from '@openclaude/gateway/cc5-container-runtime'
import { antigravityCanonicalModelForUpstream, modelReasoningPolicy } from '@openclaude/protocol'
import { REMOTE_BRAIN_ENGINES, REMOTE_BRAIN_ENGINE_GROK_BUILD } from '../platformDefaults.js'
import { rankWRH, healthWeight } from './policy/select.js'

export { REMOTE_BRAIN_ENGINES }
export type RemoteBrainEngine = (typeof REMOTE_BRAIN_ENGINES)[number]

export type RemoteNodeOs = 'linux' | 'darwin'

export type RemoteNodeStatus = 'pending_verify' | 'active' | 'cooldown' | 'degraded' | 'disabled'
export type RemoteProfileStatus = 'active' | 'cooldown' | 'degraded' | 'disabled' | 'needs_relogin'

export interface RemoteDiscoveredModel {
  upstream_model_id: string
  display_name: string
  native?: Record<string, unknown>
  supported_reasoning_efforts?: unknown
  default_reasoning_effort?: unknown
  input_modalities?: unknown
  service_tiers?: unknown
  hidden?: unknown
  recommended_remote_slug?: string
}

export interface RemoteQuotaWindow {
  label: string
  usedPct: number | null
  resetsAt: string | null
}

export interface RemoteAgentNodeView {
  id: string
  label: string
  ssh_host: string
  ssh_port: number
  ssh_user: string
  node_os: RemoteNodeOs
  home_dir: string | null
  python_path: string
  host_key_fp: string
  key_id: string
  controller_sha256: string
  mux_cap_slots: number
  max_hot_slots: number
  /** Legacy node-wide ceiling; new lane placement uses profile.max_concurrent_lanes. */
  max_active_slots: number
  status: RemoteNodeStatus
  disabled_by: string | null
  health_score: number
  rtt_ms_p50: number | null
  rtt_ms_p95: number | null
  last_probe_at: string | null
  last_error: string | null
  install_command: string
  v4_install_command?: string
  created_at: string
  updated_at: string
}

export type InitialNodeProbeStatus = 'ok' | 'failed' | 'skipped'

export interface CreateRemoteAgentNodeResult {
  readonly node: RemoteAgentNodeView
  readonly initial_probe_status: InitialNodeProbeStatus
  readonly initial_probe_error: string | null
}

export interface RemoteAgentProfileView {
  id: string
  node_id: string
  node_label?: string
  engine: RemoteBrainEngine
  profile_name: string
  account_fingerprint: string
  account_hint: string | null
  plan_type: string | null
  cli_version: string | null
  runner_mode: 'interactive' | 'app-server'
  probe_snapshot?: Record<string, unknown> | null
  execution_ready?: boolean
  mod_digest: string | null
  discovered_models: RemoteDiscoveredModel[]
  quota_windows: RemoteQuotaWindow[]
  quota_updated_at: string | null
  status: RemoteProfileStatus
  disabled_by: string | null
  cooldown_reason: string | null
  cooldown_until: string | null
  next_probe_at: string | null
  probe_failures: number
  health_score: number
  weight: number
  hot_slots: number
  active_slots: number
  max_hot_slots: number
  max_active_slots: number
  last_used_at: string | null
  last_error: string | null
}

export interface RemoteModelOfferView {
  id: string
  profile_id: string
  node_id?: string
  node_label?: string
  engine?: RemoteBrainEngine
  profile_name?: string
  upstream_model_id: string
  canonical_model_id: string
  base_display_name: string
  remote_display_name: string
  enabled: boolean
  catalog_state: string | null
  placement: 'remote_pool'
  created_at: string
  updated_at: string
}

export interface RemoteAgentBindingView {
  operation_id: string
  run_id: string
  uid: string
  container_db_id: string
  docker_id: string
  session_key: string
  node_id: string
  node_label?: string
  profile_id: string
  profile_name?: string
  engine?: string
  canonical_model_id: string
  native_session_id: string | null
  generation: number
  state: string
  last_acked_seq: number
  expires_at: string
  created_at: string
  updated_at: string
}

export const HOST_KEY_FP_RE = /^SHA256:[A-Za-z0-9+/=]{43,44}$/
export const SSH_USER_RE = /^[a-z_][a-z0-9_-]{0,31}$/
export const SSH_HOST_RE = /^[A-Za-z0-9._:-]{1,253}$/

const DARWIN_SSH_USER_RE = /^[A-Za-z_][A-Za-z0-9._-]{0,31}$/
const LINUX_HOME_DIR_RE = /^\/home\/[a-z_][a-z0-9_-]{0,31}$/
const DARWIN_HOME_DIR_RE = /^\/Users\/[A-Za-z0-9._-]{1,64}$/
const DARWIN_PYTHON_PATH_RE =
  /^\/(?:usr\/bin\/python3|opt\/homebrew\/bin\/python3(?:\.[0-9]{1,2})?|usr\/local\/bin\/python3(?:\.[0-9]{1,2})?|Library\/Frameworks\/Python\.framework\/Versions\/3\.[0-9]{1,2}\/bin\/python3(?:\.[0-9]{1,2})?|opt\/openclaude\/remote-driver\/bin\/python3)$/
const SAFE_REMOTE_CLI_PATH_RE = /^\/[A-Za-z0-9._+@/-]{1,255}$/
const SAFE_REMOTE_KEY_ID_RE = /^[A-Za-z0-9._-]{1,64}$/

export function normalizeRemoteNodeOs(raw?: unknown): RemoteNodeOs {
  if (raw === undefined || raw === null) return 'linux'
  if (typeof raw === 'string') {
    const normalized = raw.trim().toLowerCase()
    if (normalized === '') return 'linux'
    if (normalized === 'linux' || normalized === 'darwin') return normalized
  }
  throw new Error('REMOTE_NODE_OS_INVALID')
}

export function isValidRemoteSshUser(
  user: string,
  nodeOs: RemoteNodeOs = 'linux',
  options?: { allowRoot?: boolean },
): boolean {
  if (typeof user !== 'string') return false
  const allowRoot = options?.allowRoot === true
  if (nodeOs === 'darwin') {
    if (!allowRoot && user.toLowerCase() === 'root') return false
    return DARWIN_SSH_USER_RE.test(user) && !user.includes('..')
  }
  if (nodeOs === 'linux') {
    if (!allowRoot && user === 'root') return false
    return SSH_USER_RE.test(user)
  }
  return false
}

export function isValidRemotePythonPath(
  pythonPath: string,
  nodeOs: RemoteNodeOs = 'linux',
): boolean {
  if (typeof pythonPath !== 'string') return false
  if (nodeOs === 'linux') return pythonPath === '/usr/bin/python3'
  if (nodeOs === 'darwin') return DARWIN_PYTHON_PATH_RE.test(pythonPath)
  return false
}

export function defaultRemotePythonPath(nodeOs: RemoteNodeOs): string {
  return nodeOs === 'darwin' ? '/opt/homebrew/bin/python3' : '/usr/bin/python3'
}

export function resolveRemoteHomeDir(
  sshUser: string,
  nodeOs: RemoteNodeOs = 'linux',
  explicitHomeDir?: string | null,
): string {
  if (nodeOs !== 'linux' && nodeOs !== 'darwin') {
    throw new Error('REMOTE_NODE_OS_INVALID')
  }
  if (!isValidRemoteSshUser(sshUser, nodeOs, { allowRoot: nodeOs === 'linux' })) {
    throw new Error('REMOTE_NODE_SSH_USER_INVALID')
  }
  if (explicitHomeDir !== undefined && explicitHomeDir !== null && explicitHomeDir !== '') {
    if (
      typeof explicitHomeDir !== 'string' ||
      explicitHomeDir.includes('..') ||
      explicitHomeDir.endsWith('/') ||
      explicitHomeDir.includes('\0')
    ) {
      throw new Error('REMOTE_NODE_HOME_DIR_INVALID')
    }
    if (nodeOs === 'linux') {
      const ok =
        LINUX_HOME_DIR_RE.test(explicitHomeDir) ||
        (sshUser === 'root' && explicitHomeDir === '/root')
      if (!ok) throw new Error('REMOTE_NODE_HOME_DIR_INVALID')
      return explicitHomeDir
    }
    if (!DARWIN_HOME_DIR_RE.test(explicitHomeDir) || explicitHomeDir === '/Users/.') {
      throw new Error('REMOTE_NODE_HOME_DIR_INVALID')
    }
    return explicitHomeDir
  }
  if (nodeOs === 'darwin') return `/Users/${sshUser}`
  return sshUser === 'root' ? '/root' : `/home/${sshUser}`
}

export function resolveRemoteTaskRootPrefix(
  sshUser: string,
  nodeOs: RemoteNodeOs = 'linux',
  explicitHomeDir?: string | null,
): string {
  return `${resolveRemoteHomeDir(sshUser, nodeOs, explicitHomeDir)}/oc-remotedrv-`
}

export function isValidRemoteCliPath(
  cliPath: string,
  nodeOs: RemoteNodeOs = 'linux',
  homeDir?: string | null,
): boolean {
  if (typeof cliPath !== 'string' || !SAFE_REMOTE_CLI_PATH_RE.test(cliPath)) return false
  if (cliPath.includes('..') || cliPath.endsWith('/') || cliPath.includes('//')) return false
  const allowedPrefixes =
    nodeOs === 'darwin'
      ? ['/opt/homebrew/', '/usr/local/bin/', '/usr/bin/', '/opt/openclaude/', '/Applications/']
      : ['/usr/bin/', '/usr/local/bin/', '/opt/openclaude/', '/usr/lib/node_modules/']
  if (allowedPrefixes.some((prefix) => cliPath.startsWith(prefix))) return true
  if (typeof homeDir === 'string' && homeDir.length > 1 && !homeDir.endsWith('/')) {
    return cliPath.startsWith(`${homeDir}/`)
  }
  return false
}

export function buildRemoteNodeV4InstallCommand(input: {
  sshHost: string
  sshPort?: number
  sshUser: string
  keyId: string
  nodeOs?: RemoteNodeOs
  pythonPath?: string | null
}): string {
  const nodeOs = normalizeRemoteNodeOs(input.nodeOs)
  const sshHost = input.sshHost.trim()
  const sshPort = input.sshPort ?? 22
  const sshUser = input.sshUser.trim()
  const keyId = input.keyId.trim()
  if (!SSH_HOST_RE.test(sshHost)) throw new Error('REMOTE_NODE_SSH_HOST_INVALID')
  if (!Number.isInteger(sshPort) || sshPort < 1 || sshPort > 65535) {
    throw new Error('REMOTE_NODE_SSH_PORT_INVALID')
  }
  if (!isValidRemoteSshUser(sshUser, nodeOs, { allowRoot: nodeOs === 'linux' })) {
    throw new Error('REMOTE_NODE_SSH_USER_INVALID')
  }
  if (!SAFE_REMOTE_KEY_ID_RE.test(keyId)) {
    throw new Error('REMOTE_KEY_ID_INVALID')
  }
  const pythonPath =
    typeof input.pythonPath === 'string' && input.pythonPath.trim().length > 0
      ? input.pythonPath.trim()
      : defaultRemotePythonPath(nodeOs)
  if (!isValidRemotePythonPath(pythonPath, nodeOs)) {
    throw new Error('REMOTE_NODE_PYTHON_PATH_INVALID')
  }
  const adminSsh =
    sshPort === 22
      ? `ssh ${sshUser}@${sshHost}`
      : `ssh -p ${sshPort} ${sshUser}@${sshHost}`
  const parts = [
    'sudo python3 scripts/agent-remote/install-v4-node.py',
    `--host ${sshHost}`,
    `--port ${sshPort}`,
    `--ssh-user ${sshUser}`,
    `--key-id ${keyId}`,
    `--node-os ${nodeOs}`,
    `--python-path ${pythonPath}`,
    '--prepare-host-keys',
    '--use-sudo',
  ]
  if (nodeOs === 'darwin' && sshHost === '127.0.0.1' && sshPort !== 22) {
    parts.push('--guard-ssh-port 22', '--source-ip 127.0.0.1')
  }
  parts.push(`--admin-ssh '${adminSsh}'`)
  return parts.join(' ')
}

export function resolveRemoteNodeProbePlatformPatch(
  cur: {
    sshUser: string
    nodeOs: unknown
    homeDir?: unknown
    pythonPath?: unknown
    status?: unknown
  },
  observed: {
    nodeOs?: unknown
    homeDir?: unknown
    pythonPath?: unknown
  },
): {
  readonly validatedNodeOs: RemoteNodeOs | null
  readonly validatedHomeDir: string | null
  readonly validatedPythonPath: string | null
} {
  let validatedNodeOs: RemoteNodeOs | null = null
  let validatedHomeDir: string | null = null
  let validatedPythonPath: string | null = null
  const curOs = normalizeRemoteNodeOs(cur.nodeOs)
  const curStatus =
    typeof cur.status === 'string' && cur.status.trim().length > 0
      ? cur.status.trim()
      : 'pending_verify'
  const isPendingVerify = curStatus === 'pending_verify'
  const curHomeDir =
    typeof cur.homeDir === 'string' && cur.homeDir.trim().length > 0 ? cur.homeDir.trim() : null

  if (isPendingVerify && typeof observed.nodeOs === 'string' && observed.nodeOs.trim().length > 0) {
    try {
      const candidateOs = normalizeRemoteNodeOs(observed.nodeOs)
      if (isValidRemoteSshUser(cur.sshUser, candidateOs, { allowRoot: candidateOs === 'linux' })) {
        validatedNodeOs = candidateOs
      }
    } catch {
      /* Never trust an invalid node_os reported by a remote probe. */
    }
  }
  const effectiveOs = validatedNodeOs ?? curOs
  let curHomeValidForEffectiveOs = false
  if (curHomeDir !== null) {
    try {
      resolveRemoteHomeDir(cur.sshUser, effectiveOs, curHomeDir)
      curHomeValidForEffectiveOs = true
    } catch {
      curHomeValidForEffectiveOs = false
    }
  }
  if (
    (curHomeDir === null || (isPendingVerify && !curHomeValidForEffectiveOs)) &&
    typeof observed.homeDir === 'string' &&
    observed.homeDir.length > 0
  ) {
    try {
      validatedHomeDir = resolveRemoteHomeDir(cur.sshUser, effectiveOs, observed.homeDir)
    } catch {
      /* Never trust an invalid home_dir reported by a remote probe. */
    }
  }
  if (isPendingVerify) {
    if (typeof observed.pythonPath === 'string' && observed.pythonPath.length > 0) {
      if (isValidRemotePythonPath(observed.pythonPath, effectiveOs)) {
        validatedPythonPath = observed.pythonPath
      }
    }
    if (
      validatedNodeOs &&
      !validatedPythonPath &&
      !isValidRemotePythonPath(String(cur.pythonPath || '/usr/bin/python3'), validatedNodeOs)
    ) {
      validatedPythonPath = defaultRemotePythonPath(validatedNodeOs)
    }
  }
  return { validatedNodeOs, validatedHomeDir, validatedPythonPath }
}

export function isRemoteBrainEngine(v: unknown): v is RemoteBrainEngine {
  return typeof v === 'string' && (REMOTE_BRAIN_ENGINES as readonly string[]).includes(v)
}

// Legacy profile protocol (v4 drivers have their own registry). Keep discovery,
// offer projection and lane binding tied to the same runner and snapshot contract.
export const REMOTE_PROFILE_POLICIES = {
  cc: {
    id: 'cc', catalog: 'ccb', runner: 'interactive', probe: 'tmux', defaultWindow: 200000,
    publication: 'catalog',
    backend: 'cc5-interactive-v1', startAttemptedAtBind: true, fencePendingFinalization: false,
  },
  codex: {
    id: 'codex', catalog: 'codex', runner: 'app-server', probe: 'snapshot', defaultWindow: 200000,
    schemaVersion: 2, source: 'codex-app-server:model/list', publication: 'observed-codex',
    backend: 'codex-app-server-v1', startAttemptedAtBind: false, fencePendingFinalization: true,
  },
  antigravity: {
    id: 'antigravity', catalog: 'antigravity', runner: 'interactive', probe: 'login', defaultWindow: 1048576,
    publication: 'catalog',
  },
  [REMOTE_BRAIN_ENGINE_GROK_BUILD]: {
    id: REMOTE_BRAIN_ENGINE_GROK_BUILD, catalog: 'grok', runner: 'interactive', probe: 'login', defaultWindow: 200000,
    publication: 'catalog',
  },
} as const satisfies {
  [K in RemoteBrainEngine]: {
    id: K
    catalog: 'ccb' | 'codex' | 'antigravity' | 'grok'
    defaultWindow: number
    runner: 'interactive' | 'app-server'
    probe: 'tmux' | 'login' | 'snapshot'
    publication: 'catalog' | 'observed-codex'
    schemaVersion?: number
    source?: string
    backend?: string
    startAttemptedAtBind?: boolean
    fencePendingFinalization?: boolean
  }
}

export function remoteProfilePolicy(value: unknown) {
  return isRemoteBrainEngine(value) ? REMOTE_PROFILE_POLICIES[value] : undefined
}

/** Map remote CLI engine to `model_catalog.engine`. */
export function catalogEngineForRemoteEngine(
  engine: RemoteBrainEngine,
): 'ccb' | 'codex' | 'antigravity' | 'grok'
export function catalogEngineForRemoteEngine(engine: unknown) {
  // Preserve strict wire matching even when an untyped row contains a non-string.
  return remoteProfilePolicy(engine)?.catalog
}

/** Canonical remote pool model slug (`<base>-remote`). */
export function toRemotePoolModelId(upstreamOrBaseId: string): string {
  const clean = upstreamOrBaseId
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
  if (!clean) throw new Error('REMOTE_MODEL_SLUG_INVALID')
  return clean.endsWith('-remote') ? clean : `${clean}-remote`
}

export interface RemoteNodeProbePayload {
  rttMsP50?: number
  rttMsP95?: number
  controllerSha256?: string
  nodeOs?: RemoteNodeOs | string
  homeDir?: string | null
  pythonPath?: string | null
  gateG?: {
    ok?: boolean
    cc_print_mode_blocked?: boolean
    credential_paths_isolated?: boolean
  }
  profiles: Array<{
    engine: RemoteBrainEngine
    profile_name: string
    account_fingerprint: string
    account_hint?: string | null
    plan_type?: string | null
    cli_version?: string | null
    cli_path?: string | null
    tmux_version?: string | null
    runner_mode?: string
    mod_digest?: string | null
    logged_in?: boolean
    probe_schema_version?: number
    source?: string
    freshness?: string
    auth_present?: boolean
    account_observed?: boolean
    models_observed?: boolean
    execution_ready?: boolean
    observed_at?: string
    snapshot_sha256?: string
    error_code?: string | null
    execution_snapshot?: unknown
    execution_snapshot_error?: string | null
    discovered_models: RemoteDiscoveredModel[]
    quota_windows?: RemoteQuotaWindow[]
  }>
}

export interface RemoteLanePlacementResult {
  target: RemoteCcTarget
  taskRoot: string
  operationId: string
  runId: string
  provisionPacket: Buffer
  nodeId: string
  profileId: string
  generation: string
  codex?: CodexLaneSpec
}

/**
 * Choose where one chat runs and record it in `remote_agent_bindings` (the placement evidence).
 *
 * A chat is sticky: once placed it keeps its profile and task root (its native transcript lives
 * there), so the same operation/run ids come back and its resume ids stay valid. A first turn
 * ranks the eligible cc interactive profiles offering the model.
 */
export interface RemoteLaneCapacityExhaustedError extends Error {
  readonly code: 'REMOTE_LANE_CAPACITY_EXHAUSTED'
  readonly profiles: string[]
  readonly stickyProfileId: string | null
  readonly eligibleAlternativeProfileIds: string[]
  readonly reason: 'sticky_profile_full' | 'pool_profiles_full'
  readonly retryable: true
}

export function createRemoteLaneCapacityExhaustedError(input: {
  readonly profiles: readonly string[]
  readonly stickyProfileId?: string | null
  readonly eligibleAlternativeProfileIds?: readonly string[]
}): RemoteLaneCapacityExhaustedError {
  const stickyProfileId =
    typeof input.stickyProfileId === 'string' && input.stickyProfileId.length > 0
      ? input.stickyProfileId
      : null
  return Object.assign(new Error('REMOTE_LANE_CAPACITY_EXHAUSTED'), {
    code: 'REMOTE_LANE_CAPACITY_EXHAUSTED' as const,
    profiles: [...input.profiles],
    stickyProfileId,
    eligibleAlternativeProfileIds: [...(input.eligibleAlternativeProfileIds ?? [])],
    reason: stickyProfileId ? ('sticky_profile_full' as const) : ('pool_profiles_full' as const),
    retryable: true as const,
  })
}

export function isRemoteLaneCapacityExhaustedError(
  error: unknown,
): error is RemoteLaneCapacityExhaustedError {
  if (!(error instanceof Error)) return false
  const code = (error as { code?: unknown }).code
  return code === 'REMOTE_LANE_CAPACITY_EXHAUSTED' || error.message === 'REMOTE_LANE_CAPACITY_EXHAUSTED'
}

export interface RemoteCandidateMember {
  profileId: string
  nodeId: string
  engine: RemoteBrainEngine
  profileName: string
  weight: number
  healthScore: number
  hotSlots: number
  activeSlots: number
  maxHotSlots: number
  maxActiveSlots: number
  nodeRttMsP50: number | null
}

/**
 * Rank eligible remote brain pool profiles for a `(uid, sessionKey, canonicalModelId)` using WRH
 * (`rankWRH`), respecting two-level slot watermarks (`hotSlots < maxHotSlots` and `activeSlots < maxActiveSlots`)
 * and RTT latency factor.
 */
export function rankRemotePoolCandidates(
  candidates: ReadonlyArray<RemoteCandidateMember>,
  key: string,
): RemoteCandidateMember[] {
  const eligible = candidates.filter(
    (c) => c.hotSlots < c.maxHotSlots && c.activeSlots < c.maxActiveSlots && c.healthScore > 0,
  )
  return rankWRH(eligible, {
    key,
    id: (c) => c.profileId,
    weight: (c) => {
      const base = healthWeight(c.healthScore, c.weight)
      const slotLoadPenalty = 1 - (c.activeSlots / Math.max(1, c.maxActiveSlots)) * 0.4
      const rttFactor =
        c.nodeRttMsP50 && c.nodeRttMsP50 > 100
          ? Math.max(0.3, 100 / c.nodeRttMsP50)
          : 1
      return Math.max(0.05, base * slotLoadPenalty * rttFactor)
    },
  })
}

export interface RemotePoolPreheatTransportRequest {
  readonly uid: string
  readonly sessionKey: string
  readonly canonicalModelId: string
  readonly engine: RemoteBrainEngine
  readonly driverId?: string | null
  readonly selectedProfileId: string
  readonly selectedNodeId: string
  readonly containerId?: string | number
}

export interface RemotePoolPreheatTransportResult {
  readonly preheated: boolean
  readonly reason?: string
  readonly operationId?: string
  readonly generation?: string
}

export type RemotePoolPreheatTransport = (
  req: RemotePoolPreheatTransportRequest,
) => Promise<RemotePoolPreheatTransportResult>

export interface PreheatRemotePoolSessionOptions {
  readonly transport?: RemotePoolPreheatTransport
  readonly timeoutMs?: number
}

const NO_DEFAULT_VISION_CATALOG_ENGINES = new Set(['grok', 'ccb', 'antigravity'])
const NO_DEFAULT_THINKING_CATALOG_ENGINES = new Set(['ccb', 'antigravity'])
export function computeRemoteCapabilityProfileFromProbe(input: {
  readonly upstreamModelId?: string
  readonly catalogEngine: string; readonly baseCapabilityProfile?: Record<string, any> | null; readonly probedModel?: Record<string, any> | null
}) {
  const { catalogEngine, baseCapabilityProfile, probedModel } = input
  // A fixed product has no effort selector, even before a local catalog row
  // exists. Do not rewrite raw observations or the verified node fingerprint.
  const canonical = catalogEngine === 'antigravity'
    ? antigravityCanonicalModelForUpstream(input.upstreamModelId ?? probedModel?.upstreamModelId) : null
  const fixed = canonical !== null && modelReasoningPolicy(canonical).supported.length === 0
  const baseEfforts = Array.isArray(baseCapabilityProfile?.reasoning?.supported) ? (baseCapabilityProfile!.reasoning.supported as string[]) : null
  const probedEfforts = Array.isArray(probedModel?.supportedEfforts) ? (probedModel!.supportedEfforts as string[]) : null
  const resolvedEfforts = fixed ? [] : baseEfforts && probedEfforts ? baseEfforts.filter((e) => probedEfforts.includes(e)) : (baseEfforts ?? probedEfforts)
  const isCcb = catalogEngine === 'ccb'
  const isCodex = catalogEngine === 'codex'
  const supportsVision = probedModel?.supportsVision === true ? baseCapabilityProfile?.supports_vision !== false : !NO_DEFAULT_VISION_CATALOG_ENGINES.has(catalogEngine)
  const supportsThinking = probedModel?.supportsAdaptiveThinking === true ? baseCapabilityProfile?.ccb?.supports_thinking !== false : !NO_DEFAULT_THINKING_CATALOG_ENGINES.has(catalogEngine)
  return {
    supports_vision: supportsVision,
    reasoning: { supported: isCodex ? ['low', 'medium', 'high'] : catalogEngine === 'antigravity' ? (resolvedEfforts ?? ['low', 'medium', 'high']) : (resolvedEfforts ?? []), codex_model_default: isCodex ? 'medium' : null },
    ccb: { capability_zero: isCcb, supports_thinking: supportsThinking, ...(isCcb ? { context_owner: 'box-native-v1' } : {}) },
  }
}
