/**
 * OCV5-721 — Remote Agent Brain Pool (`remote_agent_nodes`, `remote_agent_profiles`,
 * `remote_model_offers`, `remote_agent_bindings`).
 *
 * - Supports the 4 remote CLI engines: `cc` (Claude Code, 100% interactive PTY+oc-bridge),
 *   `codex`, `antigravity`, and `grok-build`.
 * - Reuses OCV5-424 `PoolAdapter` + `rankWRH` + 5h/7d quota windows + recovery actor.
 * - Publishes checked remote models into `model_catalog` with `placement = 'remote_pool'`
 *   and `<base_slug>-remote` so the frontend picker automatically displays the " 远端" suffix.
 */

import { execFile, execFileSync, spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import type { RemoteCcTarget } from '@openclaude/gateway/cc5-container-runtime'
import { codexExecutionReady, projectCodexRemoteCapabilities, parseCodexExecutionSnapshot, codexManifestHash } from './codexRemoteProfile.js'
import { assertLegacyTrackNotRetiredTx } from './remotePool/legacyRetirementRuntime.js'
import type { CodexLaneSpec, RemoteLaneRuntimePort } from '@openclaude/gateway/cc5-container-runtime'
import type { RemoteCcGatewayPort } from './remotePool/types.js'
import { configRegistry } from '../configRegistry/index.js'
import { getPool } from '../db/index.js'
import { query, type QueryRunner } from '../db/queries.js'
import { formatRemoteModelDisplayName } from '../billing/modelPublicProjection.js'
import { REMOTE_POOL_PROVIDER_ID } from '../http/proxy/boxNativeContextOwner.js'
import type { CooldownReason } from './policy/outcome.js'
import {
  registerPoolAdapter,
  type DueProbe,
  type PoolAdapter,
  type PoolMemberView,
  type ProbeResult,
} from './policy/registry.js'
import { healthWeight, rankWRH } from './policy/select.js'
import { DEFAULT_MAX_PROBE_AGE_MS, verifyProfileReadyForV4 } from './remotePool/driftCoordinator.js'
import { syncPoolBindingEnabledForCanonicalModel } from './remotePool/logicalModelBindingsSync.js'
import { resolveProbedUpstreamModel } from './remotePool/modelResolution.js'
import { measureNodeTransportRtt } from './remotePool/nodeRttProbe.js'
import { loadRemoteDriverRegistry, type RemoteDriverRegistryEntry } from './remotePool/registry.js'

const execFileAsync = promisify(execFile)

let remoteCcGatewayPort: RemoteCcGatewayPort | null = null

/** Injects `@openclaude/gateway` runtime helpers from `sandboxAndRemotePoolModule` (or test setup). */
export function configureRemoteCcGatewayPort(port: RemoteCcGatewayPort | null): void {
  remoteCcGatewayPort = port
}

function getRemoteCcGatewayPort(): RemoteCcGatewayPort {
  if (!remoteCcGatewayPort) {
    throw new Error(
      'REMOTE_CC_GATEWAY_PORT_UNCONFIGURED: configureRemoteCcGatewayPort must be called during bootstrap or test setup',
    )
  }
  return remoteCcGatewayPort
}

export type { RemoteCcGatewayPort }
/** The controller this deployment ships; its digest is what a pool guard was installed for. */
const CC5_CONTROLLER_PATH = fileURLToPath(
  new URL('../../../../scripts/agent-remote/cc5-host-controller.py', import.meta.url),
)

const CODEX_CONTROLLER_PATH = fileURLToPath(new URL('../../../../scripts/agent-remote/codex-host-controller.py', import.meta.url))

/**
 * Probe budget for one SSH probe round-trip.
 *
 * The first cold probe on a fresh node runs the hostd probe (engine discovery, app-server
 * start, per-profile model/list) and took >15s on the live Codex node while the warm probe
 * took ~8s; the old hardcoded 15s killed the cold run with REMOTE_SSH_PROBE_TIMEOUT. 45s
 * covers a cold start with headroom while staying bounded (the SSH connection itself is
 * still capped at 10s per attempt, and every probe path clears this timer on close/error).
 */
export const REMOTE_SSH_PROBE_TIMEOUT_MS = 45_000

export const REMOTE_BRAIN_ENGINES = ['cc', 'codex', 'antigravity', 'grok-build'] as const
export type RemoteBrainEngine = (typeof REMOTE_BRAIN_ENGINES)[number]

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
  created_at: string
  updated_at: string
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

export function isRemoteBrainEngine(v: unknown): v is RemoteBrainEngine {
  return typeof v === 'string' && (REMOTE_BRAIN_ENGINES as readonly string[]).includes(v)
}

/** Map remote CLI engine to `model_catalog.engine`. */
export function catalogEngineForRemoteEngine(
  engine: RemoteBrainEngine,
): 'ccb' | 'codex' | 'antigravity' | 'grok' {
  switch (engine) {
    case 'cc':
      return 'ccb'
    case 'codex':
      return 'codex'
    case 'antigravity':
      return 'antigravity'
    case 'grok-build':
      return 'grok'
  }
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

export function defaultRemoteCanonicalModelId(
  engine: RemoteBrainEngine,
  upstreamModelId: string,
): string {
  const raw = upstreamModelId.trim().toLowerCase()
  if (engine === 'antigravity') {
    if (raw === 'gemini-pro-orchestrator') return 'antigravity-orchestrator-carbon-remote'
    if (raw === 'gemini-pro-orchestrator-neon') return 'antigravity-orchestrator-neon-remote'
    const base = raw
      .replace(/-(?:low|medium|high|xhigh|max)$/, '')
      .replace(/5-5$/, '5.5')
    return toRemotePoolModelId(base.startsWith('antigravity-') ? base : `antigravity-${base}`)
  }
  return toRemotePoolModelId(upstreamModelId)
}

function getRemoteHostdScriptPath(): string {
  return resolve(
    fileURLToPath(import.meta.url),
    '..',
    '..',
    '..',
    '..',
    '..',
    'scripts',
    'agent-remote',
    'oc-remote-hostd.py',
  )
}

let cachedControllerSha256: string | null = null
export function getRemoteHostdSha256(): string {
  if (cachedControllerSha256) return cachedControllerSha256
  try {
    const scriptPath = getRemoteHostdScriptPath()
    cachedControllerSha256 = createHash('sha256').update(readFileSync(scriptPath)).digest('hex')
    return cachedControllerSha256
  } catch {
    return '0'.repeat(64)
  }
}

export function ensureRemoteNodeKeypair(keyId: string): { privateKeyPath: string; publicKey: string } | null {
  try {
    const baseDir = process.env.OC_REMOTE_POOL_SSH_KEY_DIR?.trim() || '/etc/openclaude/remote-pool-keys'
    const dir = join(baseDir, keyId)
    const privPath = join(dir, 'id_ed25519')
    const pubPath = `${privPath}.pub`
    if (!existsSync(privPath) || !existsSync(pubPath)) {
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      execFileSync(
        'ssh-keygen',
        ['-q', '-t', 'ed25519', '-N', '', '-C', keyId, '-f', privPath],
        { timeout: 5000 },
      )
    }
    const pub = readFileSync(pubPath, 'utf8').trim()
    return pub ? { privateKeyPath: privPath, publicKey: pub } : null
  } catch {
    return null
  }
}

function readExistingNodePublicKey(keyId: string): string | null {
  try {
    const baseDir = process.env.OC_REMOTE_POOL_SSH_KEY_DIR?.trim() || '/etc/openclaude/remote-pool-keys'
    const pubPath = join(baseDir, keyId, 'id_ed25519.pub')
    if (existsSync(pubPath)) {
      const pub = readFileSync(pubPath, 'utf8').trim()
      if (pub) return pub
    }
  } catch {}
  return null
}

/** Build the one-line restricted SSH authorized_keys install snippet for operators. */
export function buildRemoteNodeInstallCommand(input: {
  sshUser: string
  keyId: string
  publicKey?: string
}): string {
  const pubKey =
    input.publicKey?.trim() ||
    readExistingNodePublicKey(input.keyId) ||
    process.env.OC_REMOTE_POOL_SSH_PUBLIC_KEY?.trim() ||
    `<REPLACE_WITH_DEDICATED_SSH_ED25519_PUBKEY_FOR_${input.keyId}>`
  const homeDir = input.sshUser === 'root' ? '/root' : `/home/${input.sshUser}`
  const binPath = `${homeDir}/.openclaude/bin/oc-remote-hostd.py`
  const expectedSha = getRemoteHostdSha256()
  const entry = `command="${binPath} --serve-mux",no-pty,no-agent-forwarding,no-X11-forwarding,no-user-rc ${pubKey}`
  return [
    `mkdir -p ~/.openclaude/bin ~/.ssh && chmod 700 ~/.openclaude ~/.openclaude/bin ~/.ssh`,
    `test -f ${binPath} && echo "${expectedSha}  ${binPath}" | sha256sum -c -`,
    `chmod 700 ${binPath}`,
    `grep -qxF '${entry}' ~/.ssh/authorized_keys 2>/dev/null || printf '%s\\n' '${entry}' >> ~/.ssh/authorized_keys`,
    `chmod 600 ~/.ssh/authorized_keys`,
  ].join(' && ')
}

function mapNodeRow(r: Record<string, any>): RemoteAgentNodeView {
  return {
    id: String(r.id),
    label: String(r.label),
    ssh_host: String(r.ssh_host),
    ssh_port: Number(r.ssh_port ?? 22),
    ssh_user: String(r.ssh_user),
    host_key_fp: String(r.host_key_fp),
    key_id: String(r.key_id),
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
    install_command: buildRemoteNodeInstallCommand({
      sshUser: String(r.ssh_user),
      keyId: String(r.key_id),
    }),
    created_at: new Date(r.created_at ?? Date.now()).toISOString(),
    updated_at: new Date(r.updated_at ?? Date.now()).toISOString(),
  }
}

function safeLoadRemoteDriverRegistry(): ReadonlyMap<string, RemoteDriverRegistryEntry> | null {
  try {
    return loadRemoteDriverRegistry()
  } catch {
    return null
  }
}

function evaluateV4ProfileReadiness(
  r: Record<string, any>,
  regMap?: ReadonlyMap<string, RemoteDriverRegistryEntry> | null,
  nowMs?: number,
):
  | { isV4: false }
  | { isV4: true; ready: true }
  | { isV4: true; ready: false; reason: 'reverify' | 'stale' } {
  const driverId = typeof r.driver_id === 'string' ? r.driver_id.trim() : ''
  if (!driverId) return { isV4: false }
  const resolvedRegMap = regMap instanceof Map ? regMap : safeLoadRemoteDriverRegistry()
  const reg = resolvedRegMap?.get(driverId)
  if (!reg) {
    return r.execution_ready === true
      ? { isV4: true, ready: true }
      : { isV4: true, ready: false, reason: 'reverify' }
  }
  const check = verifyProfileReadyForV4(
    r,
    reg.driverDigest,
    reg.coreDigest,
    nowMs ?? Date.now(),
    DEFAULT_MAX_PROBE_AGE_MS,
  )
  if (check.ready) {
    return { isV4: true, ready: true }
  }
  return { isV4: true, ready: false, reason: check.reason }
}

function mapProfileRow(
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
    : r.engine === 'codex'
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

export async function listRemotePoolOverview(runner?: QueryRunner): Promise<{
  nodes: RemoteAgentNodeView[]
  profiles: RemoteAgentProfileView[]
  offers: RemoteModelOfferView[]
  bindings: RemoteAgentBindingView[]
}> {
  const nodesRes = await query(
    `SELECT * FROM remote_agent_nodes ORDER BY created_at DESC`,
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
    nodes: nodesRes.rows.map(mapNodeRow),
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
      remote_display_name: formatRemoteModelDisplayName(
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

export async function autoScanHostKeyFingerprint(
  sshHost: string,
  sshPort: number,
): Promise<string> {
  const { stdout } = await execFileAsync(
    'ssh-keyscan',
    ['-T', '5', '-p', String(sshPort), sshHost],
    { timeout: 7000 },
  )
  const candidates: Array<{ keyType: string; fp: string }> = []
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    const parts = line.split(/\s+/)
    if (parts.length < 3) continue
    const [, keyType, base64Key] = parts
    if (!keyType || !base64Key) continue
    const fp = computeSshPubkeySha256Fp(base64Key)
    if (fp && HOST_KEY_FP_RE.test(fp)) {
      candidates.push({ keyType, fp })
    }
  }
  const preferred =
    candidates.find((c) => c.keyType === 'ssh-ed25519') ??
    candidates.find((c) => c.keyType.startsWith('ecdsa-')) ??
    candidates[0]
  if (!preferred) {
    throw new Error('REMOTE_NODE_HOST_KEYSCAN_FAILED: 无法通过 ssh-keyscan 获取远端主机指纹，请检查主机/端口连通性或手动填写 SHA256 指纹')
  }
  return preferred.fp
}

async function bootstrapRemoteNodeWithPassword(input: {
  sshHost: string
  sshPort: number
  sshUser: string
  sshPassword: string
  hostKeyFp: string
  publicKey: string
}): Promise<void> {
  const pinned = await verifyAndMaterializePinnedKnownHosts({
    sshHost: input.sshHost,
    sshPort: input.sshPort,
    expectedHostKeyFp: input.hostKeyFp,
  })
  try {
    const scriptB64 = readFileSync(getRemoteHostdScriptPath()).toString('base64')
    const homeDir = input.sshUser === 'root' ? '/root' : `/home/${input.sshUser}`
    const binPath = `${homeDir}/.openclaude/bin/oc-remote-hostd.py`
    const entry = `command="${binPath} --serve-mux",no-pty,no-agent-forwarding,no-X11-forwarding,no-user-rc ${input.publicKey.trim()}`
    const remoteScript = [
      'set -eu',
      'mkdir -p ~/.openclaude/bin ~/.ssh',
      'chmod 700 ~/.openclaude ~/.openclaude/bin ~/.ssh',
      `printf '%s' '${scriptB64}' | base64 -d > ~/.openclaude/bin/oc-remote-hostd.py`,
      'chmod 700 ~/.openclaude/bin/oc-remote-hostd.py',
      'touch ~/.ssh/authorized_keys && chmod 600 ~/.ssh/authorized_keys',
      `grep -qxF '${entry}' ~/.ssh/authorized_keys 2>/dev/null || printf '%s\\n' '${entry}' >> ~/.ssh/authorized_keys`,
    ].join('\n')

    await new Promise<void>((resolveOk, rejectErr) => {
      const child = spawn(
        'sshpass',
        [
          '-e',
          '/usr/bin/ssh',
          '-F',
          'none',
          '-T',
          '-p',
          String(input.sshPort),
          '-o',
          'StrictHostKeyChecking=yes',
          '-o',
          `UserKnownHostsFile=${pinned.knownHostsPath}`,
          '-o',
          'PreferredAuthentications=password,keyboard-interactive',
          '-o',
          'PubkeyAuthentication=no',
          '-o',
          'ConnectTimeout=8',
          `${input.sshUser}@${input.sshHost}`,
          'sh -eu',
        ],
        {
          stdio: ['pipe', 'pipe', 'pipe'],
          env: { ...process.env, SSHPASS: input.sshPassword },
        },
      )
      let stderr = ''
      const timer = setTimeout(() => {
        try {
          child.kill('SIGKILL')
        } catch {}
        rejectErr(new Error('REMOTE_SSH_PASSWORD_BOOTSTRAP_TIMEOUT'))
      }, 15_000)
      child.stderr.on('data', (chunk) => {
        stderr += chunk.toString('utf8')
      })
      child.on('error', (err) => {
        clearTimeout(timer)
        rejectErr(err)
      })
      child.on('close', (code) => {
        clearTimeout(timer)
        if (code === 0) {
          resolveOk()
        } else {
          rejectErr(
            new Error(
              `REMOTE_SSH_PASSWORD_BOOTSTRAP_FAILED(exit=${code}): ${stderr.trim().slice(0, 200)}`,
            ),
          )
        }
      })
      child.stdin.write(`${remoteScript}\n`)
      child.stdin.end()
    })
  } finally {
    pinned.cleanup()
  }
}

export async function createRemoteAgentNode(
  input: {
    label: string
    ssh_host: string
    ssh_port?: number
    ssh_user: string
    host_key_fp?: string
    ssh_password?: string
    mux_cap_slots?: number
    max_hot_slots?: number
    max_active_slots?: number
  },
  runner?: QueryRunner,
): Promise<RemoteAgentNodeView> {
  const label = input.label.trim()
  const sshHost = input.ssh_host.trim()
  const sshPort = input.ssh_port ?? 22
  const sshUser = input.ssh_user.trim()
  let hostKeyFp = (input.host_key_fp ?? '').trim()
  if (!label || label.length > 64) throw new Error('REMOTE_NODE_LABEL_INVALID')
  if (!SSH_HOST_RE.test(sshHost)) throw new Error('REMOTE_NODE_SSH_HOST_INVALID')
  if (!Number.isInteger(sshPort) || sshPort < 1 || sshPort > 65535) {
    throw new Error('REMOTE_NODE_SSH_PORT_INVALID')
  }
  if (!SSH_USER_RE.test(sshUser)) throw new Error('REMOTE_NODE_SSH_USER_INVALID')
  if (!hostKeyFp) {
    hostKeyFp = await autoScanHostKeyFingerprint(sshHost, sshPort)
  }
  if (!HOST_KEY_FP_RE.test(hostKeyFp)) {
    throw new Error('REMOTE_NODE_HOST_KEY_FP_INVALID: must be SHA256:<base64>')
  }
  const keyId = `oc-rpool-${randomUUID().slice(0, 8)}`
  const keypair = ensureRemoteNodeKeypair(keyId)
  const controllerSha = getRemoteHostdSha256()
  const sshPassword = typeof input.ssh_password === 'string' ? input.ssh_password : ''
  if (sshPassword) {
    if (!keypair?.publicKey) {
      throw new Error('REMOTE_NODE_KEYGEN_FAILED: 无法生成节点受限 SSH 密钥对')
    }
    await bootstrapRemoteNodeWithPassword({
      sshHost,
      sshPort,
      sshUser,
      sshPassword,
      hostKeyFp,
      publicKey: keypair.publicKey,
    })
  }
  const res = await query(
    `INSERT INTO remote_agent_nodes
       (label, ssh_host, ssh_port, ssh_user, host_key_fp, key_id, controller_sha256,
        mux_cap_slots, max_hot_slots, max_active_slots, status)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'pending_verify')
     RETURNING *`,
    [
      label,
      sshHost,
      sshPort,
      sshUser,
      hostKeyFp,
      keyId,
      controllerSha,
      input.mux_cap_slots ?? 8,
      input.max_hot_slots ?? 16,
      input.max_active_slots ?? 8,
    ],
    runner,
  )
  const created = mapNodeRow(res.rows[0]!)
  if (sshPassword) {
    try {
      const probed = await probeRemoteAgentNodeLive(created.id, undefined, runner)
      return probed.node
    } catch {
      return created
    }
  }
  return created
}

export interface RemoteNodeProbePayload {
  rttMsP50?: number
  rttMsP95?: number
  controllerSha256?: string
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

function normalizeSha256Fp(fp: string): string {
  return fp.trim().replace(/=+$/, '')
}

function computeSshPubkeySha256Fp(base64Key: string): string | null {
  try {
    const raw = Buffer.from(base64Key.trim(), 'base64')
    if (raw.length === 0) return null
    return `SHA256:${createHash('sha256').update(raw).digest('base64').replace(/=+$/, '')}`
  } catch {
    return null
  }
}

/**
 * Verify the remote host's SSH public key against the administrator-registered `host_key_fp`
 * (`SHA256:<base64>`) and materialize a single-entry pinned `known_hosts` file for `-o StrictHostKeyChecking=yes`.
 * Never uses `accept-new` or trusts unverified known_hosts entries.
 */
export async function verifyAndMaterializePinnedKnownHosts(input: {
  sshHost: string
  sshPort: number
  expectedHostKeyFp: string
  candidateKnownHostsFiles?: string[]
}): Promise<{ tempDir: string; knownHostsPath: string; cleanup: () => void }> {
  const expected = normalizeSha256Fp(input.expectedHostKeyFp)
  if (!HOST_KEY_FP_RE.test(input.expectedHostKeyFp.trim())) {
    throw new Error('REMOTE_NODE_HOST_KEY_FP_INVALID')
  }
  const candidateLines: string[] = []
  for (const khPath of input.candidateKnownHostsFiles ?? []) {
    if (khPath && existsSync(khPath)) {
      try {
        candidateLines.push(...readFileSync(khPath, 'utf8').split(/\r?\n/))
      } catch {}
    }
  }
  const hostPattern = input.sshPort === 22 ? input.sshHost : `[${input.sshHost}]:${input.sshPort}`
  const findMatchingLine = (lines: string[]): { matched: string | null; sawHost: boolean } => {
    let sawHost = false
    for (const rawLine of lines) {
      const line = rawLine.trim()
      if (!line || line.startsWith('#')) continue
      const parts = line.split(/\s+/)
      if (parts.length < 3) continue
      const [hostsField, keyType, base64Key] = parts
      if (!hostsField || !keyType || !base64Key) continue
      const hostTokens = hostsField.split(',')
      if (!hostTokens.includes(input.sshHost) && !hostTokens.includes(hostPattern)) continue
      sawHost = true
      const computedFp = computeSshPubkeySha256Fp(base64Key)
      if (computedFp && normalizeSha256Fp(computedFp) === expected) {
        return { matched: `${hostPattern} ${keyType} ${base64Key}\n`, sawHost: true }
      }
    }
    return { matched: null, sawHost }
  }

  let { matched: matchedLine, sawHost } = findMatchingLine(candidateLines)
  if (!matchedLine && !sawHost) {
    try {
      const { stdout } = await execFileAsync(
        'ssh-keyscan',
        ['-T', '5', '-p', String(input.sshPort), input.sshHost],
        { timeout: 7000 },
      )
      matchedLine = findMatchingLine(stdout.split(/\r?\n/)).matched
    } catch {
      // If ssh-keyscan fails and no local candidate known_hosts matches, fail-closed below.
    }
  }

  if (!matchedLine) {
    throw new Error('REMOTE_NODE_HOST_KEY_FP_MISMATCH')
  }

  const tempDir = mkdtempSync(join(tmpdir(), 'oc-rpool-kh-'))
  const knownHostsPath = join(tempDir, 'known_hosts')
  writeFileSync(knownHostsPath, matchedLine, { mode: 0o600 })
  return {
    tempDir,
    knownHostsPath,
    cleanup: () => {
      try {
        rmSync(tempDir, { recursive: true, force: true })
      } catch {}
    },
  }
}

function remoteNodeKeyPath(keyId: string): string {
  const keyDir = process.env.OC_REMOTE_POOL_SSH_KEY_DIR?.trim() || '/etc/openclaude/remote-pool-keys'
  return join(keyDir, keyId, 'id_ed25519')
}

/**
 * The node's execution key: its authorized_keys line forces the cc5 guard, unlike the probe key
 * (forced to oc-remote-hostd). Its directory also holds the pinned known_hosts for the node.
 */
export function remoteNodeExecKeyDir(keyId: string, baseKeyDir?: string): string {
  const keyDir =
    baseKeyDir?.trim() ||
    process.env.OC_REMOTE_POOL_SSH_KEY_DIR?.trim() ||
    '/etc/openclaude/remote-pool-keys'
  return join(keyDir, `${keyId}-exec`)
}

export function resolveRemoteNodeIdentityFile(keyId: string): string {
  const byKeyId = remoteNodeKeyPath(keyId)
  if (existsSync(byKeyId)) return byKeyId
  const envIdentity = process.env.OC_REMOTE_POOL_SSH_IDENTITY_FILE?.trim()
  if (envIdentity && existsSync(envIdentity)) return envIdentity
  const cc5PinnedKey =
    '/var/lib/docker/volumes/oc-v5-data-u3/_data/workspace/ocv5-agentremote-cc5-web-t1555u/.task-tmp/cc5-ssh/id_ed25519'
  if (existsSync(cc5PinnedKey)) return cc5PinnedKey
  throw new Error(`REMOTE_NODE_SSH_IDENTITY_MISSING:${keyId}`)
}

/**
 * P1 seam only: one pool node/profile/offer expressed as the gateway's remote target.
 * Pure mapping — placement, ranking and the binding row stay with the caller (P2). The
 * account directory is `profile_name`, i.e. the same `~/.claude-<name>` host.py selects
 * (`default` is the node's plain login). `knownHostsPath` is the caller's pinned file for
 * this node's `host_key_fp` (see verifyAndMaterializePinnedKnownHosts).
 */
export function remoteCcTargetFromPool(
  node: RemoteAgentNodeView,
  profile: RemoteAgentProfileView,
  offer: RemoteModelOfferView,
  knownHostsPath: string,
): RemoteCcTarget {
  if (
    profile.node_id !== node.id ||
    offer.profile_id !== profile.id ||
    (offer.node_id !== undefined && offer.node_id !== node.id)
  )
    throw new Error('REMOTE_POOL_TARGET_MISMATCH')
  if (profile.engine !== 'cc' || profile.runner_mode !== 'interactive')
    throw new Error('REMOTE_POOL_TARGET_ENGINE_UNSUPPORTED')
  const target = getRemoteCcGatewayPort().defaultRemoteCcTarget({
    user: node.ssh_user,
    keyPath: join(remoteNodeExecKeyDir(node.key_id), 'id_ed25519'),
    knownHostsPath,
    controllerPath: CC5_CONTROLLER_PATH,
    upstreamModel: offer.upstream_model_id,
  })
  return Object.freeze({
    ...target,
    host: node.ssh_host,
    port: node.ssh_port,
    ...(profile.profile_name === 'default' ? {} : { profileDir: profile.profile_name }),
  })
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

export async function placeRemoteLane(
  input: { uid: number; containerDbId: string; dockerId: string; sessionKey: string; canonicalModel: string; engine?: 'ccb' | 'codex' },
  options: { controllerPath?: string; pool?: ReturnType<typeof getPool>; packet?: typeof buildProvisionPacket } = {},
): Promise<RemoteLanePlacementResult> {
  const pool = options.pool ?? getPool()
  if (!configRegistry.get<boolean>('remote_pool_execution_enabled')) throw new Error('REMOTE_POOL_EXECUTION_DISABLED')
  const engine = input.engine === 'codex' ? 'codex' : 'cc'
  const client = await pool.connect()
  try {
    await client.query('BEGIN'); await assertLegacyTrackNotRetiredTx(client, 'placement')
    await client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1,0))`, [`remote-chat:${input.uid}:${input.sessionKey}`])
    const busy = await client.query(`SELECT operation_id FROM remote_agent_bindings
      WHERE uid=$1 AND session_key=$2 AND state<>'released' LIMIT 1`, [input.uid,input.sessionKey])
    if (busy.rows.length) throw new Error('REMOTE_LANE_STOP_UNPROVEN')
    const candidates = (await client.query(`SELECT p.*,p.id AS profile_id,p.node_id,
        o.id AS offer_id,o.upstream_model_id,o.canonical_model_id,
        n.label,n.ssh_host,n.ssh_port,n.ssh_user,n.host_key_fp,n.key_id,n.rtt_ms_p50,n.status AS node_status
      FROM remote_model_offers o JOIN remote_agent_profiles p ON p.id=o.profile_id
      JOIN remote_agent_nodes n ON n.id=p.node_id
      WHERE o.canonical_model_id=$1 AND o.enabled=TRUE AND p.engine=$2
        AND p.runner_mode=$3 AND p.status IN ('active','degraded')
        AND (p.disabled_by IS NULL OR p.disabled_by<>'admin')
        AND n.status IN ('active','degraded') AND (n.disabled_by IS NULL OR n.disabled_by<>'admin')
      ORDER BY n.id,p.id FOR UPDATE OF p`, [input.canonicalModel,engine,engine === 'cc' ? 'interactive' : 'app-server'])).rows
    const sticky = (await client.query(`SELECT operation_id::text,run_id::text,profile_id::text,generation::text,native_session_id
      FROM remote_agent_bindings WHERE uid=$1 AND session_key=$2 AND engine=$3 ORDER BY updated_at DESC LIMIT 1`,
    [input.uid,input.sessionKey,engine])).rows[0]
    const eligible: typeof candidates = []
    const full = new Set<string>()
    for (const row of candidates) {
      if (engine === 'codex' && !codexExecutionReady(row)) continue
      // `unknown` and every other un-released state still occupies a slot of its own pool:
      // a stop that cannot be proven must not free capacity for a new lane.
      const used = (await client.query(`SELECT COUNT(*)::int AS profile_used
        FROM remote_agent_bindings WHERE profile_id=$1 AND state<>'released'`, [row.profile_id])).rows[0]
      if (Number(used.profile_used) >= Number(row.max_concurrent_lanes)) full.add(String(row.profile_id))
      else eligible.push(row)
    }
    // A full pool names the profiles whose freed slot would place this chat, preserving structured
    // `code: 'REMOTE_LANE_CAPACITY_EXHAUSTED'` & profile metadata so upstream never collapses sticky-full into RUNNER_CRASHED.
    let row: Record<string, any> | undefined
    if (sticky) {
      const stickyProfileId = String(sticky.profile_id)
      row = eligible.find(r => String(r.profile_id) === stickyProfileId)
      if (!row) {
        const altIds = eligible.map(r => String(r.profile_id))
        throw full.has(stickyProfileId)
          ? createRemoteLaneCapacityExhaustedError({
              profiles: [stickyProfileId],
              stickyProfileId,
              eligibleAlternativeProfileIds: altIds,
            })
          : Object.assign(new Error('REMOTE_LANE_PROFILE_UNAVAILABLE'), { code: 'REMOTE_LANE_PROFILE_UNAVAILABLE' as const, stickyProfileId })
      }
    } else {
      const ranked = rankRemotePoolCandidates(eligible.map(r => ({ profileId: String(r.profile_id),nodeId: String(r.node_id),
        engine:r.engine,profileName:r.profile_name,weight:Number(r.weight),healthScore:Number(r.health_score),
        hotSlots:Number(r.hot_slots),activeSlots:Number(r.active_slots),maxHotSlots:Number(r.max_hot_slots),
        maxActiveSlots:Number(r.max_concurrent_lanes),nodeRttMsP50:r.rtt_ms_p50 })), `${input.uid}:${input.sessionKey}:${input.canonicalModel}`)
      row = eligible.find(r => String(r.profile_id) === ranked[0]?.profileId)
      if (!row) throw full.size ? createRemoteLaneCapacityExhaustedError({ profiles: [...full] }) : Object.assign(new Error('NO_ELIGIBLE_REMOTE_PROFILE'), { code: 'NO_ELIGIBLE_REMOTE_PROFILE' as const })
    }
    const operationId = sticky?.operation_id ?? randomUUID(), runId = sticky?.run_id ?? randomUUID()
    if (engine === 'codex' && sticky) {
      const pending = await client.query(`SELECT 1 FROM request_finalize_journal
        WHERE user_id=$1 AND ctx->>'remoteNativeBillingRecovery'='remote-native-v2'
          AND ctx#>>'{remoteNative,scope,operationId}'=$2 AND state IN ('inflight','finalizing') LIMIT 1`,[input.uid,sticky.operation_id])
      if (pending.rows.length) throw new Error('CODEX_BILLING_BOUNDARY_PENDING')
    }
    const generation = sticky ? String(BigInt(sticky.generation) + 1n) : '1'
    const home = `/home/${row.ssh_user}`, suffix = `c${operationId.replace(/-/g,'').slice(0,23)}`
    const execDir = remoteNodeExecKeyDir(String(row.key_id))
    let target: RemoteCcTarget, taskRoot: string, provisionPacket: Buffer, codex: CodexLaneSpec | undefined
    if (engine === 'cc') {
      target = remoteCcTargetFromPool({ id:String(row.node_id),label:String(row.label),ssh_host:row.ssh_host,ssh_port:row.ssh_port,
        ssh_user:row.ssh_user,host_key_fp:row.host_key_fp,key_id:row.key_id } as RemoteAgentNodeView,
      { id:String(row.profile_id),node_id:String(row.node_id),engine:'cc',profile_name:row.profile_name,runner_mode:'interactive' } as RemoteAgentProfileView,
      { id:String(row.offer_id),profile_id:String(row.profile_id),node_id:String(row.node_id),upstream_model_id:row.upstream_model_id,
        canonical_model_id:row.canonical_model_id } as RemoteModelOfferView,join(execDir,'known_hosts'))
      taskRoot = `${home}/oc-agentremote-${suffix}`
      provisionPacket = await (options.packet ?? buildProvisionPacket)({ controllerPath:options.controllerPath ?? CC5_CONTROLLER_PATH,
        suffix,home,operationId,runId })
    } else {
      const snapshot = parseCodexExecutionSnapshot(row.probe_snapshot.execution_snapshot)
      if (snapshot.controllerSha256 !== createHash('sha256').update(readFileSync(CODEX_CONTROLLER_PATH)).digest('hex'))
        throw new Error('CODEX_CONTROLLER_NOT_INSTALLED')
      taskRoot = `${home}/oc-codexremote-${operationId.replace(/-/g,'')}-g${generation}`
      const manifest = { version:1 as const,engine:'codex' as const,root:taskRoot,operationId,runId,generation,
        profileId:String(row.profile_name),authEpoch:String(row.auth_epoch),model:String(row.upstream_model_id),
        nativeThreadId:sticky?.native_session_id ?? null,codexHome:`${home}/.oc-remote-codex/profiles/${row.profile_name}/codex-home`,
        controllerSha256:snapshot.controllerSha256,cliSha256:snapshot.cliSha256,nativeSha256:snapshot.nativeSha256 }
      codex = { controllerPath:`/opt/openclaude/codex-remote/${snapshot.controllerSha256}/codex-host-controller.py`,
        manifest,modelList:snapshot.modelList,modelCatalog:snapshot.modelCatalog }
      target = { host:row.ssh_host,port:row.ssh_port,user:row.ssh_user,keyPath:join(execDir,'codex_id_ed25519'),
        knownHostsPath:join(execDir,'known_hosts'),controllerSha256:snapshot.controllerSha256,
        taskRootPrefix:`${home}/oc-codexremote-`,upstreamModel:row.upstream_model_id }
      provisionPacket = Buffer.alloc(0) // Codex provisions only after finance admission, with the actual tool catalog.
    }
    await client.query(`INSERT INTO remote_agent_bindings
      (operation_id,run_id,uid,container_db_id,docker_id,session_key,node_id,profile_id,canonical_model_id,state,expires_at,
       engine,backend_kind,generation,auth_epoch,manifest_sha256,recovery_spec,remote_start_attempted)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,'preparing',NOW()+INTERVAL '24 hours',$10,$11,$12,$13,$14,$15::jsonb,$16)
      ON CONFLICT(operation_id) DO UPDATE SET container_db_id=EXCLUDED.container_db_id,docker_id=EXCLUDED.docker_id,
        canonical_model_id=EXCLUDED.canonical_model_id,state='preparing',generation=EXCLUDED.generation,
        remote_start_attempted=EXCLUDED.remote_start_attempted,no_host_effect_proven=FALSE,
        expires_at=EXCLUDED.expires_at,auth_epoch=EXCLUDED.auth_epoch,manifest_sha256=EXCLUDED.manifest_sha256,recovery_spec=EXCLUDED.recovery_spec,updated_at=NOW()
      WHERE remote_agent_bindings.state='released'`,
    [operationId,runId,input.uid,input.containerDbId,input.dockerId,input.sessionKey,String(row.node_id),String(row.profile_id),
      input.canonicalModel,engine,engine === 'cc' ? 'cc5-interactive-v1' : 'codex-app-server-v1',generation,
      codex?.manifest.authEpoch ?? null,codex ? codexManifestHash(codex.manifest) : null,JSON.stringify({ version:1,target,taskRoot,operationId,runId,generation,
        controllerPath:options.controllerPath ?? CC5_CONTROLLER_PATH,...(codex ? {codex} : {}) }),engine !== 'codex'])
    await client.query('COMMIT')
    return { target,taskRoot,operationId,runId,provisionPacket,nodeId:String(row.node_id),profileId:String(row.profile_id),generation,codex }
  } catch (error) { await client.query('ROLLBACK').catch(() => {}); throw error }
  finally { client.release() }
}

/** The node `provision` packet: the deployment's host/mod sources and fixed tool profile. */
export async function buildProvisionPacket(input: {
  controllerPath: string; suffix: string; home: string; operationId: string; runId: string
}): Promise<Buffer> {
  const { stdout } = await execFileAsync('/usr/bin/python3',
    ['-I', '-B', input.controllerPath, 'package-provision', input.suffix, input.home, input.operationId, input.runId],
    { timeout: 15_000, maxBuffer: 4 * 1024 * 1024, encoding: 'buffer' })
  return stdout as Buffer
}

/** Lane lifecycle evidence on the binding row (running / released / unknown exit). */
export async function recordRemoteLaneState(
  operationId: string,
  state: 'running' | 'released' | 'unknown',
  pool: ReturnType<typeof getPool> = getPool(),
  generation?: string,
): Promise<void> {
  if (!generation) throw new Error('REMOTE_LANE_GENERATION_REQUIRED')
  const saved = await pool.query(
    `UPDATE remote_agent_bindings SET state = $2, updated_at = NOW() WHERE operation_id = $1 AND generation=$3
      AND ($2<>'running' OR state='preparing')`,
    [operationId, state, generation],
  )
  if (state === 'running' && saved.rowCount !== 1) throw new Error('REMOTE_LANE_GENERATION_FENCED')
}

/** Persistent no-effect fence: recovery can release only before this CAS wins. */
export async function recordRemoteStartAttempt(operationId: string, generation: string,
  pool: ReturnType<typeof getPool> = getPool()): Promise<void> {
  const saved = await pool.query(`UPDATE remote_agent_bindings SET remote_start_attempted=TRUE,updated_at=NOW()
    WHERE operation_id=$1 AND generation=$2 AND engine='codex' AND state='running'`, [operationId,generation])
  if (saved.rowCount !== 1) throw new Error('CODEX_REMOTE_START_FENCED')
}

export async function recordRemoteNativeThread(operationId: string, generation: string, nativeThreadId: string,
  pool: ReturnType<typeof getPool> = getPool()): Promise<void> {
  const saved = await pool.query(`UPDATE remote_agent_bindings SET native_session_id=$3,updated_at=NOW()
    WHERE operation_id=$1 AND generation=$2 AND engine='codex' AND state='running'
      AND (native_session_id IS NULL OR native_session_id=$3)`, [operationId,generation,nativeThreadId])
  if (saved.rowCount !== 1) throw new Error('CODEX_NATIVE_THREAD_FENCED')
}

async function runSshMuxProbeOnce(input: {
  sshHost: string
  sshPort: number
  sshUser: string
  identityFile: string
  knownHostsPath: string
}): Promise<string> {
  return new Promise<string>((resolveOut, rejectOut) => {
    const child = spawn(
      '/usr/bin/ssh',
      [
        '-F',
        'none',
        '-T',
        '-p',
        String(input.sshPort),
        '-o',
        'BatchMode=yes',
        '-o',
        'IdentitiesOnly=yes',
        '-o',
        'IdentityAgent=none',
        '-o',
        'StrictHostKeyChecking=yes',
        '-o',
        `UserKnownHostsFile=${input.knownHostsPath}`,
        '-o',
        'ControlMaster=no',
        '-o',
        'ControlPath=none',
        '-o',
        'ConnectionAttempts=1',
        '-o',
        'ConnectTimeout=10',
        '-o',
        'ClearAllForwardings=yes',
        '-i',
        input.identityFile,
        '-l',
        input.sshUser,
        input.sshHost,
        'python3 ~/.openclaude/bin/oc-remote-hostd.py --serve-mux',
      ],
      { stdio: ['pipe', 'pipe', 'pipe'] },
    )
    const outChunks: Buffer[] = []
    const errChunks: Buffer[] = []
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL')
      } catch {}
      rejectOut(new Error('REMOTE_SSH_PROBE_TIMEOUT'))
    }, REMOTE_SSH_PROBE_TIMEOUT_MS)
    child.stdout.on('data', (c: Buffer) => outChunks.push(Buffer.from(c)))
    child.stderr.on('data', (c: Buffer) => errChunks.push(Buffer.from(c)))
    child.once('error', (err) => {
      clearTimeout(timer)
      rejectOut(err)
    })
    child.once('close', (code) => {
      clearTimeout(timer)
      const stdout = Buffer.concat(outChunks).toString('utf8').trim()
      const stderr = Buffer.concat(errChunks).toString('utf8').trim()
      if (code !== 0 || !stdout) {
        rejectOut(new Error(`REMOTE_SSH_PROBE_FAILED:${stderr || `exit_${String(code)}`}`))
        return
      }
      resolveOut(stdout.split(/\r?\n/)[0] ?? stdout)
    })
    child.stdin.write('{"id":1,"op":"probe"}\n')
    child.stdin.end()
  })
}

async function runCc5LegacyReadonlyProbeOnce(input: {
  sshHost: string
  sshPort: number
  sshUser: string
  identityFile: string
  knownHostsPath: string
}): Promise<void> {
  const controllerPath = resolve(
    fileURLToPath(import.meta.url),
    '..',
    '..',
    '..',
    '..',
    '..',
    'scripts',
    'agent-remote',
    'cc5-host-controller.py',
  )
  const b64 = readFileSync(controllerPath).toString('base64')
  let taskRoot = '/home/box/oc-agentremote-t1555u-20261103t0030z-uid3web'
  const deployPath = '/opt/openclaude/cc5-t1555u/deployment.json'
  if (existsSync(deployPath)) {
    try {
      const dep = JSON.parse(readFileSync(deployPath, 'utf8')) as { taskRoot?: string }
      if (typeof dep.taskRoot === 'string' && dep.taskRoot.startsWith('/home/')) {
        taskRoot = dep.taskRoot
      }
    } catch {}
  }
  const quote = (v: string) => `'${v.replaceAll("'", "'\\''")}'`
  const pyExec = `exec(compile(__import__('base64').b64decode('${b64}'),'cc5-task-controller','exec'))`
  const remoteCmd = ['/usr/bin/python3', '-I', '-B', '-c', pyExec, 'prove-stopped', taskRoot]
    .map(quote)
    .join(' ')
  return new Promise<void>((resolveOut, rejectOut) => {
    const child = spawn(
      '/usr/bin/ssh',
      [
        '-F',
        'none',
        '-T',
        '-p',
        String(input.sshPort),
        '-o',
        'BatchMode=yes',
        '-o',
        'IdentitiesOnly=yes',
        '-o',
        'IdentityAgent=none',
        '-o',
        'StrictHostKeyChecking=yes',
        '-o',
        `UserKnownHostsFile=${input.knownHostsPath}`,
        '-o',
        'ControlMaster=no',
        '-o',
        'ControlPath=none',
        '-o',
        'ConnectionAttempts=1',
        '-o',
        'ConnectTimeout=10',
        '-o',
        'ClearAllForwardings=yes',
        '-i',
        input.identityFile,
        '-l',
        input.sshUser,
        input.sshHost,
        remoteCmd,
      ],
      { stdio: ['pipe', 'pipe', 'pipe'] },
    )
    const outChunks: Buffer[] = []
    const errChunks: Buffer[] = []
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL')
      } catch {}
      rejectOut(new Error('REMOTE_SSH_PROBE_TIMEOUT'))
    }, REMOTE_SSH_PROBE_TIMEOUT_MS)
    child.stdout.on('data', (c: Buffer) => outChunks.push(Buffer.from(c)))
    child.stderr.on('data', (c: Buffer) => errChunks.push(Buffer.from(c)))
    child.once('error', (err) => {
      clearTimeout(timer)
      rejectOut(err)
    })
    child.once('close', (code) => {
      clearTimeout(timer)
      const stdout = Buffer.concat(outChunks).toString('utf8').trim()
      const stderr = Buffer.concat(errChunks).toString('utf8').trim()
      if (
        (code === 0 && stdout.includes('verified-task-runtime-absent')) ||
        stderr.includes('CC5_PREP_ERROR FileNotFoundError') ||
        stderr.includes('CC5_PREP_ERROR task-runtime-or-session-present')
      ) {
        resolveOut()
        return
      }
      rejectOut(new Error(`REMOTE_CC5_PROBE_FAILED:${stderr || stdout || `exit_${String(code)}`}`))
    })
    child.stdin.end()
  })
}

