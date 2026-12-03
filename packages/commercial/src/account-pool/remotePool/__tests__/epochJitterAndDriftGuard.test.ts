import assert from 'node:assert/strict'
import test from 'node:test'
import type { RemoteProbeSnapshot } from '@openclaude/protocol'
import type { Pool, PoolClient, QueryResult } from 'pg'
import { computeProbeFingerprintTs } from '../driftCoordinator.js'
import {
  isAntigravitySyntheticFallbackSnapshot,
  startRemoteDriverDriftScheduler,
} from '../driftScheduler.js'
import type { ExecuteLiveRemoteDriverProbeResult } from '../liveProbe.js'
import { loadRemoteDriverRegistry } from '../registry.js'
import { isPureRemoteAutoRecoveryTransition, publishRemoteModelOffers } from '../../remoteBrainPool.js'
import { syncProfileOffersCatalogState } from '../verificationCatalog.js'

const PROFILE_ID = '2eba9f14-b00c-4335-b846-20bcc682c6dc'
const NODE_ID = '1c58da5c-92f0-4bf4-89c8-9c45bc2ddd39'
const POLICY_SHA = '7bbf75545b987eda8dee6a48993c94faca95b3a456978ea01021b17220f3e0a8'
const SUITE_DIGEST = 'bdcdd7e49c501f61f1a698e1bf90b6478ca71ded0eebe8f8433bd9c1b9be9227'
const CLI_SHA = '7c96ad8c944c1a8d195ca34d2041a3d74d5166c96662b52183b748a3c455d52f'
const CLI_SHA_UPGRADED = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
const AUTH_EPOCH = 'cdbf48b7f765b02c1e1b74af4ea03922e2b0d9fe30a40febcf9ee92a2db58db8'

const ANTIGRAVITY_OFFERS = [
  { canonical: 'antigravity-gemini-4-carbon-remote', upstream: 'gemini-4-carbon-medium' },
  { canonical: 'antigravity-gemini-4-hydrogen-remote', upstream: 'gemini-4-hydrogen-high' },
  { canonical: 'antigravity-gemini-4-neon-remote', upstream: 'gemini-4-neon-high' },
  { canonical: 'antigravity-orchestrator-carbon-remote', upstream: 'gemini-pro-orchestrator' },
  { canonical: 'antigravity-orchestrator-neon-remote', upstream: 'gemini-pro-orchestrator-neon' },
] as const

function makeRealAntigravitySnapshot(overrides: Partial<RemoteProbeSnapshot> = {}): RemoteProbeSnapshot {
  return {
    schemaVersion: 4,
    engineId: 'antigravity',
    driverId: 'antigravity',
    driverVersion: '1.0.0',
    source: 'antigravity-cli:models',
    freshness: 'cli-observed',
    authPresent: true,
    accountObserved: true,
    planType: 'consumer',
    cliVersion: '1.5.18',
    cliSha256: CLI_SHA,
    rawResponseSha256: 'fe5671b9ed4f7b8f48529c8f15c9c5df1501220e27ffb8b72c1631e0f6dbfdbd',
    observedAt: '2026-12-03T05:27:00Z',
    models: [
      {
        upstreamModelId: 'gemini-4-neon-high',
        displayName: 'Gemini 4 Neon High',
        supportedEfforts: ['low', 'medium', 'high', 'xhigh'],
        defaultEffort: 'high',
        supportsAdaptiveThinking: true,
        supportsVision: true,
      },
      {
        upstreamModelId: 'gemini-4-neon-low',
        displayName: 'Gemini 4 Neon Low',
        supportedEfforts: ['low', 'medium', 'high', 'xhigh'],
        defaultEffort: 'low',
        supportsAdaptiveThinking: true,
        supportsVision: true,
      },
      {
        upstreamModelId: 'gemini-4-carbon-medium',
        displayName: 'Gemini 4 Carbon Medium',
        supportedEfforts: ['low', 'medium', 'high'],
        defaultEffort: 'medium',
        supportsAdaptiveThinking: true,
        supportsVision: true,
      },
      {
        upstreamModelId: 'gemini-4-hydrogen-high',
        displayName: 'Gemini 4 Hydrogen High',
        supportedEfforts: ['low', 'medium', 'high', 'xhigh'],
        defaultEffort: 'high',
        supportsAdaptiveThinking: true,
        supportsVision: true,
      },
      {
        upstreamModelId: 'gemini-pro-orchestrator',
        displayName: 'Orchestrator Carbon',
        supportedEfforts: ['low', 'medium', 'high'],
        defaultEffort: 'medium',
        supportsAdaptiveThinking: true,
        supportsVision: true,
      },
      {
        upstreamModelId: 'gemini-pro-orchestrator-neon',
        displayName: 'Orchestrator Neon',
        supportedEfforts: ['low', 'medium', 'high'],
        defaultEffort: 'medium',
        supportsAdaptiveThinking: true,
        supportsVision: true,
      },
    ],
    ...overrides,
  }
}

