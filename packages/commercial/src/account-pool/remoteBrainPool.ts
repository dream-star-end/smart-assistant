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

import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { RemoteCcTarget } from '@openclaude/gateway/cc5-container-runtime'
import { formatRemoteModelDisplayName } from '../billing/modelPublicProjection.js'
import { getPool } from '../db/index.js'
import type { QueryRunner } from '../db/queries.js'
import { REMOTE_POOL_PROVIDER_ID } from '../http/proxy/boxNativeContextOwner.js'
import { type PoolAdapter, registerPoolAdapter } from './policy/registry.js'
import {
  computeAggregatedRemoteCatalogState,
  countEligibleEnabledRemoteOffers,
  isPureRemoteAutoRecoveryTransition,
} from './remoteBrainPoolAvailability.js'
import {
  recordRemoteLaneState,
  recordRemoteNativeThread,
  recordRemoteStartAttempt,
  revokeRemoteAgentBinding,
} from './remoteBrainPoolBindings.js'
import {
  catalogEngineForRemoteEngine,
  computeRemoteCapabilityProfileFromProbe,
  createRemoteLaneCapacityExhaustedError,
  HOST_KEY_FP_RE,
  isRemoteBrainEngine,
  isRemoteLaneCapacityExhaustedError,
  type PreheatRemotePoolSessionOptions,
  rankRemotePoolCandidates,
  REMOTE_BRAIN_ENGINES,
  type RemoteAgentBindingView,
  type RemoteAgentNodeView,
  type RemoteAgentProfileView,
  type RemoteBrainEngine,
  type RemoteCandidateMember,
  type RemoteDiscoveredModel,
  type RemoteLaneCapacityExhaustedError,
  type RemoteLanePlacementResult,
  type RemoteModelOfferView,
  type RemoteNodeProbePayload,
  type RemoteNodeStatus,
  type RemotePoolPreheatTransport,
  type RemotePoolPreheatTransportRequest,
  type RemotePoolPreheatTransportResult,
  type RemoteProfileStatus,
  type RemoteQuotaWindow,
  SSH_HOST_RE,
  SSH_USER_RE,
  toRemotePoolModelId,
} from './remoteBrainPoolModels.js'
import {
  configureRemoteCcGatewayPort,
  type RemoteCcGatewayPort,
} from './remoteBrainPool/gatewayPort.js'
import {
  placeRemoteLaneWithDeps,
  remoteCcTargetFromPoolWithDeps,
} from './remoteBrainPool/lanePlacement.js'
import {
  applyRemoteNodeProbeResultWithDeps,
  createRemoteAgentNodeWithDeps,
  type NodeProbeDeps,
  probeRemoteAgentNodeLiveWithDeps,
  updateRemoteProfileAdminState,
} from './remoteBrainPool/nodeProbe.js'
import { publishRemoteModelOffersWithDeps } from './remoteBrainPool/offerPublishing.js'
import {
  attachRemotePoolPreheatTransport,
  createRemoteBrainPoolAdapterWithDeps,
  createRemoteLanePreheatTransport,
  getAttachedRemotePoolPreheatTransport,
  preheatRemotePoolSessionWithDeps,
} from './remoteBrainPool/preheatAndAdapter.js'
import { listRemotePoolOverviewWithDeps } from './remoteBrainPool/rowMappers.js'
import {
  autoScanHostKeyFingerprint,
  buildProvisionPacket,
  getRemoteHostdSha256,
  verifyAndMaterializePinnedKnownHosts,
} from './remoteBrainPool/sshAndKeys.js'

export {
  REMOTE_BRAIN_ENGINES,
  HOST_KEY_FP_RE,
  SSH_USER_RE,
  SSH_HOST_RE,
  isRemoteBrainEngine,
  catalogEngineForRemoteEngine,
  toRemotePoolModelId,
  createRemoteLaneCapacityExhaustedError,
  isRemoteLaneCapacityExhaustedError,
  rankRemotePoolCandidates,
  computeRemoteCapabilityProfileFromProbe,
  countEligibleEnabledRemoteOffers,
  computeAggregatedRemoteCatalogState,
  isPureRemoteAutoRecoveryTransition,
  recordRemoteLaneState,
  recordRemoteStartAttempt,
  recordRemoteNativeThread,
  revokeRemoteAgentBinding,
  configureRemoteCcGatewayPort,
  getRemoteHostdSha256,
  autoScanHostKeyFingerprint,
  verifyAndMaterializePinnedKnownHosts,
  buildProvisionPacket,
  updateRemoteProfileAdminState,
  attachRemotePoolPreheatTransport,
  getAttachedRemotePoolPreheatTransport,
  createRemoteLanePreheatTransport,
}

export type {
  RemoteBrainEngine,
  RemoteNodeStatus,
  RemoteProfileStatus,
  RemoteDiscoveredModel,
  RemoteQuotaWindow,
  RemoteAgentNodeView,
  RemoteAgentProfileView,
  RemoteModelOfferView,
  RemoteAgentBindingView,
  RemoteNodeProbePayload,
  RemoteLanePlacementResult,
  RemoteLaneCapacityExhaustedError,
  RemoteCandidateMember,
  RemotePoolPreheatTransportRequest,
  RemotePoolPreheatTransportResult,
  RemotePoolPreheatTransport,
  PreheatRemotePoolSessionOptions,
  RemoteCcGatewayPort,
}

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

