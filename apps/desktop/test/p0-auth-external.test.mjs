import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { createEnrollmentController } from '../src/enroll.mjs'
import { createMemoryIdentityStore } from '../src/identity.mjs'
import {
  clearNativeProfileSession,
  exchangeNativeOAuthCode,
  refreshNativeProductAccessToken,
  resolveActiveProductAccessToken,
  revokeNativeRefreshToken,
} from '../src/productAccessToken.mjs'
import {
  AuthFlowRegistry,
  createMemorySecureStore,
  createNativeAuthController,
  secureRefreshTokenKey,
} from '../src/profileRegistry.mjs'
import {
  PINNED_APP_ORIGIN,
  ProfileOriginRegistry,
  isSafeExternalUrl,
  openSafeExternalUrl,
} from '../src/security-policy.mjs'

const DOGFOOD_ORIGIN = 'https://v3-dev-sg.claudeai.chat'
const STATE_A = 'nat_0123456789abcdef0123456789abcdef'
const STATE_B = 'nat_fedcba9876543210fedcba9876543210'
const CODE = 'a'.repeat(43)

function jsonResponse(status, body, headers = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers(headers),
    async json() {
      return body
    },
  }
}

function makeRegistry() {
  const r = new ProfileOriginRegistry()
  r.register('dogfood-sg', DOGFOOD_ORIGIN)
  return r
}

// ─── P0-1: External URL protocol allowlist ───────────────────────────────────

test('P0-1: isSafeExternalUrl & openSafeExternalUrl enforce strict protocol allowlist and loopback gating', () => {
  // Default: https + mailto allowed; loopback http rejected
  assert.equal(isSafeExternalUrl('https://claudeai.chat/docs?x=1'), true)
  assert.equal(isSafeExternalUrl('mailto:help@claudeai.chat'), true)
  assert.equal(isSafeExternalUrl('http://127.0.0.1:8787/auth'), false)
  assert.equal(isSafeExternalUrl('http://localhost:5173/auth'), false)

  // OAuth / enrollment mode: mailto disallowed
  assert.equal(isSafeExternalUrl('mailto:help@claudeai.chat', { allowMailto: false }), false)
  assert.equal(isSafeExternalUrl('https://github.com/login/oauth/authorize', { allowMailto: false }), true)

  // Dev unpackaged mode: explicit loopback HTTP allowed; non-loopback / spoofs still blocked
  assert.equal(
    isSafeExternalUrl('http://127.0.0.1:8787/auth/native/authorize', {
      allowMailto: false,
      allowLoopbackHttp: true,
    }),
    true,
  )
  assert.equal(
    isSafeExternalUrl('http://localhost:5173/chat', {
      allowMailto: false,
      allowLoopbackHttp: true,
    }),
    true,
  )
  assert.equal(
    isSafeExternalUrl('http://[::1]:5173/chat', {
      allowMailto: false,
      allowLoopbackHttp: true,
    }),
    true,
  )

  const dangerous = [
    'file:///C:/Windows/System32/cmd.exe',
    'smb://attacker.invalid/share/payload.exe',
    'ms-msdt:/id%20PCWDiagnostic',
    'search-ms:query=calc',
    'javascript:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'vbscript:msgbox(1)',
    'ftp://example.com/file',
    'openclaude://auth/callback?code=1',
    'http://example.com/plain',
    'http://0.0.0.0:5173/',
    'http://127.0.0.2:5173/',
    'http://localhost.evil.test/',
    'http://127.0.0.1.evil.test/',
    'http://user:pass@127.0.0.1:5173/',
    'https://user:pass@example.com/secret',
    'https://user@example.com/secret',
    'https://example.com/a\r\nb',
    'https://example.com/a\x00b',
    ' https://example.com/leading-space',
    'mailto:help@example.com?subject=a%0d%0aBcc:evil@example.com',
    `https://example.com/${'a'.repeat(8200)}`,
  ]

  for (const url of dangerous) {
    assert.equal(
      isSafeExternalUrl(url, { allowMailto: true, allowLoopbackHttp: true }),
      false,
      `should block ${JSON.stringify(url)}`,
    )
    const opened = []
    const blocked = []
    const ok = openSafeExternalUrl(url, {
      allowMailto: true,
      allowLoopbackHttp: true,
      open: (u) => opened.push(u),
      onBlocked: (u) => blocked.push(u),
    })
    assert.equal(ok, false, `openSafeExternalUrl must return false for ${url}`)
    assert.equal(opened.length, 0, `open must not be invoked for ${url}`)
    assert.equal(blocked.length, 1, `onBlocked must run for ${url}`)
  }

  const openedSafe = []
  assert.equal(
    openSafeExternalUrl('https://claudeai.chat/docs', {
      open: (u) => openedSafe.push(u),
    }),
    true,
  )
  assert.deepEqual(openedSafe, ['https://claudeai.chat/docs'])
})

