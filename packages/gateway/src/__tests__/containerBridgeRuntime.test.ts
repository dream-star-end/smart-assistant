/** Exercise the two instance-owned bridge ports through the real ordered HTTP tables. */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { GatewayHttpHost } from '../gatewayHttp.js'

test('signed bridge handlers are wired before listening and reject unsigned requests and replays', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'gateway-bridge-'))
  const bridgeNonce = '31'.repeat(32)
  const containerId = '42'
  const overrides = {
    OPENCLAUDE_HOME: home,
    OPENCLAUDE_TRUST_BRIDGE_IP: '127.0.0.1',
    OC_CONTAINER_ID: containerId,
    OC_BRIDGE_NONCE: bridgeNonce,
  }
  const saved = Object.keys(overrides).map(key => [key, process.env[key]] as const)
  Object.assign(process.env, overrides)
  t.after(() => {
    for (const [key, value] of saved) {
      if (value === undefined) Reflect.deleteProperty(process.env, key)
      else process.env[key] = value
    }
    rmSync(home, { recursive: true, force: true })
  })
  const { Gateway } = await import('../server.js')
  const { handleHttp } = await import('../gatewayHttp.js')
  const { buildSignedInternalBridgeHeaders } = await import('../routes/internalBridgeAuth.js')
  const gateway = new Gateway({
    config: {
      version: 1,
      gateway: { bind: '127.0.0.1', port: 0, accessToken: 'fixture-only' },
      auth: { mode: 'subscription', claudeCodePath: '' },
      sessions: { dbPath: join(home, 'sessions.db') },
      defaults: { model: 'glm-5.2', permissionMode: 'default' },
      channels: { webchat: { enabled: true } },
    } as never,
    agentsConfig: { agents: [{ id: 'main', model: 'glm-5.2' }], routes: [], default: 'main' },
  })
  const server = createServer((req, res) => handleHttp.call(gateway as unknown as GatewayHttpHost, req, res))
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  try {
    const address = server.address()
    assert.ok(address && typeof address === 'object')
    const base = `http://127.0.0.1:${address.port}`
    const session = '/internal/sessions/owned'
    const unsigned = [
      ['GET', '/internal/office-preview'],
      ['GET', '/internal/office-preview/page'],
      ['POST', '/internal/swarm/command/owned'],
      ['GET', `${session}/background-state`],
      ['POST', `${session}/codex-ultra`],
      ['POST', `${session}/inflight-delegates/fixture/cancel`],
      ['POST', `${session}/bg-commands/1-ocb_fixture/cancel`],
    ] as const
    for (const [method, path] of unsigned) {
      const response = await fetch(base + path, { method })
      assert.equal(response.status, 401, path)
      await response.text()
    }
    for (const [path, status] of [[`${session}/background-state`, 200], ['/internal/office-preview/page', 400]] as const) {
      const headers = buildSignedInternalBridgeHeaders({ containerId, bridgeNonce, method: 'GET', pathAndQuery: path })
      const first = await fetch(base + path, { headers })
      assert.equal(first.status, status, path)
      const body = await first.json() as { sessionCrons?: unknown[]; error?: { code?: string } }
      if (status === 200) assert.deepEqual(body.sessionCrons, [])
      else assert.equal(body.error?.code, 'INVALID_HANDLE')
      const replay = await fetch(base + path, { headers })
      assert.equal(replay.status, 409, path)
      await replay.text()
    }
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
})
