/**
 * Unit tests for OCV5-1133 Wave 2:
 * - Transport-level RTT probing (`measureNodeTransportRtt`, `computePercentileMs`,
 *   `recordNodeTransportRtt`) decoupled from multi-second CLI discovery latency.
 * - Periodic node RTT + `last_probe_at` refresh and `hot_slots` / `active_slots` reconciliation
 *   inside `startRemoteDriverDriftScheduler`.
 * - Authoritative `hot_slots` / `active_slots` updates across `recordRemoteDriverLaneState`
 *   lifecycle (`preparing -> running -> released`).
 */
import assert from 'node:assert/strict'
import { createServer } from 'node:net'
import { test } from 'node:test'
import type { RemoteProbeSnapshot } from '@openclaude/protocol'
import type { Pool, QueryResult } from 'pg'
import {
  computePercentileMs,
  computeProbeFingerprintTs,
  loadRemoteDriverRegistry,
  measureNodeTransportRtt,
  reconcileRemoteProfileSlotCounts,
  recordNodeTransportRtt,
  recordRemoteDriverLaneState,
  startRemoteDriverDriftScheduler,
} from '../index.js'

const NODE_CODEX = '00000000-0000-4000-8000-000000000101'
const NODE_KL = '00000000-0000-4000-8000-000000000102'
const PROF_CODEX_1 = '00000000-0000-4000-8000-000000000201'
const PROF_CODEX_2 = '00000000-0000-4000-8000-000000000202'
const PROF_KL_AGY = '00000000-0000-4000-8000-000000000203'
const POLICY_SHA = 'a'.repeat(64)
const SUITE_DIGEST = 'b'.repeat(64)

test('computePercentileMs & measureNodeTransportRtt measure pure TCP RTT without CLI boot inflation', async (t) => {
  assert.equal(computePercentileMs([12, 45, 18], 50), 18)
  assert.equal(computePercentileMs([12, 45, 18], 95), 45)
  assert.equal(computePercentileMs([], 50), 0)

  // Deterministic injected samples: verifies real percentile calculation (NOT fabricated rtt * 1.4)
  const injected = [24, 28, 91]
  let idx = 0
  const measured = await measureNodeTransportRtt({
    sshHost: '198.51.100.10',
    sshPort: 22,
    sampleCount: 3,
    probeOnce: async () => injected[idx++] ?? null,
  })
  assert.deepEqual(measured, { rttMsP50: 28, rttMsP95: 91, samplesMs: [24, 28, 91] })

  // Implausible multi-second samples (> 5000ms) or failed probes never pollute rtt_ms_p50
  const polluted = await measureNodeTransportRtt({
    sshHost: '198.51.100.10',
    sshPort: 22,
    sampleCount: 2,
    probeOnce: async () => 11_462,
  })
  assert.equal(polluted, null)

  // Real loopback TCP handshake measurement
  const server = createServer((sock) => sock.end())
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())))
  const addr = server.address()
  assert.ok(addr && typeof addr === 'object')
  const live = await measureNodeTransportRtt({
    sshHost: '127.0.0.1',
    sshPort: addr.port,
    sampleCount: 3,
    timeoutMs: 1_000,
  })
  assert.ok(live !== null)
  assert.equal(live.samplesMs.length, 3)
  assert.ok(live.rttMsP50 >= 1 && live.rttMsP50 < 200)
  assert.ok(live.rttMsP95 >= live.rttMsP50)
})

