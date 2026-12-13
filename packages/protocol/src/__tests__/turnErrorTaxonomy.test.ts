import * as assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import {
  AUTOMATIC_TURN_RETRY_MAX,
  TURN_ERROR_TAXONOMY,
  assessTurnRecoveryTape,
  hasMeaningfulAutomaticRecoveryProgress,
  allowUnsafeAutomaticCheckpoint,
  normalizeTurnErrorCode,
  shouldDeclineLiveServiceRestartRecovery,
  shouldPauseSilentAutomaticRecovery,
  shouldResetNativeSessionForRecovery,
  maxAutomaticTurnRetryAttempt,
  supportsAutomaticRecoveryWithoutCheckpoint,
  shouldReplayOriginalAfterEmptyExecution,
  supportsAutomaticTurnRecovery,
  turnErrorSemantics,
  turnRecoveryAttemptIdentity,
  turnRecoveryIdentity,
} from '../turnErrorTaxonomy.js'

describe('automatic turn recovery policy', () => {
  it('classifies every frontend-visible retryable code into automatic recovery or an explicit unsafe transport/admission exclusion', () => {
    const explicitUnsafe = new Set([
      'session_persist_unavailable', // no durable user-row/tape authority
      'durable_dispatch_unavailable', // bind fence failed; retry mints a new dispatch
      'conn_kicked', // connection lifecycle owns reconnect, not turn replay
      'bad_sequence', // requires exact sync before any new dispatch
      'codex_turn_busy', // another turn owns the session; FIFO lifecycle owns it
      'codex_billing', // billing admission result is not a model continuation proof
      'prompt_privacy_unavailable', // pre-submit privacy gate, no automatic turn replay
      'project_context_unavailable', // held before dispatch until the master answers; user retries
      'platform_credential_expired', // OCV5-556: replay reuses the dead launch credential; the next message gets a fresh one
      'box_capacity_held', // OCV5-649: refused before any model call; recovery only waits on the same held slot
    ])
    const actual = Object.entries(TURN_ERROR_TAXONOMY)
      .filter(([, semantics]) =>
        semantics.retryable && !("automaticRecovery" in semantics && semantics.automaticRecovery === true))
      .map(([code]) => code)
    assert.deepEqual(actual.sort(), [...explicitUnsafe].sort())
  })

  it('includes transient execution failures but excludes user/action and admission failures', () => {
    for (const code of [
      'rate_limited',
      'model_capacity',
      'upstream_failed',
      'upstream_timeout',
      'network_error',
      'engine_error',
      'runner_crashed',
      'idle_timeout',
      'liveness_timeout',
      'err_container_timeout',
    ]) {
      assert.equal(supportsAutomaticTurnRecovery(code), true, code)
    }
    for (const code of [
      'antigravity_start_observation_failed',
      'auth_error',
      'platform_credential_expired',
      'box_capacity_held',
      'insufficient_credits',
      'context_too_long',
      'bad_request',
      'stopped',
      'user_cancelled',
      'session_persist_unavailable',
      'session_deleted',
      'new_session_required',
      'durable_dispatch_unavailable',
      'model_not_available',
      'model_config_changed_retry_turn',
      'codex_billing',
      'unknown',
    ]) {
      assert.equal(supportsAutomaticTurnRecovery(code), false, code)
    }
  })

  it('normalizes every deployed unexpected runner label to one recovery policy', () => {
    for (const code of [
      'RUNNER_CRASHED',
      'RUNNER_ERROR',
      'RUNNER_INTERRUPTED',
      'TURN_SUBMIT_FAILED',
    ]) {
      assert.equal(supportsAutomaticTurnRecovery(code), true, code)
    }
  })

  it('normalizes backend new-session-required codes and keeps automatic recovery disabled', () => {
    for (const raw of [
      'NEW_SESSION_REQUIRED',
      'CC5_BACKEND_REQUIRES_NEW_SESSION',
      'CC5_BACKEND_SCOPE_CHANGED_NEW_CHAT_REQUIRED',
      'CC5_BACKEND_SCOPE_CHANGED',
      'CC5_TEST_REMOTE_RESUME_UNSUPPORTED',
    ]) {
      assert.equal(normalizeTurnErrorCode(raw), 'new_session_required', raw)
      assert.equal(supportsAutomaticTurnRecovery(raw), false, raw)
    }
    assert.deepEqual(turnErrorSemantics('new_session_required'), {
      retryable: false,
      cta: 'new_session',
      expected: true,
      reportable: false,
      allowPublicServerMessage: true,
    })
  })

  it('requires a checkpoint for ambiguous process-loss errors', () => {
    for (const code of [
      'model_authority_unavailable',
      'model_catalog_unavailable',
      'codex_pool_busy',
      'codex_route_unavailable',
      'codex_container_recycled',
    ]) {
      assert.equal(supportsAutomaticRecoveryWithoutCheckpoint(code), true, code)
    }
    for (const code of [
      'rate_limited',
      'model_capacity',
      'upstream_failed',
      'upstream_timeout',
      'network_error',
      'RUNNER_CRASHED',
      'ENGINE_ERROR',
      'internal_error',
      'service_restart',
      'NO_RESPONSE',
      'PHANTOM_TURN',
    ]) {
      assert.equal(supportsAutomaticRecoveryWithoutCheckpoint(code), false, code)
    }
  })

  it('mints one protocol-valid deterministic identity per source turn', () => {
    const first = turnRecoveryIdentity('session-1', 'client-1')
    const again = turnRecoveryIdentity('session-1', 'client-1')
    const other = turnRecoveryIdentity('session-1', 'client-2')
    assert.deepEqual(first, again)
    assert.notDeepEqual(first, other)
    assert.match(first.clientMessageId, /^m-recover-[a-z0-9]+$/)
    assert.match(first.idempotencyKey, /^recover-turn-[a-z0-9]+$/)
    assert.deepEqual(first, turnRecoveryAttemptIdentity('session-1', 'client-1', 1))
    assert.notDeepEqual(first, turnRecoveryAttemptIdentity('session-1', 'client-1', 2))
  })

  it('derives the monotonic retry counter from raw controls or compacted terminal stamps', () => {
    assert.equal(maxAutomaticTurnRetryAttempt([
      {
        role: 'runtime-event',
        _runtimeEvent: {
          type: 'retry_status',
          rootClientMessageId: 'client-1',
          attempt: 3,
          max: AUTOMATIC_TURN_RETRY_MAX,
        },
      },
      {
        role: 'assistant',
        _automaticRetryRootClientMessageId: 'client-1',
        _automaticRetryAttempt: 7,
        _automaticRetryMax: AUTOMATIC_TURN_RETRY_MAX,
      },
      {
        type: 'retry_status',
        rootClientMessageId: 'other',
        attempt: 10,
        max: AUTOMATIC_TURN_RETRY_MAX,
      },
    ], 'client-1'), 7)
  })

  it('resets one first-event silent recovery, then persistently pauses the same no-progress lineage', () => {
    const silent = [
      { role: 'runtime-event', _runtimeEvent: { type: 'status', status: 'working' } },
      { role: 'assistant', text: '任务约 15 分钟无输出', _errorCode: 'LIVENESS_TIMEOUT' },
      { usage: { inputTokens: 0, outputTokens: 0 } },
    ]
    assert.equal(hasMeaningfulAutomaticRecoveryProgress(silent), false)
    assert.equal(shouldResetNativeSessionForRecovery({
      errorCode: 'LIVENESS_TIMEOUT', currentAttempt: 0, records: silent,
    }), true)
    assert.equal(shouldPauseSilentAutomaticRecovery({
      errorCode: 'LIVENESS_TIMEOUT', currentAttempt: 1, records: silent,
    }), true)
  })

  it('pauses a runner-loss lineage after two zero-progress attempts, not one', () => {
    const empty = [
      { role: 'assistant', text: '子进程被信号 SIGKILL 终止', _errorCode: 'RUNNER_CRASHED' },
      { usage: { inputTokens: 0, outputTokens: 0 } },
    ]
    for (const errorCode of ['RUNNER_CRASHED', 'runner_crashed', 'SERVICE_RESTART']) {
      // First loss: ordinary respawn is still worth one automatic attempt.
      assert.equal(shouldPauseSilentAutomaticRecovery({ errorCode, currentAttempt: 0, records: empty }), false)
      assert.equal(shouldPauseSilentAutomaticRecovery({ errorCode, currentAttempt: 1, records: empty }), false)
      // Second consecutive loss with nothing produced: stop the loop.
      assert.equal(shouldPauseSilentAutomaticRecovery({ errorCode, currentAttempt: 2, records: empty }), true)
      assert.equal(shouldPauseSilentAutomaticRecovery({ errorCode, currentAttempt: 7, records: empty }), true)
      // Progress keeps the full budget.
      assert.equal(shouldPauseSilentAutomaticRecovery({
        errorCode, currentAttempt: 5, records: [{ kind: 'tool_use', id: 'tool-1' }],
      }), false)
      // Runner loss never triggers the silent first-event native reset.
      assert.equal(shouldResetNativeSessionForRecovery({ errorCode, currentAttempt: 0, records: empty }), false)
    }
    // Non-silent, non-runner-loss transient codes are untouched.
    assert.equal(shouldPauseSilentAutomaticRecovery({
      errorCode: 'upstream_failed', currentAttempt: 9, records: empty,
    }), false)
  })

  it('refuses leftover SERVICE_RESTART checkpoint recovery once the tape already produced output', () => {
    const progressed = [{ role: 'assistant', text: 'API Error: Opus 4.8 safeguards flagged this message.' }]
    const empty = [{ role: 'assistant', text: '子进程被信号 SIGKILL 终止', _errorCode: 'SERVICE_RESTART' }]
    const incidentTape = [
      { role: 'assistant', text: 'API Error: Opus 4.8 safeguards flagged this message.' },
      { role: 'assistant', text: '任务因服务重启中断', _errorCode: 'SERVICE_RESTART', _isError: true },
    ]
    // Caller consults this *before* `!checkpointSafe`. Incident tapes are safe
    // checkpoints, so the unsafe-bypass helper alone is dead code.
    assert.equal(assessTurnRecoveryTape(incidentTape).mode, 'checkpoint')
    assert.equal(assessTurnRecoveryTape(incidentTape).checkpointSafe, true)
    assert.equal(shouldDeclineLiveServiceRestartRecovery({
      errorCode: 'service_restart', records: incidentTape,
    }), true)
    assert.equal(shouldDeclineLiveServiceRestartRecovery({
      errorCode: 'SERVICE_RESTART', records: progressed,
    }), true)
    assert.equal(shouldDeclineLiveServiceRestartRecovery({
      errorCode: 'upstream_failed', records: progressed,
    }), false)
    assert.equal(shouldDeclineLiveServiceRestartRecovery({
      errorCode: 'service_restart', records: empty,
    }), false)
    assert.equal(allowUnsafeAutomaticCheckpoint({
      status: 'completed',
      errorCode: 'service_restart',
      leftoverBacked: true,
      records: progressed,
    }), false)
    assert.equal(allowUnsafeAutomaticCheckpoint({
      status: 'interrupted',
      errorCode: 'SERVICE_RESTART',
      leftoverBacked: true,
      records: [{ kind: 'tool_use', id: 'tool-1' }],
    }), false)
    // Genuine deploy-kill-before-output still continues.
    assert.equal(allowUnsafeAutomaticCheckpoint({
      status: 'completed',
      errorCode: 'service_restart',
      leftoverBacked: true,
      records: empty,
    }), true)
    assert.equal(allowUnsafeAutomaticCheckpoint({
      status: 'interrupted',
      errorCode: 'service_restart',
      leftoverBacked: true,
      records: empty,
    }), true)
    assert.equal(allowUnsafeAutomaticCheckpoint({
      status: 'interrupted',
      errorCode: 'runner_crashed',
      leftoverBacked: false,
      records: empty,
    }), false)
  })

  it('refuses leftover SERVICE_RESTART when progress is only on leftover frames', () => {
    const unpublishedTape = [
      { role: 'assistant', text: '任务因服务重启中断', _errorCode: 'SERVICE_RESTART', _isError: true },
    ]
    const leftover = [
      { role: 'assistant', text: 'Failed to authenticate. API Error: 403 model authority missing or invalid' },
    ]
    assert.equal(hasMeaningfulAutomaticRecoveryProgress(unpublishedTape), false)
    assert.equal(shouldDeclineLiveServiceRestartRecovery({
      errorCode: 'SERVICE_RESTART',
      records: unpublishedTape,
    }), false)
    assert.equal(shouldDeclineLiveServiceRestartRecovery({
      errorCode: 'SERVICE_RESTART',
      records: unpublishedTape,
      leftoverRecords: leftover,
    }), true)
    assert.equal(allowUnsafeAutomaticCheckpoint({
      status: 'crashed',
      errorCode: 'service_restart',
      leftoverBacked: true,
      records: [...unpublishedTape, ...leftover],
    }), false)
  })

  it('refuses SERVICE_RESTART recovery when the turn already billed successful usage', () => {
    const empty = [
      { role: 'assistant', text: '任务因服务重启中断', _errorCode: 'SERVICE_RESTART', _isError: true },
    ]
    assert.equal(shouldDeclineLiveServiceRestartRecovery({
      errorCode: 'service_restart',
      records: empty,
      hasSuccessfulUpstreamUsage: true,
    }), true)
    assert.equal(shouldDeclineLiveServiceRestartRecovery({
      errorCode: 'service_restart',
      records: empty,
      hasSuccessfulUpstreamUsage: false,
    }), false)
  })

  it('keeps the ordinary retry budget once model, tool, or token progress exists', () => {
    for (const records of [
      [{ role: 'thinking', text: 'checked state' }],
      [{ kind: 'tool_use', id: 'tool-1' }],
      [{ usage: { cacheReadTokens: 42 } }],
    ]) {
      assert.equal(hasMeaningfulAutomaticRecoveryProgress(records), true)
      assert.equal(shouldPauseSilentAutomaticRecovery({
        errorCode: 'idle_timeout', currentAttempt: 1, records,
      }), false)
    }
  })

  it('derives checkpoint safety from exact process and external-action states', () => {
    assert.deepEqual(assessTurnRecoveryTape([]), {
      mode: 'replay',
      checkpointSafe: true,
    })
    assert.deepEqual(assessTurnRecoveryTape([
      { role: 'thinking', text: 'kept' },
      {
        role: 'tool',
        _completed: true,
        outputJson: { status: 'done' },
        _toolEffect: {
          authority: 'gateway-v1',
          registryEntrySha256: 'a'.repeat(64),
          outcome: 'completed',
          safety: 'read_only',
        },
      },
    ]), {
      mode: 'checkpoint',
      checkpointSafe: true,
    })
    for (const unsafe of [
      { role: 'permission', _resolved: false },
      { role: 'tool', _completed: false },
      { role: 'tool', _completed: true, outputJson: { status: 'done' } },
      {
        role: 'tool',
        _completed: true,
        _toolEffect: {
          authority: 'runtime',
          registryEntrySha256: 'a'.repeat(64),
          outcome: 'completed',
          safety: 'read_only',
        },
      },
      { role: 'tool', _completed: true, outputJson: { outcome: 'unknown' } },
      {
        role: 'agent-group',
        _completed: true,
        childBlocks: [{ kind: 'tool_use', _completed: false }],
      },
      { role: 'runtime-event', outcome: 'incomplete' },
      {
        role: 'runtime-event',
        payload: {
          kind: 'block',
          block: { kind: 'tool_use', blockId: 'tool-unfinished', toolName: 'Bash' },
        },
      },
    ]) {
      assert.deepEqual(assessTurnRecoveryTape([unsafe]), {
        mode: 'checkpoint',
        checkpointSafe: false,
      })
    }

    assert.deepEqual(assessTurnRecoveryTape([
      {
        role: 'runtime-event',
        payload: {
          kind: 'block',
          block: { kind: 'tool_use', blockId: 'tool-read', toolName: 'Read' },
        },
      },
      {
        role: 'tool',
        toolUseId: 'tool-read',
        blockId: 'tool-read',
        _completed: true,
        _toolEffect: {
          authority: 'gateway-v1',
          registryEntrySha256: 'b'.repeat(64),
          outcome: 'completed',
          safety: 'read_only',
        },
      },
    ]), {
      mode: 'checkpoint',
      checkpointSafe: true,
    })
  })
})

