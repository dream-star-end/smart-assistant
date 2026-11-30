import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

const leaderBundleSource = readFileSync(new URL('../bootstrap/leaderBundleBootstrap.ts', import.meta.url), 'utf8')
const bootstrapSource = readFileSync(new URL('../bootstrap/internalProxyBootstrap.ts', import.meta.url), 'utf8')

test('V5 platform preset seed follows leadership acquire instead of standby startup', () => {
  assert.match(
    leaderBundleSource,
    /onAcquire: async \(\) => \{\s*await leaderBundle\.start\(\);\s*await args\.getSeedPlatformAgentsForLeadership\(\)\(\);/,
    'dual-master acquire must await the idempotent platform preset seed',
  )
  assert.match(
    bootstrapSource,
    /if \(deps\.runtimeChannel === "v5"\) \{\s*deps\.setSeedPlatformAgentsForLeadership\(async \(\) => \{/,
    'only V5 should install the marketplace preset seeder',
  )
  assert.match(
    leaderBundleSource,
    /else if \(args\.controlPlaneEnabled\) \{\s*await args\.leaderBundle\.start\(\);\s*await args\.seedPlatformAgentsForLeadership\(\);/,
    'the legacy single-leader path must preserve leader-only seed semantics',
  )

  assert.equal(
    leaderBundleSource.match(/await args\.(?:getSeedPlatformAgentsForLeadership\(\)\(\)|seedPlatformAgentsForLeadership\(\));/g)?.length,
    2,
    'the seeder may run only from dual-master acquire or the single-leader path',
  )
  assert.equal(
    bootstrapSource.match(/seedPlatformGeneralAgents\(\{/g)?.length,
    1,
    'general presets must have one leadership-gated seed call',
  )
  assert.equal(
    bootstrapSource.match(/seedPlatformResearchAgents\(\{/g)?.length,
    1,
    'research presets must have one leadership-gated seed call',
  )
})
