import assert from 'node:assert/strict'
import test from 'node:test'
import type { Dispatcher } from 'undici'
import { billingLane, delegateBillingLane, isLocalAnthropicEntry } from '../providers/billingLanes.js'
import { openSandTransport } from '../providers/accountConnections.js'
import { modelUsageClass } from '../billing/modelCatalogUsage.js'
import { projectContextWindowForRole, meetsMinPlan } from '../catalog/accessPolicy.js'
import { projectContextWindowForRole as bridgeProjection } from '../billing/modelRolePolicy.js'
import { meetsMinPlan as planFilter } from '../billing/planEntitlement.js'
import { isRemoteNativeBillingContext as oldRecovery } from '../billing/remoteNativeBillingIdentity.js'
import { isRemoteNativeBillingContext } from '../types/remoteBillingContext.js'

test('legacy readers and the catalog share the exact same predicates', () => {
  assert.equal(projectContextWindowForRole, bridgeProjection)
  assert.equal(meetsMinPlan, planFilter)
  assert.equal(oldRecovery, isRemoteNativeBillingContext)
})

test('reported, external, proxy and credential capabilities remain disjoint', () => {
  for (const engine of ['ccb', 'codex', 'grok', 'cursor', 'antigravity', 'zcode', 'pi', 'constructor', ['codex'], null]) {
    const lane = billingLane(engine)
    const reported = engine === 'codex' || engine === 'grok'
    const external = ['cursor', 'antigravity', 'zcode', 'pi'].some((name) => engine === name)
    assert.equal(lane.reported, reported ? engine : null)
    assert.equal(lane.external, external ? engine : null)
    assert.equal(lane.proxy, engine === 'ccb')
    assert.equal(lane.credentialMembership, engine === 'cursor')
    assert.deepEqual(modelUsageClass(engine), {
      engineReported: reported, coldMode: reported ? 'input' : 'max', agentMultiplier: reported,
    })
  }
})

test('delegate proof and journal source stay bound to the same lane', () => {
  assert.deepEqual(delegateBillingLane('codex'), { source: 'delegate_codex', route: 'master-signed' })
  assert.deepEqual(delegateBillingLane('grok'), { source: 'delegate_grok', route: 'existing-token' })
  assert.deepEqual(delegateBillingLane('antigravity'), { source: 'delegate_antigravity', route: 'budget' })
})

test('local-only filtering excludes remote, Box, CC5 and Go entries', () => {
  const row = { modelId: 'claude-local', providerId: 'anthropic' }
  assert.equal(isLocalAnthropicEntry(row), true)
  for (const modelId of ['box-claude', 'cc5-foo', 'claude-remote', 'claude-go']) {
    assert.equal(isLocalAnthropicEntry({ ...row, modelId }), false)
  }
  assert.equal(isLocalAnthropicEntry({ ...row, placement: 'remote_pool' }), false)
  assert.equal(isLocalAnthropicEntry({ ...row, providerId: null }), false)
})

test('Sand cannot consult fallback or dispose the borrowed account dispatcher', async () => {
  const dispatcher = { destroy: () => assert.fail('borrowed dispatcher was closed') } as unknown as Dispatcher
  const client = openSandTransport({ kind: 'ready', dispatcher }, () => assert.fail('read fallback'))
  await client.close()
  let reads = 0
  const direct = openSandTransport({ kind: 'unbound' }, () => { reads++; return undefined })
  assert.equal(reads, 1)
  await direct.close()
})
