import '../../../__tests__/helpers/selfhostRemoteModels.js'
import assert from 'node:assert/strict'
import test from 'node:test'
import { defaultCutoverInFlightTracker as tracker } from '../../../logging/cutoverInFlight.js'
import type { RemoteProbeSnapshot } from '@openclaude/protocol'
import type { Pool, PoolClient, QueryResult } from 'pg'
import {
  computeProbeFingerprintTs,
  extractRemoteProbeErrorCode,
  isRemoteProbeDigestMismatchError,
  recordProductionDriverProbeFailure,
  recordProductionDriverProbeSnapshot,
  verifyProfileReadyForV4,
} from '../driftCoordinator.js'
import {
  isAntigravitySyntheticFallbackSnapshot,
  startRemoteDriverDriftScheduler,
} from '../driftScheduler.js'
import type { ExecuteLiveRemoteDriverProbeResult } from '../liveProbe.js'
import { resolveProbedUpstreamModel } from '../modelResolution.js'
import { loadRemoteDriverRegistry } from '../registry.js'
import {
  createRemoteBrainPoolAdapter,
  isPureRemoteAutoRecoveryTransition,
  listRemotePoolOverview,
  publishRemoteModelOffers,
} from '../../remoteBrainPool.js'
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
  readonly alertOutbox: Array<Record<string, any>>
  readonly catalogUpdateSqls: string[]
  readonly notifications: string[]
  epoch: number
  txCount: number
}

