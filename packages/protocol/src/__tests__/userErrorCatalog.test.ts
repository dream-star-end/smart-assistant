import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { Value } from '@sinclair/typebox/value'
import { USER_ERROR_CATALOG, USER_ERROR_ACTION_LABELS, getUserError, withUserError } from '../userErrorCatalog.js'
import { TURN_ERROR_TAXONOMY, isKnownTurnErrorCode, normalizeTurnErrorCode, supportsAutomaticTurnRecovery, turnErrorSemantics } from '../turnErrorTaxonomy.js'
import { OutboundError } from '../frames.js'
import { canonicalUserFailureCode, isUnstartedSystemCallback, SESSION_COMPACT_IN_PROGRESS } from '../idleRecoveryError.js'
import { UserErrorSchema } from '../userErrorSchema.js'
import { automaticRetryStatus } from '../automaticRetryStatus.js'

describe('user error catalog contract', () => {
test('only a known background delivery with a pre-execution refusal gets neutral presentation', () => {
  for (const id of ['lsc-one', 'dlgcb-job', 'cron-origin-reminder']) {
    for (const code of [SESSION_COMPACT_IN_PROGRESS, 'session_compact_in_progress', 'IDLE_RECOVERY_PENDING:7',
      'DISPATCH_NOT_ACCEPTED', 'DISPATCH_LOST', 'admission_restart_unexecuted']) {
      const m = { _clientMessageId: id, _errorCode: code }
      assert.equal(isUnstartedSystemCallback(m), true)
      assert.equal(isUnstartedSystemCallback({ ...m, _dispatchOutcome: 'not_accepted' }), true)
      for (const outcome of ['crashed', 'executed_error', 'completed', 'interrupted']) {
        assert.equal(isUnstartedSystemCallback({ ...m, _dispatchOutcome: outcome }), false)
      }
      assert.equal(isUnstartedSystemCallback({ ...m, _clientMessageId: 'user-lsc-one' }), false)
    }
    for (const code of ['IDLE_RECOVERY_PENDING:16', 'SESSION_COMPACT_IN_PROGRESS:bad',
      'PROMPT_PRIVACY_UNAVAILABLE', 'SERVICE_RESTART', 'RUNNER_CRASHED', 'ENGINE_ERROR', undefined]) {
      assert.equal(isUnstartedSystemCallback({ _clientMessageId: id, _errorCode: code }), false)
    }
  }
})

test('every catalog error has safe Chinese copy, known actions and a valid wire envelope', () => {
  for (const entry of Object.values(USER_ERROR_CATALOG)) {
    assert.ok(Value.Check(UserErrorSchema, entry), entry.code)
    assert.match(entry.message, /[\u4e00-\u9fff]/, entry.code)
    assert.doesNotMatch(entry.message, /cost=|oceng-|traceId|request_id|\b[A-Z]+_[A-Z_]+\b/, entry.code)
    assert.equal(entry.userMessageKey, `errors.${entry.code}`)
    for (const action of entry.actions) assert.ok(USER_ERROR_ACTION_LABELS[action])
  }
  for (const code of Object.keys(TURN_ERROR_TAXONOMY)) {
    assert.equal(getUserError(code).code, code)
    assert.equal(getUserError(code).retryable, turnErrorSemantics(code).retryable)
  }
})

test('compaction admission rejection has an exact durable code and only an explicit retry', () => {
  const code = 'session_compact_in_progress'
  const message = '正在整理长对话，本条消息尚未处理，请稍后继续。'
  assert.equal(canonicalUserFailureCode('SESSION_COMPACT_IN_PROGRESS'), SESSION_COMPACT_IN_PROGRESS)
  for (const other of [code, 'SESSION_COMPACT_IN_PROGRESS:1', ' SESSION_COMPACT_IN_PROGRESS', 'SESSION_COMPACT_FAILED']) {
    assert.equal(canonicalUserFailureCode(other), undefined)
  }
  assert.deepEqual(turnErrorSemantics(code), { retryable: true, cta: 'retry', expected: true })
  for (const raw of [code, SESSION_COMPACT_IN_PROGRESS]) {
    assert.equal(supportsAutomaticTurnRecovery(raw), false)
    const notice = getUserError(raw)
    assert.equal(notice.code, code)
    assert.equal(notice.message, message)
    assert.deepEqual(notice.actions, ['retry'])
  }
  const frame = withUserError({
    type: 'outbound.error', channel: 'webchat', sessionKey: 'agent:main:webchat:dm:compact',
    peer: { id: 'compact', kind: 'dm' }, clientMessageId: 'm-compact',
    code, message, recoveryDisposition: 'retryable', isFinal: false,
  })
  assert.equal(Value.Check(OutboundError, frame), true)
  assert.equal(frame.userError?.message, message)
})

test('account verification requires action, not automatic continuation', () => {
  const e = getUserError('ANTIGRAVITY_AUTH_REQUIRED')
  assert.equal(e.code, 'auth_error')
  assert.equal(e.retryable, false)
  assert.match(e.message, /验证|重新登录/)
  assert.doesNotMatch(e.message, /请继续/)
})

test('display aliases do not modify billing or automatic recovery policy', () => {
  assert.equal(getUserError('PROMPT_TOO_LARGE').code, 'context_too_long')
  assert.equal(getUserError('ANTIGRAVITY_PROMPT_TOO_LARGE').code, 'context_too_long')
  assert.equal(getUserError('BOX_CONTEXT_TOO_LARGE').code, 'request_too_large')
  assert.equal(getUserError('PAYLOAD_TOO_LARGE').code, 'request_too_large')
  assert.equal(getUserError('ANTIGRAVITY_CREDENTIAL_EXPIRED').code, 'platform_credential_expired')
  assert.equal(getUserError('DISPATCH_NOT_ACCEPTED').code, 'durable_dispatch_unavailable')
  assert.equal(getUserError('RUNNER_ERROR').code, 'runner_crashed')
  for (const raw of ['new_session_required', 'CC5_BACKEND_REQUIRES_NEW_SESSION', 'CC5_BACKEND_SCOPE_CHANGED_NEW_CHAT_REQUIRED']) {
    const entry = getUserError(raw)
    assert.equal(entry.code, 'new_session_required', raw)
    assert.equal(entry.retryable, false, raw)
    assert.ok(entry.actions.includes('new_session'), raw)
    assert.match(entry.message, /新开一个对话/, raw)
  }
  assert.deepEqual(turnErrorSemantics('PROMPT_TOO_LARGE'), { retryable: false, cta: 'none' })
  for (const retryCode of ['automatic_retry_exhausted', 'automatic_retry_paused', 'automatic_retry_refused'] as const) {
    assert.equal(getUserError(retryCode).code, retryCode)
    assert.equal(getUserError(retryCode.toUpperCase()).code, retryCode)
  }
  assert.equal(normalizeTurnErrorCode('AUTOMATIC_RETRY_EXHAUSTED'), 'engine_error')
  assert.equal(isKnownTurnErrorCode(normalizeTurnErrorCode('AUTOMATIC_RETRY_EXHAUSTED')), true)
  for (const capCode of ['REMOTE_NODE_PROFILE_CAPACITY_EXHAUSTED', 'REMOTE_LANE_CAPACITY_EXHAUSTED'] as const) {
    const norm = normalizeTurnErrorCode(capCode)
    assert.equal(norm, capCode.toLowerCase())
    assert.equal(isKnownTurnErrorCode(norm), true)
    assert.equal(turnErrorSemantics(norm).expected, true)
    assert.equal(getUserError(capCode).code, norm)
  }
})

test('HTTP and WS envelopes preserve all legacy fields and never interpolate raw errors', () => {
  const raw = 'cost=123 oceng-private-request at /root/private.ts:3'
  const error = { code: 'INTERNAL', message: raw, request_id: 'private-id', nextAction: 'inspect' }
  const body = { error }
  const wire = withUserError(body, 500)
  assert.equal(wire.error, error)
  assert.equal(body.error.message, raw)
  assert.ok(wire.userError)
  assert.doesNotMatch(wire.userError.message, /cost=|oceng-|private/)
  assert.equal(withUserError(body, 200), body)
  assert.equal(withUserError({ type: 'outbound.codex_billing', error: raw }).userError, undefined)
  const unknown = withUserError({ type: 'error', code: '__proto__', message: raw })
  assert.equal(unknown.userError?.code, 'unexpected_error')
  assert.equal(getUserError('oceng-unknown').code, 'unexpected_error')
})

test('retry presentation distinguishes queued, accepted, exhausted and unknown legacy limits', () => {
  assert.equal(automaticRetryStatus('scheduled', 2, 3).message, '正在等待自动重试（2/3），请稍候。')
  assert.equal(automaticRetryStatus('running', 2, 3).message, '正在自动重试（2/3）。')
  assert.equal(automaticRetryStatus('running', 2).maxAttempts, undefined)
  assert.doesNotMatch(automaticRetryStatus('running', 2).message, /\/10/)
  assert.equal(automaticRetryStatus('running', 4, 3).maxAttempts, undefined)
  for (const state of ['exhausted', 'paused'] as const) {
    assert.deepEqual(automaticRetryStatus(state, 3, 3).actions, ['switch_model', 'retry', 'contact_admin'])
  }
})

})