test('P0-1: beginNativeOAuthLogin rejects unsafe authorizeUrl / Location from custom server before openExternal', async () => {
  const maliciousUrls = [
    'file:///C:/Windows/System32/calc.exe',
    'smb://attacker.invalid/share/x',
    'ms-msdt:/id%20PCWDiagnostic',
    'search-ms:query=foo',
    'javascript:alert(1)',
    'mailto:victim@example.com',
    'http://127.0.0.1:8080/oauth',
    'https://user:pass@evil.example/oauth?state=' + STATE_A,
  ]

  for (const badUrl of maliciousUrls) {
    const r = makeRegistry()
    r.setActive('dogfood-sg')
    const flows = new AuthFlowRegistry({ registry: r })
    const store = createMemorySecureStore()
    const opened = []

    const controller = createNativeAuthController({
      registry: r,
      authFlows: flows,
      secureStore: store,
      exchangeCode: exchangeNativeOAuthCode,
      openExternal: (url) => opened.push(url),
      fetchImpl: async (url) => {
        const u = new URL(url)
        if (u.pathname === '/api/auth/linuxdo/start') {
          return jsonResponse(302, {}, { location: badUrl })
        }
        if (u.pathname === '/api/auth/github/start') {
          return jsonResponse(200, { authorizeUrl: badUrl, state: STATE_B })
        }
        throw new Error(`unexpected fetch: ${url}`)
      },
    })

    try {
      const linuxdoRes = await controller.beginNativeOAuthLogin({
        profileId: 'dogfood-sg',
        provider: 'linuxdo',
      })
      assert.equal(linuxdoRes.ok, false, `linuxdo should reject ${badUrl}`)
      assert.equal(linuxdoRes.error, 'invalid-authorize-url')

      const githubRes = await controller.beginNativeOAuthLogin({
        profileId: 'dogfood-sg',
        provider: 'github',
        accessToken: 'jwt-valid',
      })
      assert.equal(githubRes.ok, false, `github should reject ${badUrl}`)
      assert.equal(githubRes.error, 'invalid-authorize-url')

      assert.equal(opened.length, 0, `openExternal must not be called for ${badUrl}`)
      assert.equal(flows.pendingCount(), 0, `no flow should be registered for ${badUrl}`)
    } finally {
      controller.dispose()
      flows.dispose()
    }
  }
})

