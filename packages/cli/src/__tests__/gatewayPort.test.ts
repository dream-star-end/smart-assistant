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

test('resolveGatewayStaticOptions disables default static web root after legacy packages/web removal', () => {
  const defaultOpts = resolveGatewayStaticOptions({}, {}, '/tmp/a/b/c')
  assert.equal(defaultOpts.webRoot, undefined)
  assert.equal(defaultOpts.staticMode, 'vanilla')

  // Legacy env toggle no longer mounts removed packages/web/public
  const legacyEnvOpts = resolveGatewayStaticOptions({}, { OC_LEGACY_WEB_STATIC: '1' }, '/tmp/a/b/c')
  assert.equal(legacyEnvOpts.webRoot, undefined)

  // OC_WEB_DIR still mounts an explicit custom directory
  const envDirOpts = resolveGatewayStaticOptions({}, { OC_WEB_DIR: '/tmp/custom-static' }, '/tmp/a/b/c')
  assert.equal(envDirOpts.webRoot, '/tmp/custom-static')
  assert.equal(envDirOpts.webRootReason, 'explicit webDir')

  // Headless containers skip static mounting
  const headlessOpts = resolveGatewayStaticOptions({}, { OC_GATEWAY_HEADLESS: '1' }, '/tmp/a/b/c')
  assert.equal(headlessOpts.webRoot, undefined)
  assert.match(headlessOpts.webRootReason, /headless/)

  // V5 master resolves web-react/dist in spa mode
  const v5Opts = resolveGatewayStaticOptions({}, { OC_RUNTIME_CHANNEL: 'v5' }, '/tmp/a/b/c')
  assert.equal(v5Opts.staticMode, 'spa')
  assert.equal(v5Opts.webRoot, '/tmp/web-react/dist')
})
