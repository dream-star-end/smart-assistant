import assert from 'node:assert/strict'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { Readable } from 'node:stream'
import test from 'node:test'
import { signAccess } from '../auth/jwt.js'
import { installBoxProbeSettings } from '../configRegistry/boxProbeSettings.js'
import { getDesktopTunnelRegistry, resetDesktopTunnelRegistryForTest } from '../desktop/tunnelDirectory.js'
import { HEARTBEAT_TIMEOUT_MS } from '../desktop/tunnelHeartbeat.js'
import { dispatchPluginsRoute } from '../http/plugins.js'
import { STATIC_PROVIDER_META as proxyMeta } from '../http/proxy/staticProviderMeta.js'
import { STATIC_PROVIDER_META } from '../types/staticProviderCommercial.js'
import { HEARTBEAT_TIMEOUT_MS as muxTimeout } from '../ws/desktopMux.js'
import { getDesktopTunnelRegistry as wsRegistry } from '../ws/desktopTunnelRegistry.js'

test('transport and request consumers share metadata, heartbeat and one tunnel directory', async t => {
  assert.equal(proxyMeta, STATIC_PROVIDER_META)
  assert.equal(HEARTBEAT_TIMEOUT_MS, muxTimeout)
  assert.equal(muxTimeout, 45_000)
  const registry = resetDesktopTunnelRegistryForTest()
  t.after(() => { registry.dropAll() })
  assert.equal(wsRegistry(), getDesktopTunnelRegistry())
  const events: string[] = []
  const expiresAt = new Date(Date.now() + 60_000)
  await registry.attach(8, {
    onSessionRefresh() { events.push('refresh'); throw new Error('refresh hook unavailable') },
    close() { events.push('close'); throw new Error('peer already gone') },
  }, { uid: 17, deviceId: 'fixture', generation: 1, expiresAt })
  assert.equal(wsRegistry().get(8)?.uid, 17)
  assert.equal(getDesktopTunnelRegistry().refreshSession?.(8, { generation: 2, expiresAt }), true)
  assert.equal(wsRegistry().drop(8), true)
  assert.equal(getDesktopTunnelRegistry().get(8), undefined)
  assert.deepEqual(events, ['refresh', 'close'])
})

test('synthetic box probe settings restore unset, blank and explicit values across nested calls', () => {
  for (const previous of [{}, { OC_BOX_MODEL_API: '', OC_PROVIDER_HEALTH_ENFORCE: '1' }]) {
    const env: NodeJS.ProcessEnv = { ...previous }
    const outer = installBoxProbeSettings(env)
    const inner = installBoxProbeSettings(env)
    inner()
    assert.deepEqual(env, { OC_BOX_MODEL_API: '1', OC_PROVIDER_HEALTH_ENFORCE: '0' })
    outer()
    assert.deepEqual(env, previous)
  }
})

test('managed setup relink capability controls both accepted fields and manager argument shape', async () => {
  const jwtSecret = 'managed-setup-fixture'.repeat(2)
  const { token } = await signAccess({ sub: '71', role: 'user' }, jwtSecret)
  const calls: unknown[][] = []
  const manager = { async start(...args: unknown[]) { calls.push(args); return {} } }
  type Params = Parameters<typeof dispatchPluginsRoute>
  const deps = { jwtSecret, knowledgePlanetSetup: manager, weiboSetup: manager } as unknown as Params[3]
  async function submit(provider: string, accountId?: string) {
    const req = Readable.from([Buffer.from(JSON.stringify({ acceptTerms: true, accountId }))]) as IncomingMessage
    req.method = 'POST'
    req.url = `/api/plugins/${provider}/setup`
    req.headers = { authorization: `Bearer ${token}` }
    const res = { setHeader() {}, end() {} } as unknown as ServerResponse
    await dispatchPluginsRoute(req, res, {} as Params[2], deps)
    assert.equal(res.statusCode, 201)
  }
  await assert.rejects(submit('knowledge-planet', '12'), { status: 400 })
  await submit('knowledge-planet')
  await submit('weibo', '12')
  assert.deepEqual(calls, [[71, true], [71, true, '12']])
})
