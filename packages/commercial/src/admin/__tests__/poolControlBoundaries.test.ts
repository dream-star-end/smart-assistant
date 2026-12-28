import { installMasterRemotePoolPorts } from '../../bootstrap/remotePoolBindings.js'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import type Docker from 'dockerode'
import type { Pool } from 'pg'
import { applyEgressChange, validateEgressChange } from '../../account-pool/accountEnrollment.js'
import { type CommissionRun, startCommissionFence } from '../../account-pool/codexCommissioningStore.js'
import {
  registerPoolAdapter,
  unregisterPoolAdapter,
  type PoolAdapter,
  type PoolMemberView,
} from '../../account-pool/policy/registry.js'
import * as persona from '../../account-pool/persona.js'
import { applyAdminContainerOperation } from '../../agent-sandbox/adminContainerOperations.js'
import { volumeNamesFor as legacyNames } from '../../agent-sandbox/volumes.js'
import { resetPool, setPoolOverride } from '../../db/index.js'
import { readPoolAvailability } from '../../providers/poolInventory.js'
import { volumeNamesFor } from '../../types/agentVolumeNames.js'
import { SupervisorError } from '../../types/containerErrors.js'
import { isSupportedProxyRegion, SUPPORTED_PROXY_REGIONS } from '../../types/proxyRegions.js'
import { V3SupervisorMissingError } from '../containers.js'

installMasterRemotePoolPorts()

test('the alert snapshot sees recovery registrations and never publishes partial inventory', async () => {
  const member = (id: string, service: string, status: string): PoolMemberView => ({
    memberKind: 'account', id, service, status, credentialType: 'subscription', label: id,
    disabledBy: null, healthScore: null, cooldownReason: null, cooldownUntil: null,
    nextProbeAt: null, lastError: null, lastUsedAt: null, hints: {},
  })
  const rows: PoolMemberView[] = [
    { ...member('1', 'a', 'disabled'), disabledBy: 'admin' },
    member('2', 'a', 'banned'),
    member('3', 'a', 'active'),
    { ...member('4', 'b', 'cooldown'), cooldownReason: 'rate_limited' },
  ]
  const unexpectedRecovery = async (): Promise<never> => {
    throw new Error('read-only inventory must not perform recovery')
  }
  const register = (name: string, listMembers: NonNullable<PoolAdapter['listMembers']>) =>
    registerPoolAdapter({
      name, listMembers, memberKind: 'account',
      halfOpenDue: unexpectedRecovery, listDueProbes: unexpectedRecovery,
      probe: unexpectedRecovery, applyProbeResult: unexpectedRecovery,
    })
  try {
    register('alerts-a', async () => rows)
    assert.deepEqual(await readPoolAvailability(), [
      { service: 'a', active: 1, eligible: 1, reasons: [] },
      { service: 'b', active: 0, eligible: 1, reasons: ['rate_limited'] },
    ])
    register('alerts-b', async () => { throw new Error('inventory unavailable') })
    await assert.rejects(readPoolAvailability(), /inventory unavailable/)
  } finally {
    unregisterPoolAdapter('alerts-a')
    unregisterPoolAdapter('alerts-b')
  }
})

test('preflight and reassignment recheck identical host eligibility before writing', async () => {
  const hostId = '11111111-2222-4333-8444-555555555555'
  const queries: string[] = []
  const pool = {
    async query(sql: string) {
      queries.push(sql)
      if (sql.includes('FROM claude_accounts')) return { rowCount: 1, rows: [{ egress_host_uuid: null }] }
      return { rowCount: queries.length === 1 ? 1 : 0, rows: [] }
    },
    async end() {},
  } as unknown as Pool
  setPoolOverride(pool)
  try {
    await validateEgressChange('auto')
    await assert.rejects(validateEgressChange('bad'), /invalid_egress_host_uuid/)
    await validateEgressChange(hostId)
    await assert.rejects(applyEgressChange('17', hostId), /egress_host_not_eligible/)
    assert.equal(queries.length, 3)
    assert.equal(queries[0], queries[2])
    assert.match(queries[0]!, /agent_cert_fingerprint_sha256 IS NOT NULL/)
    assert.ok(queries.every(q => !q.includes('UPDATE')))
  } finally {
    await resetPool()
  }
})

test('volume names and proxy regions remain single-source with the original validation', () => {
  assert.equal(legacyNames, volumeNamesFor)
  assert.deepEqual(volumeNamesFor(17), { workspace: 'agent-u17-workspace', home: 'agent-u17-home' })
  assert.throws(() => volumeNamesFor(0), SupervisorError)
  assert.equal(persona.SUPPORTED_PROXY_REGIONS, SUPPORTED_PROXY_REGIONS)
  assert.equal(persona.isSupportedProxyRegion, isSupportedProxyRegion)
  assert.ok(SUPPORTED_PROXY_REGIONS.every(isSupportedProxyRegion))
  assert.equal(isSupportedProxyRegion('ZZ'), false)
})

test('v2 stop precedes its audit; v3 without supervisor never falls back to Docker or audit', async () => {
  const calls: string[] = []
  const docker = {
    getContainer(name: string) {
      return { async stop(options: { t: number }) { calls.push(`stop:${name}:${options.t}`) } }
    },
  } as unknown as Docker
  const audit = async (extra: Record<string, unknown>) => { calls.push(`audit:${extra.kind}`) }
  await applyAdminContainerOperation('stop', '1', {
    kind: 'v2', userId: 17, dockerName: 'agent-u17',
  }, docker, undefined, audit)
  await assert.rejects(applyAdminContainerOperation('remove', '2', {
    kind: 'v3', userId: 17, rowId: 2, containerInternalId: null,
  }, docker, undefined, audit), V3SupervisorMissingError)
  assert.deepEqual(calls, ['stop:agent-u17:5', 'audit:v2'])
})

test('an expired commission epoch cannot mark verification completed', async () => {
  const pool = {
    async query(sql: string, args: unknown[]) {
      assert.match(sql, /lease_epoch/)
      assert.equal(args[0], 'fixture-dispatch')
      assert.equal(args[1], 'completed')
      assert.equal(args.at(-1), '17')
      return { rowCount: 0, rows: [] }
    },
  } as unknown as Pool
  const run = { dispatchId: 'fixture-dispatch', leaseEpoch: 17 } as CommissionRun
  const fence = startCommissionFence(pool, run, () => assert.fail('unexpected renewal'))
  try {
    await assert.rejects(fence.complete(), /CODEX_COMMISSION_DISPATCH_TERMINAL_FAILED/)
  } finally {
    fence.stop()
  }
})
