import assert from 'node:assert/strict'
import test from 'node:test'

import { PINNED_APP_ORIGIN, ProfileOriginRegistry } from '../src/security-policy.mjs'
import {
  findOpenClaudeUrlInArgv,
  parseOpenClaudeDeepLink,
} from '../src/desktop-protocol.mjs'

const ENROLL_ID = '6ba7b810-9dad-11d1-80b4-00c04fd430c8'
const ENROLL_CODE = 'ab'.repeat(32)
const VALID_ENROLL = `openclaude://enroll/callback?enrollment_id=${ENROLL_ID}&code=${ENROLL_CODE}`

test('findOpenClaudeUrlInArgv returns the first protocol argument and ignores others', () => {
  assert.equal(
    findOpenClaudeUrlInArgv(['Clarvy.exe', 'openclaude://open?path=/settings']),
    'openclaude://open?path=/settings',
  )
  assert.equal(findOpenClaudeUrlInArgv(['Clarvy.exe', '--home']), null)
  assert.equal(findOpenClaudeUrlInArgv(['https://claudeai.chat/settings']), null)
  assert.equal(findOpenClaudeUrlInArgv('not-an-array'), null)
})

test('parseOpenClaudeDeepLink allows only pinned-origin openclaude://open?path=/... targets', () => {
  assert.deepEqual(parseOpenClaudeDeepLink('openclaude://open?path=/settings'), {
    action: 'open',
    targetUrl: `${PINNED_APP_ORIGIN}/settings`,
  })
  assert.deepEqual(parseOpenClaudeDeepLink('openclaude://open?path=/chat/123?x=1'), {
    action: 'open',
    targetUrl: `${PINNED_APP_ORIGIN}/chat/123?x=1`,
  })
  assert.deepEqual(parseOpenClaudeDeepLink('openclaude://open/?path=/'), {
    action: 'open',
    targetUrl: `${PINNED_APP_ORIGIN}/`,
  })
})

test('parseOpenClaudeDeepLink ignores malformed, unpinned, and non-open hosts', () => {
  const ignored = [
    '',
    ' https://claudeai.chat/',
    'https://claudeai.chat/settings',
    'openclaude://navigate?path=/settings',
    'openclaude://open/extra?path=/settings',
    'openclaude://user:pass@open?path=/settings',
    'openclaude://open',
    'openclaude://open?path=settings',
    'openclaude://open?path=https://claudeai.chat/settings',
    'openclaude://open?path=//evil.example',
    'openclaude://open?path=%2F%2Fevil.example',
    'openclaude://open?path=/\\windows',
    'openclaude://open?path=/one&path=/two',
    `openclaude://open?path=/${'a'.repeat(9000)}`,
  ]
  for (const raw of ignored) {
    const parsed = parseOpenClaudeDeepLink(raw)
    assert.equal(parsed.action, 'ignore', raw)
    assert.equal('targetUrl' in parsed, false, raw)
  }
})

test('parseOpenClaudeDeepLink accepts a well-formed enroll callback and does not navigate', () => {
  assert.deepEqual(parseOpenClaudeDeepLink(VALID_ENROLL), {
    action: 'enroll-callback',
    enrollmentId: ENROLL_ID,
    code: ENROLL_CODE,
  })
  assert.deepEqual(
    parseOpenClaudeDeepLink(
      `openclaude://enroll/callback/?enrollment_id=${ENROLL_ID.toUpperCase()}&code=${ENROLL_CODE.toUpperCase()}`,
    ),
    {
      action: 'enroll-callback',
      enrollmentId: ENROLL_ID,
      code: ENROLL_CODE,
    },
  )
  const parsed = parseOpenClaudeDeepLink(VALID_ENROLL)
  assert.equal('targetUrl' in parsed, false)
})