function createMockEpochDb(options: {
  initialCatalogStates?: Partial<Record<string, Partial<CatalogRowState>>>
  initialBindingStates?: Partial<Record<string, Partial<BindingRowState>>>
  pinnedRunningTurn?: boolean
  initialProfileReady?: boolean
  initialSnapshot?: RemoteProbeSnapshot
  alertChannels?: Array<{ id: string; event_types: string[] }>
  omitAlertTables?: boolean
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
    node_label: 'cc5-us',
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
    probe_failures: 0,
    last_error: null,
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
  const alertOutbox: Array<Record<string, any>> = []
  const alertChannels = options.alertChannels ?? [{ id: '1', event_types: [] }]
  const catalogUpdateSqls: string[] = []
  const notifications: string[] = []
  const db: MockEpochDb = {
    pool: null as unknown as Pool,
    catalog,
    bindings,
    profile,
    verificationRuns,
    alertOutbox,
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

    if (sql.includes('FROM remote_agent_bindings b') && sql.includes('JOIN remote_driver_verification_runs')) {
      assert.match(sql, /b.state = 'running'/)
      assert.match(sql, /r.state = 'passed'/)
      assert.match(sql, /b.probe_fingerprint = r.target_fingerprint/)
      assert.deepEqual(params, [PROFILE_ID, '25', AUTH_EPOCH, profile.verified_fingerprint, SUITE_DIGEST])
      return { rows: options.pinnedRunningTurn ? [{ pinned: 1 }] : [] } as unknown as QueryResult<any>
    }

    // Reap expired verification runs
    if (sql.includes('FROM remote_driver_verification_runs') && sql.includes("state = 'running'")) {
      return { rows: [], rowCount: 0 } as unknown as QueryResult<any>
    }

    // Drift scheduler profile listing
    if (
      sql.startsWith('SELECT p.id, p.execution_ready') &&
      sql.includes('FROM remote_agent_profiles p')
    ) {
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

    // recordProductionDriverProbeFailure profile lock
    if (
      sql.startsWith('SELECT id, node_id, driver_id, engine_id, execution_ready FROM remote_agent_profiles') &&
      sql.includes('FOR UPDATE')
    ) {
      return {
        rows: [
          {
            id: profile.id,
            node_id: profile.node_id,
            driver_id: profile.driver_id,
            engine_id: profile.engine_id,
            execution_ready: profile.execution_ready,
          },
        ],
        rowCount: 1,
      } as unknown as QueryResult<any>
    }

    // recordProductionDriverProbeFailure profile update
    if (sql.startsWith('UPDATE remote_agent_profiles SET probe_failures = COALESCE(probe_failures, 0) + 1')) {
      profile.probe_failures = Number(profile.probe_failures ?? 0) + 1
      profile.last_error = String(params[1])
      if (params[2] === true) {
        profile.execution_ready = false
      }
      return { rows: [], rowCount: 1 } as unknown as QueryResult<any>
    }

    // admin_alert_outbox dedupe check
    if (sql.startsWith('SELECT 1 FROM admin_alert_outbox')) {
      if (options.omitAlertTables) {
        throw new Error('relation "admin_alert_outbox" does not exist')
      }
      const eventType = String(params[0])
      const dedupeKey = String(params[1])
      const exists = alertOutbox.some(
        (row) => row.event_type === eventType && row.dedupe_key === dedupeKey,
      )
      return { rows: exists ? [{ '?column?': 1 }] : [], rowCount: exists ? 1 : 0 } as unknown as QueryResult<any>
    }

    // admin_alert_channels lookup
    if (sql.includes('FROM admin_alert_channels')) {
      if (options.omitAlertTables) {
        throw new Error('relation "admin_alert_channels" does not exist')
      }
      return { rows: alertChannels, rowCount: alertChannels.length } as unknown as QueryResult<any>
    }

    // admin_alert_outbox insert
    if (sql.startsWith('INSERT INTO admin_alert_outbox')) {
      if (options.omitAlertTables) {
        throw new Error('relation "admin_alert_outbox" does not exist')
      }
      const eventType = String(params[0])
      const dedupeKey = String(params[1])
      const title = String(params[2])
      const body = String(params[3])
      const payload = JSON.parse(String(params[4]))
      const isSkipped = sql.includes("'skipped'")
      const status = isSkipped ? 'skipped' : 'pending'
      const channelIds: Array<string | null> = isSkipped
        ? [null]
        : Array.isArray(params[5])
          ? params[5].map((id: unknown) => String(id))
          : [String(params[5])]
      let inserted = 0
      for (const channelId of channelIds) {
        if (!isSkipped) {
          const dup = alertOutbox.some(
            (row) =>
              row.channel_id === channelId &&
              row.dedupe_key === dedupeKey &&
              (row.status === 'pending' || row.status === 'failed'),
          )
          if (dup) continue
        }
        alertOutbox.push({
          event_type: eventType,
          dedupe_key: dedupeKey,
          title,
          body,
          payload,
          channel_id: channelId,
          status,
        })
        inserted += 1
      }
      return { rows: [], rowCount: inserted } as unknown as QueryResult<any>
    }

    // recordDriverProbeSnapshotInternal profile lock
    if (sql === 'SELECT * FROM remote_agent_profiles WHERE id = $1 FOR UPDATE') {
      return { rows: [{ ...profile }], rowCount: 1 } as unknown as QueryResult<any>
    }

    // Additions are evidence, not a replacement for the current placement authority.
    if (sql.startsWith('UPDATE remote_agent_profiles SET execution_manifest = jsonb_set(')) {
      assert.match(sql, /'\{pendingModelAdditions\}'/)
      assert.doesNotMatch(sql, /probe_snapshot|discovered_models|verified_fingerprint|ready_generation/)
      profile.execution_manifest.pendingModelAdditions = JSON.parse(String(params[1]))
      profile.last_probe_ok_at = new Date()
      profile.probe_failures = 0
      profile.last_error = null
      return { rows: [], rowCount: 1 } as unknown as QueryResult<any>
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
      profile.probe_failures = 0
      profile.last_error = null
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

function withExtraModels(previous: RemoteProbeSnapshot): RemoteProbeSnapshot {
  return {
    ...previous,
    observedAt: '2026-12-18T15:47:38Z',
    rawResponseSha256: 'b'.repeat(64),
    models: [
      { ...previous.models[0], upstreamModelId: 'gemini-helium-high', displayName: 'Helium' },
      ...previous.models.slice().reverse(),
    ],
  }
}

test('confirmed additions refresh the verified set without granting new models or invalidating leases', async () => {
  const previous = makeRealAntigravitySnapshot()
  const db = createMockEpochDb({ initialSnapshot: previous })
  const original = db.profile.verified_fingerprint
  const next = withExtraModels(previous)
  const observed = makeProbeResult(db, next)
  db.profile.last_probe_ok_at = new Date(0)
  const scheduler = startRemoteDriverDriftScheduler({
    pool: db.pool, initialDelayMs: 600_000, suiteDigest: SUITE_DIGEST,
    probeExecutor: async () => makeProbeResult(db, next),
  })
  try {
    await scheduler.runOnce()
    await scheduler.runOnce()
  } finally { await scheduler.stop() }
  assert.notEqual(observed.probeFingerprint, original)
  assert.equal(db.profile.execution_ready, true)
  assert.equal(db.profile.ready_generation, '25')
  assert.equal(db.profile.verified_fingerprint, original)
  assert.equal(db.profile.execution_manifest.latestFingerprint, original)
  assert.deepEqual(db.profile.execution_manifest.pendingModelAdditions, {
    fingerprint: observed.probeFingerprint,
    upstreamModelIds: ['gemini-helium-high'],
    observedAt: next.observedAt,
  })
  assert.equal(db.verificationRuns.length, 0)
  assert.equal(db.catalogUpdateSqls.length, 0)
  assert.equal(db.epoch, 522)
  for (const row of db.bindings.values()) assert.equal(row.enabled, true)
  const placed = verifyProfileReadyForV4(db.profile, observed.driverDigest, observed.coreDigest)
  assert.ok(placed.ready)
  assert.equal(placed.fingerprint, original)
  assert.deepEqual(placed.snapshot, previous)
  assert.equal(resolveProbedUpstreamModel('antigravity', 'gemini-4-neon-high', placed.snapshot), 'gemini-4-neon-high')
  assert.equal(resolveProbedUpstreamModel('antigravity', 'gemini-helium-high', placed.snapshot), null)

  // Explicit commissioning must still verify the *whole* new set before enabling it.
  const forced = await recordProductionDriverProbeSnapshot(db.pool, {
    profileId: PROFILE_ID, snapshot: next, policySha256: POLICY_SHA, suiteDigest: SUITE_DIGEST,
    observedAuthEpoch: AUTH_EPOCH, forceManualRetry: true,
  })
  assert.equal(forced.executionReady, false)
  assert.equal(forced.readyGeneration, '26')
  assert.equal(db.verificationRuns[0].target_fingerprint, observed.probeFingerprint)
  assert.equal(db.profile.execution_manifest.pendingModelAdditions, undefined)
})

test('an addition never masks removal, identity, artifact, policy or capability drift', async () => {
  for (const drift of [
    'removal', 'vision', 'efforts', 'default', 'thinking', 'cli', 'native', 'bridge',
    'account', 'plan', 'auth', 'authRace', 'unhealthy', 'policy', 'bundle', 'badBaseline',
  ]) {
    const previous = makeRealAntigravitySnapshot()
    const db = createMockEpochDb({ initialSnapshot: structuredClone(previous) })
    const next = withExtraModels(previous)
    const existing = next.models[1]
    if (drift === 'removal') Object.assign(next, { models: [
      ...next.models.slice(1), { ...next.models[0], upstreamModelId: 'different' }, next.models[0],
    ].filter((m) => m.upstreamModelId !== existing.upstreamModelId) })
    if (drift === 'vision') Object.assign(existing, { supportsVision: false })
    if (drift === 'efforts') Object.assign(existing, { supportedEfforts: ['medium'] })
    if (drift === 'default') Object.assign(existing, { defaultEffort: 'low' })
    if (drift === 'thinking') Object.assign(existing, { supportsAdaptiveThinking: false })
    if (drift === 'cli') Object.assign(next, { cliSha256: CLI_SHA_UPGRADED })
    if (drift === 'native') Object.assign(next, { nativeSha256: CLI_SHA_UPGRADED })
    if (drift === 'bridge') Object.assign(next, { bridgeSha256: CLI_SHA_UPGRADED })
    if (drift === 'account') Object.assign(next, { accountHint: 'changed' })
    if (drift === 'plan') Object.assign(next, { planType: 'changed' })
    if (drift === 'auth') db.profile.execution_manifest.unverifiedAuthChangeWhileUnhealthy = true
    if (drift === 'unhealthy') Object.assign(next, { authPresent: false })
    if (drift === 'policy') db.profile.execution_manifest.policySha256 = 'f'.repeat(64)
    if (drift === 'bundle') pinPreviousBundle(db, previous)
    if (drift === 'badBaseline') db.profile.probe_snapshot.models[0].supportsVision = false
    const outcome = await recordProductionDriverProbeSnapshot(db.pool, {
      profileId: PROFILE_ID, snapshot: next, policySha256: POLICY_SHA, suiteDigest: SUITE_DIGEST,
      observedAuthEpoch: drift === 'authRace' ? 'different' : AUTH_EPOCH,
    })
    assert.equal(outcome.executionReady, false, drift)
    assert.equal(outcome.readyGeneration, '26', drift)
    assert.equal(outcome.bundleReverification, undefined, drift)
  }
})

function pinPreviousBundle(db: MockEpochDb, previous: RemoteProbeSnapshot) {
  const manifest = db.profile.execution_manifest
  manifest.coreDigest = '0'.repeat(64)
  const verified = computeProbeFingerprintTs(previous, manifest)
  db.profile.verified_fingerprint = verified
  manifest.latestFingerprint = verified
  manifest.verifiedFingerprint = verified
}

test('healthy registered bundle revalidation gates new lanes without expiring active turns', async () => {
  const db = createMockEpochDb({ initialProfileReady: true })
  const snapshot = makeRealAntigravitySnapshot()
  pinPreviousBundle(db, snapshot)
  const scheduler = startRemoteDriverDriftScheduler({
    pool: db.pool, initialDelayMs: 600_000, suiteDigest: SUITE_DIGEST,
    probeExecutor: async () => makeProbeResult(db, snapshot),
  })
  try { await scheduler.runOnce() } finally { await scheduler.stop() }
  assert.equal(db.profile.execution_ready, false, 'do not place new work on an unverified generation')
  assert.equal(db.verificationRuns.length, 1)
  assert.equal(db.verificationRuns[0].state, 'pending')
  assert.equal(db.epoch, 522, 'previously signed turns must still renew')
  assert.equal(db.catalogUpdateSqls.length, 0)
  for (const row of db.bindings.values()) assert.equal(row.enabled, true)
  // Mirror the verified-fingerprint CAS, not merely the readiness bit.
  const target = db.verificationRuns[0].target_fingerprint
  assert.equal(target, makeProbeResult(db, snapshot).probeFingerprint)
  db.profile.verified_fingerprint = target
  db.profile.execution_manifest.verifiedFingerprint = target
  db.profile.execution_ready = true
  await syncProfileOffersCatalogState(db.pool, PROFILE_ID)
  assert.equal(db.epoch, 522)
})

test('bundle change cannot hide simultaneous CLI, capability, policy or identity drift', async () => {
  for (const mismatch of ['cli', 'capability', 'policy', 'identity', 'unhealthy', 'unverified']) {
    const db = createMockEpochDb({ initialProfileReady: true })
    const snapshot = makeRealAntigravitySnapshot()
    pinPreviousBundle(db, snapshot)
    const next = structuredClone(snapshot)
    if (mismatch === 'cli') Object.assign(next, { cliSha256: CLI_SHA_UPGRADED })
    if (mismatch === 'capability') Object.assign(next.models[0], { supportsVision: !next.models[0].supportsVision })
    if (mismatch === 'policy') db.profile.execution_manifest.policySha256 = 'f'.repeat(64)
    if (mismatch === 'identity') db.profile.execution_manifest.unverifiedAuthChangeWhileUnhealthy = true
    if (mismatch === 'unhealthy') Object.assign(next, { authPresent: false })
    if (mismatch === 'unverified') db.profile.verified_fingerprint = null
    const scheduler = startRemoteDriverDriftScheduler({
      pool: db.pool, initialDelayMs: 600_000, suiteDigest: SUITE_DIGEST,
      probeExecutor: async () => makeProbeResult(db, next),
    })
    try { await scheduler.runOnce() } finally { await scheduler.stop() }
    assert.equal(db.profile.execution_ready, false, mismatch)
    assert.equal(db.epoch, 523, mismatch)
  }
})

test('CLI upgrade drains pinned verified turns but blocks placement until verification (OCV5-1585)', async () => {
  const next = makeRealAntigravitySnapshot({ cliVersion: '1.5.19', cliSha256: CLI_SHA_UPGRADED })
  for (const outcome of ['passed', 'failed']) {
    const db = createMockEpochDb({ pinnedRunningTurn: true })
    const scheduler = startRemoteDriverDriftScheduler({
      pool: db.pool, initialDelayMs: 600_000, suiteDigest: SUITE_DIGEST,
      probeExecutor: async () => makeProbeResult(db, next),
    })
    try { await scheduler.runOnce() } finally { await scheduler.stop() }
    const run = db.verificationRuns[0]
    assert.equal(run.state, 'pending')
    assert.equal(db.profile.ready_generation, '26')
    assert.equal(db.profile.execution_ready, false)
    const probe = makeProbeResult(db, next)
    assert.equal(verifyProfileReadyForV4(db.profile, probe.driverDigest, probe.coreDigest).ready, false)
    assert.equal(db.epoch, 522, 'do not revoke the old turn during a CLI-only recheck')
    assert.equal(db.catalogUpdateSqls.length, 0)
    run.state = outcome
    if (outcome === 'passed') {
      db.profile.verified_fingerprint = run.target_fingerprint
      db.profile.execution_manifest.verifiedFingerprint = run.target_fingerprint
      db.profile.execution_ready = true
    }
    await syncProfileOffersCatalogState(db.pool, PROFILE_ID)
    assert.equal(db.epoch, outcome === 'passed' ? 522 : 523)
    for (const row of db.bindings.values()) assert.equal(row.enabled, outcome === 'passed')
  }
})

test('pinned CLI recheck cannot mask authority, capability, artifact or baseline changes', async () => {
  for (const reason of ['auth', 'account', 'plan', 'model', 'capability', 'native', 'bridge', 'policy',
    'bundle', 'manual', 'sameVersion', 'downgrade', 'badBaseline', 'authRace', 'noAuth', 'secondDrift']) {
    const db = createMockEpochDb({ pinnedRunningTurn: true })
    const next = makeRealAntigravitySnapshot({ cliVersion: '1.5.19', cliSha256: CLI_SHA_UPGRADED })
    if (reason === 'auth') db.profile.execution_manifest.unverifiedAuthChangeWhileUnhealthy = true
    if (reason === 'account') Object.assign(next, { accountHint: 'new' })
    if (reason === 'plan') Object.assign(next, { planType: 'other' })
    if (reason === 'model') Object.assign(next, { models: next.models.slice(1) })
    if (reason === 'capability') Object.assign(next.models[0], { supportsVision: false })
    if (reason === 'native') Object.assign(next, { nativeSha256: CLI_SHA_UPGRADED })
    if (reason === 'bridge') Object.assign(next, { bridgeSha256: CLI_SHA_UPGRADED })
    if (reason === 'policy') db.profile.execution_manifest.policySha256 = 'f'.repeat(64)
    if (reason === 'bundle') pinPreviousBundle(db, db.profile.probe_snapshot)
    if (reason === 'sameVersion') Object.assign(next, { cliVersion: '1.5.18' })
    if (reason === 'downgrade') Object.assign(next, { cliVersion: '1.5.17' })
    if (reason === 'badBaseline') db.profile.probe_snapshot.models[0].supportsVision = false
    if (reason === 'noAuth') Object.assign(next, { authPresent: false })
    if (reason === 'secondDrift') db.profile.execution_ready = false
    const result = await recordProductionDriverProbeSnapshot(db.pool, {
      profileId: PROFILE_ID, snapshot: next, policySha256: POLICY_SHA, suiteDigest: SUITE_DIGEST,
      observedAuthEpoch: reason === 'authRace' ? 'rotated' : AUTH_EPOCH, forceManualRetry: reason === 'manual',
    })
    assert.equal(result.executionReady, false, reason)
    assert.equal(result.cliReverification, undefined, reason)
  }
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

test('extractRemoteProbeErrorCode & isRemoteProbeDigestMismatchError classify probe errors accurately', () => {
  assert.equal(
    extractRemoteProbeErrorCode(new Error('REMOTE_PROBE_CORE_DIGEST_MISMATCH')),
    'REMOTE_PROBE_CORE_DIGEST_MISMATCH',
  )
  assert.equal(
    extractRemoteProbeErrorCode(new Error('probe failed: REMOTE_PROBE_DRIVER_DIGEST_MISMATCH on cc5-us')),
    'REMOTE_PROBE_DRIVER_DIGEST_MISMATCH',
  )
  assert.equal(
    extractRemoteProbeErrorCode({ code: 'REMOTE_SSH_TIMEOUT', message: 'timed out' }),
    'REMOTE_SSH_TIMEOUT',
  )
  assert.equal(extractRemoteProbeErrorCode(new Error('connection reset by peer')), 'REMOTE_PROBE_FAILED')

  assert.equal(isRemoteProbeDigestMismatchError(new Error('REMOTE_PROBE_CORE_DIGEST_MISMATCH')), true)
  assert.equal(isRemoteProbeDigestMismatchError(new Error('REMOTE_PROBE_DRIVER_DIGEST_MISMATCH')), true)
  assert.equal(isRemoteProbeDigestMismatchError(new Error('REMOTE_SSH_TIMEOUT')), false)
})

test('driftScheduler auto-syncs v4 bundle on digest mismatch and self-heals via immediate in-tick probe retry', async () => {
  const db = createMockEpochDb({ initialProfileReady: true })
  const realSnap = makeRealAntigravitySnapshot()
  let probeCalls = 0
  const syncCalls: Array<{ nodeId: string; nodeLabel: string; profileId: string; errorCode: string }> = []
  const infos: string[] = []

  const sched = startRemoteDriverDriftScheduler({
    pool: db.pool,
    initialDelayMs: 600_000,
    suiteDigest: SUITE_DIGEST,
    log: { info: (msg) => infos.push(msg) },
    bundleSyncer: async (input) => {
      syncCalls.push(input)
      return { synced: true, detail: 'synced' }
    },
    probeExecutor: async () => {
      probeCalls += 1
      if (probeCalls === 1) {
        throw new Error('REMOTE_PROBE_CORE_DIGEST_MISMATCH')
      }
      return makeProbeResult(db, realSnap)
    },
  })

  await sched.runOnce()
  await sched.stop()

  assert.equal(probeCalls, 2)
  assert.equal(syncCalls.length, 1)
  assert.deepEqual(syncCalls[0], {
    nodeId: NODE_ID,
    nodeLabel: 'cc5-us',
    profileId: PROFILE_ID,
    errorCode: 'REMOTE_PROBE_CORE_DIGEST_MISMATCH',
  })
  assert.equal(db.profile.execution_ready, true)
  assert.equal(db.profile.probe_failures, 0)
  assert.equal(db.profile.last_error, null)
  assert.equal(db.alertOutbox.length, 0)
  assert.equal(db.catalogUpdateSqls.length, 0)
  assert.equal(db.epoch, 522)
  assert.ok(infos.includes('remoteDriverDrift auto-synced remote v4 bundle; retrying probe'))
})

test('driftScheduler persists probe failure, disables execution_ready/catalog, enforces sync cooldown, and deduplicates alerts when auto-sync fails', async () => {
  const db = createMockEpochDb({ initialProfileReady: true })
  let probeCalls = 0
  let syncCalls = 0
  const warnings: string[] = []

  const sched = startRemoteDriverDriftScheduler({
    pool: db.pool,
    initialDelayMs: 600_000,
    suiteDigest: SUITE_DIGEST,
    bundleSyncCooldownMs: 10 * 60_000,
    log: { warn: (msg) => warnings.push(msg) },
    bundleSyncer: async () => {
      syncCalls += 1
      return { synced: false, detail: 'ssh_unreachable' }
    },
    probeExecutor: async () => {
      probeCalls += 1
      throw new Error('REMOTE_PROBE_CORE_DIGEST_MISMATCH')
    },
  })

  // First tick: attempts bundle sync (fails), marks execution_ready=false, disables catalog, emits 1 alert
  await sched.runOnce()
  assert.equal(probeCalls, 1)
  assert.equal(syncCalls, 1)
  assert.equal(db.profile.execution_ready, false)
  assert.equal(db.profile.probe_failures, 1)
  assert.ok(String(db.profile.last_error).includes('REMOTE_PROBE_CORE_DIGEST_MISMATCH'))
  assert.ok(String(db.profile.last_error).includes('ssh_unreachable'))
  assert.equal(db.alertOutbox.length, 1)
  assert.equal(db.alertOutbox[0]?.event_type, 'ops.remote_driver_verification_failed')
  const reg = loadRemoteDriverRegistry().get('antigravity')!
  assert.ok(String(db.alertOutbox[0]?.dedupe_key).includes(reg.coreDigest))
  for (const row of db.catalog.values()) {
    assert.equal(row.state, 'disabled')
    assert.equal(row.pool_auto_disabled, true)
  }
  assert.equal(db.epoch, 523)

  // Simulate dispatcher already having sent the first alert:
  db.alertOutbox[0]!.status = 'sent'

  // Second tick within cooldown: skips bundleSyncer, increments probe_failures, MUST NOT spam duplicate alert
  await sched.runOnce()
  await sched.stop()

  assert.equal(probeCalls, 2)
  assert.equal(syncCalls, 1)
  assert.equal(db.profile.execution_ready, false)
  assert.equal(db.profile.probe_failures, 2)
  assert.equal(db.alertOutbox.length, 1)
  assert.ok(warnings.includes('remoteDriverDrift auto bundle sync failed'))
  assert.ok(warnings.includes('remoteDriverDrift probe refresh failed'))
})

test('recordProductionDriverProbeFailure increments probe_failures, truncates last_error <= 500, and degrades gracefully without admin_alert_* tables', async () => {
  const db = createMockEpochDb({ initialProfileReady: true, omitAlertTables: true })
  const longDetail = 'X'.repeat(700)

  // Non-digest failure keeps execution_ready=true
  const transient = await recordProductionDriverProbeFailure(db.pool, {
    profileId: PROFILE_ID,
    errorCode: 'REMOTE_SSH_TIMEOUT',
    errorDetail: longDetail,
    markNotReady: false,
  })
  assert.equal(transient.executionReadyChanged, false)
  assert.equal(transient.previousExecutionReady, true)
  assert.equal(transient.executionReady, true)
  assert.ok(transient.lastError.length <= 500)
  assert.ok(transient.lastError.startsWith('REMOTE_SSH_TIMEOUT:'))
  assert.equal(db.profile.probe_failures, 1)
  assert.equal(db.profile.execution_ready, true)

  // Digest mismatch marks not ready even when admin_alert_* tables are absent in mock pool
  const fatal = await recordProductionDriverProbeFailure(db.pool, {
    profileId: PROFILE_ID,
    errorCode: 'REMOTE_PROBE_DRIVER_DIGEST_MISMATCH',
    markNotReady: true,
    alertDedupeSuffix: 'deadbeef',
  })
  assert.equal(fatal.executionReadyChanged, true)
  assert.equal(fatal.previousExecutionReady, true)
  assert.equal(fatal.executionReady, false)
  assert.ok(fatal.lastError.includes('REMOTE_PROBE_DRIVER_DIGEST_MISMATCH'))
  assert.equal(db.profile.probe_failures, 2)
  assert.equal(db.profile.execution_ready, false)
})

test('createRemoteBrainPoolAdapter.listMembers & listRemotePoolOverview project real v4 readiness (never report active when reverify or stale)', async () => {
  const reg = loadRemoteDriverRegistry().get('antigravity')!
  const snap = makeRealAntigravitySnapshot()
  const verifiedFp = computeProbeFingerprintTs(snap, {
    driverDigest: reg.driverDigest,
    coreDigest: reg.coreDigest,
    policySha256: POLICY_SHA,
  })

  const baseProfile = {
    node_id: NODE_ID,
    node_label: 'cc5-us',
    ssh_host: '198.51.100.10',
    rtt_ms_p50: 42,
    engine: 'antigravity',
    driver_id: 'antigravity',
    engine_id: 'antigravity',
    account_fingerprint: 'acct-fp-1',
    account_hint: 'user@example.com',
    plan_type: 'consumer',
    cli_version: '1.5.18',
    runner_mode: 'interactive',
    discovered_models: [],
    quota_windows: [],
    quota_updated_at: null,
    status: 'active',
    disabled_by: null,
    cooldown_reason: null,
    cooldown_until: null,
    next_probe_at: null,
    probe_failures: 0,
    health_score: 100,
    weight: 100,
    hot_slots: 0,
    active_slots: 0,
    max_hot_slots: 4,
    max_active_slots: 2,
    last_used_at: null,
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

  const rows = [
    {
      ...baseProfile,
      id: '00000000-0000-4000-8000-000000000301',
      profile_name: 'ready-prof',
      execution_ready: true,
      verified_fingerprint: verifiedFp,
      last_probe_ok_at: new Date(Date.now() - 15 * 60_000),
      last_error: null,
    },
    {
      ...baseProfile,
      id: '00000000-0000-4000-8000-000000000302',
      profile_name: 'reverify-with-error',
      execution_ready: false,
      verified_fingerprint: verifiedFp,
      last_probe_ok_at: new Date(),
      last_error: 'REMOTE_PROBE_CORE_DIGEST_MISMATCH',
    },
    {
      ...baseProfile,
      id: '00000000-0000-4000-8000-000000000303',
      profile_name: 'reverify-no-error',
      execution_ready: true,
      verified_fingerprint: '0'.repeat(64), // mismatched fingerprint -> reverify
      last_probe_ok_at: new Date(),
      last_error: null,
    },
    {
      ...baseProfile,
      id: '00000000-0000-4000-8000-000000000304',
      profile_name: 'stale-prof',
      execution_ready: true,
      verified_fingerprint: verifiedFp,
      last_probe_ok_at: new Date(Date.now() - 31 * 60_000), // > 30m -> stale
      last_error: null,
    },
  ]

  const mockRunner = {
    query: async (rawSql: string) => {
      const sql = rawSql.replace(/\s+/g, ' ').trim()
      if (sql.includes('FROM remote_agent_profiles p')) {
        return { rows, rowCount: rows.length } as unknown as QueryResult<any>
      }
      return { rows: [], rowCount: 0 } as unknown as QueryResult<any>
    },
  }

  const adapter = createRemoteBrainPoolAdapter(mockRunner)
  const members = await adapter.listMembers!()
  assert.equal(members.length, 4)

  const byLabel = new Map(members.map((m) => [m.id, m]))

  const ready = byLabel.get('00000000-0000-4000-8000-000000000301')!
  assert.equal(ready.status, 'active')
  assert.equal(ready.hints.readiness, 'ready')
  assert.equal(ready.hints.execution_ready, 'true')
  assert.equal(ready.lastError, null)

  const reverifyWithErr = byLabel.get('00000000-0000-4000-8000-000000000302')!
  assert.equal(reverifyWithErr.status, 'degraded')
  assert.equal(reverifyWithErr.hints.readiness, 'reverify')
  assert.equal(reverifyWithErr.hints.execution_ready, 'false')
  assert.equal(reverifyWithErr.lastError, 'REMOTE_PROBE_CORE_DIGEST_MISMATCH')

  const reverifyNoErr = byLabel.get('00000000-0000-4000-8000-000000000303')!
  assert.equal(reverifyNoErr.status, 'degraded')
  assert.equal(reverifyNoErr.hints.readiness, 'reverify')
  assert.equal(reverifyNoErr.hints.execution_ready, 'false')
  assert.equal(
    reverifyNoErr.lastError,
    'REMOTE_DRIVER_REVERIFY_REQUIRED（远端驱动待重验或驱动包摘要未同步）',
  )

  const stale = byLabel.get('00000000-0000-4000-8000-000000000304')!
  assert.equal(stale.status, 'degraded')
  assert.equal(stale.hints.readiness, 'stale')
  assert.equal(stale.hints.execution_ready, 'false')
  assert.equal(stale.lastError, 'REMOTE_DRIVER_PROBE_STALE（远端探针已过期超过 30 分钟）')

  // Verify listRemotePoolOverview also projects real boolean execution_ready for antigravity v4 profiles
  const overview = await listRemotePoolOverview(mockRunner)
  const profById = new Map(overview.profiles.map((p) => [p.id, p]))
  assert.equal(profById.get('00000000-0000-4000-8000-000000000301')?.execution_ready, true)
  assert.equal(profById.get('00000000-0000-4000-8000-000000000302')?.execution_ready, false)
  assert.equal(profById.get('00000000-0000-4000-8000-000000000303')?.execution_ready, false)
  assert.equal(profById.get('00000000-0000-4000-8000-000000000304')?.execution_ready, false)
})

test('drift tick stays visible until settled, blocks new probes under the cutover fence and resumes after rollback', async () => {
  const db = createMockEpochDb({ initialProfileReady: true })
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  let calls = 0
  const sched = startRemoteDriverDriftScheduler({
    pool: db.pool,
    initialDelayMs: 600_000,
    suiteDigest: SUITE_DIGEST,
    probeExecutor: async () => {
      calls++
      await gate
      throw new Error('probe unavailable')
    },
  })
  try {
    const running = sched.runOnce()
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(calls, 1)
    assert.equal(sched.runOnce(), running)
    tracker.setFencing(true)
    assert.equal(tracker.snapshot().nonSurvivableInFlight, 1)
    release()
    await running
    assert.equal(tracker.snapshot().nonSurvivableInFlight, 0)
    await sched.runOnce()
    assert.equal(calls, 1)
    tracker.setFencing(false)
    await sched.runOnce()
    assert.equal(calls, 2)
  } finally {
    release()
    await sched.stop()
    tracker.reset()
  }
})

test('drift fence prevents a second probe even when the first result would require confirmation', async () => {
  const db = createMockEpochDb({ initialProfileReady: true })
  let calls = 0
  const sched = startRemoteDriverDriftScheduler({
    pool: db.pool, initialDelayMs: 600_000, suiteDigest: SUITE_DIGEST,
    probeExecutor: async () => {
      calls++
      tracker.setFencing(true)
      return makeProbeResult(db, makeRealAntigravitySnapshot({ cliVersion: '1.5.19' }))
    },
  })
  try {
    await sched.runOnce()
    assert.equal(calls, 1)
    assert.equal(tracker.snapshot().nonSurvivableInFlight, 0)
    assert.equal(db.profile.execution_ready, true)
  } finally {
    await sched.stop()
    tracker.reset()
  }
})

test('cutover during policy read prevents claiming a long verification; an admitted claim stays visible until settled', async () => {
  let reads = 0
  let claims = 0
  let observed = 0
  const pool = {
    async connect() {
      return { query: async () => ({ rows: [] }), release() {} }
    },
    async query(sql: string) {
      if (sql.includes('FROM system_settings')) {
        if (++reads === 1) tracker.setFencing(true)
      } else if (sql.includes('WITH candidate AS')) {
        claims++
        tracker.setFencing(true)
        await new Promise(resolve => setImmediate(resolve))
        observed = tracker.snapshot().nonSurvivableInFlight
      }
      return { rows: [] }
    },
  } as unknown as Pool
  const sched = startRemoteDriverDriftScheduler({
    pool, initialDelayMs: 600_000, suiteDigest: SUITE_DIGEST,
    executorDeps: {} as never,
  })
  try {
    await sched.runOnce()
    assert.equal(reads, 1)
    assert.equal(claims, 0)
    tracker.setFencing(false)
    await sched.runOnce()
    assert.equal(claims, 1)
    assert.equal(observed, 1)
    assert.equal(tracker.snapshot().nonSurvivableInFlight, 0)
  } finally {
    await sched.stop()
    tracker.reset()
  }
})
