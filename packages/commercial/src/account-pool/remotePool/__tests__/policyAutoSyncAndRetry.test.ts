import '../../../__tests__/helpers/selfhostRemoteModels.js'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { type RemoteProbeSnapshot, remoteCanonicalSha256 } from '@openclaude/protocol'
import type { Pool, PoolClient, QueryResult } from 'pg'
import { DEFAULT_MAX_PROBE_AGE_MS, computeProbeFingerprintTs } from '../driftCoordinator.js'
import { startRemoteDriverDriftScheduler } from '../driftScheduler.js'
import type { ExecuteLiveRemoteDriverProbeResult } from '../liveProbe.js'
import { loadRemoteDriverRegistry } from '../registry.js'
import {
  DEFAULT_VERIFICATION_POLICY,
  type RemoteDriverVerificationPolicy,
  normalizeVerificationPolicy,
} from '../verificationBudget.js'
import { queueRecoveredRuntimeVerification } from '../verificationRuntimeRetry.js'

const PROFILE_ID = '3eba9f14-b00c-4335-b846-20bcc682c6dd'
const NODE_ID = '2c58da5c-92f0-4bf4-89c8-9c45bc2ddd40'
const ACCOUNT_FP = 'acct-fp-antigravity-owner'
const AUTH_EPOCH = 'auth-epoch-stable-1'
const OLD_POLICY_SHA = '1'.repeat(64)
const NEW_POLICY_SHA = '2'.repeat(64)
const SUITE_DIGEST = '3'.repeat(64)
const CLI_SHA = '4'.repeat(64)
const REQUIREMENTS = ['R1', 'R2', 'R3', 'R4a', 'R4b', 'R5', 'R6', 'R7'] as const

function makeSnapshot(driverId: string, engineId: string, driverVersion: string): RemoteProbeSnapshot {
  return {
    schemaVersion: 4,
    engineId,
    driverId,
    driverVersion,
    source: `${driverId}-cli:models`,
    freshness: 'cli-observed',
    authPresent: true,
    accountObserved: true,
    planType: 'consumer',
    cliVersion: '1.5.18',
    cliSha256: CLI_SHA,
    rawResponseSha256: '5'.repeat(64),
    observedAt: '2026-12-27T06:00:00Z',
    models: [
      {
        upstreamModelId: 'gemini-4-carbon-medium',
        displayName: 'Gemini 4 Carbon Medium',
        supportedEfforts: ['low', 'medium', 'high'],
        defaultEffort: 'medium',
        supportsAdaptiveThinking: true,
        supportsVision: true,
      },
    ],
  }
}

function writeProofFile(
  dir: string,
  input: {
    driverId: string
    engineId: string
    driverDigest: string
    coreDigest: string
    controllerSha256: string
    suiteDigest: string
    policySha256: string
    tamperProofSha?: boolean
  },
): string {
  const drivers = {
    [input.driverId]: {
      driverId: input.driverId,
      engineId: input.engineId,
      driverDigest: input.driverDigest,
      coreDigest: input.coreDigest,
      controllerSha256: input.controllerSha256,
      policySha256: input.policySha256,
      requirements: REQUIREMENTS.map((requirementId) => ({
        requirementId,
        redEnvironment: 'local-sandbox-fault-injection' as const,
        redControlCaught: true as const,
        injectedFault: `fault-${requirementId}`,
      })),
    },
  }
  const proofSha256 = input.tamperProofSha
    ? 'f'.repeat(64)
    : remoteCanonicalSha256({ schemaVersion: 1, suiteDigest: input.suiteDigest, drivers })
  const filePath = join(dir, 'sandbox-red-proof.json')
  writeFileSync(
    filePath,
    JSON.stringify({ schemaVersion: 1, suiteDigest: input.suiteDigest, drivers, proofSha256 }),
    'utf8',
  )
  return filePath
}