function makeSyntheticFallbackAntigravitySnapshot(): RemoteProbeSnapshot {
  return {
    schemaVersion: 4,
    engineId: 'antigravity',
    driverId: 'antigravity',
    driverVersion: '1.0.0',
    source: 'antigravity-cli:models',
    freshness: 'cli-observed',
    authPresent: true,
    accountObserved: true,
    planType: 'consumer',
    cliVersion: '1.5.18',
    cliSha256: CLI_SHA,
    rawResponseSha256: '1111111111111111111111111111111111111111111111111111111111111111',
    observedAt: '2026-12-03T05:27:06Z',
    models: [
      {
        upstreamModelId: 'gemini-4-carbon',
        displayName: 'Gemini 4 Carbon',
        supportedEfforts: ['low', 'medium', 'high'],
        defaultEffort: 'medium',
        supportsAdaptiveThinking: true,
        supportsVision: true,
      },
      {
        upstreamModelId: 'gemini-4-carbon-low',
        displayName: 'Gemini 4 Carbon Low',
        supportedEfforts: ['low', 'medium', 'high'],
        defaultEffort: 'low',
        supportsAdaptiveThinking: true,
        supportsVision: true,
      },
      {
        upstreamModelId: 'gemini-4-carbon-medium',
        displayName: 'Gemini 4 Carbon Medium',
        supportedEfforts: ['low', 'medium', 'high'],
        defaultEffort: 'medium',
        supportsAdaptiveThinking: true,
        supportsVision: true,
      },
      {
        upstreamModelId: 'gemini-4-carbon-high',
        displayName: 'Gemini 4 Carbon High',
        supportedEfforts: ['low', 'medium', 'high'],
        defaultEffort: 'high',
        supportsAdaptiveThinking: true,
        supportsVision: true,
      },
      {
        upstreamModelId: 'gemini-4-hydrogen',
        displayName: 'Gemini 4 Hydrogen',
        supportedEfforts: ['low', 'medium', 'high', 'xhigh'],
        defaultEffort: 'high',
        supportsAdaptiveThinking: true,
        supportsVision: true,
      },
      {
        upstreamModelId: 'gemini-4-hydrogen-low',
        displayName: 'Gemini 4 Hydrogen Low',
        supportedEfforts: ['low', 'medium', 'high', 'xhigh'],
        defaultEffort: 'low',
        supportsAdaptiveThinking: true,
        supportsVision: true,
      },
      {
        upstreamModelId: 'gemini-4-hydrogen-medium',
        displayName: 'Gemini 4 Hydrogen Medium',
        supportedEfforts: ['low', 'medium', 'high', 'xhigh'],
        defaultEffort: 'medium',
        supportsAdaptiveThinking: true,
        supportsVision: true,
      },
      {
        upstreamModelId: 'gemini-4-hydrogen-high',
        displayName: 'Gemini 4 Hydrogen High',
        supportedEfforts: ['low', 'medium', 'high', 'xhigh'],
        defaultEffort: 'high',
        supportsAdaptiveThinking: true,
        supportsVision: true,
      },
      {
        upstreamModelId: 'gemini-4-hydrogen-xhigh',
        displayName: 'Gemini 4 Hydrogen XHigh',
        supportedEfforts: ['low', 'medium', 'high', 'xhigh'],
        defaultEffort: 'xhigh',
        supportsAdaptiveThinking: true,
        supportsVision: true,
      },
    ],
  }
}

interface CatalogRowState {
  entry_id: number
  model_id: string
  state: 'staged' | 'active' | 'disabled'
  pool_auto_disabled: boolean
  lock_version: number
}

interface BindingRowState {
  canonical_model_id: string
  enabled: boolean
  admin_disabled: boolean
}

interface MockEpochDb {
  pool: Pool
  readonly catalog: Map<string, CatalogRowState>
  readonly bindings: Map<string, BindingRowState>
  readonly profile: Record<string, any>
  readonly verificationRuns: Array<Record<string, any>>
  readonly catalogUpdateSqls: string[]
  readonly notifications: string[]
  epoch: number
  txCount: number
}

