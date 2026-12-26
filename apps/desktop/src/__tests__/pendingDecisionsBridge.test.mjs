import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { createBootstrapPendingDecisionsBridge } from '../clientBootstrap.mjs'
import { createDesktopHostAdapters } from '../hostAdapters.mjs'
import { createDesktopPendingDecisionsBridge } from '../pendingDecisionsBridge.mjs'
import { refreshNativeProductAccessToken } from '../productAccessToken.mjs'
import { createMemorySecureStore, secureRefreshTokenKey } from '../profileRegistry.mjs'
import { ProfileOriginRegistry } from '../security-policy.mjs'

function makeDecision(overrides = {}) {
  return {
    id: 'taskboard:t-1',
    source: 'taskboard',
    sourceId: 't-1',
    userId: 'u-1',
    sessionId: 'sess-1',
    title: '审批任务',
    summary: '合并 PR',
    riskLevel: 'medium',
    status: 'pending',
    metadata: {},
    createdAt: '2026-12-16T08:00:00Z',
    expiresAt: null,
    allowedActions: ['approve', 'deny'],
    ...overrides,
  }
}

function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

describe('Desktop PendingDecisionsBridge (@openclaude/client-core)', () => {
  it('constructs via clientBootstrap entrypoint, runs single-flight list + resolve, and isolates SystemActionBlock', async () => {
    const calls = []
    const listGate = deferred()

    await assert.rejects(
      () => createBootstrapPendingDecisionsBridge({ profileId: 'prod', origin: 'http://evil.example.com' }),
      TypeError,
    )

    const bridge = await createBootstrapPendingDecisionsBridge({
      profileId: 'prod',
      origin: 'https://claudeai.chat/',
      clientVersion: '0.5.3',
      getAccessToken: async ({ profileId }) => `jwt-${profileId}`,
      fallbackPollMs: 0,
      fetchImpl: async (url, init) => {
        calls.push({ url, method: init.method, headers: init.headers, body: init.body })
        if (init.method === 'GET') return listGate.promise
        return {
          ok: true,
          status: 200,
          json: async () => ({
            id: 'taskboard:t-1',
            source: 'taskboard',
            sourceId: 't-1',
            decision: 'approve',
            status: 'approved',
            idempotentReplay: false,
            resolvedAt: '2026-12-16T08:02:00Z',
          }),
        }
      },
    })

    const p1 = bridge.refresh()
    const p2 = bridge.refresh()
    await new Promise((r) => setImmediate(r))
    assert.equal(calls.length, 1)
    assert.equal(calls[0].url, 'https://claudeai.chat/api/me/pending-decisions?status=pending')
    assert.equal(calls[0].headers['x-openclaude-client-kind'], 'desktop')
    assert.equal(calls[0].headers['x-openclaude-client-version'], '0.5.3')
    assert.equal(calls[0].headers.authorization, 'Bearer jwt-prod')

    listGate.resolve({
      ok: true,
      status: 200,
      json: async () => ({
        items: [
          makeDecision({ id: 'taskboard:t-1' }),
          {
            id: 'system_proposal:sp-9',
            source: 'system_proposal',
            type: 'system_action',
            previewHash: 'sha256:denied',
            status: 'pending',
          },
        ],
      }),
    })

    const [r1, r2] = await Promise.all([p1, p2])
    assert.equal(r1.status, 'ok')
    assert.equal(r2.status, 'coalesced')
    assert.deepEqual(bridge.getSnapshot().items.map((i) => i.id), ['taskboard:t-1'])

    // SystemActionBlock resolve blocked before fetch
    const blocked = await bridge.resolve('system_proposal:sp-9', 'approve', { refreshOnError: false })
    assert.equal(blocked.ok, false)
    assert.equal(calls.length, 1)

    // Real resolve hits /resolve with desktop originChannel + idempotencyKey
    const resolved = await bridge.resolve('taskboard:t-1', 'approve')
    assert.equal(resolved.ok, true)
    assert.equal(calls.length, 2)
    assert.equal(calls[1].url, 'https://claudeai.chat/api/me/pending-decisions/taskboard%3At-1/resolve')
    const body = JSON.parse(calls[1].body)
    assert.equal(body.originChannel, 'desktop')
    assert.equal(body.idempotencyKey, 'desktop-prod-taskboard:t-1-approve')
    assert.equal(bridge.getSnapshot().items.length, 0)

    bridge.dispose()
  })

  it('enforces profileId × authEpoch isolation even when two profiles share the same numeric authEpoch', async () => {
    const prodGate = deferred()
    const seen = []

    const bridge = createDesktopPendingDecisionsBridge({
      profileId: 'prod',
      origin: 'https://claudeai.chat',
      authEpoch: 1,
      getAccessToken: async ({ profileId, authEpoch }) => `tok-${profileId}-e${authEpoch}`,
      fallbackPollMs: 0,
      fetchImpl: async (url, init) => {
        seen.push({ url, auth: init.headers.authorization })
        if (url.startsWith('https://claudeai.chat')) return prodGate.promise
        return {
          ok: true,
          status: 200,
          json: async () => ({
            items: [makeDecision({ id: 'connector_write:df-1', source: 'connector_write', sourceId: 'df-1' })],
          }),
        }
      },
    })

    assert.equal(bridge.getScope().isolationKey, 'prod:1')
    const prodRefresh = bridge.refresh()
    await new Promise((r) => setImmediate(r))
    assert.equal(seen.length, 1)

    // Switch to dogfood with the SAME numeric authEpoch=1 -> compositeEpoch MUST still advance!
    const nextComposite = bridge.switchProfile({
      profileId: 'dogfood',
      origin: 'https://v3-dev-sg.claudeai.chat',
      authEpoch: 1,
    })
    assert.equal(nextComposite, 2)
    assert.equal(bridge.getScope().isolationKey, 'dogfood:1')
    assert.equal(bridge.getSnapshot().items.length, 0)

    // Late prod response MUST be dropped and never pollute dogfood snapshot
    prodGate.resolve({
      ok: true,
      status: 200,
      json: async () => ({ items: [makeDecision({ id: 'taskboard:prod-leak' })] }),
    })
    const staleResult = await prodRefresh
    assert.equal(staleResult.staleAuth, true)
    assert.equal(bridge.getSnapshot().items.length, 0)

    // Dogfood refresh loads cleanly with dogfood token
    const dfResult = await bridge.refresh()
    assert.equal(dfResult.status, 'ok')
    assert.equal(seen[1].auth, 'Bearer tok-dogfood-e1')
    assert.deepEqual(bridge.getSnapshot().items.map((i) => i.id), ['connector_write:df-1'])

    // Same profile authEpoch bump (1 -> 2) clears snapshot immediately
    assert.equal(bridge.syncAuthEpoch(2), true)
    assert.equal(bridge.getScope().isolationKey, 'dogfood:2')
    assert.equal(bridge.getSnapshot().items.length, 0)

    // clearAuth fences unauthenticated state
    bridge.clearAuth()
    assert.equal(bridge.getScope().authenticated, false)
    const skipped = await bridge.refresh()
    assert.equal(skipped.status, 'skipped')

    bridge.dispose()
  })

  it('refuses unlocked authCredential RT rotation, delegates native refresh via productAccessToken.mjs serialized queue, and rolls back failed resolve', async () => {
    const unlockedCalls = []
    const adapters = createDesktopHostAdapters({
      clientVersion: '0.5.3',
      profileId: 'prod',
      userId: 'u-desk',
      fetchImpl: async (url, init) => {
        unlockedCalls.push({ url, method: init.method })
        return { ok: true, status: 200, json: async () => ({ items: [] }) }
      },
    })
    await adapters.authCredential.setRefreshToken('prod', 'rt-unlocked-1', Date.now() + 60_000)

    // P1-08: passing raw authCredential without productAccessToken.mjs must NOT rotate RT or send RT as Bearer.
    const rawBridge = createDesktopPendingDecisionsBridge({
      profileId: 'prod',
      origin: 'https://claudeai.chat',
      authCredential: adapters.authCredential,
      runtimeEnv: adapters.runtimeEnv,
      fallbackPollMs: 0,
    })
    const rawResult = await rawBridge.refresh()
    assert.notEqual(rawResult.status, 'ok')
    assert.equal(unlockedCalls.length, 0)
    assert.equal(await adapters.authCredential.getRefreshToken('prod'), 'rt-unlocked-1')
    rawBridge.dispose()

    // Delegated refresh shares productAccessToken.mjs's serialized refresh queue (no concurrent RT double-spend).
    const registry = new ProfileOriginRegistry()
    const prodProfile = registry.getProfile('prod')
    const secureStore = createMemorySecureStore()
    const rtKey = secureRefreshTokenKey('prod', 'u-desk', prodProfile.instanceUid, prodProfile.origin)
    await secureStore.set(rtKey, 'rt-desk-1')

    const requests = []
    let activeRefreshes = 0
    let maxConcurrentRefreshes = 0
    let currentRt = 'rt-desk-1'
    let rotationStep = 1
    const sharedFetch = async (url, init) => {
      const auth = init.headers?.get ? init.headers.get('authorization') : init.headers?.authorization
      const refreshHdr = init.headers?.get
        ? init.headers.get('x-openclaude-refresh-token')
        : init.headers?.['x-openclaude-refresh-token']
      requests.push({ url, method: init.method, auth, refreshHdr })
      if (url.endsWith('/api/auth/refresh')) {
        activeRefreshes += 1
        maxConcurrentRefreshes = Math.max(maxConcurrentRefreshes, activeRefreshes)
        try {
          assert.equal(refreshHdr, currentRt, 'serialized refresh must never double-spend stale RT')
          await new Promise((resolve) => setImmediate(resolve))
          rotationStep += 1
          currentRt = `rt-desk-${rotationStep}`
          return {
            ok: true,
            status: 200,
            json: async () => ({
              access_token: `jwt-desk-${rotationStep}`,
              refresh_token: currentRt,
            }),
          }
        } finally {
          activeRefreshes -= 1
        }
      }
      assert.match(auth, /^Bearer jwt-desk-\d+$/)
      if (init.method === 'GET') {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            items: [makeDecision({ id: 'turn_permission:d-1', source: 'turn_permission', sourceId: 'd-1' })],
          }),
        }
      }
      return { ok: false, status: 500, json: async () => ({ error: 'boom' }) }
    }

    const bridgeAdapters = createDesktopHostAdapters({
      clientVersion: '0.5.3',
      profileId: 'prod',
      userId: 'u-desk',
      fetchImpl: sharedFetch,
    })

    const bridge = createDesktopPendingDecisionsBridge({
      profileId: 'prod',
      origin: 'https://claudeai.chat',
      registry,
      secureStore,
      userId: 'u-desk',
      runtimeEnv: bridgeAdapters.runtimeEnv,
      fallbackPollMs: 0,
    })

    // Fire bridge refresh AND direct refreshNativeProductAccessToken concurrently: both must serialize!
    const [bridgeRes, directRes] = await Promise.all([
      bridge.refresh(),
      refreshNativeProductAccessToken({
        registry,
        profileId: 'prod',
        instanceUid: prodProfile.instanceUid,
        userId: 'u-desk',
        secureStore,
        fetchImpl: sharedFetch,
      }),
    ])
    assert.equal(bridgeRes.status, 'ok')
    assert.equal(directRes.ok, true)
    assert.equal(maxConcurrentRefreshes, 1)
    assert.deepEqual(requests.filter((r) => r.url.endsWith('/api/auth/refresh')).map((r) => r.refreshHdr),
      ['rt-desk-1', 'rt-desk-2'])
    assert.equal(await secureStore.get(rtKey), 'rt-desk-3')
    assert.deepEqual(bridge.getSnapshot().items.map((i) => i.id), ['turn_permission:d-1'])
    assert.equal(requests.some((r) => r.auth === 'Bearer rt-desk-1'), false)

    // Background toggle propagates into client-core controller visibility
    bridgeAdapters.runtimeEnv.setBackgroundState(true)
    assert.equal(bridge.getSnapshot().visible, false)
    bridgeAdapters.runtimeEnv.setBackgroundState(false)
    assert.equal(bridge.getSnapshot().visible, true)

    // Failed resolve rolls back item without losing it
    const failed = await bridge.resolve('turn_permission:d-1', 'approve', { refreshOnError: false })
    assert.equal(failed.ok, false)
    assert.deepEqual(bridge.getSnapshot().items.map((i) => i.id), ['turn_permission:d-1'])

    bridge.dispose()
    bridgeAdapters.crossTabSync.close()
    await bridgeAdapters.sessionStorage.wipe()
    adapters.crossTabSync.close()
    await adapters.sessionStorage.wipe()
  })
})