describe('shouldReplayOriginalAfterEmptyExecution', () => {
  const synthetic = {
    role: 'assistant',
    model: '<synthetic>',
    is_api_error_message: true,
    text: "You've hit your weekly limit",
    usage: { input_tokens: 0, output_tokens: 0 },
  }
  const runtime = { role: 'runtime-event', text: 'upstream refused', _completed: true }

  it('resends the original text when an engine_error tape is only a synthetic refusal', () => {
    assert.equal(shouldReplayOriginalAfterEmptyExecution({
      errorCode: 'ENGINE_ERROR',
      records: [synthetic, runtime],
    }), true)
    assert.equal(assessTurnRecoveryTape([synthetic, runtime]).mode, 'checkpoint')
  })

  it('accepts the Box refusal code even when the gateway has not normalized it', () => {
    assert.equal(shouldReplayOriginalAfterEmptyExecution({
      errorCode: 'BOX_CLI_UPSTREAM_REFUSED',
      records: [{ role: 'assistant', text: 'API Error: 503 upstream refused' }],
    }), true)
    assert.equal(shouldReplayOriginalAfterEmptyExecution({
      errorCode: 'BOX_CLI_UPSTREAM_RATE_LIMITED',
      records: [],
    }), true)
  })

  it('does not replay when a tool, permission, real answer, or this-turn tokens exist', () => {
    assert.equal(shouldReplayOriginalAfterEmptyExecution({
      errorCode: 'engine_error',
      records: [synthetic, { role: 'tool', toolName: 'Bash', _completed: true }],
    }), false)
    assert.equal(shouldReplayOriginalAfterEmptyExecution({
      errorCode: 'engine_error',
      records: [synthetic, { role: 'permission', _resolved: false }],
    }), false)
    assert.equal(shouldReplayOriginalAfterEmptyExecution({
      errorCode: 'rate_limited',
      records: [{ role: 'assistant', text: 'partial answer' }],
    }), false)
    assert.equal(shouldReplayOriginalAfterEmptyExecution({
      errorCode: 'engine_error',
      records: [{ role: 'thinking', text: 'planned the deploy' }],
    }), false)
    assert.equal(shouldReplayOriginalAfterEmptyExecution({
      errorCode: 'engine_error',
      records: [synthetic, { usage: { output_tokens: 12 } }],
    }), false)
    assert.equal(shouldReplayOriginalAfterEmptyExecution({
      errorCode: 'engine_error',
      records: [synthetic, { modelUsage: { output_tokens: 52000 } }],
    }), true)
  })

  it('fails closed on a stringified tool_use payload', () => {
    assert.equal(shouldReplayOriginalAfterEmptyExecution({
      errorCode: 'engine_error',
      records: [{ role: 'runtime-event', text: '{"type":"tool_use","name":"Bash"}' }],
    }), false)
  })

  it('does not replay runner-loss, a recovery child, or a turn that already billed output', () => {
    for (const errorCode of ['runner_crashed', 'service_restart', 'no_response', 'phantom_turn', 'idle_timeout', 'liveness_timeout']) {
      assert.equal(shouldReplayOriginalAfterEmptyExecution({ errorCode, records: [] }), false, errorCode)
    }
    assert.equal(shouldReplayOriginalAfterEmptyExecution({
      errorCode: 'engine_error',
      records: [],
      sourceIsAutomaticRecovery: true,
    }), false)
    assert.equal(shouldReplayOriginalAfterEmptyExecution({
      errorCode: 'engine_error',
      records: [],
      hasSuccessfulUpstreamUsage: true,
    }), false)
  })

  it('resends the original text for a CLI session-limit record', () => {
    const cli = {
      type: 'assistant',
      message: {
        model: '<synthetic>',
        role: 'assistant',
        usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0 },
        content: [{ type: 'text', text: "You've hit your session limit · resets 11:20pm (Asia/Taipei)" }],
      },
      error: 'rate_limit',
      is_api_error_message: true,
    }
    const event = { type: 'rate_limit_event', status: 'rejected' }
    const result = { type: 'result', subtype: 'error_during_execution', is_error: true }
    assert.equal(shouldReplayOriginalAfterEmptyExecution({
      errorCode: 'ENGINE_ERROR',
      records: [event, cli, result],
    }), true)
    assert.equal(assessTurnRecoveryTape([event, cli, result]).mode, 'replay')
    const withRuntime = [cli, { role: 'runtime-event', text: 'upstream refused' }]
    assert.equal(assessTurnRecoveryTape(withRuntime).mode, 'checkpoint')
    assert.equal(shouldReplayOriginalAfterEmptyExecution({
      errorCode: 'engine_error',
      records: withRuntime,
    }), true)
    assert.equal(shouldReplayOriginalAfterEmptyExecution({
      errorCode: 'engine_error',
      records: [{ role: 'assistant', message: { content: [{ type: 'text', text: 'partial answer' }] } }],
    }), false)
  })

  it('keeps the pre-execution allowlist unchanged', () => {
    assert.equal(supportsAutomaticRecoveryWithoutCheckpoint('engine_error'), false)
    assert.equal(supportsAutomaticRecoveryWithoutCheckpoint('model_authority_unavailable'), true)
  })

  it('OCV5-1267: gateway terminal_error runtime-event is not a checkpoint and proven remote admission rejection replays original text', () => {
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

    assert.deepEqual(assessTurnRecoveryTape(driftTape), {
      mode: 'replay',
      checkpointSafe: true,
    })
    assert.equal(shouldReplayOriginalAfterEmptyExecution({
      errorCode: 'RUNNER_CRASHED',
      records: driftTape,
    }), true)

    // Proven pre-execution admission codes also match REMOTE_ADMIT_BUSY_OR_CLOSED & REMOTE_RELAY_DRAINING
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
      assert.equal(shouldReplayOriginalAfterEmptyExecution({ errorCode: 'runner_crashed', records: preExecTape }), true, detail)
    }

    // Counterexample 1: generic runner crash with gateway terminal_error must NOT be misclassified as checkpoint OR replayed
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

    // Counterexample 2: real progress + terminal_error stays checkpoint and never replays
    const progressedTape = [
      { role: 'thinking', text: 'checking state' },
      ...driftTape,
    ]
    assert.equal(assessTurnRecoveryTape(progressedTape).mode, 'checkpoint')
    assert.equal(shouldReplayOriginalAfterEmptyExecution({
      errorCode: 'RUNNER_CRASHED',
      records: progressedTape,
    }), false)

    // Counterexample 3: recovery child or billed upstream usage never replays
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

    // Counterexample 4: non-gateway runtime-event with terminal_error type stays fail-closed checkpoint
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
})