function createMockEpochDb(options: {
  initialCatalogStates?: Partial<Record<string, Partial<CatalogRowState>>>
  initialBindingStates?: Partial<Record<string, Partial<BindingRowState>>>
  initialProfileReady?: boolean
  initialSnapshot?: RemoteProbeSnapshot
}): MockEpochDb {
  const reg = loadRemoteDriverRegistry().get('antigravity')!
  const snap = options.initialSnapshot ?? makeRealAntigravitySnapshot()
  const verifiedFp = computeProbeFingerprintTs(snap, {
    driverDigest: reg.driverDigest,
    coreDigest: reg.coreDigest,
    policySha256: POLICY_SHA,
  })

  const catalog = new Map<string, CatalogRowState>()
  const bindings = new Map<string, BindingRowState>()
  let nextEntryId = 351
  for (const offer of ANTIGRAVITY_OFFERS) {
    const custom = options.initialCatalogStates?.[offer.canonical]
    const state = custom?.state ?? 'active'
    catalog.set(offer.canonical, {
      entry_id: nextEntryId++,
      model_id: offer.canonical,
      state,
      pool_auto_disabled: custom?.pool_auto_disabled ?? false,
      lock_version: custom?.lock_version ?? 5,
    })
    const customBinding = options.initialBindingStates?.[offer.canonical]
    bindings.set(offer.canonical, {
      canonical_model_id: offer.canonical,
      enabled: customBinding?.enabled ?? state === 'active',
      admin_disabled: customBinding?.admin_disabled ?? false,
    })
  }

  const profile: Record<string, any> = {
    id: PROFILE_ID,
    node_id: NODE_ID,
    engine: 'antigravity',
    driver_id: 'antigravity',
    engine_id: 'antigravity',
    profile_name: 'default',
    status: 'active',
    disabled_by: null,
    execution_ready: options.initialProfileReady ?? true,
    ready_generation: '25',
    verified_fingerprint: verifiedFp,
    auth_epoch: AUTH_EPOCH,
    last_probe_ok_at: new Date(),
    probe_snapshot: snap,
    execution_manifest: {
      version: 4,
      backendKind: 'remote-driver-v4',
      driverId: 'antigravity',
      engineId: 'antigravity',
      driverVersion: '1.0.0',
      driverDigest: reg.driverDigest,
      coreDigest: reg.coreDigest,
      policySha256: POLICY_SHA,
      latestFingerprint: verifiedFp,
      verifiedFingerprint: verifiedFp,
    },
  }

  const verificationRuns: Array<Record<string, any>> = []
  const catalogUpdateSqls: string[] = []
  const notifications: string[] = []
  const db: MockEpochDb = {
    pool: null as unknown as Pool,
    catalog,
    bindings,
    profile,
    verificationRuns,
    catalogUpdateSqls,
    notifications,
    epoch: 522,
    txCount: 0,
  }

  // Models PG `fn_model_catalog_after()` + `fn_model_security_epoch_bump()` exact semantics:
  // - epoch bumps only when `NEW.state IS DISTINCT FROM OLD.state`
  // - `set_config('openclaude.epoch_bumped', '1', true)` deduplicates/suppresses bumps within ONE transaction,
  //   while separate auto-commit queries bump once per statement.
  const executeQuery = async (
    rawSql: string,
    params: unknown[],
    txState: { inTx: boolean; epochBumpedInTx: boolean },
  ): Promise<QueryResult<any>> => {
    const sql = rawSql.replace(/\s+/g, ' ').trim()

    if (sql === 'BEGIN') {
      txState.inTx = true
      txState.epochBumpedInTx = false
      db.txCount += 1
      return { rows: [], rowCount: 0 } as unknown as QueryResult<any>
    }
    if (sql === 'COMMIT' || sql === 'ROLLBACK') {
      txState.inTx = false
      txState.epochBumpedInTx = false
      return { rows: [], rowCount: 0 } as unknown as QueryResult<any>
    }
    if (sql.includes("set_config('openclaude.epoch_bumped', '1', true)")) {
      if (txState.inTx) {
        txState.epochBumpedInTx = true
      }
      return { rows: [{ set_config: '1' }], rowCount: 1 } as unknown as QueryResult<any>
    }
    if (sql.includes('pg_notify(')) {
      if (sql.includes("'model_catalog_changed'")) notifications.push('model_catalog_changed')
      if (sql.includes("'pricing_changed'")) notifications.push('pricing_changed')
      return { rows: [], rowCount: 1 } as unknown as QueryResult<any>
    }

    // Reap expired verification runs
    if (sql.includes('FROM remote_driver_verification_runs') && sql.includes("state = 'running'")) {
      return { rows: [], rowCount: 0 } as unknown as QueryResult<any>
    }

    // Drift scheduler profile listing
    if (sql.startsWith('SELECT p.id, p.execution_ready FROM remote_agent_profiles p')) {
      return {
        rows: [{ id: profile.id, execution_ready: profile.execution_ready }],
        rowCount: 1,
      } as unknown as QueryResult<any>
    }

    // recordDriverProbeSnapshotInternal profile lock
    if (sql === 'SELECT * FROM remote_agent_profiles WHERE id = $1 FOR UPDATE') {
      return { rows: [{ ...profile }], rowCount: 1 } as unknown as QueryResult<any>
    }

    // Case 1 profile update (no drift)
    if (
      sql.startsWith('UPDATE remote_agent_profiles SET driver_id = $2') &&
      !sql.includes('execution_ready = FALSE')
    ) {
      profile.cli_version = params[3]
      profile.probe_snapshot = JSON.parse(String(params[4]))
      profile.execution_manifest = JSON.parse(String(params[5]))
      profile.last_probe_ok_at = new Date()
      return { rows: [], rowCount: 1 } as unknown as QueryResult<any>
    }

    // Case 3 profile update (drift detected)
    if (
      sql.startsWith('UPDATE remote_agent_profiles SET driver_id = $2') &&
      sql.includes('execution_ready = FALSE')
    ) {
      profile.cli_version = params[3]
      profile.probe_snapshot = JSON.parse(String(params[4]))
      profile.execution_manifest = JSON.parse(String(params[5]))
      profile.execution_ready = false
      profile.ready_generation = String(params[8])
      profile.last_probe_ok_at = new Date()
      return { rows: [], rowCount: 1 } as unknown as QueryResult<any>
    }

    // Supersede older verification runs
    if (sql.startsWith("UPDATE remote_driver_verification_runs SET state = 'superseded'")) {
      return { rows: [], rowCount: 0 } as unknown as QueryResult<any>
    }

    // Prior failed verification lookup
    if (
      sql.includes('FROM remote_driver_verification_runs') &&
      sql.includes("state = 'failed'")
    ) {
      return { rows: [], rowCount: 0 } as unknown as QueryResult<any>
    }

    // Insert pending verification run
    if (sql.startsWith('INSERT INTO remote_driver_verification_runs')) {
      const id = `00000000-0000-4000-8000-${String(verificationRuns.length + 1).padStart(12, '0')}`
      verificationRuns.push({
        id,
        profile_id: params[1],
        target_fingerprint: params[4],
        ready_generation: params[8],
        state: 'pending',
      })
      return { rows: [{ id }], rowCount: 1 } as unknown as QueryResult<any>
    }

    // syncProfileOffersCatalogState: list profile offers
    if (sql.startsWith('SELECT DISTINCT canonical_model_id FROM remote_model_offers')) {
      return {
        rows: ANTIGRAVITY_OFFERS.map((o) => ({ canonical_model_id: o.canonical })),
        rowCount: ANTIGRAVITY_OFFERS.length,
      } as unknown as QueryResult<any>
    }

    // countEligibleEnabledRemoteOffers: legacy query
    if (sql.startsWith('SELECT COUNT(*)::text AS cnt FROM remote_model_offers o')) {
      return { rows: [{ cnt: '0' }], rowCount: 1 } as unknown as QueryResult<any>
    }

    // countEligibleEnabledRemoteOffers: v4 rows
    if (sql.startsWith('SELECT p.*, o.upstream_model_id FROM remote_model_offers o')) {
      const canonical = String(params[0])
      const match = ANTIGRAVITY_OFFERS.find((o) => o.canonical === canonical)
      if (!match) return { rows: [], rowCount: 0 } as unknown as QueryResult<any>
      return {
        rows: [{ ...profile, upstream_model_id: match.upstream }],
        rowCount: 1,
      } as unknown as QueryResult<any>
    }

    // syncProfileOffersCatalogState: read model_catalog row
    if (sql.startsWith('SELECT entry_id::text AS entry_id, state, pool_auto_disabled FROM model_catalog')) {
      const modelId = String(params[0])
      const row = catalog.get(modelId)
      if (!row) return { rows: [], rowCount: 0 } as unknown as QueryResult<any>
      return {
        rows: [
          {
            entry_id: String(row.entry_id),
            state: row.state,
            pool_auto_disabled: row.pool_auto_disabled,
          },
        ],
        rowCount: 1,
      } as unknown as QueryResult<any>
    }

    // UPDATE model_catalog
    if (sql.startsWith('UPDATE model_catalog')) {
      catalogUpdateSqls.push(sql)
      const entryId = Number(params[0])
      const row = [...catalog.values()].find((r) => r.entry_id === entryId)
      if (!row) return { rows: [], rowCount: 0 } as unknown as QueryResult<any>

      let nextState: 'staged' | 'active' | 'disabled' = row.state
      let nextAutoDisabled = row.pool_auto_disabled
      if (sql.includes("SET state = 'active'")) {
        if (sql.includes("AND state = 'staged'") && row.state !== 'staged') {
          return { rows: [], rowCount: 0 } as unknown as QueryResult<any>
        }
        nextState = 'active'
      } else if (sql.includes("SET state = 'disabled', pool_auto_disabled = TRUE")) {
        if (sql.includes("AND state = 'active'") && row.state !== 'active') {
          return { rows: [], rowCount: 0 } as unknown as QueryResult<any>
        }
        nextState = 'disabled'
        nextAutoDisabled = true
      } else {
        const target = String(params[1]) as 'staged' | 'active' | 'disabled'
        if (sql.includes('AND state IS DISTINCT FROM $2') && row.state === target) {
          return { rows: [], rowCount: 0 } as unknown as QueryResult<any>
        }
        nextState = target
        nextAutoDisabled = target === 'disabled'
      }

      const stateChanged = row.state !== nextState
      row.state = nextState
      row.pool_auto_disabled = nextAutoDisabled
      row.lock_version += 1

      if (stateChanged) {
        if (txState.inTx) {
          if (!txState.epochBumpedInTx) {
            db.epoch += 1
            txState.epochBumpedInTx = true
          }
        } else {
          db.epoch += 1
        }
      }
      return { rows: [], rowCount: 1 } as unknown as QueryResult<any>
    }

    // syncPoolBindingEnabledForCanonicalModel: same-tx binding sync
    if (sql.startsWith('UPDATE model_logical_pool_bindings')) {
      const canonicalModelId = String(params[0])
      const catalogActive = Boolean(params[1])
      const row = bindings.get(canonicalModelId)
      if (!row) return { rows: [], rowCount: 0 } as unknown as QueryResult<any>
      const nextEnabled = catalogActive === false ? false : !row.admin_disabled
      if (row.enabled === nextEnabled) {
        return { rows: [], rowCount: 0 } as unknown as QueryResult<any>
      }
      row.enabled = nextEnabled
      return { rows: [], rowCount: 1 } as unknown as QueryResult<any>
    }

    throw new Error(`Unexpected SQL in mock DB: ${sql}`)
  }

  db.pool = {
    query: (sql: string, params?: unknown[]) =>
      executeQuery(sql, params ?? [], { inTx: false, epochBumpedInTx: false }),
    connect: async (): Promise<PoolClient> => {
      const txState = { inTx: false, epochBumpedInTx: false }
      return {
        query: (sql: string, params?: unknown[]) => executeQuery(sql, params ?? [], txState),
        release: () => {},
      } as unknown as PoolClient
    },
  } as unknown as Pool

  return db
}

