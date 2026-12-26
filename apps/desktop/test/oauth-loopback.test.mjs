import assert from 'node:assert/strict'
import test from 'node:test'

import {
  isLoopbackOAuthRedirectUri,
  startOAuthLoopbackServer,
} from '../src/oauthLoopback.mjs'

const STATE = `nat_${'a'.repeat(32)}`
const OTHER_STATE = `nat_${'b'.repeat(32)}`
const CODE = 'C'.repeat(43)

test('isLoopbackOAuthRedirectUri strictly accepts only RFC 8252 127.0.0.1 ephemeral callback URLs', () => {
  assert.equal(isLoopbackOAuthRedirectUri('http://127.0.0.1:1024/auth/callback'), true)
  assert.equal(isLoopbackOAuthRedirectUri('http://127.0.0.1:49152/auth/callback'), true)
  assert.equal(isLoopbackOAuthRedirectUri('http://127.0.0.1:65535/auth/callback'), true)

  for (const invalid of [
    'http://localhost:49152/auth/callback',
    'http://0.0.0.0:49152/auth/callback',
    'http://[::1]:49152/auth/callback',
    'https://127.0.0.1:49152/auth/callback',
    'http://127.0.0.1:80/auth/callback',
    'http://127.0.0.1:1023/auth/callback',
    'http://127.0.0.1:65536/auth/callback',
    'http://127.0.0.1/auth/callback',
    'http://127.0.0.1:49152/auth/callback/',
    'http://127.0.0.1:49152/other',
    'http://127.0.0.1:49152/auth/callback?x=1',
    'http://127.0.0.1:49152/auth/callback#frag',
    'http://user:pass@127.0.0.1:49152/auth/callback',
    'openclaude://auth/callback',
    '',
    null,
  ]) {
    assert.equal(isLoopbackOAuthRedirectUri(invalid), false, String(invalid))
  }
})

test('startOAuthLoopbackServer rejects non-GET, wrong paths, and bad params without closing early, then closes on single valid callback', async () => {
  const callbacks = []
  let focused = 0
  const server = await startOAuthLoopbackServer({
    expectedState: STATE,
    timeoutMs: 10_000,
    onCallback: (payload) => callbacks.push(payload),
    onFocusWindow: () => {
      focused += 1
    },
  })

  try {
    assert.equal(isLoopbackOAuthRedirectUri(server.redirectUri), true)
    assert.ok(server.port >= 1024 && server.port <= 65535)
    assert.equal(server.isClosed(), false)

    // Wrong method -> 405
    const postRes = await fetch(server.redirectUri, { method: 'POST' })
    assert.equal(postRes.status, 405)
    assert.equal(postRes.headers.get('allow'), 'GET')

    // Wrong path -> 404
    const notFoundRes = await fetch(`http://127.0.0.1:${server.port}/not-callback`)
    assert.equal(notFoundRes.status, 404)

    // Wrong state -> 400 (does not consume/close server)
    const badStateRes = await fetch(`${server.redirectUri}?code=${CODE}&state=${OTHER_STATE}`)
    assert.equal(badStateRes.status, 400)
    assert.equal(server.isClosed(), false)
    assert.equal(callbacks.length, 0)

    // Both code and error -> 400
    const bothRes = await fetch(`${server.redirectUri}?code=${CODE}&error=denied&state=${STATE}`)
    assert.equal(bothRes.status, 400)
    assert.equal(server.isClosed(), false)

    // Valid callback -> 200 HTML, fires onCallback & onFocusWindow, immediately closes server
    const okRes = await fetch(
      `${server.redirectUri}?code=${CODE}&state=${STATE}&profile_hint=${encodeURIComponent('https://claudeai.chat')}`,
    )
    assert.equal(okRes.status, 200)
    assert.equal(okRes.headers.get('cache-control'), 'no-store')
    assert.equal(okRes.headers.get('x-content-type-options'), 'nosniff')
    const html = await okRes.text()
    assert.match(html, /已授权登录从简桌面端，可关闭此标签页/)
    assert.equal(html.includes(CODE), false, 'code must not be reflected in HTML')

    assert.equal(focused, 1)
    assert.deepEqual(callbacks, [
      {
        kind: 'code',
        state: STATE,
        code: CODE,
        profileHint: 'https://claudeai.chat',
      },
    ])
    assert.equal(server.isClosed(), true)

    // Subsequent requests are rejected because server is closed
    await assert.rejects(() => fetch(`${server.redirectUri}?code=${CODE}&state=${STATE}`))
  } finally {
    await server.close()
  }
})

test('startOAuthLoopbackServer handles error callback cleanly without reflecting query text', async () => {
  const callbacks = []
  const server = await startOAuthLoopbackServer({
    expectedState: STATE,
    timeoutMs: 10_000,
    onCallback: (payload) => callbacks.push(payload),
  })

  try {
    const res = await fetch(`${server.redirectUri}?error=access_denied&state=${STATE}`)
    assert.equal(res.status, 200)
    const html = await res.text()
    assert.match(html, /桌面端授权未完成/)
    assert.equal(html.includes('access_denied'), false)
    assert.deepEqual(callbacks, [
      {
        kind: 'error',
        state: STATE,
        error: 'access_denied',
      },
    ])
    assert.equal(server.isClosed(), true)
  } finally {
    await server.close()
  }
})

test('startOAuthLoopbackServer auto-closes on timeout and notifies onTimeout', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let notify
  const expired = new Promise((resolve) => { notify = resolve })
  let timedOut = 0
  const server = await startOAuthLoopbackServer({
    expectedState: STATE,
    timeoutMs: 40,
    onTimeout: () => {
      timedOut += 1
      notify()
    },
  })
  t.after(() => server.close())
  t.mock.timers.tick(39)
  assert.equal(server.isClosed(), false)
  assert.equal(timedOut, 0)
  t.mock.timers.tick(1)
  assert.equal(server.isClosed(), true)
  await expired
  t.mock.timers.tick(80)
  t.mock.timers.reset()
  assert.equal(server.isClosed(), true)
  assert.equal(timedOut, 1)
  await assert.rejects(() => fetch(server.redirectUri))
})