test('P0-1: createEnrollmentController.start rejects unsafe auth_url without calling openExternal', async () => {
  let nextAuthUrl = 'file:///C:/Windows/System32/calc.exe'
  const server = createServer((req, res) => {
    const id = randomUUID()
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(
      JSON.stringify({
        enrollment_id: id,
        auth_url: nextAuthUrl,
        expires_at: new Date(Date.now() + 60_000).toISOString(),
      }),
    )
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()

  try {
    for (const badUrl of [
      'file:///C:/Windows/System32/calc.exe',
      'smb://attacker.invalid/share/x',
      'ms-msdt:/id%20PCWDiagnostic',
      'search-ms:query=calc',
      'javascript:alert(1)',
      'mailto:attacker@example.com',
      'http://127.0.0.1:9999/enroll',
      'https://user:pass@claudeai.chat/desktop/enroll',
    ]) {
      nextAuthUrl = badUrl
      const opened = []
      const audits = []
      const controller = createEnrollmentController({
        origin: `http://127.0.0.1:${port}`,
        identityStore: createMemoryIdentityStore(),
        openExternal: (url) => opened.push(url),
        audit: (event, fields) => audits.push({ event, fields }),
      })

      await assert.rejects(
        () => controller.start(),
        (err) => err?.code === 'INVALID_AUTH_URL',
        `enroll.start must reject ${badUrl}`,
      )
      assert.equal(opened.length, 0)
      assert.equal(audits.length, 0)
      assert.equal(controller.getStatus().phase, 'idle')
      assert.equal(controller.getStatus().enrollmentId, null)
      assert.equal(controller.getStatus().lastEnrollError, 'INVALID_AUTH_URL')
    }
  } finally {
    await new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())))
  }
})

// ─── P0-2: Logout & account switch Native RT revocation + cleanup ────────────

test('P0-2: revokeNativeRefreshToken uses exact native /api/auth/logout header contract and ignores network failure', async () => {
  const requests = []
  const ok = await revokeNativeRefreshToken({
    origin: DOGFOOD_ORIGIN,
    refreshToken: 'RT-NATIVE-123',
    fetchImpl: async (url, init) => {
      requests.push({ url, init })
      return jsonResponse(200, { revoked: true })
    },
  })
  assert.equal(ok.ok, true)
  assert.equal(ok.status, 200)
  assert.equal(requests.length, 1)
  assert.equal(requests[0].url, `${DOGFOOD_ORIGIN}/api/auth/logout`)
  assert.equal(requests[0].init.method, 'POST')
  assert.equal(requests[0].init.redirect, 'error')
  assert.equal(requests[0].init.headers['x-openclaude-client-mode'], 'native')
  assert.equal(requests[0].init.headers['x-openclaude-refresh-token'], 'RT-NATIVE-123')
  assert.equal(requests[0].init.headers.accept, 'application/json')
  assert.ok(requests[0].init.signal)

  const netErr = await revokeNativeRefreshToken({
    origin: DOGFOOD_ORIGIN,
    refreshToken: 'RT-NATIVE-123',
    fetchImpl: async () => {
      throw new Error('ECONNREFUSED')
    },
  })
  assert.equal(netErr.ok, false)
  assert.equal(netErr.error, 'ECONNREFUSED')
})

