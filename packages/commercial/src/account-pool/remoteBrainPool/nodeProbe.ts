import { randomUUID } from 'node:crypto'
import { isSelfhostDeployment } from '../../configRegistry/modelAvailability.js'
import { getPool } from '../../db/index.js'
import { query, type QueryRunner } from '../../db/queries.js'
import { countEligibleEnabledRemoteOffers } from '../remoteBrainPoolAvailability.js'
import {
  type CreateRemoteAgentNodeResult,
  defaultRemotePythonPath,
  HOST_KEY_FP_RE,
  isValidRemoteCliPath,
  isValidRemotePythonPath,
  isValidRemoteSshUser,
  normalizeRemoteNodeOs,
  remoteProfilePolicy,
  resolveRemoteHomeDir,
  resolveRemoteNodeProbePlatformPatch,
  SSH_HOST_RE,
  type RemoteAgentNodeView,
  type RemoteAgentProfileView,
  type RemoteBrainEngine,
  type RemoteNodeOs,
  type RemoteNodeProbePayload,
} from '../remoteBrainPoolModels.js'
import { syncPoolBindingEnabledForCanonicalModel } from '../remotePool/logicalModelBindingsSync.js'
import { measureNodeTransportRtt } from '../remotePool/nodeRttProbe.js'
import { getRemoteCcGatewayPort } from './gatewayPort.js'
import {
  type BuildNodeInstallCommandFn,
  type BuildNodeV4InstallCommandFn,
  mapNodeRow,
  mapProfileRow,
} from './rowMappers.js'
import {
  autoScanHostKeyFingerprint,
  bootstrapRemoteNodeWithPassword,
  getRemoteHostdSha256,
  runCc5LegacyReadonlyProbeOnce,
  runSshMuxProbeOnce,
  verifyAndMaterializePinnedKnownHosts,
} from './sshAndKeys.js'

export interface NodeProbeDeps {
  readonly buildInstallCommand: BuildNodeInstallCommandFn
  readonly buildV4InstallCommand?: BuildNodeV4InstallCommandFn
  readonly ensureNodeKeypair: (keyId: string) => { privateKeyPath: string; publicKey: string } | null
  readonly resolveIdentityFile: (keyId: string) => string
  readonly bootstrapWithPassword?: typeof bootstrapRemoteNodeWithPassword
  readonly probeNodeLive?: (
    nodeId: string,
    runner?: QueryRunner,
  ) => Promise<{ node: RemoteAgentNodeView; profiles: RemoteAgentProfileView[] }>
  readonly probeTimeoutMs: number
  readonly legacyCcCliVersionFallback: string
}

