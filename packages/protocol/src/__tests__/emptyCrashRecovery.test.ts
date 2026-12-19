import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  REPORT_EXEMPT_TURN_ERROR_CODES,
  assessTurnRecoveryTape,
  shouldReplayOriginalAfterEmptyExecution,
  supportsAutomaticTurnRecovery,
} from '../turnErrorTaxonomy.js'

describe('OCV5-1267 empty crash recovery classification', () => {
  const driftTape = [
    {
      id: 'srv-webmxlram6jtp92ta-main-t5-runtime-0',
      role: 'runtime-event',
      text: '{"code":"RUNNER_CRASHED","detail":"REMOTE_CATALOG_DRIFT_ON_LANE","status":"crashed","type":"terminal_error"}',
      status: 'crashed',
      _runtimeSource: 'gateway',
      _runtimeEvent: {
        type: 'terminal_error',
        status: 'crashed',
        code: 'RUNNER_CRASHED',
        detail: 'REMOTE_CATALOG_DRIFT_ON_LANE',
      },
      _hiddenRuntimeEvent: true,
    },
    {
      id: 'srv-webmxlram6jtp92ta-main-t5',
      role: 'assistant',
      text: 'REMOTE_CATALOG_DRIFT_ON_LANE',
      status: 'crashed',
      _isError: true,
      _errorCode: 'RUNNER_CRASHED',
      _errorDetail: 'REMOTE_CATALOG_DRIFT_ON_LANE',
      usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0 },
    },
  ]

  it('does not treat gateway terminal_error runtime-event as checkpoint and replays proven remote admission rejection', () => {
    assert.deepEqual(assessTurnRecoveryTape(driftTape), {
      mode: 'replay',
      checkpointSafe: true,
    })
    assert.equal(shouldReplayOriginalAfterEmptyExecution({
      errorCode: 'RUNNER_CRASHED',
      records: driftTape,
    }), true)

    for (const detail of ['REMOTE_ADMIT_BUSY_OR_CLOSED', 'REMOTE_RELAY_DRAINING']) {
      const preExecTape = [
        {
          role: 'runtime-event',
          _runtimeSource: 'gateway',
          _runtimeEvent: { type: 'terminal_error', status: 'crashed', code: 'RUNNER_CRASHED', detail },
        },
        { role: 'assistant', _isError: true, _errorCode: 'RUNNER_CRASHED', _errorDetail: detail, text: detail },
      ]
      assert.equal(assessTurnRecoveryTape(preExecTape).mode, 'replay', detail)
      assert.equal(
        shouldReplayOriginalAfterEmptyExecution({ errorCode: 'runner_crashed', records: preExecTape }),
        true,
        detail,
      )
    }
  })

  it('keeps generic empty RUNNER_CRASHED out of checkpoint mode without blindly replaying', () => {
    for (const detail of ['子进程异常退出 (code 1)', 'REMOTE_RELAY_FENCED', 'REMOTE_HOST_CONTROL_FAILED']) {
      const genericCrashTape = [
        {
          role: 'runtime-event',
          _runtimeSource: 'gateway',
          _runtimeEvent: { type: 'terminal_error', status: 'crashed', code: 'RUNNER_CRASHED', detail },
        },
        { role: 'assistant', _isError: true, _errorCode: 'RUNNER_CRASHED', _errorDetail: detail, text: detail },
      ]
      assert.deepEqual(assessTurnRecoveryTape(genericCrashTape), {
        mode: 'replay',
        checkpointSafe: true,
      }, detail)
      assert.equal(shouldReplayOriginalAfterEmptyExecution({
        errorCode: 'RUNNER_CRASHED',
        records: genericCrashTape,
      }), false, detail)
    }
  })

  it('preserves checkpoint mode when real progress, recovery child, usage, or non-gateway runtime-events exist', () => {
    const progressedTape = [
      { role: 'thinking', text: 'checking state' },
      ...driftTape,
    ]
    assert.equal(assessTurnRecoveryTape(progressedTape).mode, 'checkpoint')
    assert.equal(shouldReplayOriginalAfterEmptyExecution({
      errorCode: 'RUNNER_CRASHED',
      records: progressedTape,
    }), false)

    assert.equal(shouldReplayOriginalAfterEmptyExecution({
      errorCode: 'RUNNER_CRASHED',
      records: driftTape,
      sourceIsAutomaticRecovery: true,
    }), false)
    assert.equal(shouldReplayOriginalAfterEmptyExecution({
      errorCode: 'RUNNER_CRASHED',
      records: driftTape,
      hasSuccessfulUpstreamUsage: true,
    }), false)

    const nonGatewayEvent = {
      role: 'runtime-event',
      _runtimeSource: 'ccb',
      _runtimeEvent: { type: 'terminal_error', detail: 'REMOTE_CATALOG_DRIFT_ON_LANE' },
    }
    assert.equal(assessTurnRecoveryTape([nonGatewayEvent]).mode, 'checkpoint')
    assert.equal(shouldReplayOriginalAfterEmptyExecution({
      errorCode: 'RUNNER_CRASHED',
      records: [nonGatewayEvent],
    }), false)
  })

  it('OCV5-1412: un-collapsed REMOTE_CATALOG_DRIFT_ON_LANE replays once on zero execution and never loops on recovery child', () => {
    const cleanDriftTape = [
      {
        role: 'runtime-event',
        _runtimeSource: 'gateway',
        _runtimeEvent: {
          type: 'terminal_error',
          status: 'interrupted',
          code: 'REMOTE_CATALOG_DRIFT_ON_LANE',
          detail: 'REMOTE_CATALOG_DRIFT_ON_LANE',
        },
      },
      {
        role: 'assistant',
        text: 'REMOTE_CATALOG_DRIFT_ON_LANE',
        status: 'interrupted',
        _isError: true,
        _errorCode: 'REMOTE_CATALOG_DRIFT_ON_LANE',
        _errorDetail: 'REMOTE_CATALOG_DRIFT_ON_LANE',
      },
    ]
    assert.equal(supportsAutomaticTurnRecovery('REMOTE_CATALOG_DRIFT_ON_LANE'), true)
    assert.equal(REPORT_EXEMPT_TURN_ERROR_CODES.has('remote_catalog_drift_on_lane'), true)
    assert.deepEqual(assessTurnRecoveryTape(cleanDriftTape), { mode: 'replay', checkpointSafe: true })
    assert.equal(shouldReplayOriginalAfterEmptyExecution({
      errorCode: 'REMOTE_CATALOG_DRIFT_ON_LANE',
      records: cleanDriftTape,
    }), true)
    assert.equal(shouldReplayOriginalAfterEmptyExecution({
      errorCode: 'REMOTE_CATALOG_DRIFT_ON_LANE',
      records: cleanDriftTape,
      sourceIsAutomaticRecovery: true,
    }), false, 'must stop after 1 replay and never loop on fresh lane')
    assert.equal(shouldReplayOriginalAfterEmptyExecution({
      errorCode: 'REMOTE_CATALOG_DRIFT_ON_LANE',
      records: [{ role: 'tool', _completed: true }, ...cleanDriftTape],
    }), false, 'must never replay once execution progress exists')
  })
})