function createSchedulerSyncMockDb(options: {
  policy: RemoteDriverVerificationPolicy
  profileAccountFingerprint?: string | null
  profileAuthEpoch?: string | null
  profileDriverId?: string
  initialReady?: boolean
}) {
  const reg = loadRemoteDriverRegistry().get('antigravity')!
  const snap = makeSnapshot('antigravity', reg.engineId, reg.driverVersion)
  const oldFp = computeProbeFingerprintTs(snap, {
    driverDigest: reg.driverDigest,
    coreDigest: reg.coreDigest,
    policySha256: OLD_POLICY_SHA,
  })
  let storedPolicy: RemoteDriverVerificationPolicy = options.policy
  let policyWrites = 0
  const profile: Record<string, any> = {
    id: PROFILE_ID,
    node_id: NODE_ID,
    node_label: 'cc5-us',
    engine: 'antigravity',
    driver_id: options.profileDriverId ?? 'antigravity',
    engine_id: reg.engineId,
    profile_name: 'default',
    status: 'active',
    disabled_by: null,
    execution_ready: options.initialReady ?? true,
    ready_generation: '10',
    verified_fingerprint: oldFp,
    account_fingerprint:
      options.profileAccountFingerprint === undefined ? ACCOUNT_FP : options.profileAccountFingerprint,
    auth_epoch: options.profileAuthEpoch === undefined ? AUTH_EPOCH : options.profileAuthEpoch,
    last_probe_ok_at: new Date(),
    probe_failures: 0,
    last_error: null,
    probe_snapshot: snap,
    execution_manifest: {
      version: 4,
      backendKind: 'remote-driver-v4',
      driverId: 'antigravity',
      engineId: reg.engineId,
      driverVersion: reg.driverVersion,
      driverDigest: reg.driverDigest,
      coreDigest: reg.coreDigest,
      policySha256: OLD_POLICY_SHA,
      latestFingerprint: oldFp,
      verifiedFingerprint: oldFp,
    },
  }

  const runQuery = async (rawSql: string, params: unknown[] = []): Promise<QueryResult<any>> => {
    const sql = rawSql.replace(/\s+/g, ' ').trim()
    if (
      sql === 'BEGIN' ||
      sql === 'COMMIT' ||
      sql === 'ROLLBACK' ||
      sql.startsWith('SAVEPOINT') ||
      sql.startsWith('RELEASE SAVEPOINT') ||
      sql.startsWith('ROLLBACK TO SAVEPOINT') ||
      sql.startsWith('SELECT pg_advisory_xact_lock') ||
      sql.startsWith('SELECT pg_notify')
    ) {
      return { rows: [], rowCount: 0 } as unknown as QueryResult<any>
    }
    if (sql.includes('UPDATE remote_driver_verification_runs') && sql.includes('lease_expires_at')) {
      return { rows: [], rowCount: 0 } as unknown as QueryResult<any>
    }
    if (sql.startsWith('SELECT p.id, p.execution_ready, p.node_id, n.label AS node_label')) {
      return {
        rows: [
          {
            id: profile.id,
            execution_ready: profile.execution_ready,
            node_id: profile.node_id,
            node_label: profile.node_label,
            driver_id: profile.driver_id,
          },
        ],
        rowCount: 1,
      } as unknown as QueryResult<any>
    }
    if (sql.includes('FROM remote_agent_profiles') && sql.includes('FOR UPDATE')) {
      return {
        rows: [{ ...profile, node_status: 'active', node_disabled_by: null }],
        rowCount: 1,
      } as unknown as QueryResult<any>
    }
    if (sql.startsWith('SELECT EXISTS') && sql.includes('FROM remote_agent_bindings')) {
      return { rows: [{ has_pinned: false }], rowCount: 1 } as unknown as QueryResult<any>
    }
    if (sql.startsWith('UPDATE remote_agent_profiles SET')) {
      if (sql.includes('execution_ready = FALSE')) {
        profile.execution_ready = false
        profile.ready_generation = String(Number(profile.ready_generation) + 1)
      }
      const jsonParam = params.find((p) => typeof p === 'string' && p.includes('policySha256'))
      if (typeof jsonParam === 'string') {
        profile.execution_manifest = JSON.parse(jsonParam)
      }
      return {
        rows: [{ ready_generation: profile.ready_generation }],
        rowCount: 1,
      } as unknown as QueryResult<any>
    }
    if (sql.startsWith('INSERT INTO remote_driver_verification_runs')) {
      return { rows: [{ id: '99999999-9999-4999-8999-999999999999' }], rowCount: 1 } as unknown as QueryResult<any>
    }
    if (sql.includes('FROM remote_driver_verification_runs') && sql.includes('LIMIT 1')) {
      return { rows: [], rowCount: 0 } as unknown as QueryResult<any>
    }
    if (sql.includes('FROM system_settings WHERE key = $1')) {
      return { rows: [{ value: storedPolicy }], rowCount: 1 } as unknown as QueryResult<any>
    }
    if (sql.startsWith('INSERT INTO system_settings')) {
      storedPolicy = normalizeVerificationPolicy(JSON.parse(String(params[1])))
      policyWrites += 1
      return { rows: [], rowCount: 1 } as unknown as QueryResult<any>
    }
    if (sql.startsWith('INSERT INTO config_sync_epoch')) {
      return { rows: [{ epoch: String(policyWrites + 1) }], rowCount: 1 } as unknown as QueryResult<any>
    }
    if (sql.startsWith('INSERT INTO public.system_settings_history') || sql.startsWith('INSERT INTO admin_audit')) {
      return { rows: [], rowCount: 1 } as unknown as QueryResult<any>
    }
    if (sql.includes('WITH candidate AS')) {
      return { rows: [], rowCount: 0 } as unknown as QueryResult<any>
    }
    return { rows: [], rowCount: 0 } as unknown as QueryResult<any>
  }

  const client = {
    query: (sql: string, params?: unknown[]) => runQuery(sql, params),
    release: () => {},
  } as unknown as PoolClient
  const pool = {
    query: (sql: string, params?: unknown[]) => runQuery(sql, params),
    connect: async () => client,
  } as unknown as Pool

  const makeProbe = (policySha256: string): ExecuteLiveRemoteDriverProbeResult => {
    const newFp = computeProbeFingerprintTs(snap, {
      driverDigest: reg.driverDigest,
      coreDigest: reg.coreDigest,
      policySha256,
    })
    return {
      profileRow: { ...profile },
      profileId: PROFILE_ID,
      nodeId: NODE_ID,
      driverId: 'antigravity',
      engineId: reg.engineId,
      probeFingerprint: newFp,
      driverDigest: reg.driverDigest,
      coreDigest: reg.coreDigest,
      policySha256,
      snapshot: snap,
      matchedVerifiedFingerprint: profile.verified_fingerprint === newFp,
      nonBlobDriverContext: {},
    }
  }

  return {
    pool,
    reg,
    getPolicy: () => storedPolicy,
    getPolicyWrites: () => policyWrites,
    makeProbe,
  }
}