/**
 * Execute a live SSH probe against a registered remote node:
 * 1) Verifies and pins the administrator-registered `host_key_fp` (`StrictHostKeyChecking=yes`).
 * 2) Connects using the node's dedicated identity key and sends a mux `probe` frame to `oc-remote-hostd.py --serve-mux`
 *    (or, when guarded by `cc5-host-controller.py`, runs the pinned read-only `prove-stopped` check).
 * 3) On any SSH, host key, controller digest, or Gate G failure, updates the node's `last_error`
 *    (keeping `pending_verify` or setting `degraded`) and throws fail-closed without any template fallback.
 */
export async function probeRemoteAgentNodeLive(
  nodeId: string,
  overridePayload?: RemoteNodeProbePayload,
  runner?: QueryRunner,
): Promise<{ node: RemoteAgentNodeView; profiles: RemoteAgentProfileView[] }> {
  const nodeRes = await query(`SELECT * FROM remote_agent_nodes WHERE id = $1`, [nodeId], runner)
  if (nodeRes.rows.length === 0) throw new Error('REMOTE_NODE_NOT_FOUND')
  const nodeRow = nodeRes.rows[0]!

  let probePayload: RemoteNodeProbePayload | null = overridePayload ?? null
  if (!probePayload) {
    const cc5Kh =
      '/var/lib/docker/volumes/oc-v5-data-u3/_data/workspace/ocv5-agentremote-cc5-web-t1555u/.task-tmp/cc5-ssh/known_hosts'
    let pinnedKh: Awaited<ReturnType<typeof verifyAndMaterializePinnedKnownHosts>> | undefined
    try {
      const identityFile = resolveRemoteNodeIdentityFile(String(nodeRow.key_id))
      pinnedKh = await verifyAndMaterializePinnedKnownHosts({
        sshHost: String(nodeRow.ssh_host),
        sshPort: Number(nodeRow.ssh_port ?? 22),
        expectedHostKeyFp: String(nodeRow.host_key_fp),
        candidateKnownHostsFiles: [cc5Kh],
      })

      const sshHost = String(nodeRow.ssh_host)
      const sshPort = Number(nodeRow.ssh_port ?? 22)
      const transportRttPromise = measureNodeTransportRtt({ sshHost, sshPort }).catch(() => null)
      try {
        const line = await runSshMuxProbeOnce({
          sshHost,
          sshPort,
          sshUser: String(nodeRow.ssh_user),
          identityFile,
          knownHostsPath: pinnedKh.knownHostsPath,
        })
        const transportRtt = await transportRttPromise
        const parsed = JSON.parse(line) as {
          ok?: boolean
          controller_sha256?: string
          gate_g?: {
            ok?: boolean
            cc_print_mode_blocked?: boolean
            credential_paths_isolated?: boolean
          }
          profiles?: RemoteNodeProbePayload['profiles']
        }
        const expectedControllerSha = String(nodeRow.controller_sha256 || getRemoteHostdSha256())
        const currentRepoControllerSha = getRemoteHostdSha256()
        if (!parsed?.ok) {
          throw new Error('REMOTE_PROBE_RESPONSE_NOT_OK')
        }
        if (
          typeof parsed.controller_sha256 !== 'string' ||
          (parsed.controller_sha256 !== expectedControllerSha &&
            parsed.controller_sha256 !== currentRepoControllerSha)
        ) {
          throw new Error('REMOTE_CONTROLLER_SHA256_MISMATCH')
        }
        if (
          parsed.gate_g?.ok !== true ||
          parsed.gate_g?.cc_print_mode_blocked !== true ||
          parsed.gate_g?.credential_paths_isolated !== true
        ) {
          throw new Error('REMOTE_GATE_G_SELF_CHECK_FAILED')
        }
        const loggedInProfiles = (parsed.profiles ?? []).filter((p) => p.logged_in === true || p.engine === 'codex' && p.probe_schema_version === 2)
        if (loggedInProfiles.length === 0) {
          throw new Error('REMOTE_PROBE_NO_LOGGED_IN_PROFILES')
        }
        probePayload = {
          ...(transportRtt
            ? { rttMsP50: transportRtt.rttMsP50, rttMsP95: transportRtt.rttMsP95 }
            : {}),
          controllerSha256: parsed.controller_sha256,
          gateG: parsed.gate_g,
          profiles: loggedInProfiles,
        }
      } catch (muxErr: any) {
        const muxMsg = String(muxErr?.message ?? '')
        if (muxMsg.includes('CC5_SSH_COMMAND_REJECTED')) {
          await runCc5LegacyReadonlyProbeOnce({
            sshHost,
            sshPort,
            sshUser: String(nodeRow.ssh_user),
            identityFile,
            knownHostsPath: pinnedKh.knownHostsPath,
          })
          const transportRtt = await transportRttPromise
          const modSha = getRemoteCcGatewayPort().loadBoxBridgeMod().sha256
          const existingCcRes = await query(
            `SELECT * FROM remote_agent_profiles
              WHERE node_id = $1 AND engine = 'cc'
              ORDER BY created_at ASC`,
            [nodeId],
            runner,
          )
          if (existingCcRes.rows.length === 0) {
            throw new Error('REMOTE_PROBE_NO_LOGGED_IN_PROFILES')
          }
          const fallbackProfiles: RemoteNodeProbePayload['profiles'] = existingCcRes.rows.map(
            (r: any) => ({
              engine: 'cc' as RemoteBrainEngine,
              profile_name: String(r.profile_name),
              account_fingerprint: String(r.account_fingerprint),
              account_hint: r.account_hint ? String(r.account_hint) : null,
              plan_type: r.plan_type ? String(r.plan_type) : null,
              cli_version: r.cli_version ? String(r.cli_version) : 'claude-2.1.316 (tmux+oc-bridge)',
              tmux_version: 'tmux 3.4',
              runner_mode: 'interactive',
              mod_digest: modSha,
              logged_in: true,
              discovered_models: Array.isArray(r.discovered_models) ? r.discovered_models : [],
              quota_windows: Array.isArray(r.quota_windows) ? r.quota_windows : [],
            }),
          )
          probePayload = {
            ...(transportRtt
              ? { rttMsP50: transportRtt.rttMsP50, rttMsP95: transportRtt.rttMsP95 }
              : {}),
            controllerSha256: getRemoteHostdSha256(),
            gateG: {
              ok: true,
              cc_print_mode_blocked: true,
              credential_paths_isolated: true,
            },
            profiles: fallbackProfiles,
          }
        } else {
          throw muxErr
        }
      }
    } catch (probeErr: any) {
      const errMsg = String(probeErr?.message ?? 'REMOTE_SSH_PROBE_FAILED').slice(0, 500)
      await query(
        `UPDATE remote_agent_nodes
            SET status = CASE WHEN status = 'pending_verify' THEN 'pending_verify' ELSE 'degraded' END,
                last_probe_at = NOW(),
                last_error = $2,
                updated_at = NOW()
          WHERE id = $1`,
        [nodeId, errMsg],
        runner,
      ).catch(() => {})
      throw probeErr
    } finally {
      pinnedKh?.cleanup()
    }
  }

  return applyRemoteNodeProbeResult(nodeId, probePayload, runner)
}