test('parseOpenClaudeDeepLink rejects enroll callbacks with extra query, hash, port, or bad ids', () => {
  const ignored = [
    [`${VALID_ENROLL}&foo=1`, 'invalid-query'],
    [`${VALID_ENROLL}#fragment`, 'hash'],
    [
      `openclaude://enroll:443/callback?enrollment_id=${ENROLL_ID}&code=${ENROLL_CODE}`,
      'port',
    ],
    [`openclaude://enroll/callback?enrollment_id=not-a-uuid&code=${ENROLL_CODE}`, 'invalid-enrollment-id'],
    [`openclaude://enroll/callback?enrollment_id=${ENROLL_ID}&code=abcd`, 'invalid-code'],
    [`openclaude://enroll/callback?enrollment_id=${ENROLL_ID}&code=${'g'.repeat(64)}`, 'invalid-code'],
    [`openclaude://enroll/callback?enrollment_id=${ENROLL_ID}&code=${'a'.repeat(63)}`, 'invalid-code'],
    [
      `openclaude://user:pass@enroll/callback?enrollment_id=${ENROLL_ID}&code=${ENROLL_CODE}`,
      'credentials',
    ],
    [
      `openclaude://enroll//callback?enrollment_id=${ENROLL_ID}&code=${ENROLL_CODE}`,
      'unsupported-host',
    ],
    [
      `openclaude://enroll/callback/extra?enrollment_id=${ENROLL_ID}&code=${ENROLL_CODE}`,
      'unsupported-host',
    ],
    [`openclaude://enroll/callback?enrollment_id=${ENROLL_ID}&enrollment_id=${ENROLL_ID}&code=${ENROLL_CODE}`, 'invalid-query'],
    [`openclaude://enroll/callback?enrollment_id=${ENROLL_ID}&code=${ENROLL_CODE}&code=${ENROLL_CODE}`, 'invalid-query'],
    [`openclaude://enroll/callback?enrollment_id=${ENROLL_ID}`, 'invalid-query'],
    [`openclaude://${'a'.repeat(8200)}`, 'invalid-url'],
  ]
  for (const [raw, reason] of ignored) {
    const parsed = parseOpenClaudeDeepLink(raw)
    assert.equal(parsed.action, 'ignore', raw)
    assert.equal(parsed.reason, reason, raw)
    assert.equal('enrollmentId' in parsed, false, raw)
    assert.equal('code' in parsed, false, raw)
  }
})

test('parseOpenClaudeDeepLink routes semantic chat, settings, and new deep links against active profile', () => {
  assert.deepEqual(parseOpenClaudeDeepLink('openclaude://chat/sess_123-ABC'), {
    action: 'open',
    targetUrl: `${PINNED_APP_ORIGIN}/s/sess_123-ABC`,
  })
  assert.deepEqual(parseOpenClaudeDeepLink('openclaude://settings'), {
    action: 'open',
    targetUrl: `${PINNED_APP_ORIGIN}/?panel=settings`,
  })
  assert.deepEqual(parseOpenClaudeDeepLink('openclaude://settings/'), {
    action: 'open',
    targetUrl: `${PINNED_APP_ORIGIN}/?panel=settings`,
  })
  for (const alias of ['devices', 'desktop_devices', 'desktop']) {
    assert.deepEqual(parseOpenClaudeDeepLink('openclaude://settings?section=' + alias), {
      action: 'open',
      targetUrl: PINNED_APP_ORIGIN + '/?panel=settings&section=devices',
    })
  }
  assert.deepEqual(parseOpenClaudeDeepLink('openclaude://settings?section=about'), {
    action: 'open',
    targetUrl: `${PINNED_APP_ORIGIN}/?panel=settings&section=about`,
  })
  assert.deepEqual(parseOpenClaudeDeepLink('openclaude://new'), {
    action: 'open',
    targetUrl: `${PINNED_APP_ORIGIN}/?new=1`,
  })
  assert.deepEqual(parseOpenClaudeDeepLink('openclaude://new/'), {
    action: 'open',
    targetUrl: `${PINNED_APP_ORIGIN}/?new=1`,
  })

  // Respects active profile origin when registry is provided
  const registry = new ProfileOriginRegistry()
  registry.register('dogfood', 'https://v3-dev-sg.claudeai.chat')
  registry.setActive('dogfood')
  assert.deepEqual(parseOpenClaudeDeepLink('openclaude://chat/s-42', { registry }), {
    action: 'open',
    targetUrl: 'https://v3-dev-sg.claudeai.chat/s/s-42',
  })
  assert.deepEqual(parseOpenClaudeDeepLink('openclaude://settings?section=memory', { registry }), {
    action: 'open',
    targetUrl: 'https://v3-dev-sg.claudeai.chat/?panel=settings&section=memory',
  })
  assert.deepEqual(parseOpenClaudeDeepLink('openclaude://new', { registry }), {
    action: 'open',
    targetUrl: 'https://v3-dev-sg.claudeai.chat/?new=1',
  })

  for (const invalid of [
    'openclaude://chat',
    'openclaude://chat/',
    'openclaude://chat/a/b',
    'openclaude://chat/bad.id',
    `openclaude://chat/${'a'.repeat(65)}`,
    'openclaude://chat/abc?extra=1',
    'openclaude://chat/abc#frag',
    'openclaude://chat:443/abc',
    'openclaude://settings/extra',
    'openclaude://settings?section=UPPER',
    'openclaude://settings?section=bad/sec',
    `openclaude://settings?section=${'a'.repeat(33)}`,
    'openclaude://settings?foo=bar',
    'openclaude://settings?section=memory&extra=1',
    'openclaude://settings#hash',
    'openclaude://new/extra',
    'openclaude://new?x=1',
    'openclaude://new#hash',
  ]) {
    const parsed = parseOpenClaudeDeepLink(invalid)
    assert.equal(parsed.action, 'ignore', invalid)
    assert.equal('targetUrl' in parsed, false, invalid)
  }
})