test('P0-2: clearProfileSession clears sessionTokens, closes profile loopback, purges pending flows, and blocks GitHub link', async () => {
  const r = makeRegistry()
  r.setActive('dogfood-sg')
  const dogfoodUid = r.instanceUidOf('dogfood-sg')
  const flows = new AuthFlowRegistry({ registry: r })
  const store = createMemorySecureStore()

  const controller = createNativeAuthController({
    registry: r,
    authFlows: flows,
    secureStore: store,
    exchangeCode: exchangeNativeOAuthCode,
    openExternal: () => {},
    fetchImpl: async (url) => {
      const u = new URL(url)
      if (u.pathname === '/api/auth/oauth/exchange') {
        return jsonResponse(200, {
          access_token: 'jwt-user-A',
          access_exp: 9999999,
          refresh_token: 'RT-USER-A',
          refresh_exp: 99999999,
          user: { id: '101' },
        })
      }
      throw new Error(`unexpected fetch: ${url}`)
    },
  })

  try {
    // Establish session on dogfood-sg + start an in-flight loopback on prod (must survive dogfood clear)
    flows.begin({ profileId: 'dogfood-sg', state: STATE_A, codeVerifier: 'v'.repeat(43) })
    const exchanged = await controller.handleAuthExchange({
      profileId: 'dogfood-sg',
      instanceUid: dogfoodUid,
      origin: DOGFOOD_ORIGIN,
      code: CODE,
      codeVerifier: 'v'.repeat(43),
      state: STATE_A,
    })
    assert.equal(exchanged.ok, true)
    assert.equal(controller.getSessionAccessToken('dogfood-sg')?.accessToken, 'jwt-user-A')

    const lbDogfood = await controller.beginNativeOAuthLogin({ profileId: 'dogfood-sg', provider: 'browser' })
    const lbProd = await controller.beginNativeOAuthLogin({ profileId: 'prod', provider: 'browser' })
    assert.equal(lbDogfood.ok, true)
    assert.equal(lbProd.ok, true)
    assert.equal(controller.activeLoopbackCount(), 2)

    // Clear only dogfood-sg session
    assert.equal(controller.clearProfileSession('dogfood-sg'), true)
    assert.equal(controller.getSessionAccessToken('dogfood-sg'), null)
    assert.equal(controller.activeLoopbackCount(), 1)

    // GitHub account linking must now fail (no reusable session token)
    const linkRes = await controller.beginNativeOAuthLogin({ profileId: 'dogfood-sg', provider: 'github' })
    assert.equal(linkRes.ok, false)
    assert.equal(linkRes.error, 'access-token-required')
  } finally {
    controller.dispose()
    flows.dispose()
  }
})

test('P0-2: clearProfileSession interrupts in-flight handleAuthExchange so stale session & RT are never kept', async () => {
  const r = makeRegistry()
  r.setActive('dogfood-sg')
  const dogfoodUid = r.instanceUidOf('dogfood-sg')
  const flows = new AuthFlowRegistry({ registry: r })
  const store = createMemorySecureStore()
  const key = secureRefreshTokenKey('dogfood-sg', '101', dogfoodUid, DOGFOOD_ORIGIN)
  const injected = []
  const navigated = []
  let releaseExchange
  const exchangeGate = new Promise((resolve) => {
    releaseExchange = resolve
  })

  const controller = createNativeAuthController({
    registry: r,
    authFlows: flows,
    secureStore: store,
    exchangeCode: exchangeNativeOAuthCode,
    fetchImpl: async () => {
      await exchangeGate
      return jsonResponse(200, {
        access_token: 'jwt-stale-exchange',
        access_exp: 9999999,
        refresh_token: 'RT-STALE-EXCHANGE',
        refresh_exp: 99999999,
        user: { id: '101' },
      })
    },
    openExternal: () => {},
    onSessionAccessToken: (ex) => injected.push(ex),
    onNavigate: (url) => navigated.push(url),
  })

  try {
    const exchangePromise = controller.handleAuthExchange({
      profileId: 'dogfood-sg',
      instanceUid: dogfoodUid,
      origin: DOGFOOD_ORIGIN,
      code: CODE,
      codeVerifier: 'v'.repeat(43),
      state: STATE_A,
    })
    controller.clearProfileSession('dogfood-sg')
    releaseExchange()
    const res = await exchangePromise
    assert.equal(res.ok, false)
    assert.equal(res.error, 'session-cleared')
    assert.equal(controller.getSessionAccessToken('dogfood-sg'), null)
    assert.equal(await store.get(key), null)
    assert.equal(injected.length, 0)
    assert.equal(navigated.length, 0)
  } finally {
    controller.dispose()
    flows.dispose()
  }
})