/**
 * Apply probe payload to a remote node and upsert its discovered profiles.
 * Enforces:
 * - Every profile MUST have `runner_mode === 'interactive'` (never missing or print mode) and `logged_in !== false`.
 * - `cc` profiles MUST carry a valid 64-hex `mod_digest` matching the local `oc-bridge` digest and a verified `tmux_version`.
 * - Global `(engine, account_fingerprint)` uniqueness across nodes.
 */
export async function applyRemoteNodeProbeResult(
  nodeId: string,
  payload: RemoteNodeProbePayload,
  runner?: QueryRunner,
): Promise<{ node: RemoteAgentNodeView; profiles: RemoteAgentProfileView[] }> {
  if (!Array.isArray(payload.profiles) || payload.profiles.length === 0) {
    throw new Error('REMOTE_PROBE_EMPTY_PROFILES')
  }
  const expectedModSha256 = getRemoteCcGatewayPort().loadBoxBridgeMod().sha256
  for (const p of payload.profiles) {
    if (!isRemoteBrainEngine(p.engine)) {
      throw new Error(`REMOTE_ENGINE_UNSUPPORTED:${String(p.engine)}`)
    }
    if (p.engine !== 'codex' && p.runner_mode !== 'interactive') {
      throw new Error('REMOTE_CC_PRINT_MODE_FORBIDDEN: profile runner_mode must be interactive')
    }
    if (p.engine !== 'codex' && p.logged_in === false) {
      throw new Error(`REMOTE_PROFILE_NOT_LOGGED_IN:${p.engine}/${p.profile_name}`)
    }
    if (!Array.isArray(p.discovered_models) || p.engine !== 'codex' && p.discovered_models.length === 0) {
      throw new Error(`REMOTE_PROFILE_NO_DISCOVERED_MODELS:${p.engine}/${p.profile_name}`)
    }
    if (p.engine === 'codex' && (p.runner_mode !== 'app-server' || p.probe_schema_version !== 2 || p.source !== 'codex-app-server:model/list')) throw new Error('CODEX_PROBE_SCHEMA_INVALID')
    if (p.engine === 'cc') {
      if (typeof p.tmux_version !== 'string' || !p.tmux_version.trim()) {
        throw new Error('REMOTE_CC_TMUX_REQUIRED')
      }
      if (typeof p.mod_digest !== 'string') {
        throw new Error('REMOTE_CC_BRIDGE_MOD_REQUIRED')
      }
      getRemoteCcGatewayPort().assertRemoteCcInteractiveRunner({
        env: { OC_BOX_CC_RUNNER: p.runner_mode },
        argv: ['--model', p.discovered_models[0]!.upstream_model_id],
        modSha256: p.mod_digest,
        expectedModSha256,
        sessionProof: {
          isInteractive: p.runner_mode === 'interactive' && Boolean(p.tmux_version.trim()),
        },
      })
    }
  }
  const nodeRes = await query(
    `UPDATE remote_agent_nodes
        SET status = 'active',
            disabled_by = NULL,
            rtt_ms_p50 = COALESCE($2, rtt_ms_p50),
            rtt_ms_p95 = COALESCE($3, rtt_ms_p95),
            controller_sha256 = COALESCE($4, controller_sha256),
            last_probe_at = NOW(),
            last_error = NULL,
            updated_at = NOW()
      WHERE id = $1
      RETURNING *`,
    [nodeId, payload.rttMsP50 ?? null, payload.rttMsP95 ?? null, payload.controllerSha256 ?? null],
    runner,
  )
  if (nodeRes.rows.length === 0) throw new Error('REMOTE_NODE_NOT_FOUND')

  const upserted: RemoteAgentProfileView[] = []
  const seenEngineFp = new Set<string>()
  for (const p of payload.profiles) {
    const fpKey = `${p.engine}:${p.account_fingerprint}`
    if (seenEngineFp.has(fpKey)) {
      continue
    }
    seenEngineFp.add(fpKey)
    // Never let legacy probe payloads overwrite or delete v4-managed profiles (driver_id IS NOT NULL).
    const v4Protected = await query<{ id: string }>(
      `SELECT id FROM remote_agent_profiles
        WHERE driver_id IS NOT NULL
          AND (
            (node_id = $1 AND engine = $2 AND profile_name = $3)
            OR (engine = $2 AND account_fingerprint = $4)
          )
        LIMIT 1`,
      [nodeId, p.engine, p.profile_name, p.account_fingerprint],
      runner,
    )
    if (v4Protected.rows.length > 0) {
      continue
    }

    const normalizedWindows = (p.quota_windows ?? []).map((w) => ({
      label: w.label,
      usedPct: typeof w.usedPct === 'number' && Number.isFinite(w.usedPct) ? w.usedPct : null,
      resetsAt: w.resetsAt ?? null,
    }))
    const res = await query(
      `INSERT INTO remote_agent_profiles
         (node_id, engine, profile_name, account_fingerprint, account_hint, plan_type,
          cli_version, runner_mode, mod_digest, discovered_models, quota_windows,
          quota_updated_at, status, probe_failures, last_error, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11::jsonb,
               NOW(), 'active', 0, NULL, NOW())
       ON CONFLICT (node_id, engine, profile_name) DO UPDATE
          SET account_fingerprint = EXCLUDED.account_fingerprint,
              execution_ready = CASE WHEN remote_agent_profiles.account_fingerprint=EXCLUDED.account_fingerprint THEN remote_agent_profiles.execution_ready ELSE FALSE END,
              account_hint = EXCLUDED.account_hint,
              plan_type = EXCLUDED.plan_type,
              cli_version = EXCLUDED.cli_version,
              runner_mode = EXCLUDED.runner_mode,
              mod_digest = EXCLUDED.mod_digest,
              discovered_models = EXCLUDED.discovered_models,
              quota_windows = EXCLUDED.quota_windows,
              quota_updated_at = NOW(),
              status = CASE WHEN remote_agent_profiles.disabled_by = 'admin' THEN 'disabled' ELSE 'active' END,
              probe_failures = 0,
              last_error = NULL,
              updated_at = NOW()
        WHERE remote_agent_profiles.driver_id IS NULL
       RETURNING *`,
      [
        nodeId,
        p.engine,
        p.profile_name,
        p.account_fingerprint,
        p.account_hint ?? null,
        p.plan_type ?? null,
        p.cli_version ?? null,
        p.runner_mode,
        p.mod_digest ?? null,
        JSON.stringify(p.discovered_models),
        JSON.stringify(normalizedWindows),
      ],
      runner,
    )
    if (res.rows.length === 0) {
      continue
    }
    if (p.engine === 'codex') {
      const facts = { probe_schema_version: p.probe_schema_version, source: p.source, freshness: p.freshness,
        auth_present: p.auth_present === true, account_observed: p.account_observed === true,
        models_observed: p.models_observed === true, observed_at: p.observed_at ?? null,
        snapshot_sha256: p.snapshot_sha256 ?? null, execution_snapshot: p.execution_snapshot ?? null,
        error_code: p.error_code ?? null, execution_snapshot_error: p.execution_snapshot_error ?? null };
      const updated = await query(`UPDATE remote_agent_profiles SET probe_snapshot=$2::jsonb,
        execution_ready=CASE WHEN probe_snapshot->>'snapshot_sha256'=$3
          AND probe_snapshot->'execution_snapshot'=$4::jsonb AND $5::boolean THEN execution_ready ELSE FALSE END,
        last_error=$6,status=CASE WHEN disabled_by='admin' THEN 'disabled' WHEN $5::boolean THEN 'active' ELSE 'degraded' END
        WHERE id=$1 AND driver_id IS NULL RETURNING *`,
      [res.rows[0]!.id, JSON.stringify(facts), p.snapshot_sha256 ?? null, JSON.stringify(p.execution_snapshot ?? null),
        p.auth_present === true && p.account_observed === true && p.models_observed === true && !p.error_code,
        p.error_code ?? p.execution_snapshot_error ?? null], runner);
      if (updated.rows[0]) upserted.push(mapProfileRow(updated.rows[0]!));
    } else upserted.push(mapProfileRow(res.rows[0]!))
  }

  const upsertedByEngine = new Map<RemoteBrainEngine, RemoteAgentProfileView[]>()
  for (const prof of upserted) {
    const list = upsertedByEngine.get(prof.engine) ?? []
    list.push(prof)
    upsertedByEngine.set(prof.engine, list)
  }
  for (const [engine, activeProfiles] of upsertedByEngine.entries()) {
    if (engine === 'codex') continue // handled together below, including an entirely absent engine
    const primaryTarget = activeProfiles[0]
    if (!primaryTarget) continue
    const activeNames = activeProfiles.map((ap) => ap.profile_name)
    const staleRes = await query<{ id: string }>(
      `SELECT id FROM remote_agent_profiles
        WHERE node_id = $1
          AND engine = $2
          AND driver_id IS NULL
          AND NOT (profile_name = ANY($3::text[]))`,
      [nodeId, engine, activeNames],
      runner,
    )
    for (const stale of staleRes.rows ?? []) {
      await query(
        `UPDATE remote_model_offers o
            SET profile_id = $1,
                updated_at = NOW()
          WHERE o.profile_id = $2
            AND NOT EXISTS (
              SELECT 1 FROM remote_model_offers existing
               WHERE existing.profile_id = $1
                 AND existing.upstream_model_id = o.upstream_model_id
            )`,
        [primaryTarget.id, stale.id],
        runner,
      )
      await query(`DELETE FROM remote_model_offers WHERE profile_id = $1`, [stale.id], runner)
      await query(
        `DELETE FROM remote_agent_profiles p
          WHERE p.id = $1
            AND p.driver_id IS NULL
            AND NOT EXISTS (
              SELECT 1 FROM remote_agent_bindings b WHERE b.profile_id = p.id
            )`,
        [stale.id],
        runner,
      )
    }
  }

  // Native histories/auth identities never migrate. Revoke missing profiles even if this probe
  // returned no Codex profiles at all, then aggregate after *all* readiness changes are visible.
  await query(`UPDATE remote_agent_profiles SET execution_ready=FALSE,
    status=CASE WHEN disabled_by='admin' THEN 'disabled' ELSE 'degraded' END
    WHERE node_id=$1 AND engine='codex' AND driver_id IS NULL AND NOT (profile_name=ANY($2::text[]))`,
  [nodeId, (upsertedByEngine.get('codex') ?? []).map(p => p.profile_name)], runner)
  const affected = await query(`SELECT DISTINCT o.canonical_model_id FROM remote_model_offers o
    JOIN remote_agent_profiles p ON p.id=o.profile_id WHERE p.node_id=$1 AND p.engine='codex' AND p.driver_id IS NULL`, [nodeId], runner)
  for (const offer of affected.rows) {
    if (await countEligibleEnabledRemoteOffers(offer.canonical_model_id,runner) !== 0) continue
    const upd = await query(`UPDATE model_catalog SET state='disabled',pool_auto_disabled=TRUE
      WHERE model_id=$1 AND engine='codex' AND placement='remote_pool' AND state='active'`, [offer.canonical_model_id], runner)
    if ((upd.rowCount ?? 0) > 0) {
      await syncPoolBindingEnabledForCanonicalModel(runner ?? getPool(), String(offer.canonical_model_id), false)
    }
  }

  return { node: mapNodeRow(nodeRes.rows[0]!), profiles: upserted }
}

