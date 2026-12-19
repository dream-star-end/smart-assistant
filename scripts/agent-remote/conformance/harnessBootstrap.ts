/**
 * Conformance database/Redis provisioning, target & peer profile probing/seeding,
 * and model catalog + authority keyring setup (`OCV5-749`).
 */
import assert from 'node:assert/strict'
import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { generateKeyPairSync, randomUUID } from 'node:crypto'
import { join } from 'node:path'
import {
  type AuthorityKeyring,
  REMOTE_DRIVER_PROTOCOL_VERSION,
  type RemoteProbeSnapshot,
} from '@openclaude/protocol'
import { Redis } from 'ioredis'
import { Client, Pool } from 'pg'
import { remoteNodeExecKeyDir } from '../../../packages/commercial/src/account-pool/remoteBrainPool.js'
import {
  type RemoteDriverRegistryEntry,
  claimDriverVerificationRun,
  completeDriverVerificationRun,
  computeProbeFingerprintTs,
  legacyProfileEngineForAuthority,
  recordDriverProbeSnapshot,
} from '../../../packages/commercial/src/account-pool/remotePool/index.js'
import {
  type ModelCatalogEntry,
  ModelCatalogSnapshot,
} from '../../../packages/commercial/src/billing/modelCatalog.js'
import { wrapIoredisForPreCheck } from '../../../packages/commercial/src/billing/preCheck.js'
import { closePool, setPoolOverride } from '../../../packages/commercial/src/db/index.js'
import { runMigrations } from '../../../packages/commercial/src/db/migrate.js'
import {
  type DriverWorkerClient,
  type RemotePoolLaneSpec,
  RemotePoolSshHost,
} from '../../../packages/gateway/src/remotePool/index.js'
import { type DriverSandboxPrepared, prepareDriverSandbox } from './fixtures.js'
import { CONTROLLER_PATH, MCP_CLIENT_PATH } from './harnessRemoteFs.js'
import { type ConformanceMode, type LiveNodeConfig, PRICING_RATES } from './types.js'

export interface ConformanceDbAndRedis {
  readonly pool: Pool
  readonly redisClient: Redis
  readonly preCheckRedis: ReturnType<typeof wrapIoredisForPreCheck>
  readonly dedicatedDbName: string
  readonly adminExec: (sql: string) => Promise<void>
}

export async function setupConformanceDatabaseAndRedis(): Promise<ConformanceDbAndRedis> {
  const baseDbUrl = process.env.TEST_DATABASE_URL
  assert.ok(
    baseDbUrl && new URL(baseDbUrl).pathname.endsWith('_test'),
    'Conformance runner requires isolated TEST_DATABASE_URL ending with _test',
  )
  const redisUrl = process.env.TEST_REDIS_URL ?? 'redis://127.0.0.1:56379'
  const redisClient = new Redis(redisUrl, { maxRetriesPerRequest: 2, lazyConnect: true })
  await redisClient.connect()
  assert.equal(await redisClient.ping(), 'PONG', 'Real Redis must be reachable for conformance')
  const preCheckRedis = wrapIoredisForPreCheck(redisClient)

  const templateDbName = 'oc_remote_conf_tmpl_v4_test'
  const dedicatedDbName = `oc_remote_conf_${randomUUID().replaceAll('-', '').slice(0, 12)}_test`

  const admin = new Client({ connectionString: baseDbUrl, connectionTimeoutMillis: 3000 })
  await admin.connect()
  try {
    await admin.query('SELECT pg_advisory_lock(7490339)')
    try {
      const exists = await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [
        templateDbName,
      ])
      if (exists.rowCount === 0) {
        await admin.query(`CREATE DATABASE ${templateDbName} TEMPLATE template0`)
        const tmplUrl = new URL(baseDbUrl)
        tmplUrl.pathname = `/${templateDbName}`
        const tmplPool = new Pool({ connectionString: tmplUrl.toString(), max: 2 })
        tmplPool.on('error', () => undefined)
        setPoolOverride(tmplPool)
        await runMigrations({ allowUnmanagedForTest: true })
        await closePool()
      }
      await admin.query(
        'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()',
        [templateDbName],
      )
      await admin.query(`DROP DATABASE IF EXISTS ${dedicatedDbName}`)
      await admin.query(`CREATE DATABASE ${dedicatedDbName} TEMPLATE ${templateDbName}`)
    } finally {
      await Promise.allSettled([admin.query('SELECT pg_advisory_unlock(7490339)')])
    }
  } finally {
    await Promise.allSettled([admin.end()])
  }

  const adminExec = async (sql: string) => {
    const conn = new Client({ connectionString: baseDbUrl, connectionTimeoutMillis: 3000 })
    await conn.connect()
    try {
      await conn.query(sql)
    } finally {
      await Promise.allSettled([conn.end()])
    }
  }

  const dedicatedUrlObj = new URL(baseDbUrl)
  dedicatedUrlObj.pathname = `/${dedicatedDbName}`
  const pool = new Pool({
    connectionString: dedicatedUrlObj.toString(),
    max: 12,
    connectionTimeoutMillis: 3000,
  })
  pool.on('error', () => undefined)
  assert.equal((await pool.query('SELECT current_database() AS db')).rows[0].db, dedicatedDbName)
  setPoolOverride(pool)
  await runMigrations({ allowUnmanagedForTest: true })
  const v4Table = await pool.query(
    `SELECT to_regclass('public.remote_driver_verification_runs') AS rel`,
  )
  assert.ok(v4Table.rows[0]?.rel, 'Migration 0339_remote_driver_core_v4 must be applied')

  return { pool, redisClient, preCheckRedis, dedicatedDbName, adminExec }
}

