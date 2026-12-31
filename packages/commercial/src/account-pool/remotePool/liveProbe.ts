/**
 * Live probe helper for `remote-driver-v4` profiles (`OCV5-749`, R11 & R12).
 *
 * `probeRemoteDriverProfileLive` remains strictly `dryRun = true` in CLI (`R11`), while
 * `executeLiveRemoteDriverProbe` exposes the full probe output + `nonBlobDriverContext`
 * for `commissioningService.ts` and `driftScheduler.ts` (`R12`).
 */
import { implicitProbeDriver } from '../../providers/engineRouting.js'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { RemoteCcTarget } from '@openclaude/gateway/cc5-container-runtime'
import type { RemotePoolProbeOutput, RemotePoolProbeSpec } from '@openclaude/gateway/remote-pool'
import { probePort } from './masterPorts.js'
import type { RemoteProbeSnapshot } from '@openclaude/protocol'
import type { Pool } from 'pg'
import { isCommercialDeployment } from '../../configRegistry/modelAvailability.js'
import {
  defaultRemotePythonPath,
  isValidRemoteCliPath,
  isValidRemotePythonPath,
  normalizeRemoteNodeOs,
  type RemoteNodeOs,
  resolveRemoteHomeDir,
  resolveRemoteTaskRootPrefix,
} from '../remoteBrainPoolModels.js'
import { computeProbeFingerprintTs } from './driftCoordinator.js'
import {
  prepareNodeContext,
} from './modelResolution.js'
import { resolveRemoteV4ExecKeyAndKnownHosts } from './placement.js'
import { loadRemoteDriverRegistry } from './registry.js'

const UUID_RE = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i
const HERMETIC_SANDBOX_CLI_PATH_RE = /^\/tmp\/oc-drvtest-[A-Za-z0-9._-]+\/[A-Za-z0-9._+@/-]{1,200}$/

function isValidHermeticSandboxCliPath(cliPath: string): boolean {
  return (
    HERMETIC_SANDBOX_CLI_PATH_RE.test(cliPath) &&
    !cliPath.includes('..') &&
    !cliPath.endsWith('/') &&
    !cliPath.includes('//')
  )
}

function assertValidFinalCliPath(
  ctx: Record<string, unknown>,
  nodeOs: RemoteNodeOs,
  home: string,
  allowHermeticSandbox: boolean,
): void {
  if (ctx.cliPath === undefined) return
  if (typeof ctx.cliPath !== 'string') {
    throw new Error('REMOTE_NODE_CLI_PATH_INVALID')
  }
  if (isValidRemoteCliPath(ctx.cliPath, nodeOs, home)) return
  if (allowHermeticSandbox && isValidHermeticSandboxCliPath(ctx.cliPath)) return
  throw new Error('REMOTE_NODE_CLI_PATH_INVALID')
}

function need(condition: unknown, code = 'REMOTE_LIVE_PROBE_INVALID'): asserts condition {
  if (!condition) throw new Error(code)
}

export interface ProbeRemoteDriverProfileLiveInput {
  readonly profileId: string
  readonly driverId?: string
  readonly dryRun?: boolean
  readonly driverContext?: Record<string, unknown>
  readonly keyDir?: string
  readonly registryPath?: string
}

export interface ProbeRemoteDriverProfileLiveOptions {
  readonly probeHostFactory?: (
    target: RemoteCcTarget,
    spec: RemotePoolProbeSpec,
  ) => { probe(context: Record<string, unknown>): Promise<RemotePoolProbeOutput> }
}

export interface ProbeRemoteDriverProfileLiveResult {
  readonly dryRun: true
  readonly profileId: string
  readonly nodeId: string
  readonly driverId: string
  readonly engineId: string
  readonly probeFingerprint: string
  readonly driverDigest: string
  readonly coreDigest: string
  readonly policySha256: string
  readonly snapshot: RemoteProbeSnapshot
  readonly matchedVerifiedFingerprint: boolean
}