function makeProbeResult(
  db: MockEpochDb,
  snapshot: RemoteProbeSnapshot,
): ExecuteLiveRemoteDriverProbeResult {
  const reg = loadRemoteDriverRegistry().get('antigravity')!
  const probeFingerprint = computeProbeFingerprintTs(snapshot, {
    driverDigest: reg.driverDigest,
    coreDigest: reg.coreDigest,
    policySha256: POLICY_SHA,
  })
  return {
    profileRow: { ...db.profile },
    profileId: PROFILE_ID,
    nodeId: NODE_ID,
    driverId: 'antigravity',
    engineId: 'antigravity',
    probeFingerprint,
    driverDigest: reg.driverDigest,
    coreDigest: reg.coreDigest,
    policySha256: POLICY_SHA,
    snapshot,
    matchedVerifiedFingerprint: db.profile.verified_fingerprint === probeFingerprint,
    nonBlobDriverContext: {},
  }
}

test('isAntigravitySyntheticFallbackSnapshot identifies synthetic fallback vs real model snapshots', () => {
  const fallbackSnap = makeSyntheticFallbackAntigravitySnapshot()
  const realSnap = makeRealAntigravitySnapshot()
  const codexSnap: RemoteProbeSnapshot = {
    ...fallbackSnap,
    driverId: 'codex',
    engineId: 'codex',
  }

  assert.equal(isAntigravitySyntheticFallbackSnapshot(fallbackSnap), true)
  assert.equal(isAntigravitySyntheticFallbackSnapshot(realSnap), false)
  assert.equal(isAntigravitySyntheticFallbackSnapshot(codexSnap), false)
})