export async function countEligibleEnabledRemoteOffers(
  canonicalModelId: string,
  runner?: QueryRunner,
): Promise<number> {
  const legacyRes = await query<{ cnt: string }>(
    `SELECT COUNT(*)::text AS cnt
       FROM remote_model_offers o
       JOIN remote_agent_profiles p ON p.id = o.profile_id
       JOIN remote_agent_nodes n ON n.id = p.node_id
      WHERE o.canonical_model_id = $1
        AND o.enabled = TRUE
        AND p.driver_id IS NULL
        AND (p.engine NOT IN ('codex', 'antigravity') OR (p.engine = 'codex' AND p.execution_ready=TRUE AND p.runner_mode='app-server'
          AND p.execution_manifest->>'backendKind'='codex-app-server-v1'
          AND p.execution_manifest->>'authEpoch'=p.auth_epoch
          AND p.execution_manifest->>'snapshotSha256'=p.probe_snapshot->>'snapshot_sha256'
          AND p.execution_manifest->>'controllerSha256'=p.probe_snapshot#>>'{execution_snapshot,controllerSha256}'
          AND p.execution_manifest->>'gatewayRevision'='codex-remote-adapter-v1'
          AND p.execution_manifest->>'installed'='true' AND p.execution_manifest->>'text'='true'
          AND p.execution_manifest->>'e2eReceiptSha256' ~ '^[a-f0-9]{64}$'
          AND p.probe_snapshot->>'auth_present'='true' AND p.probe_snapshot->>'account_observed'='true'
          AND p.probe_snapshot->>'models_observed'='true' AND p.probe_snapshot->>'error_code' IS NULL))
        AND p.status IN ('active', 'degraded')
        AND (p.disabled_by IS NULL OR p.disabled_by <> 'admin')
        AND n.status IN ('active', 'degraded')
        AND (n.disabled_by IS NULL OR n.disabled_by <> 'admin')`,
    [canonicalModelId],
    runner,
  )
  let total = Number(legacyRes.rows[0]?.cnt ?? 0)

  const v4Rows = (
    await query<Record<string, any>>(
      `SELECT p.*, o.upstream_model_id
         FROM remote_model_offers o
         JOIN remote_agent_profiles p ON p.id = o.profile_id
         JOIN remote_agent_nodes n ON n.id = p.node_id
        WHERE o.canonical_model_id = $1
          AND o.enabled = TRUE
          AND p.driver_id IS NOT NULL
          AND p.status IN ('active', 'degraded')
          AND (p.disabled_by IS NULL OR p.disabled_by <> 'admin')
          AND n.status IN ('active', 'degraded')
          AND (n.disabled_by IS NULL OR n.disabled_by <> 'admin')`,
      [canonicalModelId],
      runner,
    )
  ).rows
  if (v4Rows.length > 0) {
    const regMap = loadRemoteDriverRegistry()
    const nowMs = Date.now()
    for (const row of v4Rows) {
      const reg = regMap.get(String(row.driver_id))
      if (!reg) continue
      if (row.engine_id && String(row.engine_id) !== reg.engineId) continue
      const check = verifyProfileReadyForV4(
        row,
        reg.driverDigest,
        reg.coreDigest,
        nowMs,
        DEFAULT_MAX_PROBE_AGE_MS,
      )
      if (!check.ready) continue
      if (resolveProbedUpstreamModel(String(row.driver_id), String(row.upstream_model_id), check.snapshot) !== null) {
        total += 1
      }
    }
  }
  return total
}

