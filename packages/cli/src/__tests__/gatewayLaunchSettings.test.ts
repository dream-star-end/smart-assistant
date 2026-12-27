import assert from 'node:assert/strict'
import test from 'node:test'
import { acceptsCommercialTraffic, gatewayWebLaunch, hasHttpProxy } from '../runtime/gatewaySettings.js'

test('CLI projects only web launch facts, keeping the effective slot port live', () => {
  const env: NodeJS.ProcessEnv = {
    OPENCLAUDE_V3_CONTAINER_TOKEN: 'fixture-only',
    OPENCLAUDE_GATEWAY_PORT: '18791',
    HTTPS_PROXY: 'http://proxy.invalid',
  }
  const launch = gatewayWebLaunch(env)
  assert.equal(launch.OC_GATEWAY_HEADLESS, '1')
  assert.equal('OPENCLAUDE_V3_CONTAINER_TOKEN' in launch, false)
  assert.equal('HTTPS_PROXY' in launch, false)
  assert.equal(launch.OPENCLAUDE_GATEWAY_PORT, '18791')
  env.OPENCLAUDE_GATEWAY_PORT = '18795'
  assert.equal(launch.OPENCLAUDE_GATEWAY_PORT, '18795')
  assert.equal(hasHttpProxy(env), true)
  assert.equal(hasHttpProxy({}), false)
  assert.equal(gatewayWebLaunch({ OPENCLAUDE_V3_CONTAINER_TOKEN: ' ' }).OC_GATEWAY_HEADLESS, undefined)
  assert.equal(acceptsCommercialTraffic({ COMMERCIAL_ENABLED: 'true' }), false)
  assert.equal(acceptsCommercialTraffic({ COMMERCIAL_ENABLED: '1' }), true)
})
