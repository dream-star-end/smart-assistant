import { createHash, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { CodexLaneSpec, RemoteCcTarget } from '@openclaude/gateway/cc5-container-runtime'
import { configRegistry } from '../../configRegistry/index.js'
import { getPool } from '../../db/index.js'
import {
  codexExecutionReady,
  codexManifestHash,
  parseCodexExecutionSnapshot,
} from '../codexRemoteProfile.js'
import {
  createRemoteLaneCapacityExhaustedError,
  rankRemotePoolCandidates,
  REMOTE_PROFILE_POLICIES,
  type RemoteAgentNodeView,
  type RemoteAgentProfileView,
  type RemoteLanePlacementResult,
  type RemoteModelOfferView,
} from '../remoteBrainPoolModels.js'
import { assertLegacyTrackNotRetiredTx } from '../remotePool/legacyRetirementRuntime.js'
import { getRemoteCcGatewayPort } from './gatewayPort.js'
import { buildProvisionPacket, CC5_CONTROLLER_PATH, CODEX_CONTROLLER_PATH } from './sshAndKeys.js'

/**
 * P1 seam only: one pool node/profile/offer expressed as the gateway's remote target.
 * Pure mapping — placement, ranking and the binding row stay with the caller (P2). The
 * account directory is `profile_name`, i.e. the same `~/.claude-<name>` host.py selects
 * (`default` is the node's plain login). `knownHostsPath` is the caller's pinned file for
 * this node's `host_key_fp` (see verifyAndMaterializePinnedKnownHosts).
 */
export function remoteCcTargetFromPoolWithDeps(
  deps: { remoteNodeExecKeyDir: (keyId: string, baseKeyDir?: string) => string },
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
  if (node.node_os === 'darwin') {
    throw new Error('REMOTE_LEGACY_DARWIN_UNSUPPORTED')
  }
  const cc = REMOTE_PROFILE_POLICIES.cc
  if (profile.engine !== cc.id || profile.runner_mode !== cc.runner)
    throw new Error('REMOTE_POOL_TARGET_ENGINE_UNSUPPORTED')
  const target = getRemoteCcGatewayPort().defaultRemoteCcTarget({
    user: node.ssh_user,
    keyPath: join(deps.remoteNodeExecKeyDir(node.key_id), 'id_ed25519'),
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

// Count every unproven stop, including 'unknown', only after locking the candidate profiles.
async function readRemoteProfileUsage(
  client: import('pg').PoolClient,
  ids: string[],
): Promise<Map<string, number>> {
  const counts = new Map<string, number>()
  if (ids.length <= 2) {
    for (const id of ids) {
      // sast-ignore: SEC-SAST-UNBOUNDED-LOOP-AWAIT -- At most two scalar lookups for a single profile or pair; larger pools are grouped.
      const used = await client.query<{ profile_used: number }>(
        `SELECT COUNT(*)::int AS profile_used FROM remote_agent_bindings
          WHERE profile_id=$1 AND state<>'released'`,
        [id],
      )
      counts.set(id, Number(used.rows[0]!.profile_used))
    }
  } else {
    const used = await client.query<{ profile_id: string; profile_used: number }>(
      `SELECT profile_id, COUNT(*)::int AS profile_used FROM remote_agent_bindings
        WHERE profile_id = ANY($1::uuid[]) AND state<>'released' GROUP BY profile_id`,
      [ids],
    )
    for (const row of used.rows) counts.set(row.profile_id, Number(row.profile_used))
  }
  return counts
}

export async function placeRemoteLaneWithDeps(
  deps: { remoteNodeExecKeyDir: (keyId: string, baseKeyDir?: string) => string },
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
  const pool = options.pool ?? getPool()
  if (!configRegistry.get<boolean>('remote_pool_execution_enabled')) {
    throw new Error('REMOTE_POOL_EXECUTION_DISABLED')
  }
  // The lane API accepts catalog IDs. As before, missing/legacy input selects CC.
  const policy = input.engine === REMOTE_PROFILE_POLICIES.codex.catalog
    ? REMOTE_PROFILE_POLICIES.codex : REMOTE_PROFILE_POLICIES.cc
  const engine = policy.id
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    await assertLegacyTrackNotRetiredTx(client, 'placement')
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
      `remote-chat:${input.uid}:${input.sessionKey}`,
    ])
    const busy = await client.query(
      `SELECT operation_id FROM remote_agent_bindings
        WHERE uid=$1 AND session_key=$2 AND state<>'released' LIMIT 1`,
      [input.uid, input.sessionKey],
    )
    if (busy.rows.length) throw new Error('REMOTE_LANE_STOP_UNPROVEN')
    const candidates = (
      await client.query(
        `SELECT p.*,p.id AS profile_id,p.node_id,
          o.id AS offer_id,o.upstream_model_id,o.canonical_model_id,
          n.label,n.ssh_host,n.ssh_port,n.ssh_user,n.host_key_fp,n.key_id,n.rtt_ms_p50,n.status AS node_status
        FROM remote_model_offers o JOIN remote_agent_profiles p ON p.id=o.profile_id
        JOIN remote_agent_nodes n ON n.id=p.node_id
        WHERE o.canonical_model_id=$1 AND o.enabled=TRUE AND p.engine=$2
          AND p.runner_mode=$3 AND p.status IN ('active','degraded')
          AND (p.disabled_by IS NULL OR p.disabled_by<>'admin')
          AND n.status IN ('active','degraded') AND (n.disabled_by IS NULL OR n.disabled_by<>'admin')
          AND n.node_os = 'linux'
        ORDER BY n.id,p.id FOR UPDATE OF p`,
        [input.canonicalModel, engine, policy.runner],
      )
    ).rows
    const sticky = (
      await client.query(
        `SELECT operation_id::text,run_id::text,profile_id::text,generation::text,native_session_id
          FROM remote_agent_bindings WHERE uid=$1 AND session_key=$2 AND engine=$3 ORDER BY updated_at DESC LIMIT 1`,
        [input.uid, input.sessionKey, engine],
      )
    ).rows[0]
    const eligible: typeof candidates = []
    const full = new Set<string>()
    const ready = candidates.filter(
      (row) =>
        (!row.node_os || row.node_os === 'linux') &&
        (policy.probe !== 'snapshot' || codexExecutionReady(row)),
    )
    const usage = await readRemoteProfileUsage(
      client,
      ready.map((row) => String(row.profile_id)),
    )
    for (const row of ready) {
      const used = usage.get(String(row.profile_id)) ?? 0
      if (used >= Number(row.max_concurrent_lanes)) full.add(String(row.profile_id))
      else eligible.push(row)
    }
    // A full pool names the profiles whose freed slot would place this chat, preserving structured
    // `code: 'REMOTE_LANE_CAPACITY_EXHAUSTED'` & profile metadata so upstream never collapses sticky-full into RUNNER_CRASHED.
    let row: Record<string, any> | undefined
    if (sticky) {
      const stickyProfileId = String(sticky.profile_id)
      row = eligible.find((r) => String(r.profile_id) === stickyProfileId)
      if (!row) {
        const altIds = eligible.map((r) => String(r.profile_id))
        throw full.has(stickyProfileId)
          ? createRemoteLaneCapacityExhaustedError({
              profiles: [stickyProfileId],
              stickyProfileId,
              eligibleAlternativeProfileIds: altIds,
            })
          : Object.assign(new Error('REMOTE_LANE_PROFILE_UNAVAILABLE'), {
              code: 'REMOTE_LANE_PROFILE_UNAVAILABLE' as const,
              stickyProfileId,
            })
      }
    } else {
      const ranked = rankRemotePoolCandidates(
        eligible.map((r) => ({
          profileId: String(r.profile_id),
          nodeId: String(r.node_id),
          engine: r.engine,
          profileName: r.profile_name,
          weight: Number(r.weight),
          healthScore: Number(r.health_score),
          hotSlots: Number(r.hot_slots),
          activeSlots: Number(r.active_slots),
          maxHotSlots: Number(r.max_hot_slots),
          maxActiveSlots: Number(r.max_concurrent_lanes),
          nodeRttMsP50: r.rtt_ms_p50,
        })),
        `${input.uid}:${input.sessionKey}:${input.canonicalModel}`,
      )
      row = eligible.find((r) => String(r.profile_id) === ranked[0]?.profileId)
      if (!row) {
        throw full.size
          ? createRemoteLaneCapacityExhaustedError({ profiles: [...full] })
          : Object.assign(new Error('NO_ELIGIBLE_REMOTE_PROFILE'), {
              code: 'NO_ELIGIBLE_REMOTE_PROFILE' as const,
            })
      }
    }
    const operationId = sticky?.operation_id ?? randomUUID()
    const runId = sticky?.run_id ?? randomUUID()
    if (policy.fencePendingFinalization && sticky) {
      const pending = await client.query(
        `SELECT 1 FROM request_finalize_journal
          WHERE user_id=$1 AND ctx->>'remoteNativeBillingRecovery'='remote-native-v2'
            AND ctx#>>'{remoteNative,scope,operationId}'=$2 AND state IN ('inflight','finalizing') LIMIT 1`,
        [input.uid, sticky.operation_id],
      )
      if (pending.rows.length) throw new Error('CODEX_BILLING_BOUNDARY_PENDING')
    }
    const generation = sticky ? String(BigInt(sticky.generation) + 1n) : '1'
    const home = `/home/${row.ssh_user}`
    const suffix = `c${operationId.replace(/-/g, '').slice(0, 23)}`
    const execDir = deps.remoteNodeExecKeyDir(String(row.key_id))
    let target: RemoteCcTarget
    let taskRoot: string
    let provisionPacket: Buffer
    let codex: CodexLaneSpec | undefined
    if (policy.probe === 'tmux') {
      target = remoteCcTargetFromPoolWithDeps(
        deps,
        {
          id: String(row.node_id),
          label: String(row.label),
          ssh_host: row.ssh_host,
          ssh_port: row.ssh_port,
          ssh_user: row.ssh_user,
          host_key_fp: row.host_key_fp,
          key_id: row.key_id,
        } as RemoteAgentNodeView,
        {
          id: String(row.profile_id),
          node_id: String(row.node_id),
          engine: policy.id,
          profile_name: row.profile_name,
          runner_mode: policy.runner,
        } as RemoteAgentProfileView,
        {
          id: String(row.offer_id),
          profile_id: String(row.profile_id),
          node_id: String(row.node_id),
          upstream_model_id: row.upstream_model_id,
          canonical_model_id: row.canonical_model_id,
        } as RemoteModelOfferView,
        join(execDir, 'known_hosts'),
      )
      taskRoot = `${home}/oc-agentremote-${suffix}`
      provisionPacket = await (options.packet ?? buildProvisionPacket)({
        controllerPath: options.controllerPath ?? CC5_CONTROLLER_PATH,
        suffix,
        home,
        operationId,
        runId,
      })
    } else {
      const snapshot = parseCodexExecutionSnapshot(row.probe_snapshot.execution_snapshot)
      if (
        snapshot.controllerSha256 !==
        createHash('sha256').update(readFileSync(CODEX_CONTROLLER_PATH)).digest('hex')
      ) {
        throw new Error('CODEX_CONTROLLER_NOT_INSTALLED')
      }
      taskRoot = `${home}/oc-codexremote-${operationId.replace(/-/g, '')}-g${generation}`
      const manifest = {
        version: 1 as const,
        engine: 'codex' as const,
        root: taskRoot,
        operationId,
        runId,
        generation,
        profileId: String(row.profile_name),
        authEpoch: String(row.auth_epoch),
        model: String(row.upstream_model_id),
        nativeThreadId: sticky?.native_session_id ?? null,
        codexHome: `${home}/.oc-remote-codex/profiles/${row.profile_name}/codex-home`,
        controllerSha256: snapshot.controllerSha256,
        cliSha256: snapshot.cliSha256,
        nativeSha256: snapshot.nativeSha256,
      }
      codex = {
        controllerPath: `/opt/openclaude/codex-remote/${snapshot.controllerSha256}/codex-host-controller.py`,
        manifest,
        modelList: snapshot.modelList,
        modelCatalog: snapshot.modelCatalog,
      }
      target = {
        host: row.ssh_host,
        port: row.ssh_port,
        user: row.ssh_user,
        keyPath: join(execDir, 'codex_id_ed25519'),
        knownHostsPath: join(execDir, 'known_hosts'),
        controllerSha256: snapshot.controllerSha256,
        taskRootPrefix: `${home}/oc-codexremote-`,
        upstreamModel: row.upstream_model_id,
      }
      provisionPacket = Buffer.alloc(0) // Codex provisions only after finance admission, with the actual tool catalog.
    }
    await client.query(
      `INSERT INTO remote_agent_bindings
        (operation_id,run_id,uid,container_db_id,docker_id,session_key,node_id,profile_id,canonical_model_id,state,expires_at,
         engine,backend_kind,generation,auth_epoch,manifest_sha256,recovery_spec,remote_start_attempted)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,'preparing',NOW()+INTERVAL '24 hours',$10,$11,$12,$13,$14,$15::jsonb,$16)
        ON CONFLICT(operation_id) DO UPDATE SET container_db_id=EXCLUDED.container_db_id,docker_id=EXCLUDED.docker_id,
          canonical_model_id=EXCLUDED.canonical_model_id,state='preparing',generation=EXCLUDED.generation,
          remote_start_attempted=EXCLUDED.remote_start_attempted,no_host_effect_proven=FALSE,
          expires_at=EXCLUDED.expires_at,auth_epoch=EXCLUDED.auth_epoch,manifest_sha256=EXCLUDED.manifest_sha256,recovery_spec=EXCLUDED.recovery_spec,updated_at=NOW()
        WHERE remote_agent_bindings.state='released'`,
      [
        operationId,
        runId,
        input.uid,
        input.containerDbId,
        input.dockerId,
        input.sessionKey,
        String(row.node_id),
        String(row.profile_id),
        input.canonicalModel,
        engine,
        policy.backend,
        generation,
        codex?.manifest.authEpoch ?? null,
        codex ? codexManifestHash(codex.manifest) : null,
        JSON.stringify({
          version: 1,
          target,
          taskRoot,
          operationId,
          runId,
          generation,
          controllerPath: options.controllerPath ?? CC5_CONTROLLER_PATH,
          ...(codex ? { codex } : {}),
        }),
        policy.startAttemptedAtBind,
      ],
    )
    await client.query('COMMIT')
    return {
      target,
      taskRoot,
      operationId,
      runId,
      provisionPacket,
      nodeId: String(row.node_id),
      profileId: String(row.profile_id),
      generation,
      codex,
    }
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {
      /* preserve placement error */
    })
    throw error
  } finally {
    client.release()
  }
}