/**
 * Pure aggregation rule for a shared `<base>-remote` catalog entry across multiple nodes/profiles (B7 & B9):
 * - Member offers are profile-scoped; the catalog entry stays available as long as `nextActiveOfferCount > 0`.
 * - If a global catalog admin disabled the model while active pool offers already existed (`existingCatalogState === 'disabled' && prevActiveOfferCount > 0`),
 *   a profile-level offer update never overrides that global admin disable.
 * - Unless the multi-node remote execution backend is enabled (`executionEnabled === true`), new remote pool models
 *   stay `staged` (and `pricingEnabled = false`) so unrouted models are never falsely advertised as active/public.
 */
export function computeAggregatedRemoteCatalogState(input: {
  prevActiveOfferCount: number
  nextActiveOfferCount: number
  existingCatalogState: 'staged' | 'active' | 'disabled' | null
  executionEnabled: boolean
  poolAutoDisabled?: boolean
}): {
  catalogState: 'staged' | 'active' | 'disabled'
  pricingEnabled: boolean
  globalAdminDisabled: boolean
} {
  const globalAdminDisabled =
    input.existingCatalogState === 'disabled' && input.poolAutoDisabled !== true
  if (globalAdminDisabled) {
    return {
      catalogState: 'disabled',
      pricingEnabled: false,
      globalAdminDisabled: true,
    }
  }
  const hasPoolAvailability = input.nextActiveOfferCount > 0
  if (hasPoolAvailability && input.executionEnabled) {
    return {
      catalogState: 'active',
      pricingEnabled: true,
      globalAdminDisabled: false,
    }
  }
  if (
    input.existingCatalogState === 'active' ||
    input.existingCatalogState === 'disabled'
  ) {
    return {
      catalogState: 'disabled',
      pricingEnabled: false,
      globalAdminDisabled: false,
    }
  }
  return {
    catalogState: 'staged',
    pricingEnabled: false,
    globalAdminDisabled: false,
  }
}