const DEFAULT_REMOTE_PREHEAT_TIMEOUT_MS = 8_000
const LEGACY_CC_CLI_VERSION_FALLBACK = 'claude-2.1.316 (tmux+oc-bridge)'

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

export function ensureRemoteNodeKeypair(
  keyId: string,
): { privateKeyPath: string; publicKey: string } | null {
  try {
    const baseDir =
      process.env.OC_REMOTE_POOL_SSH_KEY_DIR?.trim() || '/etc/openclaude/remote-pool-keys'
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
    const baseDir =
      process.env.OC_REMOTE_POOL_SSH_KEY_DIR?.trim() || '/etc/openclaude/remote-pool-keys'
    const pubPath = join(baseDir, keyId, 'id_ed25519.pub')
    if (existsSync(pubPath)) {
      const pub = readFileSync(pubPath, 'utf8').trim()
      if (pub) return pub
    }
  } catch {
    /* Missing public key: the install command uses the configured fallback. */
  }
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
    'mkdir -p ~/.openclaude/bin ~/.ssh && chmod 700 ~/.openclaude ~/.openclaude/bin ~/.ssh',
    `test -f ${binPath} && echo "${expectedSha}  ${binPath}" | sha256sum -c -`,
    `chmod 700 ${binPath}`,
    `grep -qxF '${entry}' ~/.ssh/authorized_keys 2>/dev/null || printf '%s\\n' '${entry}' >> ~/.ssh/authorized_keys`,
    'chmod 600 ~/.ssh/authorized_keys',
  ].join(' && ')
}

function remoteNodeKeyPath(keyId: string): string {
  const keyDir =
    process.env.OC_REMOTE_POOL_SSH_KEY_DIR?.trim() || '/etc/openclaude/remote-pool-keys'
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

const nodeProbeDeps: NodeProbeDeps = {
  buildInstallCommand: buildRemoteNodeInstallCommand,
  ensureNodeKeypair: ensureRemoteNodeKeypair,
  resolveIdentityFile: resolveRemoteNodeIdentityFile,
  probeTimeoutMs: REMOTE_SSH_PROBE_TIMEOUT_MS,
  legacyCcCliVersionFallback: LEGACY_CC_CLI_VERSION_FALLBACK,
}

export async function listRemotePoolOverview(runner?: QueryRunner): Promise<{
  nodes: RemoteAgentNodeView[]
  profiles: RemoteAgentProfileView[]
  offers: RemoteModelOfferView[]
  bindings: RemoteAgentBindingView[]
}> {
  return listRemotePoolOverviewWithDeps(
    {
      buildInstallCommand: buildRemoteNodeInstallCommand,
      formatRemoteDisplayName: formatRemoteModelDisplayName,
    },
    runner,
  )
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
  return createRemoteAgentNodeWithDeps(nodeProbeDeps, input, runner)
}

export function remoteCcTargetFromPool(
  node: RemoteAgentNodeView,
  profile: RemoteAgentProfileView,
  offer: RemoteModelOfferView,
  knownHostsPath: string,
): RemoteCcTarget {
  return remoteCcTargetFromPoolWithDeps(
    { remoteNodeExecKeyDir },
    node,
    profile,
    offer,
    knownHostsPath,
  )
}

export async function placeRemoteLane(
  input: {
    uid: number
    containerDbId: string
    dockerId: string
    sessionKey: string
    canonicalModel: string
    engine?: 'ccb' | 'codex'
  },
  options: {
    controllerPath?: string
    pool?: ReturnType<typeof getPool>
    packet?: typeof buildProvisionPacket
  } = {},
): Promise<RemoteLanePlacementResult> {
  return placeRemoteLaneWithDeps({ remoteNodeExecKeyDir }, input, options)
}

export async function probeRemoteAgentNodeLive(
  nodeId: string,
  overridePayload?: RemoteNodeProbePayload,
  runner?: QueryRunner,
): Promise<{ node: RemoteAgentNodeView; profiles: RemoteAgentProfileView[] }> {
  return probeRemoteAgentNodeLiveWithDeps(nodeProbeDeps, nodeId, overridePayload, runner)
}

export async function applyRemoteNodeProbeResult(
  nodeId: string,
  payload: RemoteNodeProbePayload,
  runner?: QueryRunner,
): Promise<{ node: RemoteAgentNodeView; profiles: RemoteAgentProfileView[] }> {
  return applyRemoteNodeProbeResultWithDeps(nodeProbeDeps, nodeId, payload, runner)
}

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
  return publishRemoteModelOffersWithDeps(
    {
      formatRemoteDisplayName: formatRemoteModelDisplayName,
      defaultCanonicalModelId: defaultRemoteCanonicalModelId,
      remotePoolProviderId: REMOTE_POOL_PROVIDER_ID,
    },
    input,
    pool,
  )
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
  return preheatRemotePoolSessionWithDeps(
    { defaultTimeoutMs: DEFAULT_REMOTE_PREHEAT_TIMEOUT_MS },
    input,
    runner,
    options,
  )
}

/** OCV5-424 `PoolAdapter` implementation for `remote_agent_profiles`. */
export function createRemoteBrainPoolAdapter(runner?: QueryRunner): PoolAdapter {
  return createRemoteBrainPoolAdapterWithDeps(
    { probeNodeLive: (nodeId) => probeRemoteAgentNodeLive(nodeId) },
    runner,
  )
}

export function registerRemoteBrainPoolAdapter(): void {
  registerPoolAdapter(createRemoteBrainPoolAdapter())
}