test('syncProfileOffersCatalogState issues zero UPDATEs and zero epoch bumps when catalog already matches', async () => {
  const db = createMockEpochDb({ initialProfileReady: true })

  const res = await syncProfileOffersCatalogState(db.pool, PROFILE_ID)

  assert.equal(res.length, 5)
  assert.ok(res.every((r) => r.catalogState === 'active'))
  assert.equal(db.catalogUpdateSqls.length, 0)
  assert.equal(db.epoch, 522)
  for (const row of db.catalog.values()) {
    assert.equal(row.lock_version, 5)
  }
})

test('syncProfileOffersCatalogState batches all 5 model transitions into ONE transaction (+1 epoch bump per sync, not +5) and keeps model_logical_pool_bindings in sync (OCV5-1005)', async () => {
  const db = createMockEpochDb({
    initialProfileReady: false,
    initialBindingStates: {
      // Simulate admin explicitly disabling one binding via PUT
      'antigravity-orchestrator-carbon-remote': { enabled: false, admin_disabled: true },
    },
  })

  // All 5 active -> disabled in a single transaction => +1 epoch bump (522 -> 523)
  const disabledRes = await syncProfileOffersCatalogState(db.pool, PROFILE_ID)
  assert.equal(disabledRes.length, 5)
  assert.ok(disabledRes.every((r) => r.catalogState === 'disabled'))
  assert.equal(db.catalogUpdateSqls.length, 5)
  assert.ok(db.catalogUpdateSqls.every((sql) => sql.includes('AND state IS DISTINCT FROM $2')))
  assert.equal(db.epoch, 523)
  for (const row of db.bindings.values()) {
    assert.equal(row.enabled, false)
  }

  // Re-running while still disabled => 0 UPDATEs, 0 epoch bumps
  const noopRes = await syncProfileOffersCatalogState(db.pool, PROFILE_ID)
  assert.equal(noopRes.length, 5)
  assert.equal(db.catalogUpdateSqls.length, 5)
  assert.equal(db.epoch, 523)

  // Profile becomes ready again => all 5 auto-disabled -> active in ONE transaction:
  // OCV5-961: pure remote auto-recovery MUST NOT bump global `model_security_epoch` (stays 523),
  // emits `model_catalog_changed` + `pricing_changed`, recovers auto-disabled bindings to enabled=true,
  // and preserves explicit admin_disabled binding as enabled=false!
  db.profile.execution_ready = true
  const activeRes = await syncProfileOffersCatalogState(db.pool, PROFILE_ID)
  assert.equal(activeRes.length, 5)
  assert.ok(activeRes.every((r) => r.catalogState === 'active'))
  assert.equal(db.catalogUpdateSqls.length, 10)
  assert.equal(db.epoch, 523)
  assert.ok(db.notifications.includes('model_catalog_changed'))
  assert.ok(db.notifications.includes('pricing_changed'))
  assert.equal(db.bindings.get('antigravity-gemini-4-neon-remote')?.enabled, true)
  assert.equal(db.bindings.get('antigravity-gemini-4-carbon-remote')?.enabled, true)
  assert.equal(db.bindings.get('antigravity-gemini-4-hydrogen-remote')?.enabled, true)
  assert.equal(db.bindings.get('antigravity-orchestrator-neon-remote')?.enabled, true)
  assert.equal(db.bindings.get('antigravity-orchestrator-carbon-remote')?.enabled, false)
})