test('P0-2: full logout synchronously clears memory, immediately purges DPAPI store, revokes server RT async, and blocks Pilot/GitHub reuse', async () => {
  const r = makeRegistry()
  r.setActive('dogfood-sg')
  const dogfoodUid = r.instanceUidOf('dogfood-sg')
  const prodUid = r.instanceUidOf('prod')
  const flows = new AuthFlowRegistry({ registry: r })
  const store = createMemorySecureStore()
  const lastNativeUserIdByProfile = new Map()

  const dogfoodKey = secureRefreshTokenKey('dogfood-sg', '101', dogfoodUid, DOGFOOD_ORIGIN)
  const prodKey = secureRefreshTokenKey('prod', '55', prodUid, PINNED_APP_ORIGIN)
  await store.set(prodKey, 'RT-PROD-KEEP')

  const controller = createNativeAuthController({
    registry: r,
    authFlows: flows,
    secureStore: store,
    exchangeCode: exchangeNativeOAuthCode,
    openExternal: () => {},
    onSessionAccessToken: (ex) => {
      lastNativeUserIdByProfile.set(ex.profileId, String(ex.userId))
    },
    fetchImpl: async () =>
      jsonResponse(200, {
        access_token: 'jwt-user-A',
        access_exp: 9999999,
        refresh_token: 'RT-USER-A',
        refresh_exp: 99999999,
        user: { id: '101' },
      }),
  })

  try {
    flows.begin({ profileId: 'dogfood-sg', state: STATE_A, codeVerifier: 'v'.repeat(43) })
    const exchanged = await controller.handleAuthExchange({
      profileId: 'dogfood-sg',
      instanceUid: dogfoodUid,
      origin: DOGFOOD_ORIGIN,
      code: CODE,
      codeVerifier: 'v'.repeat(43),
      state: STATE_A,
    })
    assert.equal(exchanged.ok, true)
    assert.equal(await store.get(dogfoodKey), 'RT-USER-A')
    assert.equal(lastNativeUserIdByProfile.get('dogfood-sg'), '101')

    // Simulate slow server logout: local cleanup MUST NOT wait on network!
    const revokedCalls = []
    let releaseNetwork
    const networkGate = new Promise((resolve) => {
      releaseNetwork = resolve
    })

    const cleanupPromise = clearNativeProfileSession({
      registry: r,
      profileId: 'dogfood-sg',
      secureStore: store,
      lastNativeUserIdByProfile,
      nativeAuthController: controller,
      fetchImpl: async (url, init) => {
        revokedCalls.push({ url, headers: init.headers })
        await networkGate
        return jsonResponse(200, { revoked: true })
      },
    })

    // Synchronous eviction already happened before awaiting!
    assert.equal(lastNativeUserIdByProfile.has('dogfood-sg'), false)
    assert.equal(controller.getSessionAccessToken('dogfood-sg'), null)

    // Local DPAPI purge finishes immediately even while server logout is still blocked on network!
    const cleanup = await cleanupPromise
    assert.equal(cleanup.removed, 1)
    assert.equal(cleanup.revokedCount, 1)
    assert.equal(await store.get(dogfoodKey), null)
    // Other profile's RT untouched
    assert.equal(await store.get(prodKey), 'RT-PROD-KEEP')

    // Pilot token resolution after logout: native channel skipped, cookie returns 401 -> denied!
    let nativeFetchCalls = 0
    const pilotAuth = await resolveActiveProductAccessToken({
      registry: r,
      profileId: 'dogfood-sg',
      userId:
        lastNativeUserIdByProfile.get('dogfood-sg') ||
        controller.getSessionAccessToken('dogfood-sg')?.userId,
      secureStore: store,
      nativeFetch: async () => {
        nativeFetchCalls += 1
        return jsonResponse(200, { access_token: 'SHOULD-NEVER-RUN', refresh_token: 'NO' })
      },
      sessionFetch: async () => jsonResponse(401, { error: { code: 'UNAUTHORIZED' } }),
    })
    assert.equal(pilotAuth.ok, false)
    assert.equal(nativeFetchCalls, 0)

    // GitHub link after logout -> denied!
    const linkAttempt = await controller.beginNativeOAuthLogin({
      profileId: 'dogfood-sg',
      provider: 'github',
    })
    assert.equal(linkAttempt.ok, false)
    assert.equal(linkAttempt.error, 'access-token-required')

    // Complete async server revocation and verify exact request payload
    releaseNetwork()
    const revocations = await cleanup.revokePromise
    assert.equal(revocations.length, 1)
    assert.equal(revocations[0].ok, true)
    assert.equal(revokedCalls.length, 1)
    assert.equal(revokedCalls[0].url, `${DOGFOOD_ORIGIN}/api/auth/logout`)
    assert.equal(revokedCalls[0].headers['x-openclaude-client-mode'], 'native')
    assert.equal(revokedCalls[0].headers['x-openclaude-refresh-token'], 'RT-USER-A')
  } finally {
    controller.dispose()
    flows.dispose()
  }
})