export interface ExecuteLiveRemoteDriverProbeResult {
  readonly profileRow: Record<string, any>
  readonly profileId: string
  readonly nodeId: string
  readonly driverId: string
  readonly engineId: string
  readonly probeFingerprint: string
  readonly driverDigest: string
  readonly coreDigest: string
  readonly policySha256: string
  readonly snapshot: RemoteProbeSnapshot
  readonly matchedVerifiedFingerprint: boolean
  readonly nonBlobDriverContext: Record<string, unknown>
}

function preparePolicySampleRoots(policyTempDir: string) {
  const sampleRoot = join(policyTempDir, 'run-policy-sample')
  const codexHome = join(policyTempDir, 'codex-home')
  const systemCodexRoot = join(policyTempDir, 'etc-codex')
  mkdirSync(join(sampleRoot, 'cwd'), { recursive: true })
  mkdirSync(codexHome, { recursive: true })
  mkdirSync(systemCodexRoot, { recursive: true })
  writeFileSync(join(codexHome, 'auth.json'), '{}')
  return { sampleRoot, codexHome, systemCodexRoot }
}

export async function executeLiveRemoteDriverProbe(
  pool: Pool,
  input: Omit<ProbeRemoteDriverProfileLiveInput, 'dryRun'>,
  options: ProbeRemoteDriverProfileLiveOptions = {},
): Promise<ExecuteLiveRemoteDriverProbeResult> {
  need(UUID_RE.test(input.profileId), 'REMOTE_PROFILE_ID_INVALID')

  const res = await pool.query<Record<string, any>>(
    `SELECT p.*, n.ssh_host, n.ssh_port, n.ssh_user, n.host_key_fp, n.key_id,
            n.node_os, n.home_dir, n.python_path
       FROM remote_agent_profiles p
       JOIN remote_agent_nodes n ON n.id = p.node_id
      WHERE p.id = $1`,
    [input.profileId],
  )
  need(res.rows.length === 1, 'REMOTE_PROFILE_NOT_FOUND')
  const row = res.rows[0]!

  if (row.driver_id && input.driverId && String(row.driver_id) !== input.driverId) {
    throw new Error('REMOTE_PROFILE_DRIVER_MISMATCH')
  }
  const driverId =
    (row.driver_id ? String(row.driver_id) : undefined) ??
    input.driverId ??
    implicitProbeDriver(row.engine)
  const regMap = loadRemoteDriverRegistry(input.registryPath)
  const reg = regMap.get(driverId)
  need(reg !== undefined, 'REMOTE_DRIVER_NOT_REGISTERED')

  const keyId = String(row.key_id)
  const sshUser = String(row.ssh_user)
  const nodeOs = normalizeRemoteNodeOs(row.node_os)
  const explicitHomeDir =
    typeof row.home_dir === 'string' && row.home_dir.trim().length > 0
      ? row.home_dir.trim()
      : undefined
  const pythonPath =
    typeof row.python_path === 'string' && row.python_path.trim().length > 0
      ? row.python_path.trim()
      : defaultRemotePythonPath(nodeOs)
  need(isValidRemotePythonPath(pythonPath, nodeOs), 'REMOTE_NODE_PYTHON_PATH_INVALID')
  const safeDriverSlug = reg.driverId.replaceAll('_', '-')
  const home = resolveRemoteHomeDir(sshUser, nodeOs, explicitHomeDir)
  const taskRootPrefix = resolveRemoteTaskRootPrefix(sshUser, nodeOs, explicitHomeDir)
  const probeRoot = `${home}/oc-remotedrv-probe-${safeDriverSlug.slice(0, 12)}-${randomUUID().replace(/-/g, '').slice(0, 16)}`
  const controllerPath = `/opt/openclaude/remote-driver/${reg.controllerSha256}/core/controller.py`

  const firstOfferModel = (
    await pool.query<{ upstream_model_id: string }>(
      `SELECT upstream_model_id FROM remote_model_offers
        WHERE profile_id = $1 AND enabled = TRUE
        ORDER BY updated_at DESC LIMIT 1`,
      [input.profileId],
    )
  ).rows[0]?.upstream_model_id

  const { keyPath, knownHostsPath } = resolveRemoteV4ExecKeyAndKnownHosts(
    keyId,
    reg.driverId,
    input.keyDir,
  )
  const sshTarget: RemoteCcTarget = Object.freeze({
    host: String(row.ssh_host),
    port: Number(row.ssh_port ?? 22),
    user: sshUser,
    keyPath,
    knownHostsPath,
    controllerSha256: reg.controllerSha256,
    taskRootPrefix,
    upstreamModel:
      firstOfferModel ??
      (reg.driverId === 'codex'
        ? 'gpt-6-luna'
        : reg.driverId === 'antigravity'
          ? 'gemini-4-carbon'
          : 'claude-sonnet-5'),
    nodeOs,
    ...(explicitHomeDir ? { homeDir: explicitHomeDir } : {}),
    pythonPath,
  })

  const probeSpec: RemotePoolProbeSpec = Object.freeze({
    controllerPath,
    controllerSha256: reg.controllerSha256,
    driverId: reg.driverId,
    profileId: String(row.profile_name),
    probeRoot,
    ...(input.registryPath ? { registryPath: input.registryPath } : {}),
  })

  const execManifest =
    row.execution_manifest && typeof row.execution_manifest === 'object'
      ? (row.execution_manifest as Record<string, unknown>)
      : {}
  const manifestDriverCtx =
    execManifest.driverContext && typeof execManifest.driverContext === 'object'
      ? (execManifest.driverContext as Record<string, unknown>)
      : {}
  const profileName = String(row.profile_name)
  const rawProbedCliPath =
    typeof manifestDriverCtx.cliPath === 'string' && manifestDriverCtx.cliPath.trim().length > 0
      ? manifestDriverCtx.cliPath.trim()
      : typeof row.probe_snapshot?.cli_path === 'string' &&
          row.probe_snapshot.cli_path.trim().length > 0
        ? row.probe_snapshot.cli_path.trim()
        : undefined
  const validProbedCliPath =
    rawProbedCliPath && isValidRemoteCliPath(rawProbedCliPath, nodeOs, home)
      ? rawProbedCliPath
      : undefined
  const buildContext = await prepareNodeContext({
    driverId: reg.driverId,
    sshUser,
    profileName,
    controllerSha256: reg.controllerSha256,
    includeBridgeFiles: true,
    nodeOs,
    homeDir: explicitHomeDir,
    ...(validProbedCliPath ? { cliPath: validProbedCliPath } : {}),
  })
  const allowHermeticSandbox = options.probeHostFactory !== undefined && !isCommercialDeployment()
  const { bridgeFiles, ...defaultDriverProbeCtx } = buildContext()
  const mergedWithoutBridgeFiles: Record<string, unknown> = {
    ...defaultDriverProbeCtx,
    ...manifestDriverCtx,
    ...(input.driverContext ?? {}),
  }
  const { bridgeFiles: _strippedBridgeFiles, ...probeContext } = mergedWithoutBridgeFiles
  assertValidFinalCliPath(probeContext, nodeOs, home, allowHermeticSandbox)

  const probeHost = options.probeHostFactory
    ? options.probeHostFactory(sshTarget, probeSpec)
    : probePort.get().probeHost(sshTarget, probeSpec)
  const probed = await probeHost.probe(probeContext)
  need(probed.snapshot.driverId === reg.driverId, 'REMOTE_PROBE_DRIVER_MISMATCH')
  need(probed.driverDigest === reg.driverDigest, 'REMOTE_PROBE_DRIVER_DIGEST_MISMATCH')
  need(probed.coreDigest === reg.coreDigest, 'REMOTE_PROBE_CORE_DIGEST_MISMATCH')
  need(probed.snapshot.models.length > 0, 'REMOTE_PROBE_NO_MODELS_OBSERVED')

  const defaultCtxAfterProbe = buildContext(probed.snapshot.cliVersion)
  const { bridgeFiles: _stripped2, ...nonBlobDriverContext } = {
    ...defaultCtxAfterProbe,
    ...manifestDriverCtx,
    ...(input.driverContext ?? {}),
  }
  assertValidFinalCliPath(nonBlobDriverContext, nodeOs, home, allowHermeticSandbox)

  const { DriverWorkerClient } = probePort.get()
  const policyTempDir = mkdtempSync(join(tmpdir(), 'oc-r11-probe-policy-'))
  const worker = new DriverWorkerClient(
    input.registryPath ? { registryPath: input.registryPath } : {},
  )
  try {
    const { sampleRoot, codexHome, systemCodexRoot } = preparePolicySampleRoots(policyTempDir)
    const sampleModel = probed.snapshot.models[0]!.upstreamModelId
    const policySampleCtx: Record<string, unknown> = {
      ...nonBlobDriverContext,
      ...(bridgeFiles ? { bridgeFiles } : {}),
      cliPath:
        typeof nonBlobDriverContext.cliPath === 'string'
          ? nonBlobDriverContext.cliPath
          : reg.driverId === 'codex'
            ? nodeOs === 'darwin'
              ? '/opt/homebrew/bin/codex'
              : '/usr/bin/codex'
            : reg.driverId === 'antigravity'
              ? `${home}/.local/bin/agy`
              : nodeOs === 'darwin'
                ? `${home}/.local/bin/claude`
                : '/usr/bin/claude',
      codexHome,
      systemCodexRoot,
      modelCatalog: {
        models: probed.snapshot.models.map((m) => ({ slug: m.upstreamModelId })),
      },
      root: sampleRoot,
      model: sampleModel,
      operationId: randomUUID(),
      tools: {
        tools: [{ name: 'Write', description: 'Write file', inputSchema: { type: 'object' } }],
      },
    }
    const specSample = await worker.launchSpec(reg.driverId, policySampleCtx, probed.snapshot)
    const policySha256 = String(specSample.policySha256 ?? '')
    need(/^[a-f0-9]{64}$/.test(policySha256), 'REMOTE_POLICY_SHA256_INVALID')

    const probeFingerprint = computeProbeFingerprintTs(probed.snapshot, {
      driverDigest: reg.driverDigest,
      coreDigest: reg.coreDigest,
      policySha256,
    })
    need(probeFingerprint === probed.probeFingerprint, 'REMOTE_PROBE_FINGERPRINT_MISMATCH')

    return {
      profileRow: row,
      profileId: String(row.id),
      nodeId: String(row.node_id),
      driverId: reg.driverId,
      engineId: reg.engineId,
      probeFingerprint,
      driverDigest: reg.driverDigest,
      coreDigest: reg.coreDigest,
      policySha256,
      snapshot: probed.snapshot,
      matchedVerifiedFingerprint: row.verified_fingerprint === probeFingerprint,
      nonBlobDriverContext,
    }
  } finally {
    await worker.close().catch(() => {})
    rmSync(policyTempDir, { recursive: true, force: true })
  }
}

/**
 * Executes a read-only probe for a DB profile without persisting any probe snapshot or cutover state.
 * In R11, `dryRun: false` is explicitly disabled fail-closed (`REMOTE_LIVE_PROBE_WRITE_DISABLED_IN_R11`).
 */
export async function probeRemoteDriverProfileLive(
  pool: Pool,
  input: ProbeRemoteDriverProfileLiveInput,
  options: ProbeRemoteDriverProfileLiveOptions = {},
): Promise<ProbeRemoteDriverProfileLiveResult> {
  if (input.dryRun === false) {
    throw new Error('REMOTE_LIVE_PROBE_WRITE_DISABLED_IN_R11')
  }
  const result = await executeLiveRemoteDriverProbe(pool, input, options)
  return {
    dryRun: true,
    profileId: result.profileId,
    nodeId: result.nodeId,
    driverId: result.driverId,
    engineId: result.engineId,
    probeFingerprint: result.probeFingerprint,
    driverDigest: result.driverDigest,
    coreDigest: result.coreDigest,
    policySha256: result.policySha256,
    snapshot: result.snapshot,
    matchedVerifiedFingerprint: result.matchedVerifiedFingerprint,
  }
}