test('syncProfileOffersCatalogState preserves staged & global admin disables and batches staged+disabled->active in one tx', async () => {
  const db = createMockEpochDb({
    initialProfileReady: false,
    initialCatalogStates: {
      'antigravity-gemini-4-carbon-remote': { state: 'staged', pool_auto_disabled: false },
      'antigravity-gemini-4-hydrogen-remote': { state: 'disabled', pool_auto_disabled: false },
      'antigravity-gemini-4-neon-remote': { state: 'disabled', pool_auto_disabled: true },
      'antigravity-orchestrator-carbon-remote': { state: 'disabled', pool_auto_disabled: true },
      'antigravity-orchestrator-neon-remote': { state: 'disabled', pool_auto_disabled: true },
    },
  })

  // With nextActive = 0, staged stays staged and disabled stays disabled => 0 UPDATEs, 0 epoch bumps
  await syncProfileOffersCatalogState(db.pool, PROFILE_ID)
  assert.equal(db.catalog.get('antigravity-gemini-4-carbon-remote')?.state, 'staged')
  assert.equal(db.catalogUpdateSqls.length, 0)
  assert.equal(db.epoch, 522)

  // Restore profile readiness: staged->active + 3 auto-disabled->active batch into ONE tx (+1 epoch bump),
  // while global admin disable on hydrogen MUST stay disabled with untouched lock_version
  db.profile.execution_ready = true
  const afterReady = await syncProfileOffersCatalogState(db.pool, PROFILE_ID)
  const hydrogen = afterReady.find((r) => r.canonicalModelId === 'antigravity-gemini-4-hydrogen-remote')
  assert.equal(hydrogen?.catalogState, 'disabled')
  assert.equal(db.catalog.get('antigravity-gemini-4-hydrogen-remote')?.state, 'disabled')
  assert.equal(db.catalog.get('antigravity-gemini-4-hydrogen-remote')?.lock_version, 5)
  assert.equal(db.catalog.get('antigravity-gemini-4-carbon-remote')?.state, 'active')
  assert.equal(db.catalogUpdateSqls.length, 4)
  assert.equal(db.epoch, 523)
})

test('driftScheduler ignores unstable flapping probe fingerprints without drifting or bumping epoch', async () => {
  const db = createMockEpochDb({ initialProfileReady: true })
  const snapA = makeRealAntigravitySnapshot({ cliVersion: '1.5.19' })
  const snapB = makeRealAntigravitySnapshot({ cliVersion: '1.5.20' })
  const warnings: string[] = []
  let probeCalls = 0

  const sched = startRemoteDriverDriftScheduler({
    pool: db.pool,
    initialDelayMs: 600_000,
    suiteDigest: SUITE_DIGEST,
    log: { warn: (msg) => warnings.push(msg) },
    probeExecutor: async () => {
      probeCalls += 1
      return makeProbeResult(db, probeCalls === 1 ? snapA : snapB)
    },
  })

  await sched.runOnce()
  await sched.stop()

  assert.equal(probeCalls, 2)
  assert.equal(db.profile.execution_ready, true)
  assert.equal(db.profile.ready_generation, '25')
  assert.equal(db.verificationRuns.length, 0)
  assert.equal(db.catalogUpdateSqls.length, 0)
  assert.equal(db.epoch, 522)
  assert.ok(warnings.includes('remoteDriverDrift ignored unstable non-verified probe fingerprint'))
})

test('driftScheduler recovers from transient single-probe glitch on confirmation retry with zero drift and zero epoch bumps', async () => {
  const db = createMockEpochDb({ initialProfileReady: true })
  const realSnap = makeRealAntigravitySnapshot()
  const fallbackSnap = makeSyntheticFallbackAntigravitySnapshot()
  const warnings: string[] = []
  let probeCalls = 0

  const sched = startRemoteDriverDriftScheduler({
    pool: db.pool,
    initialDelayMs: 600_000,
    suiteDigest: SUITE_DIGEST,
    log: { warn: (msg) => warnings.push(msg) },
    probeExecutor: async () => {
      probeCalls += 1
      return makeProbeResult(db, probeCalls === 1 ? fallbackSnap : realSnap)
    },
  })

  await sched.runOnce()
  await sched.stop()

  assert.equal(probeCalls, 2)
  assert.equal(db.profile.execution_ready, true)
  assert.equal(db.profile.ready_generation, '25')
  assert.equal(db.verificationRuns.length, 0)
  assert.equal(db.catalogUpdateSqls.length, 0)
  assert.equal(db.epoch, 522)
  assert.ok(
    warnings.includes('remoteDriverDrift transient probe mismatch recovered on confirmation retry'),
  )
})