test('driftScheduler auto-syncs repo-verified policySha256 for already-authorized profile when sandbox red proof matches', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'oc-policy-sync-ok-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const basePolicy = normalizeVerificationPolicy({
    ...DEFAULT_VERIFICATION_POLICY,
    autoVerifyEnabled: true,
    allowedCanonicalModels: { antigravity: 'antigravity-gemini-4-carbon-remote' },
    authorizedProfiles: {
      [PROFILE_ID]: {
        profileId: PROFILE_ID,
        driverId: 'antigravity',
        accountFingerprint: ACCOUNT_FP,
        authEpoch: AUTH_EPOCH,
        policySha256: OLD_POLICY_SHA,
        authorizedByUid: 3,
        authorizedAt: '2026-12-20T00:00:00.000Z',
      },
    },
  })
  const db = createSchedulerSyncMockDb({ policy: basePolicy })
  const proofPath = writeProofFile(dir, {
    driverId: 'antigravity',
    engineId: db.reg.engineId,
    driverDigest: db.reg.driverDigest,
    coreDigest: db.reg.coreDigest,
    controllerSha256: db.reg.controllerSha256,
    suiteDigest: SUITE_DIGEST,
    policySha256: NEW_POLICY_SHA,
  })
  const infoLogs: string[] = []
  const sched = startRemoteDriverDriftScheduler({
    pool: db.pool,
    initialDelayMs: 600_000,
    driftConfirmRetries: 0,
    skipCatalogSync: true,
    suiteDigest: SUITE_DIGEST,
    proofPath,
    executorDeps: {} as never,
    probeExecutor: async () => db.makeProbe(NEW_POLICY_SHA),
    log: { info: (msg) => infoLogs.push(msg) },
  })
  try {
    await sched.runOnce()
  } finally {
    await sched.stop()
  }

  assert.equal(db.getPolicyWrites(), 1)
  assert.equal(db.getPolicy().authorizedProfiles[PROFILE_ID]?.policySha256, NEW_POLICY_SHA)
  assert.equal(db.getPolicy().authorizedProfiles[PROFILE_ID]?.accountFingerprint, ACCOUNT_FP)
  assert.equal(db.getPolicy().authorizedProfiles[PROFILE_ID]?.authEpoch, AUTH_EPOCH)
  assert.equal(db.getPolicy().authorizedProfiles[PROFILE_ID]?.authorizedByUid, 3)
  assert.ok(infoLogs.includes('remoteDriverDrift auto-synced verified policySha256 binding'))
})

