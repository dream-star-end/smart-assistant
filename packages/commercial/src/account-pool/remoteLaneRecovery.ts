/** Privileged, proof-only lane recovery. No provision/launch/input port is reachable here. */
import {
  isValidRemotePythonPath,
  isValidRemoteSshUser,
  normalizeRemoteNodeOs,
  type RemoteNodeOs,
  remoteProfilePolicy,
  resolveRemoteHomeDir,
  resolveRemoteTaskRootPrefix,
} from './remoteBrainPoolModels.js'
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { promisify } from 'node:util'
import type { Pool } from 'pg'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { remoteCcTargetFromPool,remoteNodeExecKeyDir,type RemoteAgentNodeView,type RemoteAgentProfileView,type RemoteModelOfferView } from './remoteBrainPool.js'
import { CodexSshHost, type CodexLaneSpec, type RemoteCcTarget } from '@openclaude/gateway/codex-commissioning'
import type { RemotePoolLaneSpec } from '@openclaude/gateway/remote-pool'
import { recoveryPort } from './remotePool/masterPorts.js'
import { REMOTE_DRIVER_BACKEND, remoteCanonicalSha256 } from '@openclaude/protocol'
const exec = promisify(execFile)
const need = (ok: unknown): void => { if (!ok) throw new Error('REMOTE_LANE_RECOVERY_UNPROVEN') }
const LEGACY_CC_CONTROLLER_SUFFIX = '/scripts/agent-remote/cc5-host-controller.py'
export function resolveLegacyCcControllerPath(
  frozenPath: string,
  fallbackPath = fileURLToPath(new URL('../../../../scripts/agent-remote/cc5-host-controller.py', import.meta.url)),
): string {
  if (existsSync(frozenPath)) return frozenPath
  return frozenPath.endsWith(LEGACY_CC_CONTROLLER_SUFFIX) ? fallbackPath : frozenPath
}
interface RecoverySpec {
  version: 1; operationId: string; runId: string; generation: string; taskRoot: string
  target: RemoteCcTarget; controllerPath: string; codex?: CodexLaneSpec
}
interface DriverRecoverySpec {
  version: 4; operationId: string; runId: string; generation: string
  sshTarget: RemoteCcTarget; spec: RemotePoolLaneSpec
}
interface RecoveryProofFixtures {
  proveLocal?: typeof proveRemoteLaneContainerStopped
  proveRemote?: (spec: RecoverySpec) => Promise<void | { noHostEffect: boolean }>
  proveRemoteV4?: (spec: DriverRecoverySpec) => Promise<{ remoteStopped: true; noHostEffect?: boolean }>
  spawnLegacyCodexSsh?: ConstructorParameters<typeof CodexSshHost>[2]
}
/** A responsive Docker daemon and complete immutable ID, not a name, establish local process absence. */
export async function proveRemoteLaneContainerStopped(dockerId: string): Promise<void> {
  need(/^[a-f0-9]{64}$/.test(dockerId))
  const { stdout } = await exec('/usr/bin/docker',['container','ls','--all','--no-trunc','--format','{{.ID}}'],{timeout:15000,maxBuffer:4*1024*1024})
  const ids = stdout.trim().split('\n').filter(Boolean)
  need(ids.every(id => /^[a-f0-9]{64}$/.test(id)))
  if (!ids.includes(dockerId)) return // Removed containers cannot have a live Docker-managed process.
  const result = await exec('/usr/bin/docker',['container','inspect',dockerId],{timeout:15000,maxBuffer:4*1024*1024})
  const rows = JSON.parse(result.stdout)
  need(rows.length === 1 && rows[0].Id === dockerId && rows[0].State.Running === false && rows[0].State.Restarting === false
    && rows[0].State.Pid === 0 && ['exited','dead','created'].includes(rows[0].State.Status))
}
export async function reconcileRemoteLane(pool: Pick<Pool, 'query'>, operationId: string, generation: string,
  fixtures: RecoveryProofFixtures = {},
  // Automatic recovery pins the exact v4 row and rechecks eligibility in a short
  // transaction on this connection AFTER both external proofs, never during SSH.
  automaticV4?: { rowVersion: string; beforeRelease: () => Promise<void> }): Promise<void> {
  need(/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(operationId) && /^[1-9][0-9]{0,15}$/.test(generation))
  const readBinding = automaticV4
    ? 'SELECT *, xmin::text AS row_version FROM remote_agent_bindings WHERE operation_id=$1 AND generation=$2'
    : 'SELECT * FROM remote_agent_bindings WHERE operation_id=$1 AND generation=$2'
  const row = (await pool.query(readBinding,[operationId,generation])).rows[0]
  need(row)
  if (automaticV4) need(row.remote_protocol_version === 4 && row.row_version === automaticV4.rowVersion)
  if (row.state === 'released') return
  // Detect any v4 marker before the legacy Codex no-start shortcut. Mixed/corrupt encodings
  // must not fall back to legacy recovery or reconstruct a different root from today's profile.
  if (row.remote_protocol_version === 4 || row.backend_kind === REMOTE_DRIVER_BACKEND || row.recovery_spec?.version === 4) {
    const recovery = row.recovery_spec as DriverRecoverySpec
    need(row.remote_protocol_version === 4 && row.backend_kind === REMOTE_DRIVER_BACKEND && recovery?.version === 4
      && recovery.operationId === operationId && recovery.generation === generation && recovery.runId === row.run_id)
    const spec = recovery.spec
    const manifest = spec?.manifest
    const target = recovery.sshTarget
    need(manifest?.version === 4 && target && /^[a-f0-9]{64}$/.test(row.docker_id)
      && manifest.operationId === operationId && manifest.runId === row.run_id && manifest.generation === generation
      && manifest.driverId === row.driver_id && manifest.engineId === row.engine_id && manifest.authEpoch === row.auth_epoch
      && manifest.driverDigest === row.driver_digest && manifest.coreDigest === row.core_digest
      && remoteCanonicalSha256(manifest) === row.manifest_sha256)
    // Same deterministic production root as placement. Use the frozen bundle/target, never
    // the current registry or profile: upgrades and auth drift must not prevent an old stop.
    // Historical Linux recovery_spec rows omit nodeOs/homeDir/pythonPath and default cleanly to Linux.
    let nodeOs: RemoteNodeOs
    let prefix: string
    try {
      nodeOs = normalizeRemoteNodeOs(target.nodeOs)
      need(
        /^[a-z0-9][a-z0-9_-]{0,31}$/.test(manifest.driverId) &&
          isValidRemoteSshUser(target.user, nodeOs) &&
          isValidRemotePythonPath(target.pythonPath ?? '/usr/bin/python3', nodeOs),
      )
      prefix = resolveRemoteTaskRootPrefix(target.user, nodeOs, target.homeDir)
    } catch {
      throw new Error('REMOTE_LANE_RECOVERY_UNPROVEN')
    }
    const root = `${prefix}${manifest.driverId.replaceAll('_', '-').slice(0, 12)}-${operationId.replaceAll('-', '').slice(0, 24)}-g${generation}`
    need(target.taskRootPrefix === prefix && manifest.root === root && target.upstreamModel === manifest.model
      && /^[a-f0-9]{64}$/.test(spec.controllerSha256) && target.controllerSha256 === spec.controllerSha256
      && spec.controllerPath === `/opt/openclaude/remote-driver/${spec.controllerSha256}/core/controller.py`)
    const frozenSpec = JSON.stringify(recovery)
    // Deliberately require both proofs even when remote_start_attempted=false. No local
    // live relay may outlast release, and this branch never provisions/launches/submits.
    await (fixtures.proveLocal ?? proveRemoteLaneContainerStopped)(row.docker_id)
    const proof = fixtures.proveRemoteV4
      ? await fixtures.proveRemoteV4(recovery)
      : await recoveryPort.get().stopDriver(target, spec)
    need(proof?.remoteStopped === true)
    await automaticV4?.beforeRelease()
    const updated = await pool.query(`UPDATE remote_agent_bindings
      SET state='released',no_host_effect_proven=$7,updated_at=NOW()
      WHERE operation_id=$1 AND generation=$2 AND docker_id=$3 AND run_id=$4
        AND manifest_sha256=$5 AND recovery_spec=$6::jsonb AND state<>'released'
        AND remote_protocol_version=4 AND backend_kind=$8
        AND driver_id=$9 AND engine_id=$10 AND driver_digest=$11 AND core_digest=$12 AND auth_epoch=$13`,
    [operationId,generation,row.docker_id,row.run_id,row.manifest_sha256,frozenSpec,proof.noHostEffect === true,
      REMOTE_DRIVER_BACKEND,row.driver_id,row.engine_id,row.driver_digest,row.core_digest,row.auth_epoch])
    need(updated.rowCount === 1)
    return // Capacity only. Native pending owner, journals, receipts and balances remain untouched.
  }
  // Only the legacy placement policies have a recoverable backend. Unknown
  // and probe-only profiles cannot borrow the no-start or CC fallback paths.
  const profile = remoteProfilePolicy(row.engine)
  const legacyBackend = profile && 'backend' in profile ? profile.backend : undefined
  const codexLane = legacyBackend === 'codex-app-server-v1'
  const ccLane = legacyBackend === 'cc5-interactive-v1'
  if (codexLane && row.remote_start_attempted === false) {
    // This CAS fences a live old relay too: its before-provision CAS must see state=running.
    const released = await pool.query(`UPDATE remote_agent_bindings SET state='released',updated_at=NOW()
      WHERE operation_id=$1 AND generation=$2 AND engine='codex' AND state<>'released' AND remote_start_attempted=FALSE`,
    [operationId,generation])
    need(released.rowCount === 1)
    return // no node root nor local tool effect can exist before remote start
  }
  let spec = row.recovery_spec as RecoverySpec
  if (!spec && ccLane) {
    // 0333 CC lanes used this exact deterministic task-root scheme and immutable node/profile IDs.
    // Reconstruct only this legacy format, then still require both independent stop proofs.
    const legacy = (await pool.query(`SELECT n.*,p.id AS profile_id,p.profile_name,p.engine,p.runner_mode
      FROM remote_agent_nodes n JOIN remote_agent_profiles p ON p.node_id=n.id
      WHERE n.id=$1 AND p.id=$2 AND p.engine='cc' AND p.runner_mode='interactive'`,[row.node_id,row.profile_id])).rows[0]
    need(legacy)
    const target = remoteCcTargetFromPool(legacy as RemoteAgentNodeView,
      {id:legacy.profile_id,node_id:legacy.id,engine:'cc',runner_mode:'interactive',profile_name:legacy.profile_name} as RemoteAgentProfileView,
      {profile_id:legacy.profile_id,canonical_model_id:row.canonical_model_id,
        upstream_model_id:row.canonical_model_id.replace(/-remote$/,'')} as RemoteModelOfferView,
      join(remoteNodeExecKeyDir(legacy.key_id),'known_hosts'))
    const legacyNodeOs = normalizeRemoteNodeOs(legacy.node_os)
    const legacyHome = resolveRemoteHomeDir(String(legacy.ssh_user), legacyNodeOs, legacy.home_dir)
    spec={version:1,target,operationId,runId:row.run_id,generation,
      taskRoot:`${legacyHome}/oc-agentremote-c${operationId.replaceAll('-','').slice(0,23)}`,
      controllerPath:fileURLToPath(new URL('../../../../scripts/agent-remote/cc5-host-controller.py',import.meta.url))}
    const saved = await pool.query(`UPDATE remote_agent_bindings SET recovery_spec=$3::jsonb
      WHERE operation_id=$1 AND generation=$2 AND recovery_spec IS NULL`,[operationId,generation,JSON.stringify(spec)])
    need(saved.rowCount === 1)
  }
  need(spec?.version === 1 && spec.operationId === operationId && spec.generation === generation && spec.runId === row.run_id)
  await (fixtures.proveLocal ?? proveRemoteLaneContainerStopped)(row.docker_id)
  let noHostEffect = false
  if (fixtures.proveRemote) noHostEffect = (await fixtures.proveRemote(spec))?.noHostEffect === true
  else if (codexLane) {
    need(spec.codex && spec.codex.manifest.operationId === operationId && spec.codex.manifest.generation === generation
      && spec.codex.manifest.runId === spec.runId && spec.codex.manifest.root === spec.taskRoot)
    noHostEffect = (await new CodexSshHost(spec.target,spec.codex!,fixtures.spawnLegacyCodexSsh,true).stop()).noHostEffect === true
  } else {
    need(ccLane && !spec.codex)
    await recoveryPort.get().stopLegacyCc({ target:spec.target,taskRoot:spec.taskRoot,operationId,runId:spec.runId,
      controllerPath:resolveLegacyCcControllerPath(spec.controllerPath),toolSocketPath:'/run/oc-remote-recovery-unused.sock' })
  }
  const updated = await pool.query(`UPDATE remote_agent_bindings SET state='released',no_host_effect_proven=$5,updated_at=NOW()
    WHERE operation_id=$1 AND generation=$2 AND docker_id=$3 AND recovery_spec=$4::jsonb AND state<>'released'`,
  [operationId,generation,row.docker_id,JSON.stringify(spec),codexLane && noHostEffect])
  need(updated.rowCount === 1)
  // Capacity only: never clear native pending_request_id or fabricate a terminal/zero receipt.
}
/** A full pool first reclaims this user's lanes left by an earlier container, each by its own stop proof. */
export async function reconcileStaleContainerLanes(pool: Pool, uid: number, liveDockerId: string, fixtures: RecoveryProofFixtures = {}): Promise<number> {
  const rows = (await pool.query(`SELECT operation_id::text,generation::text FROM remote_agent_bindings
    WHERE uid=$1 AND docker_id<>$2 AND state<>'released'`,[uid,liveDockerId])).rows
  let released = 0
  for (const row of rows) {
    try { await reconcileRemoteLane(pool,row.operation_id,row.generation,fixtures); released++ }
    catch { /* A container that may still run keeps its slot. */ }
  }
  return released
}
/** Used on a new-container/master placement miss; a live old container remains fenced. */
export async function reconcileRemoteChat(pool: Pool, uid: number, sessionKey: string, fixtures: RecoveryProofFixtures = {}): Promise<void> {
  const rows = (await pool.query(`SELECT operation_id::text,generation::text FROM remote_agent_bindings
    WHERE uid=$1 AND session_key=$2 AND state<>'released'`,[uid,sessionKey])).rows
  for (const row of rows) await reconcileRemoteLane(pool,row.operation_id,row.generation,fixtures)
}