test('driftScheduler ignores persistent synthetic antigravity fallback when profile was verified on real models', async () => {
  const db = createMockEpochDb({ initialProfileReady: true })
  const fallbackSnap = makeSyntheticFallbackAntigravitySnapshot()
  const warnings: string[] = []
  let probeCalls = 0

  const sched = startRemoteDriverDriftScheduler({
    pool: db.pool,
    initialDelayMs: 600_000,
    suiteDigest: SUITE_DIGEST,
    log: { warn: (msg) => warnings.push(msg) },
    probeExecutor: async () => {
      probeCalls += 1
      return makeProbeResult(db, fallbackSnap)
    },
  })

  await sched.runOnce()
  await sched.stop()

  assert.equal(probeCalls, 2)
  assert.equal(db.profile.execution_ready, true)
  assert.equal(db.profile.ready_generation, '25')
  assert.equal(db.verificationRuns.length, 0)
  assert.equal(db.catalogUpdateSqls.length, 0)
  assert.equal(db.epoch, 522)
  assert.ok(warnings.includes('remoteDriverDrift ignored synthetic antigravity fallback probe'))
})

test('driftScheduler still triggers fail-closed drift and single-tx catalog disable on genuine confirmed CLI upgrade', async () => {
  const db = createMockEpochDb({ initialProfileReady: true })
  const upgradedSnap = makeRealAntigravitySnapshot({
    cliVersion: '1.5.19',
    cliSha256: CLI_SHA_UPGRADED,
  })
  let probeCalls = 0

  const sched = startRemoteDriverDriftScheduler({
    pool: db.pool,
    initialDelayMs: 600_000,
    suiteDigest: SUITE_DIGEST,
    probeExecutor: async () => {
      probeCalls += 1
      return makeProbeResult(db, upgradedSnap)
    },
  })

  await sched.runOnce()
  await sched.stop()

  assert.equal(probeCalls, 2)
  assert.equal(db.profile.execution_ready, false)
  assert.equal(db.profile.ready_generation, '26')
  assert.equal(db.verificationRuns.length, 1)
  // All 5 offers disabled inside ONE transaction => +1 epoch bump (522 -> 523), NOT +5!
  assert.equal(db.catalogUpdateSqls.length, 5)
  assert.equal(db.epoch, 523)
  for (const row of db.catalog.values()) {
    assert.equal(row.state, 'disabled')
    assert.equal(row.pool_auto_disabled, true)
  }
})

test('OCV5-961: isPureRemoteAutoRecoveryTransition strictly distinguishes pure auto-recovery from tightening or drift', () => {
  assert.equal(
    isPureRemoteAutoRecoveryTransition({
      prevState: 'disabled',
      nextState: 'active',
      poolAutoDisabled: true,
    }),
    true,
  )
  // Global admin disable recovery is NOT an auto-recovery
  assert.equal(
    isPureRemoteAutoRecoveryTransition({
      prevState: 'disabled',
      nextState: 'active',
      poolAutoDisabled: false,
    }),
    false,
  )
  // Disable/tightening is NEVER a pure recovery
  assert.equal(
    isPureRemoteAutoRecoveryTransition({
      prevState: 'active',
      nextState: 'disabled',
      poolAutoDisabled: false,
    }),
    false,
  )
  // Staged first-time activation or execution drift must still bump epoch
  assert.equal(
    isPureRemoteAutoRecoveryTransition({
      prevState: 'staged',
      nextState: 'active',
      poolAutoDisabled: false,
    }),
    false,
  )
  assert.equal(
    isPureRemoteAutoRecoveryTransition({
      prevState: 'disabled',
      nextState: 'active',
      poolAutoDisabled: true,
      executionDrift: true,
    }),
    false,
  )
})