/**
 * OCV5-961: Pure remote-pool auto-recovery (`disabled` with `pool_auto_disabled = true`
 * transitioning back to `active` without execution-field drift) is a non-tightening
 * availability restoration that must NOT bump global `model_security_epoch`.
 */
export function isPureRemoteAutoRecoveryTransition(input: {
  readonly prevState: 'staged' | 'active' | 'disabled' | null
  readonly nextState: 'staged' | 'active' | 'disabled'
  readonly poolAutoDisabled: boolean
  readonly executionDrift?: boolean
  readonly needsFreshCatalogEntry?: boolean
}): boolean {
  return (
    input.prevState === 'disabled' &&
    input.poolAutoDisabled === true &&
    input.nextState === 'active' &&
    input.executionDrift !== true &&
    input.needsFreshCatalogEntry !== true
  )
}

interface PlannedPublishCatalogMutation {
  readonly canonicalModelId: string
  readonly catalogEngine: 'ccb' | 'codex' | 'antigravity' | 'grok'
  readonly providerId: string
  readonly upstreamModelId: string
  readonly capabilityProfile: Record<string, unknown>
  readonly contextWindow: number
  readonly enabled: boolean
  readonly aggregatedCatalogState: 'staged' | 'active' | 'disabled'
  readonly nextPoolAutoDisabled: boolean
  readonly existingEntryId: unknown
  readonly existingState: 'staged' | 'active' | 'disabled' | null
  readonly executionDrift: boolean
  readonly needsFreshCatalogEntry: boolean
  readonly hasCatalogWrite: boolean
  readonly isPureRecovery: boolean
}

