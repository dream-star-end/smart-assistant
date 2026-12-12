import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { finalizeLeadershipAndRuntimeStatus } from '../bootstrap/leaderBundleBootstrap.js'
import type { LeaderBundle } from '../deploy/leaderBundle.js'
import type { LeaderLeaseController } from '../deploy/leaderLease.js'

function makeFakeBundle(events: string[]): LeaderBundle {
  return {
    register() {},
    async start() {
      events.push('bundle.start')
    },
    async stopAndDrain() {
      events.push('bundle.stop')
      return { stopped: [], timedOut: [] }
    },
  } as unknown as LeaderBundle
}

function makeFakeLease(events: string[]): LeaderLeaseController {
  return {
    start() {
      events.push('lease.start')
    },
    async stop() {
      events.push('lease.stop')
    },
    status() {
      return { state: 'standby', slot: 'A', generation: null, leasePid: null }
    },
  } as unknown as LeaderLeaseController
}

describe('platformAgentSeedLeadership (finalizeLeadershipAndRuntimeStatus)', () => {
  test('dual-master standby starts lease without eagerly seeding presets at startup', async () => {
    const events: string[] = []
    await finalizeLeadershipAndRuntimeStatus({
      runtimeChannel: 'v5',
      controlPlaneEnabled: true,
      autoMigrateEffective: false,
      ocSlot: 'A',
      dualMasterEnabled: true,
      agentRuntimeEnabled: true,
      containerRuntimeEnabled: true,
      schedulerRegistry: [],
      leaderLease: makeFakeLease(events),
      leaderBundle: makeFakeBundle(events),
      seedPlatformAgentsForLeadership: async () => {
        events.push('seed')
      },
    })
    assert.deepEqual(events, ['lease.start'])
  })

  test('single-leader control plane starts leader bundle then seeds presets in order', async () => {
    const events: string[] = []
    await finalizeLeadershipAndRuntimeStatus({
      runtimeChannel: 'v3',
      controlPlaneEnabled: true,
      autoMigrateEffective: false,
      ocSlot: 'A',
      dualMasterEnabled: false,
      agentRuntimeEnabled: true,
      containerRuntimeEnabled: true,
      schedulerRegistry: [],
      leaderLease: undefined,
      leaderBundle: makeFakeBundle(events),
      seedPlatformAgentsForLeadership: async () => {
        events.push('seed')
      },
    })
    assert.deepEqual(events, ['bundle.start', 'seed'])
  })

  test('non-leader single instance neither starts bundle nor seeds presets', async () => {
    const events: string[] = []
    await finalizeLeadershipAndRuntimeStatus({
      runtimeChannel: 'v3',
      controlPlaneEnabled: false,
      autoMigrateEffective: false,
      ocSlot: 'A',
      dualMasterEnabled: false,
      agentRuntimeEnabled: true,
      containerRuntimeEnabled: true,
      schedulerRegistry: [],
      leaderLease: undefined,
      leaderBundle: makeFakeBundle(events),
      seedPlatformAgentsForLeadership: async () => {
        events.push('seed')
      },
    })
    assert.deepEqual(events, [])
  })
})