test('OCV5-961: publishRemoteModelOffers suppresses global epoch bump on pure remote auto-recovery but bumps on tightening', async () => {
  let epoch = 600
  const notifications: string[] = []
  let catalogState: 'active' | 'disabled' = 'disabled'
  let poolAutoDisabled = true
  let activeOffers = 0
  let catalogSyncGuc = false
  let epochBumpedInTx = false

  const baseCapabilityProfile = {
    supports_vision: false,
    reasoning: { supported: ['low', 'medium', 'high'], codex_model_default: null },
    ccb: { capability_zero: true, supports_thinking: false, context_owner: 'box-native-v1' },
  }

  const mockPool = {
    connect: async () => {
      epochBumpedInTx = false
      catalogSyncGuc = false
      return {
        query: async (rawSql: string, params: unknown[] = []) => {
          const sql = rawSql.replace(/\s+/g, ' ').trim()
          if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') {
            epochBumpedInTx = false
            return { rows: [], rowCount: 0 }
          }
          if (sql.includes("set_config('openclaude.catalog_sync', '1', true)")) {
            catalogSyncGuc = true
            return { rows: [], rowCount: 1 }
          }
          if (sql.includes("set_config('openclaude.catalog_sync', '0', true)")) {
            catalogSyncGuc = false
            return { rows: [], rowCount: 1 }
          }
          if (sql.includes("set_config('openclaude.epoch_bumped', '1', true)")) {
            epochBumpedInTx = true
            return { rows: [], rowCount: 1 }
          }
          if (sql.includes('pg_notify(')) {
            if (sql.includes("'model_catalog_changed'")) notifications.push('model_catalog_changed')
            if (sql.includes("'pricing_changed'")) notifications.push('pricing_changed')
            return { rows: [], rowCount: 1 }
          }
          if (sql.includes('FROM remote_agent_profiles p')) {
            return {
              rows: [
                {
                  id: PROFILE_ID,
                  node_id: NODE_ID,
                  node_label: 'node-1',
                  node_status: 'active',
                  engine: 'cc',
                  runner_mode: 'interactive',
                  profile_name: 'default',
                  probe_snapshot: null,
                },
              ],
              rowCount: 1,
            }
          }
          if (sql.startsWith('SELECT COUNT(*)::text AS cnt FROM remote_model_offers')) {
            return { rows: [{ cnt: String(activeOffers) }], rowCount: 1 }
          }
          if (sql.startsWith('SELECT p.*, o.upstream_model_id FROM remote_model_offers')) {
            return { rows: [], rowCount: 0 }
          }
          if (sql.startsWith('SELECT entry_id, state, engine, provider_id')) {
            return {
              rows: [
                {
                  entry_id: 901,
                  state: catalogState,
                  engine: 'ccb',
                  provider_id: 'remote_pool',
                  upstream_model_id: 'claude-opus-5',
                  capability_profile: baseCapabilityProfile,
                  pool_auto_disabled: poolAutoDisabled,
                  updated_by: null,
                },
              ],
              rowCount: 1,
            }
          }
          if (sql.startsWith('INSERT INTO remote_model_offers')) {
            activeOffers = params[4] === true ? 1 : 0
            return {
              rows: [
                {
                  id: 'offer-1',
                  profile_id: PROFILE_ID,
                  created_at: new Date().toISOString(),
                  updated_at: new Date().toISOString(),
                },
              ],
              rowCount: 1,
            }
          }
          if (sql.startsWith('SELECT input_per_mtok')) {
            return { rows: [], rowCount: 0 }
          }
          if (sql.startsWith('SELECT context_window, capability_profile FROM model_catalog')) {
            return {
              rows: [{ context_window: 200000, capability_profile: baseCapabilityProfile }],
              rowCount: 1,
            }
          }
          if (sql.startsWith('INSERT INTO model_pricing')) {
            if (!catalogSyncGuc && !epochBumpedInTx) {
              epoch += 1
              epochBumpedInTx = true
            }
            return { rows: [], rowCount: 1 }
          }
          if (sql.startsWith('UPDATE model_catalog')) {
            const nextState = String(params[1]) as 'active' | 'disabled'
            const nextAutoDisabled = Boolean(params[2])
            if (catalogState !== nextState && !epochBumpedInTx) {
              epoch += 1
              epochBumpedInTx = true
            }
            catalogState = nextState
            poolAutoDisabled = nextAutoDisabled
            return { rows: [], rowCount: 1 }
          }
          if (sql.startsWith('UPDATE model_logical_pool_bindings')) {
            return { rows: [], rowCount: 1 }
          }
          throw new Error(`Unexpected SQL in publishRemoteModelOffers mock: ${sql}`)
        },
        release: () => {},
      }
    },
  } as unknown as Pool

  // 1) Pure remote auto-recovery (disabled + pool_auto_disabled=true -> active): ZERO epoch bump!
  const recovered = await publishRemoteModelOffers(
    {
      profile_id: PROFILE_ID,
      allowActivateExecution: true,
      offers: [{ upstream_model_id: 'claude-opus-5', base_display_name: 'Claude Opus 5', enabled: true }],
    },
    mockPool,
  )
  assert.equal(recovered[0]?.catalog_state, 'active')
  assert.equal(catalogState, 'active')
  assert.equal(poolAutoDisabled, false)
  assert.equal(epoch, 600)
  assert.ok(notifications.includes('model_catalog_changed'))

  // 2) Tightening disable (active -> disabled): MUST bump epoch immediately (600 -> 601)!
  const disabled = await publishRemoteModelOffers(
    {
      profile_id: PROFILE_ID,
      allowActivateExecution: true,
      offers: [{ upstream_model_id: 'claude-opus-5', base_display_name: 'Claude Opus 5', enabled: false }],
    },
    mockPool,
  )
  assert.equal(disabled[0]?.catalog_state, 'disabled')
  assert.equal(catalogState, 'disabled')
  assert.equal(poolAutoDisabled, true)
  assert.equal(epoch, 601)
})