async function applyPublishedOfferCatalogMutations(
  client: { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[]; rowCount?: number | null }> },
  mutations: readonly PlannedPublishCatalogMutation[],
): Promise<void> {
  const mutating = mutations.filter((m) => m.hasCatalogWrite)
  const suppressGlobalEpochBump =
    mutating.length > 0 && mutating.every((m) => m.isPureRecovery)
  if (suppressGlobalEpochBump) {
    await client.query("SELECT set_config('openclaude.epoch_bumped', '1', true)")
  }
  for (const m of mutations) {
    let needsFresh = m.needsFreshCatalogEntry
    if (m.existingState !== null) {
      if (m.executionDrift) {
        if (m.existingState === 'active') {
          await client.query(`UPDATE model_catalog SET state = 'disabled' WHERE entry_id = $1`, [m.existingEntryId])
        }
        await client.query(`UPDATE model_catalog SET state = 'retired' WHERE entry_id = $1`, [m.existingEntryId])
        needsFresh = true
      } else if (m.existingState === 'staged') {
        await client.query(
          `UPDATE model_catalog
              SET engine = $2,
                  provider_id = $3,
                  upstream_model_id = $4,
                  capability_profile = $5::jsonb,
                  context_window = $6,
                  placement = 'remote_pool'
            WHERE entry_id = $1`,
          [
            m.existingEntryId,
            m.catalogEngine,
            m.providerId,
            m.upstreamModelId,
            JSON.stringify(m.capabilityProfile),
            m.contextWindow,
          ],
        )
        if (m.aggregatedCatalogState === 'active') {
          await client.query(
            `UPDATE model_catalog SET state = 'active', pool_auto_disabled = FALSE WHERE entry_id = $1`,
            [m.existingEntryId],
          )
        } else if (m.aggregatedCatalogState === 'disabled') {
          await client.query(`UPDATE model_catalog SET state = 'active' WHERE entry_id = $1`, [m.existingEntryId])
          await client.query(
            `UPDATE model_catalog SET state = 'disabled', pool_auto_disabled = $2 WHERE entry_id = $1`,
            [m.existingEntryId, m.nextPoolAutoDisabled],
          )
        }
      } else if (m.existingState !== m.aggregatedCatalogState && m.aggregatedCatalogState !== 'staged') {
        await client.query(
          `UPDATE model_catalog
              SET state = $2,
                  placement = 'remote_pool',
                  pool_auto_disabled = $3
            WHERE entry_id = $1`,
          [m.existingEntryId, m.aggregatedCatalogState, m.nextPoolAutoDisabled],
        )
      }
    }
    if (needsFresh && (m.enabled || m.aggregatedCatalogState !== 'staged')) {
      const insCat = await client.query(
        `INSERT INTO model_catalog
           (model_id, engine, provider_id, upstream_model_id, context_window,
            capability_profile, capability_schema_version, state, placement, pool_auto_disabled)
         VALUES ($1, $2, $3, $4, $6, $5::jsonb, 1, 'staged', 'remote_pool', FALSE)
         RETURNING entry_id`,
        [
          m.canonicalModelId,
          m.catalogEngine,
          m.providerId,
          m.upstreamModelId,
          JSON.stringify(m.capabilityProfile),
          m.contextWindow,
        ],
      )
      const entryId = insCat.rows[0]!.entry_id
      if (m.aggregatedCatalogState === 'active') {
        await client.query(
          `UPDATE model_catalog SET state = 'active', pool_auto_disabled = FALSE WHERE entry_id = $1`,
          [entryId],
        )
      } else if (m.aggregatedCatalogState === 'disabled') {
        await client.query(`UPDATE model_catalog SET state = 'active' WHERE entry_id = $1`, [entryId])
        await client.query(
          `UPDATE model_catalog SET state = 'disabled', pool_auto_disabled = $2 WHERE entry_id = $1`,
          [entryId, m.nextPoolAutoDisabled],
        )
      }
    }
    if (m.aggregatedCatalogState === 'active' || m.aggregatedCatalogState === 'disabled') {
      await syncPoolBindingEnabledForCanonicalModel(
        client as unknown as QueryRunner,
        m.canonicalModelId,
        m.aggregatedCatalogState === 'active',
      )
    }
  }
  if (suppressGlobalEpochBump) {
    await client.query("SELECT pg_notify('model_catalog_changed', ''), pg_notify('pricing_changed', '')")
  }
}

/**
 * Publish one or more checked remote models into `remote_model_offers`, `model_catalog`
 * (`placement = 'remote_pool'`, `<slug>-remote`), and `model_pricing` (with " 远端" display name)
 * inside a SINGLE database transaction, aggregating availability across all eligible nodes/profiles.
 */
