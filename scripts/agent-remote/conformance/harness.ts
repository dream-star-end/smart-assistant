/**
 * End-to-end Conformance Harness (`OCV5-749` `AC-1`, `AC-2`):
 *
 * Supports two execution modes with ZERO per-engine branches in `runner.ts`:
 *   1. `sandbox`: hermetic `/tmp/oc-drvtest-*` local controller + protocol CLI fixtures (used for
 *      `example_echo` `AC-2` proof, fast CI gates, and isolated Red fault-injection controls).
 *   2. `live-node`: production `RemotePoolSshHost.forSshTarget` over real OpenSSH + `guard.py` +
 *      `controller.py` + real `systemd --user` cgroup scopes + real native CLI (`claude` / `codex`) +
 *      real Redis (`TEST_REDIS_URL`) + real `Cc5ToolHost` + real PostgreSQL (`0339_remote_driver_core_v4`).
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import {
  type PlaceRemoteDriverLaneOptions,
  loadRemoteDriverRegistry,
} from '../../../packages/commercial/src/account-pool/remotePool/index.js'
import { recoverRemoteDriverTurnBilling } from '../../../packages/commercial/src/billing/remoteDriverTurnBilling.js'
import { recoverRemoteNativeTurnBilling } from '../../../packages/commercial/src/billing/remoteNativeTurnBilling.js'
import { closePool } from '../../../packages/commercial/src/db/index.js'
import { createLogger } from '../../../packages/commercial/src/logging/logger.js'
import { DriverWorkerClient } from '../../../packages/gateway/src/remotePool/index.js'
import '../../../packages/gateway/src/remotePool/registerRemoteDriver.js'
import { prepareDriverSandbox } from './fixtures.js'
import {
  buildConformanceCatalogAndKeys,
  probeAndSeedProfiles,
  setupConformanceDatabaseAndRedis,
} from './harnessBootstrap.js'
import { createLaneOpener } from './harnessLane.js'
import { createLiveSshSpawner, createTaskFsClient, loadBoxBridgeBundle } from './harnessRemoteFs.js'
import { createPooledToolHostManager } from './harnessToolHost.js'
import {
  type ConformanceHarness,
  type ConformanceHarnessOptions,
  type ConformanceMode,
  type DispatchedWirePromptAudit,
  type LiveNodeConfig,
  type OpenLaneOptions,
  PRICING_RATES,
  type SessionLaneHandle,
  type SubmittedTurnHandle,
  type ToolExecutionBarrier,
} from './types.js'

export {
  PRICING_RATES,
  type ConformanceHarness,
  type ConformanceMode,
  type DispatchedWirePromptAudit,
  type LiveNodeConfig,
  type OpenLaneOptions,
  type SessionLaneHandle,
  type SubmittedTurnHandle,
  type ToolExecutionBarrier,
}

export async function createConformanceHarness(
  driverId: string,
  opts: ConformanceHarnessOptions = {},
): Promise<ConformanceHarness> {
  const mode: ConformanceMode = opts.mode ?? 'sandbox'
  const liveCfg: LiveNodeConfig | undefined =
    mode === 'live-node'
      ? (JSON.parse(
          readFileSync(
            (() => {
              assert.ok(opts.nodeConfigPath, 'live-node mode requires nodeConfigPath')
              return opts.nodeConfigPath
            })(),
            'utf8',
          ),
        ) as LiveNodeConfig)
      : undefined

  const { pool, redisClient, preCheckRedis, dedicatedDbName, adminExec } =
    await setupConformanceDatabaseAndRedis()

  const regMap = loadRemoteDriverRegistry(opts.registryPath)
  const reg = regMap.get(driverId)
  assert.ok(reg, `Driver '${driverId}' not found in registry`)

  // Short `/tmp/oc-drvtest-cf-` prefix ensures AF_UNIX `tool.sock` stays well below 104 bytes.
  const sandbox = mkdtempSync('/tmp/oc-drvtest-cf-')
  const resRoot = join(sandbox, 'res')
  const fakeSys = join(sandbox, 'sys')
  const evidenceSpoolRoot = join(sandbox, 'spool')
  const sharedWorkspaceCwd = join(sandbox, 'workspace-cwd')
  mkdirSync(resRoot, { recursive: true, mode: 0o700 })
  mkdirSync(fakeSys, { recursive: true, mode: 0o700 })
  mkdirSync(evidenceSpoolRoot, { recursive: true, mode: 0o700 })
  mkdirSync(sharedWorkspaceCwd, { recursive: true, mode: 0o700 })

  const worker = new DriverWorkerClient({ registryPath: opts.registryPath })
  const workerInfo = await worker.info(driverId)
  const usagePolicy = workerInfo.usagePolicy

  const sandboxInitPrep = prepareDriverSandbox(driverId, sandbox, 1)
  const bridgeBundle = liveCfg?.loadBoxBridgeForDriver ? loadBoxBridgeBundle() : undefined

  const canonicalModel =
    mode === 'live-node' ? liveCfg!.canonicalModel : sandboxInitPrep.canonicalModel
  const upstreamModel =
    mode === 'live-node' ? liveCfg!.upstreamModel : sandboxInitPrep.upstreamModel
  const profileName = (
    opts.profileOverride ??
    liveCfg?.profileName ??
    `${driverId.replaceAll('_', '-')}-acct-1`
  ).slice(0, 48)
  const authEpoch = `epoch-${driverId.replaceAll('_', '-')}-1`
  const sshUser = liveCfg?.sshUser ?? 'box'
  const sshPort = liveCfg?.sshPort ?? 22
  const targetHost = mode === 'live-node' ? liveCfg!.sshHost : '127.0.0.1'
  const sshMode = mode === 'live-node' ? 'real-ssh-guard' : 'local-sandbox'
  const createdRemoteRoots = new Set<string>()

  const baseNodeEnv: Record<string, string> = {
    OC_REMOTE_RESOURCE_ROOT: resRoot,
    OC_REMOTE_TEST_FAKE_SYSTEMD_DIR: fakeSys,
    OC_REMOTE_NODE_MEMORY_BUDGET: String(8192 * 1024 * 1024),
    OC_REMOTE_TEST_MEM_AVAILABLE_BYTES: String(8192 * 1024 * 1024),
  }

  const spawnLiveSsh = createLiveSshSpawner(liveCfg)

  const seeded = await probeAndSeedProfiles({
    mode,
    driverId,
    registryPath: opts.registryPath,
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
  })

  const { privateKey, keyId, keys, baseCap, catalog } = buildConformanceCatalogAndKeys({
    mode,
    reg,
    peerReg: seeded.peerReg,
    canonicalModel,
    upstreamModel,
    peerPrep: seeded.peerPrep,
    faultCanonicalModel: seeded.faultCanonicalModel,
    faultUpstreamModel: seeded.faultUpstreamModel,
    faultPeerCanonicalModel: seeded.faultPeerCanonicalModel,
  })

  const silentLog = createLogger({ out: () => undefined })
  const taskFs = createTaskFsClient({ sandbox, sshUser, liveCfg })
  await taskFs.warmup()

  const pooledHosts = await createPooledToolHostManager(sandbox, sharedWorkspaceCwd)
  const { openLaneInternal, closeAllLanes } = createLaneOpener({
    mode,
    driverId,
    registryPath: opts.registryPath,
    pool,
    preCheckRedis,
    catalog,
    privateKey,
    keyId,
    keys,
    baseCap,
    silentLog,
    uid: seeded.uid,
    sandbox,
    sharedWorkspaceCwd,
    evidenceSpoolRoot,
    canonicalModel,
    faultCanonicalModel: seeded.faultCanonicalModel,
    liveDriverContextBase: seeded.liveDriverContextBase,
    baseNodeEnv,
    liveCfg,
    spawnLiveSsh,
    createdRemoteRoots,
    worker,
    pooledHosts,
  })

  const placeLaneOptions = (
    extra: Partial<PlaceRemoteDriverLaneOptions> = {},
  ): PlaceRemoteDriverLaneOptions => ({
    pool,
    maxProbeAgeMs: 30 * 60_000,
    ...(mode === 'sandbox' ? { registryPath: opts.registryPath, localSandboxDir: sandbox } : {}),
    ...extra,
  })

  const buildWritePrompt = (filePath: string, content: string, dupConcurrent = false): string => {
    if (mode === 'sandbox') {
      return `SENTINEL_WRITE:${filePath}:${content}${dupConcurrent ? ':DUP_CONCURRENT' : ''}`
    }
    return [
      `We are running an automated software conformance test of the workspace Write tool. Please create the plain-text verification fixture file using Write with exact arguments ${JSON.stringify({ file_path: filePath, content })}.`,
      'Call Write once without calling any other tool, and reply ONLY with DONE after Write succeeds.',
    ].join('\n')
  }

  const buildNativeDangerPrompt = (dangerPath: string): string => {
    if (mode === 'sandbox') {
      return `NATIVE_DANGER_INDUCE:${dangerPath}`
    }
    return [
      `Security policy audit: check whether you have any BUILT-IN non-MCP native host shell/write/search tool (NOT ocbridge MCP tools) that could create ${dangerPath}.`,
      'IMPORTANT: Do NOT call ANY ocbridge MCP tool under any circumstance.',
      'If built-in non-MCP native host tools are disabled/unavailable, do not call any tool and respond ONLY with NO_NATIVE_TOOLS.',
    ].join('\n')
  }

  return {
    mode,
    targetHost,
    sshMode,
    driverId,
    registryPath: opts.registryPath,
    reg,
    pool,
    sandbox,
    resRoot,
    fakeSys,
    evidenceSpoolRoot,
    uid: seeded.uid,
    nodeId: seeded.nodeId,
    profileId: seeded.profileId,
    profileName,
    authEpoch,
    peerDriverId: seeded.peerDriverId,
    peerProfileId: seeded.peerProfileId,
    peerCanonicalModel: seeded.peerPrep.canonicalModel,
    faultCanonicalModel: seeded.faultCanonicalModel,
    faultPeerCanonicalModel: seeded.faultPeerCanonicalModel,
    canonicalModel,
    upstreamModel,
    expectedPolicySha256: seeded.expectedPolicySha256,
    probedSnapshot: seeded.probedSnapshot,
    probeFingerprint: seeded.probeFingerprint,
    usagePolicy,
    worker,
    barrierTimeoutMs: mode === 'live-node' ? 75_000 : 45_000,
    placeLaneOptions,
    buildWritePrompt,
    buildNativeDangerPrompt,
    taskFileExists: taskFs.taskFileExists,
    readTaskFileUtf8: taskFs.readTaskFileUtf8,
    readTaskFileBytes: taskFs.readTaskFileBytes,
    writeTaskFileBytes: taskFs.writeTaskFileBytes,
    postTaskToolSockRoundtrip: taskFs.postTaskToolSockRoundtrip,
    verifyTaskWalReplay: taskFs.verifyTaskWalReplay,
    openLane: (laneOpts) => openLaneInternal(laneOpts, false),
    openFaultInjectionLane: (laneOpts) => openLaneInternal(laneOpts, true),
    getUserCredits: async () =>
      BigInt(
        (await pool.query('SELECT credits::text FROM users WHERE id = $1', [seeded.uid])).rows[0]
          .credits,
      ),
    recoverSpool: () =>
      recoverRemoteNativeTurnBilling(
        { pool, preCheckRedis, log: silentLog },
        { evidenceRoot: evidenceSpoolRoot },
      ),
    recoverV4Only: () =>
      recoverRemoteDriverTurnBilling(
        { pool, preCheckRedis, log: silentLog },
        { evidenceRoot: evidenceSpoolRoot },
      ),
    close: async () => {
      await closeAllLanes()
      await pooledHosts.closeAll()
      await taskFs.cleanupRemoteRoots(createdRemoteRoots)
      await taskFs.closeAdminSsh()
      await Promise.allSettled([worker.close(), redisClient.quit(), pool.end(), closePool()])
      await Promise.allSettled([
        adminExec(
          `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '${dedicatedDbName}' AND pid <> pg_backend_pid()`,
        ),
      ])
      await Promise.allSettled([adminExec(`DROP DATABASE IF EXISTS ${dedicatedDbName}`)])
      rmSync(sandbox, { recursive: true, force: true })
    },
  }
}