test('driftScheduler fails closed on tampered/mismatched sandbox proof, rotated account, authEpoch drift, or unbound profile', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'oc-policy-sync-deny-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const makePolicy = (overrides?: Partial<RemoteDriverVerificationPolicy>) =>
    normalizeVerificationPolicy({
      ...DEFAULT_VERIFICATION_POLICY,
      autoVerifyEnabled: true,
      allowedCanonicalModels: { antigravity: 'antigravity-gemini-4-carbon-remote' },
      authorizedProfiles: {
        [PROFILE_ID]: {
          profileId: PROFILE_ID,
          driverId: 'antigravity',
          accountFingerprint: ACCOUNT_FP,
          authEpoch: AUTH_EPOCH,
          policySha256: OLD_POLICY_SHA,
          authorizedByUid: 3,
          authorizedAt: '2026-12-20T00:00:00.000Z',
        },
      },
      ...overrides,
    })

  // 1. Tampered proof file -> fail closed, 0 policy writes.
  {
    const db = createSchedulerSyncMockDb({ policy: makePolicy() })
    const tamperedProofPath = writeProofFile(dir, {
      driverId: 'antigravity',
      engineId: db.reg.engineId,
      driverDigest: db.reg.driverDigest,
      coreDigest: db.reg.coreDigest,
      controllerSha256: db.reg.controllerSha256,
      suiteDigest: SUITE_DIGEST,
      policySha256: NEW_POLICY_SHA,
      tamperProofSha: true,
    })
    const warns: string[] = []
    const sched = startRemoteDriverDriftScheduler({
      pool: db.pool,
      initialDelayMs: 600_000,
      driftConfirmRetries: 0,
      skipCatalogSync: true,
      suiteDigest: SUITE_DIGEST,
      proofPath: tamperedProofPath,
      executorDeps: {} as never,
      probeExecutor: async () => db.makeProbe(NEW_POLICY_SHA),
      log: { warn: (msg) => warns.push(msg) },
    })
    try {
      await sched.runOnce()
    } finally {
      await sched.stop()
    }
    assert.equal(db.getPolicyWrites(), 0)
    assert.equal(db.getPolicy().authorizedProfiles[PROFILE_ID]?.policySha256, OLD_POLICY_SHA)
    assert.ok(warns.some((m) => m.includes('sandbox red proof invalid')))
  }

  // 2. Different accountFingerprint (rotated/new account) -> never auto-sync even if proof passes.
  {
    let verifyCalled = 0
    const db = createSchedulerSyncMockDb({
      policy: makePolicy(),
      profileAccountFingerprint: 'different-account-fp',
    })
    const sched = startRemoteDriverDriftScheduler({
      pool: db.pool,
      initialDelayMs: 600_000,
      driftConfirmRetries: 0,
      skipCatalogSync: true,
      suiteDigest: SUITE_DIGEST,
      verifySandboxRedProof: () => {
        verifyCalled += 1
        throw new Error('should not be called')
      },
      executorDeps: {} as never,
      probeExecutor: async () => db.makeProbe(NEW_POLICY_SHA),
    })
    try {
      await sched.runOnce()
    } finally {
      await sched.stop()
    }
    assert.equal(verifyCalled, 0)
    assert.equal(db.getPolicyWrites(), 0)
    assert.equal(db.getPolicy().authorizedProfiles[PROFILE_ID]?.policySha256, OLD_POLICY_SHA)
  }

  // 3. Different authEpoch -> auth_epoch drift invariant stays fail-closed.
  {
    let verifyCalled = 0
    const db = createSchedulerSyncMockDb({
      policy: makePolicy(),
      profileAuthEpoch: 'auth-epoch-refreshed-2',
    })
    const sched = startRemoteDriverDriftScheduler({
      pool: db.pool,
      initialDelayMs: 600_000,
      driftConfirmRetries: 0,
      skipCatalogSync: true,
      suiteDigest: SUITE_DIGEST,
      verifySandboxRedProof: () => {
        verifyCalled += 1
        throw new Error('should not be called')
      },
      executorDeps: {} as never,
      probeExecutor: async () => db.makeProbe(NEW_POLICY_SHA),
    })
    try {
      await sched.runOnce()
    } finally {
      await sched.stop()
    }
    assert.equal(verifyCalled, 0)
    assert.equal(db.getPolicyWrites(), 0)
    assert.equal(db.getPolicy().authorizedProfiles[PROFILE_ID]?.policySha256, OLD_POLICY_SHA)
  }

  // 4. Unbound profile (not in authorizedProfiles) -> never auto-authorizes.
  {
    let verifyCalled = 0
    const db = createSchedulerSyncMockDb({
      policy: makePolicy({ authorizedProfiles: {} }),
    })
    const sched = startRemoteDriverDriftScheduler({
      pool: db.pool,
      initialDelayMs: 600_000,
      driftConfirmRetries: 0,
      skipCatalogSync: true,
      suiteDigest: SUITE_DIGEST,
      verifySandboxRedProof: () => {
        verifyCalled += 1
        throw new Error('should not be called')
      },
      executorDeps: {} as never,
      probeExecutor: async () => db.makeProbe(NEW_POLICY_SHA),
    })
    try {
      await sched.runOnce()
    } finally {
      await sched.stop()
    }
    assert.equal(verifyCalled, 0)
    assert.equal(db.getPolicyWrites(), 0)
    assert.equal(db.getPolicy().authorizedProfiles[PROFILE_ID], undefined)
  }
})

