import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { describe, it } from 'node:test'
import {
  createMemorySecureStorageBridge,
  createMobileAuthCredentialAdapter,
  createMobilePendingDecisionsRuntime as createViaIndex,
  createMobileRuntimeEnvAdapter,
  loadMobilePendingDecisionsModule,
} from '../index.mjs'
import {
  MOBILE_DECISION_ROUTE_PREFIX,
  buildMobileDecisionDeepLink,
  createMobilePendingDecisionsRuntime,
  parseMobileDecisionDeepLink,
} from '../pendingDecisionsRuntime.mjs'

function makeDecision(overrides = {}) {
  return {
    id: 'turn_permission:req-1',
    source: 'turn_permission',
    sourceId: 'req-1',
    userId: 'u-1',
    sessionId: 'sess-1',
    title: '工具授权: bash',
    summary: 'npm test',
    riskLevel: 'high',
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

function createMockPlugin() {
  const emitter = new EventEmitter()
  return {
    addListener(event, fn) {
      emitter.on(event, fn)
      return { remove: () => emitter.removeListener(event, fn) }
    },
    emit(event, payload) {
      emitter.emit(event, payload)
    },
  }
}

describe('Mobile PendingDecisionsRuntime (@openclaude/client-core)', () => {
  it('deduplicates concurrent refreshes (single-flight), attaches mobile headers/auth, and isolates SystemActionBlock', async () => {
    const bridge = createMemorySecureStorageBridge()
    const authCredential = createMobileAuthCredentialAdapter({ bridge })
    const scope = { profileId: 'prod', origin: 'https://claudeai.chat', userId: 'u-1' }
    await authCredential.setRefreshToken(scope, 'rt-mob-u1', Date.now() + 60_000)

    const requests = []
    const gate = deferred()
    const runtimeEnv = createMobileRuntimeEnvAdapter({
      clientVersion: '0.2.0',
      fetchImpl: async (url, init) => {
        if (url.endsWith('/api/auth/refresh')) {
          assert.equal(init.headers.get('x-openclaude-client-mode'), 'native')
          assert.equal(init.headers.get('x-openclaude-refresh-token'), 'rt-mob-u1')
          return {
            ok: true,
            status: 200,
            json: async () => ({ access_token: 'jwt-mob-u1', refresh_token: 'rt-mob-u1-rotated' }),
          }
        }
        requests.push({ url, method: init.method, headers: init.headers, body: init.body })
        if (init.method === 'GET') return gate.promise
        return {
          ok: true,
          status: 200,
          json: async () => ({
            id: 'turn_permission:req-1',
            source: 'turn_permission',
            sourceId: 'req-1',
            decision: 'approve',
            status: 'approved',
            idempotentReplay: false,
            resolvedAt: '2026-12-16T08:01:00Z',
          }),
        }
      },
    })

    const rt = createMobilePendingDecisionsRuntime({
      authCredential,
      runtimeEnv,
      scope,
      fallbackPollMs: 0,
    })

    const p1 = rt.refresh()
    const p2 = rt.refresh()
    // Single-flight: only 1 GET issued for 2 concurrent refresh calls, carrying exchanged access JWT (never refresh token)
    await new Promise((r) => setImmediate(r))
    await new Promise((r) => setImmediate(r))
    assert.equal(requests.length, 1)
    assert.equal(requests[0].url, 'https://claudeai.chat/api/me/pending-decisions?status=pending')
    assert.equal(requests[0].headers.get('authorization'), 'Bearer jwt-mob-u1')
    assert.equal(requests[0].headers.get('x-openclaude-client-kind'), 'mobile')
    assert.equal(await authCredential.getRefreshToken(scope), 'rt-mob-u1-rotated')

    gate.resolve({
      ok: true,
      status: 200,
      json: async () => ({
        items: [
          makeDecision({ id: 'turn_permission:req-1' }),
          {
            id: 'system_proposal:sp-1',
            source: 'system_proposal',
            type: 'system_action',
            previewHash: 'sha256:bad',
            status: 'pending',
            title: 'Must be filtered',
          },
          makeDecision({ id: 'browser_handoff:bh-1', source: 'browser_handoff', sourceId: 'bh-1' }),
        ],
        generatedAt: '2026-12-16T08:00:01Z',
      }),
    })

    const [r1, r2] = await Promise.all([p1, p2])
    assert.equal(r1.status, 'ok')
    assert.equal(r2.status, 'coalesced')
    assert.deepEqual(
      rt.getSnapshot().items.map((i) => i.id),
      ['turn_permission:req-1', 'browser_handoff:bh-1'],
    )

    // SystemActionBlock resolve is rejected before network
    const blocked = await rt.resolve('system_proposal:sp-1', 'approve', { refreshOnError: false })
    assert.equal(blocked.ok, false)
    assert.equal(requests.length, 1)

    // Real resolve sends originChannel='mobile' and removes item optimistically
    const resolved = await rt.resolve('turn_permission:req-1', 'approve')
    assert.equal(resolved.ok, true)
    assert.equal(requests.length, 2)
    assert.equal(
      requests[1].url,
      'https://claudeai.chat/api/me/pending-decisions/turn_permission%3Areq-1/resolve',
    )
    const body = JSON.parse(requests[1].body)
    assert.equal(body.originChannel, 'mobile')
    assert.equal(body.idempotencyKey, 'mobile-turn_permission:req-1-approve')
    assert.deepEqual(rt.getSnapshot().items.map((i) => i.id), ['browser_handoff:bh-1'])

    rt.dispose()
    runtimeEnv.dispose()
  })

  it('enforces cross-account isolation: switchScope synchronously clears state and drops late responses', async () => {
    const bridge = createMemorySecureStorageBridge()
    const authCredential = createMobileAuthCredentialAdapter({ bridge })
    const scopeA = { profileId: 'prod', origin: 'https://claudeai.chat', userId: 'u-a' }
    const scopeB = { profileId: 'dogfood', origin: 'https://v3-dev-sg.claudeai.chat', userId: 'u-b' }
    await authCredential.setRefreshToken(scopeA, 'rt-a', Date.now() + 60_000)
    await authCredential.setRefreshToken(scopeB, 'rt-b', Date.now() + 60_000)

    const slowA = deferred()
    const seenAuth = []
    const runtimeEnv = createMobileRuntimeEnvAdapter({
      fetchImpl: async (url, init) => {
        if (url.endsWith('/api/auth/refresh')) {
          const rtTok = init.headers.get('x-openclaude-refresh-token')
          const jwt = rtTok === 'rt-a' ? 'jwt-a' : 'jwt-b'
          return { ok: true, status: 200, json: async () => ({ access_token: jwt, refresh_token: `${rtTok}-2` }) }
        }
        seenAuth.push({ url, auth: init.headers.get('authorization') })
        if (url.startsWith('https://claudeai.chat')) return slowA.promise
        return {
          ok: true,
          status: 200,
          json: async () => ({ items: [makeDecision({ id: 'taskboard:b-1', source: 'taskboard', sourceId: 'b-1', userId: 'u-b' })] }),
        }
      },
    })

    const rt = await createViaIndex({ authCredential, runtimeEnv, scope: scopeA, fallbackPollMs: 0 })
    const epochA = rt.getAuthEpoch()
    const refreshA = rt.refresh()
    await new Promise((r) => setImmediate(r))
    await new Promise((r) => setImmediate(r))
    assert.equal(seenAuth.length, 1)
    assert.equal(seenAuth[0].auth, 'Bearer jwt-a')

    // Switch account while A's GET is still in flight
    const epochB = rt.switchScope(scopeB)
    assert.ok(epochB > epochA)
    assert.equal(rt.getSnapshot().items.length, 0)

    // Late response from A settles -> MUST be dropped
    slowA.resolve({
      ok: true,
      status: 200,
      json: async () => ({ items: [makeDecision({ id: 'turn_permission:a-leak', userId: 'u-a' })] }),
    })
    const resA = await refreshA
    assert.equal(resA.staleAuth, true)
    assert.equal(rt.getSnapshot().items.length, 0)

    // Refresh under B loads only B's items with B's exchanged JWT (never raw refresh token)
    const resB = await rt.refresh()
    assert.equal(resB.status, 'ok')
    assert.equal(seenAuth[1].auth, 'Bearer jwt-b')
    assert.deepEqual(rt.getSnapshot().items.map((i) => i.id), ['taskboard:b-1'])

    // Signing out (null scope) clears immediately
    rt.switchScope(null)
    assert.equal(rt.getSnapshot().items.length, 0)
    assert.equal(rt.getScope(), null)

    rt.dispose()
    runtimeEnv.dispose()
  })

  it('builds, parses, and routes /m/decision/:id deep links while blocking SystemActionBlock and origin mismatch', async () => {
    const mod = await loadMobilePendingDecisionsModule()
    assert.equal(mod.MOBILE_DECISION_ROUTE_PREFIX, MOBILE_DECISION_ROUTE_PREFIX)

    const id = 'connector_write:cw-9'
    const rel = buildMobileDecisionDeepLink(id)
    assert.equal(rel, '/m/decision/connector_write%3Acw-9')
    assert.deepEqual(parseMobileDecisionDeepLink(rel), {
      ok: true,
      decisionId: id,
      source: 'connector_write',
      route: rel,
      origin: null,
    })

    const httpsUrl = buildMobileDecisionDeepLink(id, { origin: 'https://claudeai.chat/' })
    assert.equal(httpsUrl, 'https://claudeai.chat/m/decision/connector_write%3Acw-9')
    assert.equal(parseMobileDecisionDeepLink(httpsUrl).origin, 'https://claudeai.chat')

    const schemeUrl = buildMobileDecisionDeepLink(id, { scheme: true })
    assert.equal(schemeUrl, 'openclaude://m/decision/connector_write%3Acw-9')
    assert.equal(parseMobileDecisionDeepLink(schemeUrl).decisionId, id)

    // Strict SystemActionBlock & malformed deep-link rejections
    assert.throws(() => buildMobileDecisionDeepLink('system_proposal:sp-1'), TypeError)
    assert.throws(() => buildMobileDecisionDeepLink('system_action:sa-1'), TypeError)
    assert.equal(parseMobileDecisionDeepLink('/m/decision/system_proposal%3Asp-1').reason, 'blocked-system-action')
    assert.equal(parseMobileDecisionDeepLink('/m/decision/system_action%3Asa-1').reason, 'blocked-system-action')
    assert.equal(parseMobileDecisionDeepLink('/m/decision/unknown_src%3Ax').reason, 'unsupported-source')
    assert.equal(parseMobileDecisionDeepLink('http://evil.example.com/m/decision/taskboard%3A1').reason, 'unsupported-scheme')

    // Route against live runtime state + background visibility hook
    const appPlugin = createMockPlugin()
    const authCredential = createMobileAuthCredentialAdapter()
    const scope = { profileId: 'prod', origin: 'https://claudeai.chat', userId: 'u-1' }
    await authCredential.setRefreshToken(scope, 'rt-1', Date.now() + 60_000)
    const runtimeEnv = createMobileRuntimeEnvAdapter({
      appPlugin,
      fetchImpl: async (url) => {
        if (url.endsWith('/api/auth/refresh')) {
          return { ok: true, status: 200, json: async () => ({ access_token: 'jwt-1', refresh_token: 'rt-2' }) }
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({
            items: [
              makeDecision({ id, source: 'connector_write', sourceId: 'cw-9' }),
              makeDecision({ id: 'browser_handoff:bh-2', source: 'browser_handoff', sourceId: 'bh-2', allowedActions: ['open_browser'] }),
            ],
          }),
        }
      },
    })

    const rt = createMobilePendingDecisionsRuntime({ authCredential, runtimeEnv, scope, fallbackPollMs: 0 })
    await rt.refresh()

    const matched = rt.routeDecisionDeepLink(rel)
    assert.equal(matched.ok, true)
    assert.equal(matched.item?.id, id)
    assert.equal(matched.interactiveOnly, false)

    const handoff = rt.routeDecisionDeepLink('openclaude://decision/browser_handoff%3Abh-2')
    assert.equal(handoff.ok, true)
    assert.equal(handoff.interactiveOnly, true)

    const crossOrigin = rt.routeDecisionDeepLink('https://v3-dev-sg.claudeai.chat/m/decision/connector_write%3Acw-9')
    assert.equal(crossOrigin.ok, false)
    assert.equal(crossOrigin.reason, 'origin-mismatch')

    appPlugin.emit('appStateChange', { isActive: false })
    assert.equal(rt.getSnapshot().visible, false)
    appPlugin.emit('appStateChange', { isActive: true })
    assert.equal(rt.getSnapshot().visible, true)

    rt.dispose()
    runtimeEnv.dispose()
  })
})