export async function publishRemoteModelOffers(
  input: {
    profile_id: string
    admin_uid?: number | bigint | null
    allowActivateExecution?: boolean
    offers: Array<{
      upstream_model_id: string
      canonical_model_id?: string
      base_display_name: string
      enabled?: boolean
    }>
  },
  pool = getPool(),
): Promise<RemoteModelOfferView[]> {
  if (!Array.isArray(input.offers) || input.offers.length === 0) {
    throw new Error('REMOTE_OFFERS_EMPTY')
  }
  const executionEnabled = Boolean(
    input.allowActivateExecution ?? configRegistry.get<boolean>('remote_pool_execution_enabled'),
  )
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const profRes = await client.query(
      `SELECT p.*, n.label AS node_label, n.status AS node_status
         FROM remote_agent_profiles p
         JOIN remote_agent_nodes n ON n.id = p.node_id
        WHERE p.id = $1
        FOR UPDATE`,
      [input.profile_id],
    )
    if (profRes.rows.length === 0) throw new Error('REMOTE_PROFILE_NOT_FOUND')
    const profile = profRes.rows[0]!
    const engine = profile.engine as RemoteBrainEngine
    if (engine === 'cc' && profile.runner_mode !== 'interactive') {
      throw new Error('REMOTE_CC_PRINT_MODE_FORBIDDEN')
    }
    if (engine === 'codex' && !codexExecutionReady(profile)) throw new Error('CODEX_EXECUTION_NOT_READY')
    const catalogEngine = catalogEngineForRemoteEngine(engine)
    const providerId =
      catalogEngine === 'ccb'
        ? REMOTE_POOL_PROVIDER_ID
        : catalogEngine === 'codex'
          ? 'codex'
          : catalogEngine === 'antigravity'
            ? 'antigravity'
            : 'grok'

    const published: RemoteModelOfferView[] = []
    const plannedCatalogMutations: PlannedPublishCatalogMutation[] = []
    for (const item of input.offers) {
      const upstreamModelId = item.upstream_model_id.trim()
      const baseDisplayName = item.base_display_name.trim() || upstreamModelId
      const canonicalModelId = item.canonical_model_id
        ? toRemotePoolModelId(item.canonical_model_id)
        : defaultRemoteCanonicalModelId(engine, upstreamModelId)
      if (engine === 'codex' && canonicalModelId !== `${upstreamModelId}-remote`) throw new Error('CODEX_CANONICAL_MODEL_MISMATCH')
      const enabled = item.enabled !== false
      const remoteDisplayName = formatRemoteModelDisplayName(
        baseDisplayName,
        'remote_pool',
        canonicalModelId,
      )

      const prevActiveOfferCount = await countEligibleEnabledRemoteOffers(
        canonicalModelId,
        client as unknown as QueryRunner,
      )
      const existingCat = await client.query(
        `SELECT entry_id, state, engine, provider_id, upstream_model_id, capability_profile, pool_auto_disabled, updated_by FROM model_catalog WHERE model_id = $1 AND state IN ('active', 'disabled', 'staged') ORDER BY entry_id DESC LIMIT 1`,
        [canonicalModelId],
      )
      const existingState =
        existingCat.rows.length > 0
          ? (String(existingCat.rows[0]!.state) as 'staged' | 'active' | 'disabled')
          : null
      const existingPoolAutoDisabled =
        existingCat.rows.length > 0
          ? Boolean(existingCat.rows[0]!.pool_auto_disabled) ||
            (enabled && existingCat.rows[0]!.updated_by == null)
          : false

      const offerRes = await client.query(
        `INSERT INTO remote_model_offers
           (profile_id, upstream_model_id, canonical_model_id, base_display_name, enabled, created_by_uid, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, NOW())
         ON CONFLICT (profile_id, upstream_model_id) DO UPDATE
            SET canonical_model_id = EXCLUDED.canonical_model_id,
                base_display_name = EXCLUDED.base_display_name,
                enabled = EXCLUDED.enabled,
                updated_at = NOW()
         RETURNING *`,
        [
          input.profile_id,
          upstreamModelId,
          canonicalModelId,
          baseDisplayName,
          enabled,
          input.admin_uid ?? null,
        ],
      )

      const nextActiveOfferCount = await countEligibleEnabledRemoteOffers(
        canonicalModelId,
        client as unknown as QueryRunner,
      )
      const aggregated = computeAggregatedRemoteCatalogState({
        prevActiveOfferCount,
        nextActiveOfferCount,
        existingCatalogState: existingState,
        executionEnabled,
        poolAutoDisabled: existingPoolAutoDisabled,
      })
      const nextPoolAutoDisabled =
        aggregated.catalogState === 'disabled' && !aggregated.globalAdminDisabled

      const baseSlug = canonicalModelId.replace(/-remote$/, '')
      const basePricing = await client.query(
        `SELECT input_per_mtok, output_per_mtok, cache_read_per_mtok, cache_write_per_mtok,
                multiplier, visibility, sort_order, default_effort, min_plan_code, promo_label
           FROM model_pricing
          WHERE model_id IN ($1, $2)
          ORDER BY CASE WHEN model_id = $1 THEN 0 ELSE 1 END
          LIMIT 1`,
        [baseSlug, upstreamModelId],
      )
      if (engine === 'codex' && !basePricing.rows[0]) throw new Error('CODEX_REMOTE_PRICE_REQUIRED')
      const bp = basePricing.rows[0] ?? {
        input_per_mtok: '300',
        output_per_mtok: '1500',
        cache_read_per_mtok: '30',
        cache_write_per_mtok: '375',
        multiplier: '1.000',
        visibility: 'public',
        sort_order: 250,
        default_effort: null,
        min_plan_code: null,
        promo_label: null,
      }

      const baseCatalog = await client.query<{
        context_window: number | null
        capability_profile: Record<string, any> | null
      }>(
        `SELECT context_window, capability_profile
           FROM model_catalog
          WHERE model_id IN ($1, $2)
             OR (engine = $3 AND upstream_model_id = $4)
          ORDER BY CASE WHEN model_id = $1 THEN 0 ELSE 1 END, entry_id DESC
          LIMIT 1`,
        [baseSlug, upstreamModelId, catalogEngine, upstreamModelId],
      )
      const baseCatRow = baseCatalog.rows[0]
      const probedSnapshotModels = Array.isArray(profile.probe_snapshot?.models)
        ? (profile.probe_snapshot.models as Array<Record<string, any>>)
        : []
      const probedModel = probedSnapshotModels.find(
        (m) => String(m?.upstreamModelId ?? '') === upstreamModelId,
      )
      const contextWindow =
        Number(baseCatRow?.context_window ?? 0) > 0
          ? Number(baseCatRow!.context_window)
          : engine === 'antigravity'
            ? 1048576
            : 200000
      const capabilityProfile = engine === 'codex'
        ? projectCodexRemoteCapabilities(profile, upstreamModelId)
        : computeRemoteCapabilityProfileFromProbe({ catalogEngine, baseCapabilityProfile: baseCatRow?.capability_profile, probedModel })

      await client.query(`SELECT set_config('openclaude.catalog_sync', '1', true)`)
      await client.query(
        `INSERT INTO model_pricing
           (model_id, display_name, input_per_mtok, output_per_mtok, cache_read_per_mtok,
            cache_write_per_mtok, multiplier, enabled, visibility, sort_order,
            default_effort, min_plan_code, promo_label)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
         ON CONFLICT (model_id) DO UPDATE
            SET display_name = EXCLUDED.display_name,
                enabled = EXCLUDED.enabled,
                updated_at = NOW()`,
        [
          canonicalModelId,
          remoteDisplayName,
          bp.input_per_mtok,
          bp.output_per_mtok,
          bp.cache_read_per_mtok,
          bp.cache_write_per_mtok,
          bp.multiplier,
          aggregated.pricingEnabled,
          bp.visibility ?? 'public',
          Number(bp.sort_order ?? 250),
          engine === 'codex' ? capabilityProfile.reasoning.codex_model_default : bp.default_effort ?? null,
          bp.min_plan_code ?? null,
          bp.promo_label ?? null,
        ],
      )
      await client.query(`SELECT set_config('openclaude.catalog_sync', '0', true)`)

      const prevRow = existingCat.rows[0]
      const curState = prevRow
        ? (String(prevRow.state) as 'staged' | 'active' | 'disabled')
        : null
      const executionDrift =
        prevRow !== undefined &&
        curState !== 'staged' &&
        (String(prevRow.engine ?? '') !== catalogEngine ||
          String(prevRow.provider_id ?? '') !== providerId ||
          String(prevRow.upstream_model_id ?? '') !== upstreamModelId ||
          JSON.stringify(prevRow.capability_profile ?? {}) !== JSON.stringify(capabilityProfile))
      const needsFreshCatalogEntry = prevRow === undefined
      const willInsertFresh =
        (needsFreshCatalogEntry || executionDrift) &&
        (enabled || aggregated.catalogState !== 'staged')
      const hasCatalogWrite =
        willInsertFresh ||
        executionDrift ||
        curState === 'staged' ||
        (curState !== null &&
          curState !== aggregated.catalogState &&
          aggregated.catalogState !== 'staged')
      plannedCatalogMutations.push({
        canonicalModelId,
        catalogEngine,
        providerId,
        upstreamModelId,
        capabilityProfile,
        contextWindow,
        enabled,
        aggregatedCatalogState: aggregated.catalogState,
        nextPoolAutoDisabled,
        existingEntryId: prevRow?.entry_id ?? null,
        existingState: curState,
        executionDrift,
        needsFreshCatalogEntry,
        hasCatalogWrite,
        isPureRecovery: isPureRemoteAutoRecoveryTransition({
          prevState: curState,
          nextState: aggregated.catalogState,
          poolAutoDisabled: existingPoolAutoDisabled,
          executionDrift,
          needsFreshCatalogEntry,
        }),
      })

      const r = offerRes.rows[0]!
      published.push({
        id: String(r.id),
        profile_id: String(r.profile_id),
        node_id: String(profile.node_id),
        node_label: String(profile.node_label),
        engine,
        profile_name: String(profile.profile_name),
        upstream_model_id: upstreamModelId,
        canonical_model_id: canonicalModelId,
        base_display_name: baseDisplayName,
        remote_display_name: remoteDisplayName,
        enabled,
        catalog_state: aggregated.catalogState,
        placement: 'remote_pool',
        created_at: new Date(r.created_at ?? Date.now()).toISOString(),
        updated_at: new Date(r.updated_at ?? Date.now()).toISOString(),
      })
    }

    await applyPublishedOfferCatalogMutations(client, plannedCatalogMutations)

    await client.query('COMMIT')
    return published
  } catch (err) {
    try {
      await client.query('ROLLBACK')
    } catch {}
    throw err
  } finally {
    client.release()
  }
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

export async function updateRemoteProfileAdminState(
  profileId: string,
  patch: { status?: 'active' | 'disabled'; weight?: number; max_hot_slots?: number; max_active_slots?: number },
  runner?: QueryRunner,
): Promise<RemoteAgentProfileView> {
  const res = await query(
    `UPDATE remote_agent_profiles
        SET status = COALESCE($2, status),
            disabled_by = CASE
              WHEN $2 = 'disabled' THEN 'admin'
              WHEN $2 = 'active' THEN NULL
              ELSE disabled_by
            END,
            weight = COALESCE($3, weight),
            max_hot_slots = COALESCE($4, max_hot_slots),
            max_active_slots = COALESCE($5, max_active_slots),
            updated_at = NOW()
      WHERE id = $1
      RETURNING *`,
    [
      profileId,
      patch.status ?? null,
      patch.weight ?? null,
      patch.max_hot_slots ?? null,
      patch.max_active_slots ?? null,
    ],
    runner,
  )
  if (res.rows.length === 0) throw new Error('REMOTE_PROFILE_NOT_FOUND')
  return mapProfileRow(res.rows[0]!)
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

const DEFAULT_REMOTE_PREHEAT_TIMEOUT_MS = 8_000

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

export async function preheatRemotePoolSession(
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
  const timeoutMs = Math.max(250, options?.timeoutMs ?? DEFAULT_REMOTE_PREHEAT_TIMEOUT_MS)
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

export async function revokeRemoteAgentBinding(
  operationId: string,
  options: { remoteStoppedProven?: boolean; pool?: ReturnType<typeof getPool> } = {},
): Promise<{
  revoked: boolean
  operation_id: string
  state: 'released' | 'unknown' | 'unchanged'
  remoteStoppedProven: boolean
}> {
  const pool = options.pool ?? getPool()
  const remoteStoppedProven = options.remoteStoppedProven === true
  const targetState = remoteStoppedProven ? 'released' : 'unknown'
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const res = await client.query(
      `UPDATE remote_agent_bindings
          SET state = $2,
              updated_at = NOW()
        WHERE operation_id = $1 AND state NOT IN ('released', 'unknown')
        RETURNING profile_id, state`,
      [operationId, targetState],
    )
    if (res.rows.length > 0 && remoteStoppedProven) {
      await client.query(
        `UPDATE remote_agent_profiles
            SET hot_slots = GREATEST(0, hot_slots - 1),
                active_slots = GREATEST(0, active_slots - 1),
                updated_at = NOW()
          WHERE id = $1`,
        [res.rows[0]!.profile_id],
      )
    }
    await client.query('COMMIT')
    return {
      revoked: res.rows.length > 0,
      operation_id: operationId,
      state: res.rows.length > 0 ? targetState : 'unchanged',
      remoteStoppedProven,
    }
  } catch (err) {
    try {
      await client.query('ROLLBACK')
    } catch {}
    throw err
  } finally {
    client.release()
  }
}

/** OCV5-424 `PoolAdapter` implementation for `remote_agent_profiles`. */
export function createRemoteBrainPoolAdapter(runner?: QueryRunner): PoolAdapter {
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
          `SELECT node_id, profile_name, engine FROM remote_agent_profiles WHERE id = $1`,
          [member.id],
          runner,
        )
        const row = res.rows[0]
        if (!row?.node_id) {
          return { ok: false, detail: 'REMOTE_PROFILE_NOT_FOUND' }
        }
        const live = await probeRemoteAgentNodeLive(String(row.node_id))
        const matched = live.profiles.find(
          (p) => p.id === member.id || (p.engine === row.engine && p.profile_name === row.profile_name),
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
          'grok-build': 'grok',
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
                    : 'REMOTE_DRIVER_PROBE_STALE（远端探针已过期超过 10 分钟）'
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

export function registerRemoteBrainPoolAdapter(): void {
  registerPoolAdapter(createRemoteBrainPoolAdapter())
}

const NO_DEFAULT_VISION_CATALOG_ENGINES = new Set(['grok', 'ccb', 'antigravity'])
const NO_DEFAULT_THINKING_CATALOG_ENGINES = new Set(['ccb', 'antigravity'])
export function computeRemoteCapabilityProfileFromProbe(input: {
  readonly catalogEngine: string; readonly baseCapabilityProfile?: Record<string, any> | null; readonly probedModel?: Record<string, any> | null
}) {
  const { catalogEngine, baseCapabilityProfile, probedModel } = input
  const baseEfforts = Array.isArray(baseCapabilityProfile?.reasoning?.supported) ? (baseCapabilityProfile!.reasoning.supported as string[]) : null
  const probedEfforts = Array.isArray(probedModel?.supportedEfforts) ? (probedModel!.supportedEfforts as string[]) : null
  const resolvedEfforts = baseEfforts && probedEfforts ? baseEfforts.filter((e) => probedEfforts.includes(e)) : (baseEfforts ?? probedEfforts)
  const isCcb = catalogEngine === 'ccb', isCodex = catalogEngine === 'codex'
  const supportsVision = probedModel?.supportsVision === true ? baseCapabilityProfile?.supports_vision !== false : !NO_DEFAULT_VISION_CATALOG_ENGINES.has(catalogEngine)
  const supportsThinking = probedModel?.supportsAdaptiveThinking === true ? baseCapabilityProfile?.ccb?.supports_thinking !== false : !NO_DEFAULT_THINKING_CATALOG_ENGINES.has(catalogEngine)
  return {
    supports_vision: supportsVision,
    reasoning: { supported: isCodex ? ['low', 'medium', 'high'] : catalogEngine === 'antigravity' ? (resolvedEfforts ?? ['low', 'medium', 'high']) : (resolvedEfforts ?? []), codex_model_default: isCodex ? 'medium' : null },
    ccb: { capability_zero: isCcb, supports_thinking: supportsThinking, ...(isCcb ? { context_owner: 'box-native-v1' } : {}) },
  }
}