test('driftScheduler refreshes node rtt_ms_p50/p95/last_probe_at (deduped per node) and reconciles hot_slots/active_slots', async () => {
  const agyReg = loadRemoteDriverRegistry().get('antigravity')!
  const codexReg = loadRemoteDriverRegistry().get('codex')!

  const makeSnap = (driverId: 'codex' | 'antigravity', model: string): RemoteProbeSnapshot => {
    const reg = driverId === 'codex' ? codexReg : agyReg
    return {
      schemaVersion: 4,
      engineId: reg.engineId,
      driverId: reg.driverId,
      driverVersion: reg.driverVersion,
      source: 'test:live',
      freshness: 'cli-observed',
      authPresent: true,
      accountObserved: true,
      cliVersion: '1.5.18',
      cliSha256: 'c'.repeat(64),
      rawResponseSha256: 'd'.repeat(64),
      observedAt: new Date().toISOString(),
      models: [
        {
          upstreamModelId: model,
          displayName: model,
          supportedEfforts: ['high'],
          defaultEffort: 'high',
          supportsAdaptiveThinking: true,
          supportsVision: true,
        },
      ],
    }
  }

  const codexSnap = makeSnap('codex', 'gpt-6-luna')
  const agySnap = makeSnap('antigravity', 'gemini-4-neon-high')
  const codexFp = computeProbeFingerprintTs(codexSnap, {
    driverDigest: codexReg.driverDigest,
    coreDigest: codexReg.coreDigest,
    policySha256: POLICY_SHA,
  })
  const agyFp = computeProbeFingerprintTs(agySnap, {
    driverDigest: agyReg.driverDigest,
    coreDigest: agyReg.coreDigest,
    policySha256: POLICY_SHA,
  })

  const nodes = new Map<
    string,
    { id: string; ssh_host: string; ssh_port: number; rtt_ms_p50: number | null; rtt_ms_p95: number | null; last_probe_at: Date | null }
  >([
    [
      NODE_CODEX,
      {
        id: NODE_CODEX,
        ssh_host: 'cc5-us.example.internal',
        ssh_port: 22,
        rtt_ms_p50: 11462,
        rtt_ms_p95: 16047,
        last_probe_at: new Date('2026-11-10T00:00:00Z'),
      },
    ],
    [
      NODE_KL,
      {
        id: NODE_KL,
        ssh_host: 'kl-mirror.example.internal',
        ssh_port: 2222,
        rtt_ms_p50: null,
        rtt_ms_p95: null,
        last_probe_at: null,
      },
    ],
  ])

  const profiles = new Map<string, Record<string, any>>([
    [
      PROF_CODEX_1,
      {
        id: PROF_CODEX_1,
        node_id: NODE_CODEX,
        engine: 'codex',
        driver_id: 'codex',
        engine_id: codexReg.engineId,
        status: 'active',
        disabled_by: null,
        execution_ready: true,
        ready_generation: '1',
        verified_fingerprint: codexFp,
        auth_epoch: 'ep-1',
        hot_slots: 0,
        active_slots: 0,
        ssh_host: 'cc5-us.example.internal',
        ssh_port: 22,
        probe_snapshot: codexSnap,
        execution_manifest: { policySha256: POLICY_SHA, latestFingerprint: codexFp },
      },
    ],
    [
      PROF_CODEX_2,
      {
        id: PROF_CODEX_2,
        node_id: NODE_CODEX,
        engine: 'codex',
        driver_id: 'codex',
        engine_id: codexReg.engineId,
        status: 'active',
        disabled_by: null,
        execution_ready: true,
        ready_generation: '1',
        verified_fingerprint: codexFp,
        auth_epoch: 'ep-1',
        hot_slots: 0,
        active_slots: 0,
        ssh_host: 'cc5-us.example.internal',
        ssh_port: 22,
        probe_snapshot: codexSnap,
        execution_manifest: { policySha256: POLICY_SHA, latestFingerprint: codexFp },
      },
    ],
    [
      PROF_KL_AGY,
      {
        id: PROF_KL_AGY,
        node_id: NODE_KL,
        engine: 'antigravity',
        driver_id: 'antigravity',
        engine_id: agyReg.engineId,
        status: 'active',
        disabled_by: null,
        execution_ready: true,
        ready_generation: '1',
        verified_fingerprint: agyFp,
        auth_epoch: 'ep-2',
        hot_slots: 0,
        active_slots: 0,
        ssh_host: 'kl-mirror.example.internal',
        ssh_port: 2222,
        probe_snapshot: agySnap,
        execution_manifest: { policySha256: POLICY_SHA, latestFingerprint: agyFp },
      },
    ],
  ])

  const bindings: Array<{ operation_id: string; generation: string; profile_id: string; state: string }> = [
    { operation_id: 'op-1', generation: '1', profile_id: PROF_CODEX_1, state: 'running' },
    { operation_id: 'op-2', generation: '1', profile_id: PROF_CODEX_1, state: 'running' },
    { operation_id: 'op-3', generation: '1', profile_id: PROF_CODEX_1, state: 'preparing' },
    { operation_id: 'op-4', generation: '1', profile_id: PROF_CODEX_1, state: 'released' },
    { operation_id: 'op-5', generation: '1', profile_id: PROF_KL_AGY, state: 'running' },
  ]

  const runSql = async (rawSql: string, params: unknown[] = []): Promise<QueryResult<any>> => {
    const sql = rawSql.replace(/\s+/g, ' ').trim()
    if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') {
      return { rows: [], rowCount: 0 } as unknown as QueryResult<any>
    }
    if (sql.includes('FROM remote_driver_verification_runs') && sql.includes("state = 'running'")) {
      return { rows: [], rowCount: 0 } as unknown as QueryResult<any>
    }
    if (
      sql.startsWith('SELECT p.id, p.execution_ready') &&
      sql.includes('FROM remote_agent_profiles p')
    ) {
      return {
        rows: [...profiles.values()].map((p) => ({
          id: p.id,
          execution_ready: p.execution_ready,
          node_id: p.node_id,
          node_label: p.node_id,
          driver_id: p.driver_id,
        })),
        rowCount: profiles.size,
      } as unknown as QueryResult<any>
    }
    if (sql === 'SELECT * FROM remote_agent_profiles WHERE id = $1 FOR UPDATE') {
      const p = profiles.get(String(params[0]))
      return { rows: p ? [{ ...p }] : [], rowCount: p ? 1 : 0 } as unknown as QueryResult<any>
    }
    if (sql.startsWith('UPDATE remote_agent_profiles SET driver_id = $2')) {
      const p = profiles.get(String(params[0]))
      if (p) p.last_probe_ok_at = new Date()
      return { rows: [], rowCount: p ? 1 : 0 } as unknown as QueryResult<any>
    }
    if (sql.startsWith('UPDATE remote_agent_nodes SET rtt_ms_p50 = COALESCE($2, rtt_ms_p50)')) {
      const n = nodes.get(String(params[0]))
      if (n) {
        if (params[1] != null) n.rtt_ms_p50 = Number(params[1])
        if (params[2] != null) n.rtt_ms_p95 = Number(params[2])
        n.last_probe_at = new Date()
      }
      return { rows: [], rowCount: n ? 1 : 0 } as unknown as QueryResult<any>
    }
    if (sql.includes('AS hot_slots') && sql.includes('FROM remote_agent_bindings')) {
      const pid = String(params[0])
      const rowsForProfile = bindings.filter((b) => b.profile_id === pid)
      const hot = rowsForProfile.filter((b) => b.state === 'running').length
      const active = rowsForProfile.filter((b) => b.state !== 'released').length
      return { rows: [{ hot_slots: hot, active_slots: active }], rowCount: 1 } as unknown as QueryResult<any>
    }
    if (sql.startsWith('UPDATE remote_agent_profiles SET hot_slots = $2, active_slots = $3')) {
      const p = profiles.get(String(params[0]))
      if (p) {
        p.hot_slots = Number(params[1])
        p.active_slots = Number(params[2])
      }
      return { rows: [], rowCount: p ? 1 : 0 } as unknown as QueryResult<any>
    }
    if (sql.startsWith('UPDATE remote_agent_bindings SET state = $3')) {
      const b = bindings.find(
        (row) => row.operation_id === String(params[0]) && row.generation === String(params[1]),
      )
      if (!b) return { rows: [], rowCount: 0 } as unknown as QueryResult<any>
      b.state = String(params[2])
      return { rows: [{ profile_id: b.profile_id }], rowCount: 1 } as unknown as QueryResult<any>
    }
    throw new Error(`Unexpected SQL in test pool: ${sql}`)
  }

  const mockPool = {
    query: runSql,
    connect: async () => ({ query: runSql, release: () => {} }),
  } as unknown as Pool

  const probedHosts: string[] = []
  const sched = startRemoteDriverDriftScheduler({
    pool: mockPool,
    initialDelayMs: 600_000,
    suiteDigest: SUITE_DIGEST,
    skipCatalogSync: true,
    syncSlotCounts: true,
    probeExecutor: async (_pool, input) => {
      const p = profiles.get(input.profileId)!
      const isCodex = p.driver_id === 'codex'
      const reg = isCodex ? codexReg : agyReg
      return {
        profileRow: p,
        profileId: p.id,
        nodeId: p.node_id,
        driverId: reg.driverId,
        engineId: reg.engineId,
        probeFingerprint: isCodex ? codexFp : agyFp,
        driverDigest: reg.driverDigest,
        coreDigest: reg.coreDigest,
        policySha256: POLICY_SHA,
        snapshot: isCodex ? codexSnap : agySnap,
        matchedVerifiedFingerprint: true,
        nonBlobDriverContext: {},
      }
    },
    nodeRttProbe: async ({ sshHost }) => {
      probedHosts.push(sshHost)
      if (sshHost.startsWith('cc5-us')) {
        return { rttMsP50: 165, rttMsP95: 192, samplesMs: [158, 165, 192] }
      }
      return { rttMsP50: 38, rttMsP95: 44, samplesMs: [35, 38, 44] }
    },
  })

  await sched.runOnce()
  await sched.stop()

  // Node RTT probe must deduplicate across PROF_CODEX_1 and PROF_CODEX_2 on NODE_CODEX
  assert.deepEqual(probedHosts, ['cc5-us.example.internal', 'kl-mirror.example.internal'])

  // Stale 11,462ms on cc5-us replaced by real transport RTT (165ms / 192ms) + fresh last_probe_at
  const codexNode = nodes.get(NODE_CODEX)!
  assert.equal(codexNode.rtt_ms_p50, 165)
  assert.equal(codexNode.rtt_ms_p95, 192)
  assert.ok(codexNode.last_probe_at! > new Date('2026-12-01T00:00:00Z'))

  // Previously NULL kl-mirror now populated with real RTT + last_probe_at
  const klNode = nodes.get(NODE_KL)!
  assert.equal(klNode.rtt_ms_p50, 38)
  assert.equal(klNode.rtt_ms_p95, 44)
  assert.ok(klNode.last_probe_at instanceof Date)

  // hot_slots & active_slots reconciled accurately from remote_agent_bindings
  assert.equal(profiles.get(PROF_CODEX_1)!.hot_slots, 2)
  assert.equal(profiles.get(PROF_CODEX_1)!.active_slots, 3)
  assert.equal(profiles.get(PROF_CODEX_2)!.hot_slots, 0)
  assert.equal(profiles.get(PROF_CODEX_2)!.active_slots, 0)
  assert.equal(profiles.get(PROF_KL_AGY)!.hot_slots, 1)
  assert.equal(profiles.get(PROF_KL_AGY)!.active_slots, 1)

  // Lifecycle transition via recordRemoteDriverLaneState immediately reconciles hot_slots & active_slots
  await recordRemoteDriverLaneState('op-3', '1', 'running', mockPool)
  assert.equal(profiles.get(PROF_CODEX_1)!.hot_slots, 3)
  assert.equal(profiles.get(PROF_CODEX_1)!.active_slots, 3)

  await recordRemoteDriverLaneState('op-1', '1', 'released', mockPool)
  assert.equal(profiles.get(PROF_CODEX_1)!.hot_slots, 2)
  assert.equal(profiles.get(PROF_CODEX_1)!.active_slots, 2)

  // Direct recordNodeTransportRtt with null preserves prior valid RTT while updating last_probe_at
  await recordNodeTransportRtt(mockPool, { nodeId: NODE_KL, rttMsP50: null, rttMsP95: null })
  assert.equal(nodes.get(NODE_KL)!.rtt_ms_p50, 38)
  assert.equal(nodes.get(NODE_KL)!.rtt_ms_p95, 44)

  const direct = await reconcileRemoteProfileSlotCounts(mockPool, PROF_KL_AGY)
  assert.deepEqual(direct, { profileId: PROF_KL_AGY, hotSlots: 1, activeSlots: 1 })
})