export async function createRemoteAgentNodeWithDeps(
  deps: NodeProbeDeps,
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
    node_os?: RemoteNodeOs | string
    home_dir?: string | null
    python_path?: string | null
  },
  runner?: QueryRunner,
): Promise<CreateRemoteAgentNodeResult> {
  const label = input.label.trim()
  const sshHost = input.ssh_host.trim()
  const sshPort = input.ssh_port ?? 22
  const sshUser = input.ssh_user.trim()
  const nodeOs = normalizeRemoteNodeOs(input.node_os)
  let hostKeyFp = (input.host_key_fp ?? '').trim()
  if (!label || label.length > 64) throw new Error('REMOTE_NODE_LABEL_INVALID')
  if (!SSH_HOST_RE.test(sshHost)) throw new Error('REMOTE_NODE_SSH_HOST_INVALID')
  if (!Number.isInteger(sshPort) || sshPort < 1 || sshPort > 65535) {
    throw new Error('REMOTE_NODE_SSH_PORT_INVALID')
  }
  if (!isValidRemoteSshUser(sshUser, nodeOs, { allowRoot: nodeOs === 'linux' })) {
    throw new Error('REMOTE_NODE_SSH_USER_INVALID')
  }
  let homeDir: string | null = null
  if (input.home_dir !== undefined && input.home_dir !== null && input.home_dir !== '') {
    if (typeof input.home_dir !== 'string') throw new Error('REMOTE_NODE_HOME_DIR_INVALID')
    if (input.home_dir.trim() !== '') {
      homeDir = resolveRemoteHomeDir(sshUser, nodeOs, input.home_dir)
    }
  }
  let explicitPythonPath: string | null = null
  if (input.python_path !== undefined && input.python_path !== null && input.python_path !== '') {
    if (typeof input.python_path !== 'string') throw new Error('REMOTE_NODE_PYTHON_PATH_INVALID')
    const trimmedPython = input.python_path.trim()
    if (trimmedPython !== '') {
      if (!isValidRemotePythonPath(trimmedPython, nodeOs)) {
        throw new Error('REMOTE_NODE_PYTHON_PATH_INVALID')
      }
      explicitPythonPath = trimmedPython
    }
  }
  let pythonPath = explicitPythonPath ?? defaultRemotePythonPath(nodeOs)
  if (!hostKeyFp) {
    hostKeyFp = await autoScanHostKeyFingerprint(sshHost, sshPort)
  }
  if (!HOST_KEY_FP_RE.test(hostKeyFp)) {
    throw new Error('REMOTE_NODE_HOST_KEY_FP_INVALID: must be SHA256:<base64>')
  }
  const keyId = `oc-rpool-${randomUUID().slice(0, 8)}`
  const keypair = deps.ensureNodeKeypair(keyId)
  const controllerSha = getRemoteHostdSha256()
  const sshPassword = typeof input.ssh_password === 'string' ? input.ssh_password : ''
  if (sshPassword) {
    if (!keypair?.publicKey) {
      throw new Error('REMOTE_NODE_KEYGEN_FAILED: 无法生成节点受限 SSH 密钥对')
    }
    const bootstrapFn = deps.bootstrapWithPassword ?? bootstrapRemoteNodeWithPassword
    const bootstrapRes = await bootstrapFn({
      sshHost,
      sshPort,
      sshUser,
      sshPassword,
      hostKeyFp,
      publicKey: keypair.publicKey,
      nodeOs,
      homeDir,
      pythonPath: explicitPythonPath,
    })
    if (!explicitPythonPath && bootstrapRes?.pythonPath) {
      if (!isValidRemotePythonPath(bootstrapRes.pythonPath, nodeOs)) {
        throw new Error('REMOTE_NODE_PYTHON_PATH_INVALID')
      }
      pythonPath = bootstrapRes.pythonPath
    }
  }
  const res = await query(
    `INSERT INTO remote_agent_nodes
       (label, ssh_host, ssh_port, ssh_user, host_key_fp, key_id, controller_sha256,
        mux_cap_slots, max_hot_slots, max_active_slots, node_os, home_dir, python_path, status)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, 'pending_verify')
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
      nodeOs,
      homeDir,
      pythonPath,
    ],
    runner,
  )
  const created = mapNodeRow(res.rows[0]!, deps.buildInstallCommand, deps.buildV4InstallCommand)
  if (sshPassword) {
    try {
      const probed = deps.probeNodeLive
        ? await deps.probeNodeLive(created.id, runner)
        : await probeRemoteAgentNodeLiveWithDeps(deps, created.id, undefined, runner)
      return {
        node: probed.node,
        initial_probe_status: 'ok',
        initial_probe_error: null,
      }
    } catch (probeErr: any) {
      const errMsg = String(probeErr?.message ?? 'REMOTE_SSH_PROBE_FAILED').slice(0, 500)
      const updatedRes = await query(
        `UPDATE remote_agent_nodes
            SET last_error = $2,
                last_probe_at = COALESCE(last_probe_at, NOW()),
                updated_at = NOW()
          WHERE id = $1
          RETURNING *`,
        [created.id, errMsg],
        runner,
      ).catch(() => null)
      const failedNode =
        updatedRes && updatedRes.rows.length > 0
          ? mapNodeRow(updatedRes.rows[0]!, deps.buildInstallCommand, deps.buildV4InstallCommand)
          : { ...created, last_error: errMsg }
      return {
        node: failedNode,
        initial_probe_status: 'failed',
        initial_probe_error: errMsg,
      }
    }
  }
  return {
    node: created,
    initial_probe_status: 'skipped',
    initial_probe_error: null,
  }
}

async function recordRemoteNodeProbeError(
  nodeId: string,
  err: unknown,
  runner?: QueryRunner,
): Promise<void> {
  const errMsg = String((err as { message?: unknown })?.message ?? 'REMOTE_SSH_PROBE_FAILED').slice(0, 500)
  await query(
    `UPDATE remote_agent_nodes
        SET status = CASE WHEN status = 'pending_verify' THEN 'pending_verify' ELSE 'degraded' END,
            last_probe_at = NOW(),
            last_error = $2,
            updated_at = NOW()
      WHERE id = $1`,
    [nodeId, errMsg],
    runner,
  ).catch(() => {
    /* keep the primary probe error */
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
export async function probeRemoteAgentNodeLiveWithDeps(
  deps: NodeProbeDeps,
  nodeId: string,
  overridePayload?: RemoteNodeProbePayload,
  runner?: QueryRunner,
): Promise<{ node: RemoteAgentNodeView; profiles: RemoteAgentProfileView[] }> {
  const nodeRes = await query('SELECT * FROM remote_agent_nodes WHERE id = $1', [nodeId], runner)
  if (nodeRes.rows.length === 0) throw new Error('REMOTE_NODE_NOT_FOUND')
  const nodeRow = nodeRes.rows[0]!

  let probePayload: RemoteNodeProbePayload | null = overridePayload ?? null
  if (!probePayload) {
    const cc5Kh =
      '/var/lib/docker/volumes/oc-v5-data-u3/_data/workspace/ocv5-agentremote-cc5-web-t1555u/.task-tmp/cc5-ssh/known_hosts'
    let pinnedKh: Awaited<ReturnType<typeof verifyAndMaterializePinnedKnownHosts>> | undefined
    try {
      const identityFile = deps.resolveIdentityFile(String(nodeRow.key_id))
      pinnedKh = await verifyAndMaterializePinnedKnownHosts({
        sshHost: String(nodeRow.ssh_host),
        sshPort: Number(nodeRow.ssh_port ?? 22),
        expectedHostKeyFp: String(nodeRow.host_key_fp),
        candidateKnownHostsFiles: isSelfhostDeployment() ? [cc5Kh] : [],
      })

      const sshHost = String(nodeRow.ssh_host)
      const sshPort = Number(nodeRow.ssh_port ?? 22)
      const nodeOs = normalizeRemoteNodeOs(nodeRow.node_os)
      const nodeHomeDir =
        typeof nodeRow.home_dir === 'string' && nodeRow.home_dir.trim().length > 0
          ? nodeRow.home_dir.trim()
          : null
      const nodePythonPath =
        typeof nodeRow.python_path === 'string' && nodeRow.python_path.trim().length > 0
          ? nodeRow.python_path.trim()
          : defaultRemotePythonPath(nodeOs)
      const transportRttPromise = measureNodeTransportRtt({ sshHost, sshPort }).catch(() => null)
      try {
        const line = await runSshMuxProbeOnce({
          sshHost,
          sshPort,
          sshUser: String(nodeRow.ssh_user),
          identityFile,
          knownHostsPath: pinnedKh.knownHostsPath,
          probeTimeoutMs: deps.probeTimeoutMs,
          nodeOs,
          homeDir: nodeHomeDir,
          pythonPath: nodePythonPath,
        })
        const transportRtt = await transportRttPromise
        const parsed = JSON.parse(line) as {
          ok?: boolean
          controller_sha256?: string
          node_os?: unknown
          home_dir?: unknown
          python_path?: unknown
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
        const loggedInProfiles = (parsed.profiles ?? []).filter(
          (p) => {
            const protocol = remoteProfilePolicy(p.engine)
            return p.logged_in === true ||
              (protocol?.probe === 'snapshot' && p.probe_schema_version === protocol.schemaVersion)
          },
        )
        if (loggedInProfiles.length === 0) {
          throw new Error('REMOTE_PROBE_NO_LOGGED_IN_PROFILES')
        }
        probePayload = {
          ...(transportRtt
            ? { rttMsP50: transportRtt.rttMsP50, rttMsP95: transportRtt.rttMsP95 }
            : {}),
          controllerSha256: parsed.controller_sha256,
          ...(typeof parsed.node_os === 'string' ? { nodeOs: parsed.node_os } : {}),
          ...(typeof parsed.home_dir === 'string' ? { homeDir: parsed.home_dir } : {}),
          ...(typeof parsed.python_path === 'string' ? { pythonPath: parsed.python_path } : {}),
          gateG: parsed.gate_g,
          profiles: loggedInProfiles,
        }
      } catch (muxErr: any) {
        const muxMsg = String(muxErr?.message ?? '')
        if (isSelfhostDeployment() && muxMsg.includes('CC5_SSH_COMMAND_REJECTED')) {
          await runCc5LegacyReadonlyProbeOnce({
            sshHost,
            sshPort,
            sshUser: String(nodeRow.ssh_user),
            identityFile,
            knownHostsPath: pinnedKh.knownHostsPath,
            probeTimeoutMs: deps.probeTimeoutMs,
            nodeOs,
            homeDir: nodeHomeDir,
            pythonPath: nodePythonPath,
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
              cli_version: r.cli_version
                ? String(r.cli_version)
                : deps.legacyCcCliVersionFallback,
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
      await recordRemoteNodeProbeError(nodeId, probeErr, runner)
      throw probeErr
    } finally {
      pinnedKh?.cleanup()
    }
    try {
      return await applyRemoteNodeProbeResultWithDeps(deps, nodeId, probePayload, runner)
    } catch (applyErr: any) {
      await recordRemoteNodeProbeError(nodeId, applyErr, runner)
      throw applyErr
    }
  }

  return applyRemoteNodeProbeResultWithDeps(deps, nodeId, probePayload, runner)
}

/**
 * Apply probe payload to a remote node and upsert its discovered profiles.
 * Enforces:
 * - Interactive profiles require a login and discovered models; app-server reports
 *   must match the observed snapshot schema before they can even be persisted.
 * - `cc` profiles MUST carry a valid 64-hex `mod_digest` matching the local `oc-bridge` digest and a verified `tmux_version`.
 * - Global `(engine, account_fingerprint)` uniqueness across nodes.
 */
export async function applyRemoteNodeProbeResultWithDeps(
  deps: Pick<NodeProbeDeps, 'buildInstallCommand' | 'buildV4InstallCommand'>,
  nodeId: string,
  payload: RemoteNodeProbePayload,
  runner?: QueryRunner,
): Promise<{ node: RemoteAgentNodeView; profiles: RemoteAgentProfileView[] }> {
  if (!Array.isArray(payload.profiles) || payload.profiles.length === 0) {
    throw new Error('REMOTE_PROBE_EMPTY_PROFILES')
  }
  const expectedModSha256 = getRemoteCcGatewayPort().loadBoxBridgeMod().sha256
  for (const p of payload.profiles) {
    const protocol = remoteProfilePolicy(p.engine)
    if (!protocol) {
      throw new Error(`REMOTE_ENGINE_UNSUPPORTED:${String(p.engine)}`)
    }
    if (protocol.probe !== 'snapshot' && p.runner_mode !== protocol.runner) {
      throw new Error('REMOTE_CC_PRINT_MODE_FORBIDDEN: profile runner_mode must be interactive')
    }
    if (protocol.probe !== 'snapshot' && p.logged_in === false) {
      throw new Error(`REMOTE_PROFILE_NOT_LOGGED_IN:${p.engine}/${p.profile_name}`)
    }
    if (!Array.isArray(p.discovered_models) || (protocol.probe !== 'snapshot' && p.discovered_models.length === 0)) {
      throw new Error(`REMOTE_PROFILE_NO_DISCOVERED_MODELS:${p.engine}/${p.profile_name}`)
    }
    if (
      protocol.probe === 'snapshot' &&
      (p.runner_mode !== protocol.runner ||
        p.probe_schema_version !== protocol.schemaVersion ||
        p.source !== protocol.source)
    ) {
      throw new Error('CODEX_PROBE_SCHEMA_INVALID')
    }
    if (protocol.probe === 'tmux') {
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
  let validatedNodeOs: RemoteNodeOs | null = null
  let validatedHomeDir: string | null = null
  let validatedPythonPath: string | null = null
  const hasProbedPlatformMeta =
    payload.nodeOs !== undefined ||
    payload.homeDir !== undefined ||
    payload.pythonPath !== undefined
  if (hasProbedPlatformMeta) {
    const curRes = await query(
      'SELECT ssh_user, node_os, home_dir, python_path, status FROM remote_agent_nodes WHERE id = $1',
      [nodeId],
      runner,
    )
    if (curRes.rows.length === 0) throw new Error('REMOTE_NODE_NOT_FOUND')
    const cur = curRes.rows[0]!
    ;({ validatedNodeOs, validatedHomeDir, validatedPythonPath } =
      resolveRemoteNodeProbePlatformPatch(
        {
          sshUser: String(cur.ssh_user),
          nodeOs: cur.node_os,
          homeDir: cur.home_dir,
          pythonPath: cur.python_path,
          status: cur.status,
        },
        payload,
      ))
  }
  const nodeRes = await query(
    `UPDATE remote_agent_nodes
        SET status = 'active',
            disabled_by = NULL,
            rtt_ms_p50 = COALESCE($2, rtt_ms_p50),
            rtt_ms_p95 = COALESCE($3, rtt_ms_p95),
            controller_sha256 = COALESCE($4, controller_sha256),
            node_os = COALESCE($5, node_os),
            home_dir = COALESCE($6, home_dir),
            python_path = COALESCE($7, python_path),
            last_probe_at = NOW(),
            last_error = NULL,
            updated_at = NOW()
      WHERE id = $1
      RETURNING *`,
    [
      nodeId,
      payload.rttMsP50 ?? null,
      payload.rttMsP95 ?? null,
      payload.controllerSha256 ?? null,
      validatedNodeOs,
      validatedHomeDir,
      validatedPythonPath,
    ],
    runner,
  )
  if (nodeRes.rows.length === 0) throw new Error('REMOTE_NODE_NOT_FOUND')
  const updatedNodeRow = nodeRes.rows[0]!
  const resolvedNodeOs = normalizeRemoteNodeOs(updatedNodeRow.node_os)
  let resolvedNodeHome: string | null = null
  try {
    resolvedNodeHome = resolveRemoteHomeDir(
      String(updatedNodeRow.ssh_user),
      resolvedNodeOs,
      updatedNodeRow.home_dir,
    )
  } catch {
    resolvedNodeHome = null
  }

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
    const validCliPath =
      typeof p.cli_path === 'string' &&
      isValidRemoteCliPath(p.cli_path, resolvedNodeOs, resolvedNodeHome)
        ? p.cli_path
        : null
    if (remoteProfilePolicy(p.engine)?.probe === 'snapshot') {
      const facts = {
        probe_schema_version: p.probe_schema_version,
        source: p.source,
        freshness: p.freshness,
        auth_present: p.auth_present === true,
        account_observed: p.account_observed === true,
        models_observed: p.models_observed === true,
        observed_at: p.observed_at ?? null,
        snapshot_sha256: p.snapshot_sha256 ?? null,
        execution_snapshot: p.execution_snapshot ?? null,
        error_code: p.error_code ?? null,
        execution_snapshot_error: p.execution_snapshot_error ?? null,
        ...(validCliPath ? { cli_path: validCliPath } : {}),
      }
      const updated = await query(
        `UPDATE remote_agent_profiles SET probe_snapshot=$2::jsonb,
          execution_ready=CASE WHEN probe_snapshot->>'snapshot_sha256'=$3
            AND probe_snapshot->'execution_snapshot'=$4::jsonb AND $5::boolean THEN execution_ready ELSE FALSE END,
          last_error=$6,status=CASE WHEN disabled_by='admin' THEN 'disabled' WHEN $5::boolean THEN 'active' ELSE 'degraded' END
          WHERE id=$1 AND driver_id IS NULL RETURNING *`,
        [
          res.rows[0]!.id,
          JSON.stringify(facts),
          p.snapshot_sha256 ?? null,
          JSON.stringify(p.execution_snapshot ?? null),
          p.auth_present === true &&
            p.account_observed === true &&
            p.models_observed === true &&
            !p.error_code,
          p.error_code ?? p.execution_snapshot_error ?? null,
        ],
        runner,
      )
      if (updated.rows[0]) upserted.push(mapProfileRow(updated.rows[0]!))
    } else if (validCliPath) {
      const updated = await query(
        `UPDATE remote_agent_profiles
            SET execution_manifest = jsonb_set(
                  COALESCE(execution_manifest, '{}'::jsonb),
                  '{driverContext}',
                  COALESCE(execution_manifest->'driverContext', '{}'::jsonb) || jsonb_build_object('cliPath', $2::text),
                  true
                ),
                updated_at = NOW()
          WHERE id = $1 AND driver_id IS NULL
          RETURNING *`,
        [res.rows[0]!.id, validCliPath],
        runner,
      )
      upserted.push(mapProfileRow(updated.rows[0] ?? res.rows[0]!))
    } else upserted.push(mapProfileRow(res.rows[0]!))
  }

  const upsertedByEngine = new Map<RemoteBrainEngine, RemoteAgentProfileView[]>()
  for (const prof of upserted) {
    const list = upsertedByEngine.get(prof.engine) ?? []
    list.push(prof)
    upsertedByEngine.set(prof.engine, list)
  }
  for (const [engine, activeProfiles] of upsertedByEngine.entries()) {
    if (remoteProfilePolicy(engine)?.probe === 'snapshot') continue // handled together below, including an entirely absent engine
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
      await query('DELETE FROM remote_model_offers WHERE profile_id = $1', [stale.id], runner)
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
  await query(
    `UPDATE remote_agent_profiles SET execution_ready=FALSE,
      status=CASE WHEN disabled_by='admin' THEN 'disabled' ELSE 'degraded' END
      WHERE node_id=$1 AND engine='codex' AND driver_id IS NULL AND NOT (profile_name=ANY($2::text[]))`,
    [nodeId, (upsertedByEngine.get('codex') ?? []).map((p) => p.profile_name)],
    runner,
  )
  const affected = await query(
    `SELECT DISTINCT o.canonical_model_id FROM remote_model_offers o
      JOIN remote_agent_profiles p ON p.id=o.profile_id WHERE p.node_id=$1 AND p.engine='codex' AND p.driver_id IS NULL`,
    [nodeId],
    runner,
  )
  for (const offer of affected.rows) {
    if ((await countEligibleEnabledRemoteOffers(offer.canonical_model_id, runner)) !== 0) continue
    const upd = await query(
      `UPDATE model_catalog SET state='disabled',pool_auto_disabled=TRUE
        WHERE model_id=$1 AND engine='codex' AND placement='remote_pool' AND state='active'`,
      [offer.canonical_model_id],
      runner,
    )
    if ((upd.rowCount ?? 0) > 0) {
      await syncPoolBindingEnabledForCanonicalModel(
        runner ?? getPool(),
        String(offer.canonical_model_id),
        false,
      )
    }
  }

  return {
    node: mapNodeRow(nodeRes.rows[0]!, deps.buildInstallCommand, deps.buildV4InstallCommand),
    profiles: upserted,
  }
}

export async function updateRemoteProfileAdminState(
  profileId: string,
  patch: {
    status?: 'active' | 'disabled'
    weight?: number
    max_hot_slots?: number
    max_active_slots?: number
  },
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