test('verificationRuntimeRetry retries REMOTE_VERIFICATION_PROFILE_NOT_AUTHORIZED once bound policySha256 matches and refuses while mismatched', async () => {
  const failedRunId = '11111111-1111-4111-8111-111111111111'
  const retriedRunId = '22222222-2222-4222-8222-222222222222'
  const fingerprint = '6'.repeat(64)
  const manifestPolicySha = NEW_POLICY_SHA
  let retryInserted = false
  let runtimeProofs = 0
  let capturedEligibleSql = ''

  const runQuery = async (rawSql: string, params: unknown[] = []): Promise<QueryResult<any>> => {
    const sql = rawSql.replace(/\s+/g, ' ').trim()
    if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK' || sql.includes('FOR UPDATE')) {
      return { rows: [{ id: PROFILE_ID }], rowCount: 1 } as unknown as QueryResult<any>
    }
    if (sql.startsWith('SELECT r.id::text AS id FROM remote_driver_verification_runs r')) {
      capturedEligibleSql = sql
      assert.equal(params[9], DEFAULT_MAX_PROBE_AGE_MS)
      assert.equal(params[9], 30 * 60_000)
      const boundPolicySha = String(params[7])
      const matchesPolicy = boundPolicySha === manifestPolicySha
      const hasOnlyOriginalRun = !retryInserted
      return {
        rows: matchesPolicy && hasOnlyOriginalRun ? [{ id: failedRunId }] : [],
        rowCount: matchesPolicy && hasOnlyOriginalRun ? 1 : 0,
      } as unknown as QueryResult<any>
    }
    if (sql.startsWith('INSERT INTO remote_driver_verification_runs')) {
      assert.equal(params[0], failedRunId)
      retryInserted = true
      return { rows: [{ id: retriedRunId }], rowCount: 1 } as unknown as QueryResult<any>
    }
    return { rows: [], rowCount: 0 } as unknown as QueryResult<any>
  }

  const client = {
    query: (sql: string, params?: unknown[]) => runQuery(sql, params),
    release: () => {},
  } as unknown as PoolClient
  const pool = {
    query: (sql: string, params?: unknown[]) => runQuery(sql, params),
    connect: async () => client,
  } as unknown as Pool

  const deps = {
    containerSource: async () => ({ dockerId: 'a'.repeat(64), containerDbId: '7' }),
    fixtures: {
      proveRuntime: async (dockerId: string) => {
        runtimeProofs += 1
        return { dockerId, imageId: 'test', manifestSha256: '7'.repeat(64), verifiedFiles: {} }
      },
    },
  }
  const target = {
    profileId: PROFILE_ID,
    fingerprint,
    readyGeneration: '11',
    observedAuthEpoch: AUTH_EPOCH,
  }
  const makePolicy = (policySha256: string) =>
    normalizeVerificationPolicy({
      ...DEFAULT_VERIFICATION_POLICY,
      autoVerifyEnabled: true,
      allowedCanonicalModels: { antigravity: 'antigravity-gemini-4-carbon-remote' },
      authorizedProfiles: {
        [PROFILE_ID]: {
          profileId: PROFILE_ID,
          driverId: 'antigravity',
          accountFingerprint: ACCOUNT_FP,
          authEpoch: AUTH_EPOCH,
          policySha256,
          authorizedByUid: 3,
          authorizedAt: '2026-12-27T06:00:00.000Z',
        },
      },
    })

  // 1. Mismatched bound policySha256 -> refused, 0 runtime proofs, 0 inserts.
  const denied = await queueRecoveredRuntimeVerification(
    pool,
    deps,
    makePolicy(OLD_POLICY_SHA),
    target,
    SUITE_DIGEST,
    () => false,
  )
  assert.equal(denied, null)
  assert.equal(runtimeProofs, 0)
  assert.equal(retryInserted, false)

  // Verify SQL includes REMOTE_VERIFICATION_PROFILE_NOT_AUTHORIZED while preserving all guards.
  assert.match(capturedEligibleSql, /'REMOTE_VERIFICATION_PROFILE_NOT_AUTHORIZED'/)
  assert.match(capturedEligibleSql, /r\.completed_at <= NOW\(\) - INTERVAL '2 minutes'/)
  assert.match(capturedEligibleSql, /p\.last_probe_ok_at > NOW\(\) - \$10::double precision \* INTERVAL '1 millisecond'/)
  assert.match(capturedEligibleSql, /r\.attempt_count = 1/)
  assert.match(capturedEligibleSql, /r\.error_detail = r\.error_code AND r\.evidence_digest IS NULL/)
  assert.match(capturedEligibleSql, /p\.execution_manifest->>'policySha256' = \$8/)
  assert.match(capturedEligibleSql, /NOT EXISTS \(SELECT 1 FROM remote_driver_verification_runs other/)

  // 2. Synced bound policySha256 -> requeues exactly once.
  const queued = await queueRecoveredRuntimeVerification(
    pool,
    deps,
    makePolicy(NEW_POLICY_SHA),
    target,
    SUITE_DIGEST,
    () => false,
  )
  assert.equal(queued, retriedRunId)
  assert.equal(runtimeProofs, 1)
  assert.equal(retryInserted, true)

  // 3. Second call in same generation -> refused (no retry loop).
  const second = await queueRecoveredRuntimeVerification(
    pool,
    deps,
    makePolicy(NEW_POLICY_SHA),
    target,
    SUITE_DIGEST,
    () => false,
  )
  assert.equal(second, null)
  assert.equal(runtimeProofs, 1)
})
