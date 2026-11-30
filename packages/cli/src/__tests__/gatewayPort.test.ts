import assert from 'node:assert/strict'
import test from 'node:test'
import { resolveEffectiveGatewayPort, resolveGatewayStaticOptions } from '../commands/gateway.js'
import { createCliProgram } from '../index.js'

test('resolveEffectiveGatewayPort honors OPENCLAUDE_GATEWAY_PORT override safely', () => {
  assert.equal(resolveEffectiveGatewayPort(18790, {}), 18790)
  assert.equal(resolveEffectiveGatewayPort(18790, { OPENCLAUDE_GATEWAY_PORT: '18791' }), 18791)
  assert.equal(resolveEffectiveGatewayPort(18790, { OPENCLAUDE_GATEWAY_PORT: ' 18795 ' }), 18795)
  assert.equal(resolveEffectiveGatewayPort(18790, { OPENCLAUDE_GATEWAY_PORT: 'invalid' }), 18790)
  assert.equal(resolveEffectiveGatewayPort(18790, { OPENCLAUDE_GATEWAY_PORT: '70000' }), 18790)
})

test('CLI gateway subcommand parses --web-dir and forwards it to gatewayCmd', async () => {
  let received: { dev?: boolean; webDir?: string } | undefined
  const program = createCliProgram({
    gateway: async (opts) => {
      received = opts
    },
  })
  await program.parseAsync(['node', 'openclaude', 'gateway', '--dev', '--web-dir', '/tmp/custom-web-dist'])
  assert.deepEqual(received, { dev: true, webDir: '/tmp/custom-web-dist' })

  const staticOpts = resolveGatewayStaticOptions(received ?? {}, {}, '/tmp/here')
  assert.equal(staticOpts.webRoot, '/tmp/custom-web-dist')
  assert.equal(staticOpts.webRootReason, 'explicit webDir')
})