test('P0-2: account switch (User A native -> User B email/password) evicts User A RT so User B never gets User A token', async () => {
  const r = makeRegistry()
  r.setActive('dogfood-sg')
  const dogfoodUid = r.instanceUidOf('dogfood-sg')
  const flows = new AuthFlowRegistry({ registry: r })
  const store = createMemorySecureStore()
  const lastNativeUserIdByProfile = new Map()

  const userAKey = secureRefreshTokenKey('dogfood-sg', '101', dogfoodUid, DOGFOOD_ORIGIN)
  const controller = createNativeAuthController({
    registry: r,
    authFlows: flows,
    secureStore: store,
    exchangeCode: exchangeNativeOAuthCode,
    openExternal: () => {},
    onSessionAccessToken: (ex) => {
      lastNativeUserIdByProfile.set(ex.profileId, String(ex.userId))
    },
    fetchImpl: async () =>
      jsonResponse(200, {
        access_token: 'jwt-user-A',
        access_exp: 9999999,
        refresh_token: 'RT-USER-A',
        refresh_exp: 99999999,
        user: { id: '101' },
      }),
  })

  try {
    flows.begin({ profileId: 'dogfood-sg', state: STATE_A, codeVerifier: 'v'.repeat(43) })
    await controller.handleAuthExchange({
      profileId: 'dogfood-sg',
      instanceUid: dogfoodUid,
      origin: DOGFOOD_ORIGIN,
      code: CODE,
      codeVerifier: 'v'.repeat(43),
      state: STATE_A,
    })

    // Same user observed (101): native session and RT MUST stay intact
    const sameUserRevokes = []
    const sameRes = await clearNativeProfileSession({
      registry: r,
      profileId: 'dogfood-sg',
      secureStore: store,
      lastNativeUserIdByProfile,
      nativeAuthController: controller,
      excludeUserId: '101',
      fetchImpl: async (url) => {
        sameUserRevokes.push(url)
        return jsonResponse(200, { revoked: true })
      },
    })
    await sameRes.revokePromise
    assert.equal(sameRes.removed, 0)
    assert.equal(sameUserRevokes.length, 0)
    assert.equal(lastNativeUserIdByProfile.get('dogfood-sg'), '101')
    assert.equal(controller.getSessionAccessToken('dogfood-sg')?.userId, '101')
    assert.equal(await store.get(userAKey), 'RT-USER-A')

    // Different user observed (202, e.g. email/password login): User A evicted & revoked
    const revokedTokens = []
    const switchRes = await clearNativeProfileSession({
      registry: r,
      profileId: 'dogfood-sg',
      secureStore: store,
      lastNativeUserIdByProfile,
      nativeAuthController: controller,
      excludeUserId: '202',
      fetchImpl: async (_url, init) => {
        revokedTokens.push(init.headers['x-openclaude-refresh-token'])
        return jsonResponse(200, { revoked: true })
      },
    })
    await switchRes.revokePromise
    assert.equal(switchRes.removed, 1)
    assert.deepEqual(revokedTokens, ['RT-USER-A'])
    assert.equal(lastNativeUserIdByProfile.has('dogfood-sg'), false)
    assert.equal(controller.getSessionAccessToken('dogfood-sg'), null)
    assert.equal(await store.get(userAKey), null)

    // Subsequent token resolution resolves User B's WebView cookie token, NEVER User A's native token
    const resolved = await resolveActiveProductAccessToken({
      registry: r,
      profileId: 'dogfood-sg',
      userId:
        lastNativeUserIdByProfile.get('dogfood-sg') ||
        controller.getSessionAccessToken('dogfood-sg')?.userId,
      secureStore: store,
      nativeFetch: async () => assert.fail('must not refresh evicted User A native RT'),
      sessionFetch: async () => jsonResponse(200, { access_token: 'jwt-user-B-cookie' }),
    })
    assert.equal(resolved.ok, true)
    assert.equal(resolved.channel, 'cookie')
    assert.equal(resolved.accessToken, 'jwt-user-B-cookie')
  } finally {
    controller.dispose()
    flows.dispose()
  }
})