export interface SeededConformanceProfiles {
  readonly uid: string
  readonly nodeId: string
  readonly profileId: string
  readonly peerDriverId: string
  readonly peerReg: RemoteDriverRegistryEntry
  readonly peerPrep: DriverSandboxPrepared
  readonly peerProfileId: string
  readonly faultCanonicalModel: string
  readonly faultPeerCanonicalModel: string
  readonly faultUpstreamModel: string
  readonly expectedPolicySha256: string
  readonly probedSnapshot: RemoteProbeSnapshot
  readonly probeFingerprint: string
  readonly liveDriverContextBase: Record<string, unknown>
}

export async function probeAndSeedProfiles(input: {
  readonly mode: ConformanceMode
  readonly driverId: string
  readonly registryPath?: string
  readonly regMap: ReadonlyMap<string, RemoteDriverRegistryEntry>
  readonly reg: RemoteDriverRegistryEntry
  readonly pool: Pool
  readonly sandbox: string
  readonly worker: DriverWorkerClient
  readonly sandboxInitPrep: DriverSandboxPrepared
  readonly bridgeBundle?: { bridgeSha256: string; bridgeFiles: Record<string, string> }
  readonly liveCfg?: LiveNodeConfig
  readonly spawnLiveSsh?: (args: string[]) => ChildProcessWithoutNullStreams
  readonly baseNodeEnv: Record<string, string>
  readonly createdRemoteRoots: Set<string>
  readonly canonicalModel: string
  readonly upstreamModel: string
  readonly profileName: string
  readonly authEpoch: string
  readonly sshUser: string
  readonly sshPort: number
  readonly targetHost: string
}): Promise<SeededConformanceProfiles> {
  const {
    mode,
    driverId,
    registryPath,
    regMap,
    reg,
    pool,
    sandbox,
    worker,
    sandboxInitPrep,
    bridgeBundle,
    liveCfg,
    spawnLiveSsh,
    baseNodeEnv,
    createdRemoteRoots,
    canonicalModel,
    upstreamModel,
    profileName,
    authEpoch,
    sshUser,
    sshPort,
    targetHost,
  } = input

  const liveProbeContext: Record<string, unknown> =
    mode === 'live-node'
      ? {
          ...liveCfg!.probeContext,
          ...(bridgeBundle ? { bridgeSha256: bridgeBundle.bridgeSha256 } : {}),
        }
      : sandboxInitPrep.probeContext

  const liveDriverContextBase: Record<string, unknown> =
    mode === 'live-node'
      ? {
          ...liveCfg!.driverContext,
          ...(bridgeBundle ? { bridgeFiles: bridgeBundle.bridgeFiles } : {}),
        }
      : sandboxInitPrep.driverContext

  const probeRoot =
    mode === 'live-node'
      ? `/home/${sshUser}/oc-remotedrv-probe-${randomUUID().replaceAll('-', '').slice(0, 20)}`
      : join(sandbox, 'run-init-probe')
  if (mode === 'live-node') {
    createdRemoteRoots.add(probeRoot)
  }

  const liveControllerPath = `/opt/openclaude/remote-driver/${reg.controllerSha256}/core/controller.py`
  const bootstrapSpec: RemotePoolLaneSpec = {
    controllerPath: mode === 'live-node' ? liveControllerPath : CONTROLLER_PATH,
    controllerSha256: reg.controllerSha256,
    ...(mode === 'sandbox' && registryPath ? { registryPath } : {}),
    manifest: {
      version: REMOTE_DRIVER_PROTOCOL_VERSION,
      root: probeRoot,
      driverId: reg.driverId,
      engineId: reg.engineId,
      operationId: randomUUID(),
      runId: randomUUID(),
      generation: '1',
      profileId: profileName,
      authEpoch,
      model: upstreamModel,
      driverDigest: reg.driverDigest,
      coreDigest: reg.coreDigest,
    },
    driverContext: liveDriverContextBase,
    verifiedProbe: {
      schemaVersion: REMOTE_DRIVER_PROTOCOL_VERSION,
      engineId: reg.engineId,
      driverId: reg.driverId,
      driverVersion: reg.driverVersion,
      source: 'bootstrap:conformance',
      freshness: 'cli-observed',
      authPresent: true,
      accountObserved: true,
      cliVersion: '0.0.0',
      cliSha256: 'a'.repeat(64),
      models: [
        {
          upstreamModelId: upstreamModel,
          displayName: upstreamModel,
          supportedEfforts: ['low', 'medium', 'high'],
          defaultEffort: 'medium',
          supportsAdaptiveThinking: true,
          supportsVision: true,
        },
      ],
      rawResponseSha256: 'b'.repeat(64),
      observedAt: new Date().toISOString(),
    },
  }

  const probeHost =
    mode === 'live-node'
      ? (() => {
          const execDir = remoteNodeExecKeyDir(liveCfg!.keyId)
          return RemotePoolSshHost.forSshTarget(
            {
              host: liveCfg!.sshHost,
              port: sshPort,
              user: sshUser,
              keyPath: join(execDir, `v4_${reg.driverId}_id_ed25519`),
              knownHostsPath: join(execDir, 'known_hosts'),
              controllerSha256: reg.controllerSha256,
              taskRootPrefix: `/home/${sshUser}/oc-remotedrv-`,
              upstreamModel,
            },
            bootstrapSpec,
            spawnLiveSsh,
          )
        })()
      : RemotePoolSshHost.forLocalSandbox(bootstrapSpec, baseNodeEnv)

  const probed = await probeHost.probe(liveProbeContext, probeRoot)
  assert.ok(
    probed.snapshot.models.some((m) => m.upstreamModelId === upstreamModel),
    `Live/probed snapshot models [${probed.snapshot.models.map((m) => m.upstreamModelId).join(',')}] must include '${upstreamModel}'`,
  )

  const policySampleCtx =
    mode === 'live-node'
      ? {
          ...sandboxInitPrep.driverContext,
          ...(bridgeBundle ? { bridgeFiles: bridgeBundle.bridgeFiles } : {}),
          bridgeMode: undefined,
          root: join(sandbox, 'run-policy-sample'),
          model: upstreamModel,
          operationId: randomUUID(),
          mcpClientPath: MCP_CLIENT_PATH,
          tools: {
            tools: [{ name: 'Write', description: 'Write file', inputSchema: { type: 'object' } }],
          },
        }
      : {
          ...sandboxInitPrep.driverContext,
          root: join(sandbox, 'run-policy-sample'),
          model: upstreamModel,
          operationId: randomUUID(),
          mcpClientPath: MCP_CLIENT_PATH,
          tools: {
            tools: [{ name: 'Write', description: 'Write file', inputSchema: { type: 'object' } }],
          },
        }
  const specSample = await worker.launchSpec(driverId, policySampleCtx, probed.snapshot)
  const expectedPolicySha256 = String(specSample.policySha256 ?? probed.snapshot.rawResponseSha256)
  assert.equal(
    computeProbeFingerprintTs(probed.snapshot, {
      driverDigest: probed.driverDigest,
      coreDigest: probed.coreDigest,
      policySha256: expectedPolicySha256,
    }),
    probed.probeFingerprint,
    'TS and Python probe fingerprints must be byte-identical',
  )

  const uid = (
    await pool.query(
      `INSERT INTO users (email, password_hash, credits)
       VALUES ($1, 'conformance-only', 100000000000)
       RETURNING id::text`,
      [`conf-${driverId}-${randomUUID().slice(0, 8)}@example.test`],
    )
  ).rows[0].id

  await pool.query(
    `INSERT INTO agent_containers (id, user_id, secret_hash)
     VALUES (7, $1, $2)`,
    [uid, Buffer.alloc(32, 7)],
  )

  const nodeId = (
    await pool.query(
      `INSERT INTO remote_agent_nodes
         (label, ssh_host, ssh_port, ssh_user, host_key_fp, key_id, controller_sha256, status)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'active')
       RETURNING id::text`,
      [
        mode === 'live-node' ? `live-${driverId}-node` : 'conf-node-1',
        targetHost,
        sshPort,
        sshUser,
        liveCfg?.hostKeyFp ?? 'SHA256:conftest',
        liveCfg?.keyId ?? 'confkey',
        reg.controllerSha256,
      ],
    )
  ).rows[0].id

  const legacyProfileEngine = legacyProfileEngineForAuthority(reg.authorityEngine)
  const profileId = (
    await pool.query(
      `INSERT INTO remote_agent_profiles
         (node_id, engine, driver_id, engine_id, profile_name, account_fingerprint, runner_mode, auth_epoch, max_concurrent_lanes)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 5)
       RETURNING id::text`,
      [
        nodeId,
        legacyProfileEngine,
        reg.driverId,
        reg.engineId,
        profileName,
        `fp-${profileName}`,
        reg.runnerMode,
        authEpoch,
      ],
    )
  ).rows[0].id

  await pool.query(
    `INSERT INTO remote_model_offers
       (profile_id, upstream_model_id, canonical_model_id, base_display_name)
     VALUES ($1, $2, $3, $4)`,
    [profileId, upstreamModel, canonicalModel, upstreamModel],
  )

  const verifySeededProfile = async (pid: string, snap: RemoteProbeSnapshot, polSha: string) => {
    const r = await recordDriverProbeSnapshot(pool, {
      profileId: pid,
      snapshot: snap,
      policySha256: polSha,
      registryPath,
    })
    assert.ok(r.verificationRunId)
    const c = await claimDriverVerificationRun(pool, {
      leaseOwner: `conformance-init-${pid}`,
      profileId: pid,
    })
    assert.ok(c)
    const v = await completeDriverVerificationRun(pool, {
      runId: c.id,
      leaseOwner: `conformance-init-${pid}`,
      outcome: 'passed',
      evidenceDigest: r.fingerprint,
      registryPath,
    })
    assert.equal(v.executionReadyRestored, true)
  }

  await verifySeededProfile(profileId, probed.snapshot, expectedPolicySha256)

  const faultCanonicalModel =
    mode === 'live-node'
      ? `${canonicalModel.replace(/-remote$/, '')}-faultsbx-remote`
      : canonicalModel
  const faultUpstreamModel = sandboxInitPrep.upstreamModel
  let faultNodeId: string | undefined
  if (mode === 'live-node') {
    const sbxProbeRoot = join(sandbox, 'run-faultsbx-probe')
    const sbxBootstrap: RemotePoolLaneSpec = {
      ...bootstrapSpec,
      controllerPath: CONTROLLER_PATH,
      ...(registryPath ? { registryPath } : {}),
      manifest: {
        ...bootstrapSpec.manifest,
        root: sbxProbeRoot,
        profileId: `${driverId.replaceAll('_', '-')}-fault-sbx`,
        authEpoch: `epoch-fault-${driverId.replaceAll('_', '-')}`,
        model: faultUpstreamModel,
      },
      driverContext: sandboxInitPrep.driverContext,
    }
    const sbxProbed = await RemotePoolSshHost.forLocalSandbox(sbxBootstrap, baseNodeEnv).probe(
      sandboxInitPrep.probeContext,
      sbxProbeRoot,
    )
    faultNodeId = (
      await pool.query(
        `INSERT INTO remote_agent_nodes
           (label, ssh_host, ssh_user, host_key_fp, key_id, controller_sha256, status)
         VALUES ('fault-sbx-node', '127.0.0.1', 'box', 'SHA256:faultsbx', 'faultkey', $1, 'active')
         RETURNING id::text`,
        [reg.controllerSha256],
      )
    ).rows[0].id
    const faultProfileId = (
      await pool.query(
        `INSERT INTO remote_agent_profiles
           (node_id, engine, driver_id, engine_id, profile_name, account_fingerprint, runner_mode, auth_epoch, max_concurrent_lanes)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 5)
         RETURNING id::text`,
        [
          faultNodeId,
          legacyProfileEngine,
          reg.driverId,
          reg.engineId,
          `${driverId.replaceAll('_', '-')}-fault-sbx`,
          `fp-fault-${driverId}`,
          reg.runnerMode,
          `epoch-fault-${driverId.replaceAll('_', '-')}`,
        ],
      )
    ).rows[0].id
    await pool.query(
      `INSERT INTO remote_model_offers
         (profile_id, upstream_model_id, canonical_model_id, base_display_name)
       VALUES ($1, $2, $3, $4)`,
      [faultProfileId, faultUpstreamModel, faultCanonicalModel, faultUpstreamModel],
    )
    await verifySeededProfile(faultProfileId, sbxProbed.snapshot, expectedPolicySha256)
  }

  const peerDriverId = reg.engineId === 'codex' ? 'cc' : 'codex'
  const peerReg = regMap.get(peerDriverId)!
  const peerPrep = prepareDriverSandbox(peerDriverId, sandbox, 99)
  const peerProbeRoot = join(sandbox, 'run-peer-probe')
  const peerBootstrap: RemotePoolLaneSpec = {
    ...bootstrapSpec,
    controllerPath: CONTROLLER_PATH,
    manifest: {
      ...bootstrapSpec.manifest,
      root: peerProbeRoot,
      driverId: peerReg.driverId,
      engineId: peerReg.engineId,
      profileId: `peer-${peerDriverId}-1`,
      authEpoch: `epoch-peer-${peerDriverId}`,
      model: peerPrep.upstreamModel,
      driverDigest: peerReg.driverDigest,
      coreDigest: peerReg.coreDigest,
    },
    driverContext: peerPrep.driverContext,
  }
  const peerProbed = await RemotePoolSshHost.forLocalSandbox(peerBootstrap, baseNodeEnv).probe(
    peerPrep.probeContext,
    peerProbeRoot,
  )
  const peerSpecSample = await worker.launchSpec(
    peerDriverId,
    {
      ...peerPrep.driverContext,
      root: join(sandbox, 'run-peer-policy'),
      model: peerPrep.upstreamModel,
      operationId: randomUUID(),
      mcpClientPath: MCP_CLIENT_PATH,
      tools: {
        tools: [{ name: 'Write', description: 'Write file', inputSchema: { type: 'object' } }],
      },
    },
    peerProbed.snapshot,
  )
  const peerPolicySha = String(peerSpecSample.policySha256 ?? peerProbed.snapshot.rawResponseSha256)
  const peerLegacyEngine = legacyProfileEngineForAuthority(peerReg.authorityEngine)
  const peerProfileId = (
    await pool.query(
      `INSERT INTO remote_agent_profiles
         (node_id, engine, driver_id, engine_id, profile_name, account_fingerprint, runner_mode, auth_epoch, max_concurrent_lanes)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 5)
       RETURNING id::text`,
      [
        nodeId,
        peerLegacyEngine,
        peerReg.driverId,
        peerReg.engineId,
        `peer-${peerDriverId}-1`,
        `fp-peer-${peerDriverId}`,
        peerReg.runnerMode,
        `epoch-peer-${peerDriverId}`,
      ],
    )
  ).rows[0].id
  await pool.query(
    `INSERT INTO remote_model_offers
       (profile_id, upstream_model_id, canonical_model_id, base_display_name)
     VALUES ($1, $2, $3, $4)`,
    [peerProfileId, peerPrep.upstreamModel, peerPrep.canonicalModel, peerPrep.upstreamModel],
  )
  await verifySeededProfile(peerProfileId, peerProbed.snapshot, peerPolicySha)

  const faultPeerCanonicalModel =
    mode === 'live-node'
      ? `${peerPrep.canonicalModel.replace(/-remote$/, '')}-faultsbx-remote`
      : peerPrep.canonicalModel
  if (mode === 'live-node' && faultNodeId) {
    const faultPeerProfileId = (
      await pool.query(
        `INSERT INTO remote_agent_profiles
           (node_id, engine, driver_id, engine_id, profile_name, account_fingerprint, runner_mode, auth_epoch, max_concurrent_lanes)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 5)
         RETURNING id::text`,
        [
          faultNodeId,
          peerLegacyEngine,
          peerReg.driverId,
          peerReg.engineId,
          `peer-${peerDriverId}-fault-sbx`,
          `fp-fault-peer-${peerDriverId}`,
          peerReg.runnerMode,
          `epoch-fault-peer-${peerDriverId}`,
        ],
      )
    ).rows[0].id
    await pool.query(
      `INSERT INTO remote_model_offers
         (profile_id, upstream_model_id, canonical_model_id, base_display_name)
       VALUES ($1, $2, $3, $4)`,
      [faultPeerProfileId, peerPrep.upstreamModel, faultPeerCanonicalModel, peerPrep.upstreamModel],
    )
    await verifySeededProfile(faultPeerProfileId, peerProbed.snapshot, peerPolicySha)
  }

  return {
    uid,
    nodeId,
    profileId,
    peerDriverId,
    peerReg,
    peerPrep,
    peerProfileId,
    faultCanonicalModel,
    faultPeerCanonicalModel,
    faultUpstreamModel,
    expectedPolicySha256,
    probedSnapshot: probed.snapshot,
    probeFingerprint: probed.probeFingerprint,
    liveDriverContextBase,
  }
}

