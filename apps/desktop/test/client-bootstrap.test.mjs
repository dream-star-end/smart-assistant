import assert from 'node:assert/strict'
import test from 'node:test'

import {
  CLIENT_BOOTSTRAP_PROTOCOL_VERSION,
  createBootstrapPendingDecisionsBridge,
  fetchClientBootstrap,
  normalizeClientBootstrap,
} from '../src/clientBootstrap.mjs'

test('fetchClientBootstrap sends desktop client headers and normalizes response fields', async () => {
  const seen = []
  const result = await fetchClientBootstrap({
    origin: 'https://v3-dev.example.com/',
    clientVersion: '0.5.0',
    fetchImpl: async (url, init) => {
      seen.push({ url, headers: init.headers, method: init.method })
      return {
        ok: true,
        status: 200,
        json: async () => ({
          protocolVersion: 1,
          minSupportedProtocol: 1,
          minClientVersion: { desktop: '0.5.0' },
          upgradePolicy: 'recommended',
          deployEnv: 'dogfood',
          instanceName: '从简自用版',
          features: { sites: true },
          capabilities: {
            billingEnabled: false,
            oauthProviders: ['linuxdo', 'github'],
            nativePkceEnabled: true,
            desktopLocalModeEnabled: true,
            mobilePushEnabled: false,
          },
          desktop: {
            registerOrigin: 'https://desk.example.com:18445',
            egressOrigin: 'https://desk.example.com:18446',
            spkiPin: 'pin-abc',
            deviceCaPem: '-----BEGIN CERTIFICATE-----\nCERT\n-----END CERTIFICATE-----\n',
            keyringFp: 'fp-1',
          },
        }),
      }
    },
  })

  assert.equal(result.ok, true)
  assert.equal(result.origin, 'https://v3-dev.example.com')
  assert.equal(seen[0].url, 'https://v3-dev.example.com/api/client/bootstrap')
  assert.equal(seen[0].method, 'GET')
  assert.equal(seen[0].headers['X-OpenClaude-Client-Kind'], 'desktop')
  assert.equal(seen[0].headers['X-OpenClaude-Client-Version'], '0.5.0')
  assert.equal(seen[0].headers['X-OpenClaude-Protocol-Version'], String(CLIENT_BOOTSTRAP_PROTOCOL_VERSION))

  assert.equal(result.data.deployEnv, 'dogfood')
  assert.equal(result.data.instanceName, '从简自用版')
  assert.equal(result.data.upgradePolicy, 'recommended')
  assert.deepEqual(result.data.capabilities.oauthProviders, ['linuxdo', 'github'])
  assert.equal(result.data.capabilities.desktopLocalModeEnabled, true)
  assert.equal(result.data.desktop.spkiPin, 'pin-abc')
})

test('fetchClientBootstrap rejects untrusted/non-https origins and handles HTTP errors gracefully', async () => {
  const badOrigin = await fetchClientBootstrap({
    origin: 'http://evil.example.com',
    fetchImpl: async () => assert.fail('must not fetch invalid origin'),
  })
  assert.equal(badOrigin.ok, false)
  assert.equal(badOrigin.error, 'invalid-origin')

  const httpFail = await fetchClientBootstrap({
    origin: 'https://claudeai.chat',
    fetchImpl: async () => ({ ok: false, status: 503, json: async () => ({}) }),
  })
  assert.equal(httpFail.ok, false)
  assert.equal(httpFail.status, 503)

  const badJson = await fetchClientBootstrap({
    origin: 'https://claudeai.chat',
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => {
        throw new SyntaxError('bad json')
      },
    }),
  })
  assert.equal(badJson.ok, false)
  assert.equal(badJson.error, 'invalid-json')
})

test('normalizeClientBootstrap sanitizes unknown upgradePolicy and malformed fields', () => {
  assert.equal(normalizeClientBootstrap(null), null)
  const normalized = normalizeClientBootstrap({
    upgradePolicy: 'evil-value',
    deployEnv: '  PROD ',
    capabilities: { oauthProviders: ['LinuxDo', 123, ''] },
  })
  assert.equal(normalized.upgradePolicy, 'none')
  assert.equal(normalized.deployEnv, 'prod')
  assert.deepEqual(normalized.capabilities.oauthProviders, ['linuxdo'])
})

test('createBootstrapPendingDecisionsBridge loads and runs under plain native Node without tsx', async () => {
  const seen = []
  const bridge = await createBootstrapPendingDecisionsBridge({
    profileId: 'prod',
    origin: 'https://claudeai.chat/',
    clientVersion: '0.5.3',
    getAccessToken: async () => 'jwt-native-node',
    fallbackPollMs: 0,
    fetchImpl: async (url, init) => {
      seen.push({ url, auth: init.headers.authorization })
      return {
        ok: true,
        status: 200,
        json: async () => ({
          items: [
            {
              id: 'taskboard:t-native',
              source: 'taskboard',
              sourceId: 't-native',
              userId: 'u-1',
              sessionId: 's-1',
              title: '原生 Node 加载验证',
              summary: '零 tsx 依赖',
              riskLevel: 'low',
              status: 'pending',
              metadata: {},
              createdAt: '2026-12-16T08:00:00Z',
              expiresAt: null,
              allowedActions: ['approve', 'deny'],
            },
          ],
        }),
      }
    },
  })
  const result = await bridge.refresh()
  assert.equal(result.status, 'ok')
  assert.equal(seen[0].auth, 'Bearer jwt-native-node')
  assert.deepEqual(bridge.getSnapshot().items.map((i) => i.id), ['taskboard:t-native'])
  bridge.dispose()
})
