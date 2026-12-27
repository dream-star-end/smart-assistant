/**
 * GET /api/cron/channels must not be treated as a job named "channels".
 * Exercise real route dispatch, channel discovery, request metrics and bridge matching.
 */
import { bindWorkspaceBoard } from '../taskboard/hostBindings.js'
import assert from 'node:assert/strict'
import { createServer, type IncomingMessage } from 'node:http'
import { describe, it } from 'node:test'
import { matchBridgeApiAllowlist } from '../bridgeApiAllowlist.js'
import { _handleHttpAfterCommercial } from '../gatewayHttp.js'
import { httpRequestsTotal } from '../metrics.js'
import { buildWorkspaceApiRoutesIo } from '../routes/gatewayRouteIoHandlers.js'
import { matchingRouteIds } from '../routes/routeTable.js'
import { WORKSPACE_API_ROUTES } from '../routes/workspaceApi.js'
import { Gateway } from '../server.js'

const path = '/api/cron/channels'

describe('GET /api/cron/channels 网关接线', () => {
  it('keeps the channel registry separate from the cron collection and ordinary job IDs', () => {
    const firstMatch = (pathname: string) => matchingRouteIds(
      WORKSPACE_API_ROUTES,
      { method: 'GET' } as IncomingMessage,
      new URL(pathname, 'http://gateway.test'),
    )[0]
    assert.equal(firstMatch('/api/cron'), '/api/cron')
    assert.equal(firstMatch(path), path)
    assert.equal(firstMatch('/api/cron/channels-2'), '/api/cron/:1')
  })

  it('serves registered channels and counts the request separately from /api/cron/:id', async () => {
    const gateway = Object.create(Gateway.prototype)
    const accessToken = 'cron-channels-test'
    gateway.deps = { config: { gateway: { accessToken } } }
    gateway.channels = new Map([['sample-adapter', {}]])
    gateway.log = { info() {}, warn() {}, error() {} }
    gateway.workspaceApiRoutesIo = buildWorkspaceApiRoutesIo(gateway, {
      board: bindWorkspaceBoard(() => assert.fail('unexpected board decision')),
      handleCodexNative: () => assert.fail('unexpected native dispatch'),
      preflightStages: () => assert.fail('unexpected taskboard preflight'),
      getRunSnapshots: () => assert.fail('unexpected taskboard snapshot'),
    })
    const server = createServer((req, res) => _handleHttpAfterCommercial.call(gateway, req, res))
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', resolve)
    })
    try {
      const address = server.address()
      assert.ok(address && typeof address === 'object')
      const response = await fetch(`http://127.0.0.1:${address.port}${path}`, {
        headers: { authorization: `Bearer ${accessToken}` },
        signal: AbortSignal.timeout(5_000),
      })
      assert.equal(response.status, 200)
      assert.deepEqual(await response.json(), {
        channels: [
          { value: 'webchat', available: true },
          { value: 'local', available: true },
          { value: 'sample-adapter', available: true },
        ],
      })
      const metrics = httpRequestsTotal.serialize('requests', 'requests')
      assert.ok(metrics.includes(`path="${path}"`), metrics)
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  it('matches the bridge rule for channels before the generic job rule', () => {
    assert.equal(matchBridgeApiAllowlist(path, 'GET')?.label, path)
    assert.equal(matchBridgeApiAllowlist('/api/cron/channels-2', 'GET')?.label, '/api/cron/:id')
  })
})