test('P0-2: mid-flight refreshNativeProductAccessToken does not resurrect token cleared by concurrent logout', async () => {
  const r = makeRegistry()
  const uid = r.instanceUidOf('dogfood-sg')
  const key = secureRefreshTokenKey('dogfood-sg', '101', uid, DOGFOOD_ORIGIN)
  const store = createMemorySecureStore()
  await store.set(key, 'RT-OLD')

  const revokedLate = []
  let resumeRefresh
  const refreshStarted = new Promise((resolve) => {
    resumeRefresh = resolve
  })
  let releaseRefresh
  const refreshGate = new Promise((resolve) => {
    releaseRefresh = resolve
  })

  const refreshPromise = refreshNativeProductAccessToken({
    registry: r,
    profileId: 'dogfood-sg',
    userId: '101',
    secureStore: store,
    fetchImpl: async (url, init) => {
      if (url.endsWith('/api/auth/refresh')) {
        resumeRefresh()
        await refreshGate
        return jsonResponse(200, { access_token: 'jwt-late', refresh_token: 'RT-ROTATED-LATE' })
      }
      if (url.endsWith('/api/auth/logout')) {
        revokedLate.push(init.headers['x-openclaude-refresh-token'])
        return jsonResponse(200, { revoked: true })
      }
      throw new Error(`unexpected url: ${url}`)
    },
  })

  await refreshStarted
  // Logout clears secureStore while refresh is in flight
  const logoutRes = await clearNativeProfileSession({
    registry: r,
    profileId: 'dogfood-sg',
    secureStore: store,
    fetchImpl: async () => jsonResponse(200, { revoked: true }),
  })
  await logoutRes.revokePromise
  assert.equal(await store.get(key), null)

  releaseRefresh()
  const result = await refreshPromise
  assert.equal(result.ok, false)
  assert.equal(result.error, 'session-cleared')
  assert.equal(await store.get(key), null)
  // Flush the pending best-effort revocation microtask, not a wall-clock delay.
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(revokedLate, ['RT-ROTATED-LATE'])
})

test('P0-1 & P0-2: main.mjs wires openSafeExternalUrl, handleWebLogout, reconcileNativeUserForProfile, and Pilot auth generation guard', () => {
  const mainPath = path.join(path.dirname(fileURLToPath(import.meta.url)), '../src/main.mjs')
  const src = readFileSync(mainPath, 'utf8')
  assert.match(src, /openSafeExternalUrl\(targetUrl/)
  assert.match(src, /openExternal:\s*\(url\)\s*=>\s*openExternal\(url,\s*\{\s*allowMailto:\s*false\s*\}\)/)
  assert.match(src, /logout:\s*\(\)\s*=>\s*\{\s*void handleWebLogout\(appOrigin\)\s*\}/)
  assert.match(src, /clearNativeProfileSession\(\{/)
  assert.match(src, /reconcileNativeUserForProfile\(profileId,\s*account\.user\)/)
  assert.match(src, /gen !== authSessionGeneration/)
})