export function buildConformanceCatalogAndKeys(input: {
  readonly mode: ConformanceMode
  readonly reg: RemoteDriverRegistryEntry
  readonly peerReg: RemoteDriverRegistryEntry
  readonly canonicalModel: string
  readonly upstreamModel: string
  readonly peerPrep: DriverSandboxPrepared
  readonly faultCanonicalModel: string
  readonly faultUpstreamModel: string
  readonly faultPeerCanonicalModel: string
}) {
  const {
    mode,
    reg,
    peerReg,
    canonicalModel,
    upstreamModel,
    peerPrep,
    faultCanonicalModel,
    faultUpstreamModel,
    faultPeerCanonicalModel,
  } = input

  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  const keyId = 'mak1_conf_v4_0001'
  const keys: AuthorityKeyring = new Map([
    [keyId, new Uint8Array(Buffer.from(publicKey.export({ format: 'jwk' }).x!, 'base64url'))],
  ])
  const baseCap = {
    supportsVision: true,
    reasoning: {
      supported: ['low', 'medium', 'high'] as const,
      codexModelDefault: 'medium' as const,
    },
    ccb: { capabilityZero: false, supportsThinking: true },
  }
  const providerFor = (ae: string) =>
    ae === 'codex' ? 'codex' : ae === 'antigravity' ? 'antigravity' : 'anthropic'

  const makeEntry = (
    entryId: number,
    modelId: string,
    authorityEngine: string,
    upModel: string,
  ): ModelCatalogEntry => ({
    entryId,
    modelId,
    engine: authorityEngine as any,
    providerId: providerFor(authorityEngine),
    placement: 'remote_pool',
    upstreamModelId: upModel,
    contextWindow: 200_000,
    capabilityProfile: baseCap,
    capabilitySchemaVersion: 1,
    state: 'active',
    lockVersion: 0,
  })

  const makePricing = (modelId: string, sortOrder: number) => ({
    modelId,
    displayName: modelId,
    ...PRICING_RATES,
    multiplier: '1.000',
    visibility: 'public',
    sortOrder,
    defaultEffort: 'medium',
  })

  const catalogEntries: ModelCatalogEntry[] = [
    makeEntry(501, canonicalModel, reg.authorityEngine, upstreamModel),
    makeEntry(502, peerPrep.canonicalModel, peerReg.authorityEngine, peerPrep.upstreamModel),
  ]
  const pricingMap = new Map<string, any>([
    [canonicalModel, makePricing(canonicalModel, 10)],
    [peerPrep.canonicalModel, makePricing(peerPrep.canonicalModel, 20)],
  ])
  if (mode === 'live-node') {
    catalogEntries.push(
      makeEntry(503, faultCanonicalModel, reg.authorityEngine, faultUpstreamModel),
      makeEntry(504, faultPeerCanonicalModel, peerReg.authorityEngine, peerPrep.upstreamModel),
    )
    pricingMap.set(faultCanonicalModel, makePricing(faultCanonicalModel, 30))
    pricingMap.set(faultPeerCanonicalModel, makePricing(faultPeerCanonicalModel, 40))
  }
  const catalog = new ModelCatalogSnapshot({
    entries: catalogEntries,
    aliases: new Map(),
    securityEpoch: 7n,
    pricing: pricingMap,
  })

  return { privateKey, keyId, keys, baseCap, catalog }
}
