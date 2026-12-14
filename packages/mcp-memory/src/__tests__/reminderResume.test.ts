import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import {
  isAssistantPrimaryWebchatSessionKey,
  rejectClientAssignedResumeIds,
  resolveReminderResume,
} from '../reminderResume.js'

describe('rejectClientAssignedResumeIds', () => {
  it('rejects model-supplied session identifiers', () => {
    assert.match(
      rejectClientAssignedResumeIds({ schedule: '0 9 * * *', sessionId: 'x' }) ?? '',
      /sessionId/,
    )
    assert.equal(rejectClientAssignedResumeIds({ schedule: '0 9 * * *', message: 'hi' }), null)
  })
})

describe('isAssistantPrimaryWebchatSessionKey', () => {
  it('matches only agent:*:webchat:dm:web-assistant-* keys', () => {
    assert.equal(isAssistantPrimaryWebchatSessionKey('agent:main:webchat:dm:web-assistant-123'), true)
    assert.equal(isAssistantPrimaryWebchatSessionKey('agent:custom:webchat:dm:web-assistant-abc'), true)
    assert.equal(isAssistantPrimaryWebchatSessionKey('agent:main:webchat:dm:web-regular-123'), false)
    assert.equal(isAssistantPrimaryWebchatSessionKey('agent:main:webchat:group:web-assistant-123'), false)
    assert.equal(isAssistantPrimaryWebchatSessionKey('agent:main:cron:dm:web-assistant-123'), false)
    assert.equal(isAssistantPrimaryWebchatSessionKey('agent::webchat:dm:web-assistant-123'), false)
    assert.equal(isAssistantPrimaryWebchatSessionKey(''), false)
    assert.equal(isAssistantPrimaryWebchatSessionKey(undefined), false)
  })
})

describe('resolveReminderResume', () => {
  it('defaults to isolated when resume omitted in non-assistant sessions', () => {
    assert.deepEqual(resolveReminderResume({}, {}), { ok: true })
    assert.deepEqual(
      resolveReminderResume({}, { OPENCLAUDE_SESSION_KEY: 'agent:main:webchat:dm:web-normal-1' }),
      { ok: true },
    )
    assert.deepEqual(resolveReminderResume({ resume: 'isolated' }, {}), { ok: true })
  })

  it('defaults to origin-session when resume omitted inside personal assistant primary session', () => {
    const key = 'agent:main:webchat:dm:web-assistant-u3'
    assert.deepEqual(resolveReminderResume({}, { OPENCLAUDE_SESSION_KEY: key }), {
      ok: true,
      resume: 'origin-session',
      originSessionKey: key,
    })
  })

  it('preserves explicit resume=isolated even inside personal assistant primary session', () => {
    const key = 'agent:main:webchat:dm:web-assistant-u3'
    assert.deepEqual(resolveReminderResume({ resume: 'isolated' }, { OPENCLAUDE_SESSION_KEY: key }), {
      ok: true,
    })
  })

  it('stamps originSessionKey from env, never from args', () => {
    const r = resolveReminderResume(
      { resume: 'origin-session' },
      { OPENCLAUDE_SESSION_KEY: 'agent:main:webchat:dm:sess-1' },
    )
    assert.deepEqual(r, {
      ok: true,
      resume: 'origin-session',
      originSessionKey: 'agent:main:webchat:dm:sess-1',
    })
  })

  it('errors when origin-session is requested without a live session key', () => {
    const r = resolveReminderResume({ resume: 'origin-session' }, {})
    assert.equal(r.ok, false)
  })
})
