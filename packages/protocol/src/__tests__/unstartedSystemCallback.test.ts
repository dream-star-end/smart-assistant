import assert from 'node:assert/strict'
import { test } from 'node:test'
import { isUnstartedSystemCallback, SESSION_COMPACT_IN_PROGRESS } from '../idleRecoveryError.js'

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
