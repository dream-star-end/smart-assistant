/**
 * Unit tests for OCP-03 4-class deterministic engine terminal error classifier
 * and Antigravity error classification helpers.
 *
 * Run: npx tsx --test packages/gateway/src/engine/__tests__/ocpErrorClassifier.test.ts
 */
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import {
  EngineTerminalErrorClassSchema,
  type EngineTerminalErrorClass,
} from '@openclaude/protocol/ocp'
import {
  OCP_TERMINAL_ERROR_CLASSES,
  classifyEngineError,
  isOcpTerminalErrorClass,
  recommendedActionForOcpErrorClass,
  sanitizeErrorSummary,
  type EngineErrorClassificationInput,
} from '../ocpErrorClassifier.js'
import {
  authError,
  classifyAntigravityError,
  classifyAntigravityTurnError,
  normalizeAntigravityErrorDetail,
  type AntigravityErrorEvent,
  type AntigravityFinalEvent,
  type AntigravityTerminalSummary,
  type TurnContext,
} from '../antigravity/types.js'
import {
  finishAntigravityTurn,
  type AntigravityStreamHost,
} from '../antigravity/streamProtocol.js'
import type { EngineEvent, TurnSummary } from '../engineEvents.js'
import { PassiveStageTiming } from '../../contracts/engineStageTiming.js'

const PROTOCOL_CLASSES = new Set<string>(
  EngineTerminalErrorClassSchema.anyOf.map((branch) => branch.const),
)

function assertValidOcpClassification(
  input: EngineErrorClassificationInput,
  expectedClass: EngineTerminalErrorClass,
  expectedReasonPattern: RegExp,
  expectedMatched = true,
) {
  const out = classifyEngineError(input)
  assert.equal(out.errorClass, expectedClass, `input=${JSON.stringify(input)} got=${JSON.stringify(out)}`)
  assert.equal(PROTOCOL_CLASSES.has(out.errorClass), true, `errorClass must belong to @openclaude/protocol/ocp`)
  assert.equal(isOcpTerminalErrorClass(out.errorClass), true)
  assert.equal(out.matched, expectedMatched, `input=${JSON.stringify(input)}`)
  assert.match(out.reasonCode, expectedReasonPattern, `reasonCode=${out.reasonCode}`)
  assert.notEqual(out.reasonCode.toLowerCase(), 'other')
  assert.notEqual(out.reasonCode.toLowerCase(), 'unknown')
  assert.ok(out.reasonCode.length > 0)
  assert.equal(out.recommendedAction, recommendedActionForOcpErrorClass(expectedClass))
  return out
}

describe('OCP-03 EngineTerminalErrorClass protocol alignment', () => {
  test('matches @openclaude/protocol/ocp 4-class enum exactly and rejects other/unknown', () => {
    assert.deepEqual(new Set(OCP_TERMINAL_ERROR_CLASSES), PROTOCOL_CLASSES)
    assert.equal(PROTOCOL_CLASSES.size, 4)
    for (const cls of ['PERMANENT', 'RETRYABLE', 'REAUTH', 'RESYNC'] as const) {
      assert.equal(isOcpTerminalErrorClass(cls), true)
    }
    for (const invalid of ['other', 'OTHER', 'unknown', '', null, undefined, 42]) {
      assert.equal(isOcpTerminalErrorClass(invalid), false)
    }
  })
})

describe('OCP-03 classifyEngineError deterministic mappings', () => {
  test('classifies RESYNC errors (conversation mismatch, launch fence, lease epoch, route drift)', () => {
    assertValidOcpClassification(
      'ANTIGRAVITY_CONVERSATION_MISMATCH: init does not match this launch',
      'RESYNC',
      /^RESYNC_CONVERSATION_MISMATCH$/,
    )
    assertValidOcpClassification(
      'ANTIGRAVITY_START_OBSERVATION_FAILED: timeout waiting for cascade to start running',
      'RESYNC',
      /^RESYNC_START_OBSERVATION_FAILED$/,
    )
    assertValidOcpClassification(
      'ANTIGRAVITY_UNVERIFIED_RESULT: no current launch answer boundary',
      'RESYNC',
      /^RESYNC_UNVERIFIED_EXECUTION_BOUNDARY$/,
    )
    assertValidOcpClassification(
      'REMOTE_OBSERVATION_SESSION_CHANGED',
      'RESYNC',
      /^RESYNC_REMOTE_FENCE_MISMATCH$/,
    )
    assertValidOcpClassification(
      { code: 'LEASE_EPOCH_MISMATCH', message: 'stale epoch 3' },
      'RESYNC',
      /^RESYNC_LEASE_EPOCH_STALE$/,
    )
    assertValidOcpClassification(
      'No conversation found with session ID 1234',
      'RESYNC',
      /^RESYNC_STALE_CONVERSATION$/,
    )
    assertValidOcpClassification(
      'API Error: 409 model configuration changed, please retry in a new turn',
      'RESYNC',
      /^RESYNC_MODEL_CONFIG_CHANGED$/,
    )
    assertValidOcpClassification(
      'ANTIGRAVITY_ROUTE_EXPIRED: relay route lapsed',
      'RESYNC',
      /^RESYNC_RELAY_ROUTE_EXPIRED$/,
    )
    assertValidOcpClassification(
      'TOOL_BROKER_GATEWAY_PORT_REBOUND: gateway listening port changed',
      'RESYNC',
      /^RESYNC_LEASE_EPOCH_STALE$/,
    )
  })

  test('classifies REAUTH errors (broker_http_401, 401, UNAUTHORIZED, token expired)', () => {
    assertValidOcpClassification('broker_http_401', 'REAUTH', /^REAUTH_BROKER_HTTP_401$/)
    assertValidOcpClassification(
      'TOOL_BROKER_TURN_TOKEN_EXPIRED: Turn token expired',
      'REAUTH',
      /^REAUTH_BROKER_TOKEN_EXPIRED$/,
    )
    assertValidOcpClassification(
      'TOOL_BROKER_TURN_TOKEN_REVOKED: Turn token revoked',
      'REAUTH',
      /^REAUTH_BROKER_TOKEN_REVOKED$/,
    )
    assertValidOcpClassification(
      'HTTP 401 Unauthorized from upstream',
      'REAUTH',
      /^REAUTH_UNAUTHORIZED$/,
    )
    assertValidOcpClassification({ statusCode: 401, message: 'denied' }, 'REAUTH', /^REAUTH_UNAUTHORIZED$/)
    assertValidOcpClassification('UNAUTHORIZED', 'REAUTH', /^REAUTH_UNAUTHORIZED$/)
    assertValidOcpClassification('UNAUTHENTICATED: missing bearer', 'REAUTH', /^REAUTH_UNAUTHORIZED$/)
    assertValidOcpClassification('oauth2: token expired', 'REAUTH', /^REAUTH_TOKEN_EXPIRED$/)
    assertValidOcpClassification('ANTIGRAVITY_CREDENTIAL_EXPIRED: token expired', 'REAUTH', /^REAUTH_TOKEN_EXPIRED$/)
    assertValidOcpClassification('ANTIGRAVITY_AUTH_REQUIRED: interactive login', 'REAUTH', /^REAUTH_CREDENTIALS_REQUIRED$/)
  })

  test('classifies RETRYABLE errors (429, 502, 503, ECONNRESET, ETIMEDOUT, quota cooldown, 511)', () => {
    assertValidOcpClassification('HTTP 429 Too Many Requests', 'RETRYABLE', /^RETRYABLE_RATE_LIMITED$/)
    assertValidOcpClassification({ statusCode: 429 }, 'RETRYABLE', /^RETRYABLE_RATE_LIMITED$/)
    assertValidOcpClassification('quota cooldown active for 30s', 'RETRYABLE', /^RETRYABLE_QUOTA_COOLDOWN$/)
    assertValidOcpClassification('RESOURCE_EXHAUSTED: quota exceeded', 'RETRYABLE', /^RETRYABLE_QUOTA_COOLDOWN$/)
    assertValidOcpClassification('502 Bad Gateway', 'RETRYABLE', /^RETRYABLE_UPSTREAM_5XX$/)
    assertValidOcpClassification('503 Service Unavailable', 'RETRYABLE', /^RETRYABLE_UPSTREAM_5XX$/)
    assertValidOcpClassification({ statusCode: 503 }, 'RETRYABLE', /^RETRYABLE_UPSTREAM_5XX$/)
    assertValidOcpClassification(
      '511 Network Authentication Required',
      'RETRYABLE',
      /^RETRYABLE_UPSTREAM_5XX$/,
    )
    const connReset = Object.assign(new Error('socket closed'), { code: 'ECONNRESET' })
    assertValidOcpClassification(connReset, 'RETRYABLE', /^RETRYABLE_NETWORK_TRANSPORT$/)
    const nestedTimeout = new Error('delegate request failed', {
      cause: Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' }),
    })
    assertValidOcpClassification(nestedTimeout, 'RETRYABLE', /^RETRYABLE_TIMEOUT$/)
    assertValidOcpClassification('529 model is overloaded', 'RETRYABLE', /^RETRYABLE_UPSTREAM_CAPACITY$/)
    assertValidOcpClassification('ANTIGRAVITY_ERROR_STEP: model failed', 'RETRYABLE', /^RETRYABLE_TRANSIENT_ENGINE_STEP$/)
  })

  test('classifies PERMANENT errors (REMOTE_DISALLOWED_ITEM, 400, policy deny, invalid schema)', () => {
    assertValidOcpClassification(
      'REMOTE_DISALLOWED_ITEM: unexpected native tool execution',
      'PERMANENT',
      /^PERMANENT_REMOTE_DISALLOWED_ITEM$/,
    )
    assertValidOcpClassification({ statusCode: 400, message: 'bad payload' }, 'PERMANENT', /^PERMANENT_BAD_REQUEST_400$/)
    assertValidOcpClassification('HTTP 400 Bad Request', 'PERMANENT', /^PERMANENT_BAD_REQUEST_400$/)
    assertValidOcpClassification('400', 'PERMANENT', /^PERMANENT_BAD_REQUEST_400$/)
    assertValidOcpClassification(
      'ACTION_POLICY_DENIED: blocked destructive shell command',
      'PERMANENT',
      /^PERMANENT_POLICY_DENIED$/,
    )
    assertValidOcpClassification('policy deny: rm -rf not permitted', 'PERMANENT', /^PERMANENT_POLICY_DENIED$/)
    assertValidOcpClassification('invalid schema: expected string for path', 'PERMANENT', /^PERMANENT_INVALID_SCHEMA$/)
    assertValidOcpClassification('SCHEMA_VALIDATION_FAILED: missing field', 'PERMANENT', /^PERMANENT_INVALID_SCHEMA$/)
    assertValidOcpClassification('INSUFFICIENT_CREDITS: balance=0', 'PERMANENT', /^PERMANENT_BUDGET_EXHAUSTED$/)
    assertValidOcpClassification('Model authority mismatch', 'PERMANENT', /^PERMANENT_MODEL_AUTHORITY_MISMATCH$/)
    assertValidOcpClassification('PROMPT_TOO_LONG: context window exceeded', 'PERMANENT', /^PERMANENT_PAYLOAD_TOO_LARGE$/)
  })

  test('eliminates black-box "other" bucket for unmatched inputs with normalized prefixes and explicit actions', () => {
    const customPrefix = assertValidOcpClassification(
      'CUSTOM_WIDGET_FAILURE: unexpected widget state',
      'PERMANENT',
      /^UNCLASSIFIED_CODE_CUSTOM_WIDGET_FAILURE$/,
      false,
    )
    assert.equal(customPrefix.recommendedAction, 'fail_closed')

    const explicitCode = assertValidOcpClassification(
      { code: 'foo-bar-fault', message: 'something broke' },
      'PERMANENT',
      /^UNCLASSIFIED_CODE_FOO_BAR_FAULT$/,
      false,
    )
    assert.equal(explicitCode.recommendedAction, 'fail_closed')

    // Even if caller literally passes 'other' / 'unknown', classifier refuses to emit 'other'
    assertValidOcpClassification(
      { code: 'other', message: 'other' },
      'PERMANENT',
      /^UNCLASSIFIED_TERMINAL_FAULT$/,
      false,
    )
    assertValidOcpClassification(
      { code: 'unknown', message: 'unknown' },
      'PERMANENT',
      /^UNCLASSIFIED_TERMINAL_FAULT$/,
      false,
    )
    assertValidOcpClassification(
      { statusCode: 418, message: 'short and stout' },
      'PERMANENT',
      /^UNCLASSIFIED_HTTP_418$/,
      false,
    )
    assertValidOcpClassification(
      { engine: 'antigravity', message: 'novel unmapped failure mode' },
      'PERMANENT',
      /^UNCLASSIFIED_ENGINE_ANTIGRAVITY$/,
      false,
    )
    assertValidOcpClassification('', 'PERMANENT', /^UNCLASSIFIED_EMPTY_ERROR$/, false)
    assertValidOcpClassification(null, 'PERMANENT', /^UNCLASSIFIED_EMPTY_ERROR$/, false)
    assertValidOcpClassification(undefined, 'PERMANENT', /^UNCLASSIFIED_EMPTY_ERROR$/, false)
  })

  test('redacts bearer and broker tokens from diagnostic summaries', () => {
    const summary = sanitizeErrorSummary(
      'broker_http_401 token=octm1.mock_secret_token_value Bearer mock_bearer_secret_999 ya29.mock_oauth_secret',
    )
    assert.equal(summary.includes('mock_secret_token_value'), false)
    assert.equal(summary.includes('mock_bearer_secret_999'), false)
    assert.equal(summary.includes('mock_oauth_secret'), false)
    assert.ok(summary.includes('[REDACTED]'))
  })
})

describe('Antigravity types.ts OCP-03 helpers and backward compatibility', () => {
  test('classifyAntigravityError normalizes Antigravity prefixes before OCP-03 classification', () => {
    const obs = classifyAntigravityError('timeout waiting for cascade to start running')
    assert.equal(obs.errorClass, 'RESYNC')
    assert.equal(obs.reasonCode, 'RESYNC_START_OBSERVATION_FAILED')

    const cred = classifyAntigravityError('oauth2: token expired')
    assert.equal(cred.errorClass, 'REAUTH')
    assert.equal(cred.reasonCode, 'REAUTH_TOKEN_EXPIRED')

    const unmatched = classifyAntigravityError('brand new cli anomaly')
    assert.equal(unmatched.errorClass, 'PERMANENT')
    assert.equal(unmatched.reasonCode, 'UNCLASSIFIED_ENGINE_ANTIGRAVITY')
    assert.equal(unmatched.matched, false)
  })

  test('classifyAntigravityTurnError detects conversation mismatch even before errorDetail is set', () => {
    const mismatch = classifyAntigravityTurnError({
      errorDetail: null,
      stderr: '',
      exitCode: 0,
      interrupted: false,
      interruptReason: null,
      initConversationId: '11111111-1111-4111-8111-111111111111',
      resultConversationId: '22222222-2222-4222-8222-222222222222',
      requestedConversationId: null,
    })
    assert.ok(mismatch)
    assert.equal(mismatch.errorClass, 'RESYNC')
    assert.equal(mismatch.reasonCode, 'RESYNC_CONVERSATION_MISMATCH')

    const clean = classifyAntigravityTurnError({
      errorDetail: null,
      stderr: '',
      exitCode: 0,
      interrupted: false,
      interruptReason: null,
      initConversationId: '11111111-1111-4111-8111-111111111111',
      resultConversationId: '11111111-1111-4111-8111-111111111111',
      requestedConversationId: '11111111-1111-4111-8111-111111111111',
    })
    assert.equal(clean, null)

    const nonZeroExit = classifyAntigravityTurnError({
      errorDetail: null,
      stderr: '',
      exitCode: 137,
      interrupted: false,
      interruptReason: null,
      initConversationId: null,
      resultConversationId: null,
      requestedConversationId: null,
    })
    assert.ok(nonZeroExit)
    assert.equal(nonZeroExit.errorClass, 'PERMANENT')
    assert.equal(nonZeroExit.reasonCode, 'UNCLASSIFIED_CODE_ANTIGRAVITY_EXIT_137')
  })

  test('preserves legacy authError and normalizeAntigravityErrorDetail contracts', () => {
    assert.equal(authError('ANTIGRAVITY_AUTH_REQUIRED: sign in'), true)
    assert.equal(authError('401 Unauthorized'), true)
    assert.equal(authError('PERMISSION_DENIED'), true)
    assert.equal(authError('503 Service Unavailable'), false)
    assert.equal(
      normalizeAntigravityErrorDetail('timeout waiting for cascade to start running'),
      'ANTIGRAVITY_START_OBSERVATION_FAILED: timeout waiting for cascade to start running',
    )
    assert.equal(
      normalizeAntigravityErrorDetail('oauth2: token expired'),
      'ANTIGRAVITY_CREDENTIAL_EXPIRED: oauth2: token expired',
    )
    assert.equal(
      normalizeAntigravityErrorDetail('conversation "b079c506-b7f2-4585-8e7f-860d32edcb07" not found'),
      'STALE_RESUME_ID: conversation "b079c506-b7f2-4585-8e7f-860d32edcb07" not found',
    )
  })

  test('OCV5-1486: Antigravity conversation not found classifies as RESYNC_STALE_CONVERSATION instead of UNCLASSIFIED', () => {
    const raw = 'conversation "b079c506-b7f2-4585-8e7f-860d32edcb07" not found'
    const direct = classifyAntigravityError(raw)
    assert.equal(direct.errorClass, 'RESYNC')
    assert.equal(direct.reasonCode, 'RESYNC_STALE_CONVERSATION')
    assert.equal(direct.recommendedAction, 'resync_and_relaunch')

    const fromTurn = classifyAntigravityTurnError({
      errorDetail: null,
      stderr: `error: ${raw}\n`,
      exitCode: 1,
      interrupted: false,
      interruptReason: null,
      initConversationId: null,
      resultConversationId: null,
      requestedConversationId: 'b079c506-b7f2-4585-8e7f-860d32edcb07',
    })
    assert.ok(fromTurn)
    assert.equal(fromTurn.errorClass, 'RESYNC')
    assert.equal(fromTurn.reasonCode, 'RESYNC_STALE_CONVERSATION')
  })

  test('P2 #15: user cancellation and missing resultConversationId never misclassify as RESYNC', () => {
    const requestedId = '11111111-1111-4111-8111-111111111111'
    // Resumed turn cancelled by user before any result arrived (resultConversationId === null)
    const cancelledResumed = classifyAntigravityTurnError({
      errorDetail: null,
      stderr: '',
      exitCode: null,
      interrupted: true,
      interruptReason: 'user',
      initConversationId: requestedId,
      resultConversationId: null,
      requestedConversationId: requestedId,
    })
    assert.ok(cancelledResumed)
    assert.equal(cancelledResumed.errorClass, 'PERMANENT')
    assert.equal(cancelledResumed.reasonCode, 'PERMANENT_CANCELLED')

    // User cancel takes priority even when resultConversationId happened to differ
    const cancelledOverMismatch = classifyAntigravityTurnError({
      errorDetail: 'Antigravity turn cancelled',
      stderr: '',
      exitCode: null,
      interrupted: true,
      interruptReason: 'user',
      initConversationId: requestedId,
      resultConversationId: '22222222-2222-4222-8222-222222222222',
      requestedConversationId: requestedId,
    })
    assert.ok(cancelledOverMismatch)
    assert.equal(cancelledOverMismatch.errorClass, 'PERMANENT')
    assert.equal(cancelledOverMismatch.reasonCode, 'PERMANENT_CANCELLED')

    // Resumed turn failing with network timeout before result arrives classifies by real error, not RESYNC
    const timeoutResumed = classifyAntigravityTurnError({
      errorDetail: 'ETIMEDOUT: upstream socket timed out',
      stderr: '',
      exitCode: 1,
      interrupted: false,
      interruptReason: null,
      initConversationId: requestedId,
      resultConversationId: null,
      requestedConversationId: requestedId,
    })
    assert.ok(timeoutResumed)
    assert.equal(timeoutResumed.errorClass, 'RETRYABLE')
    assert.equal(timeoutResumed.reasonCode, 'RETRYABLE_TIMEOUT')

    // Actual non-empty mismatched resultConversationId still classifies as RESYNC
    const realRequestedMismatch = classifyAntigravityTurnError({
      errorDetail: null,
      stderr: '',
      exitCode: 0,
      interrupted: false,
      interruptReason: null,
      initConversationId: requestedId,
      resultConversationId: '22222222-2222-4222-8222-222222222222',
      requestedConversationId: requestedId,
    })
    assert.ok(realRequestedMismatch)
    assert.equal(realRequestedMismatch.errorClass, 'RESYNC')
    assert.equal(realRequestedMismatch.reasonCode, 'RESYNC_CONVERSATION_MISMATCH')
  })
})

function makeFinishTurnFixture(overrides: Partial<TurnContext> = {}) {
  const events: EngineEvent[] = []
  let resolvedSummary: AntigravityTerminalSummary | null = null
  const ctx: TurnContext = {
    timing: new PassiveStageTiming({ engine: 'antigravity', traceId: 'tr_ocp_finish_test' }, () => {}),
    params: {
      input: [{ type: 'text', text: 'hello' }],
      traceId: 'tr_ocp_finish_test',
      sessionTotals: { totalCostUSD: 0, turns: 0 },
      toolUseIdToName: new Map(),
      onEvent: (ev: EngineEvent) => {
        events.push(ev)
      },
    } as TurnContext['params'],
    startedAt: Date.now() - 250,
    proc: null,
    projection: null,
    assistantText: '',
    answerText: '',
    assistantSegments: [],
    lastWasText: false,
    thinkingText: '',
    thinkingSegments: [],
    lastWasThinking: false,
    streamThinkingByStep: new Map(),
    thinkingWatcher: null,
    maxObservedStepIndex: null,
    persistentTurn: false,
    persistentRelease: null,
    persistentRetire: null,
    tools: new Map(),
    toolStartedAt: new Map(),
    boundedFileToolStartedAt: new Map(),
    pendingToolIds: new Set(),
    usage: { inputTokens: 10, outputTokens: 20, cacheReadTokens: 0, thinkingTokens: 0 },
    stderr: '',
    conversationId: null,
    initConversationId: null,
    resultConversationId: null,
    requestedConversationId: null,
    settling: false,
    settlingDone: null,
    nativeBinding: null,
    nativeRecovery: null,
    sawResult: false,
    pendingResult: null,
    resultTimer: null,
    keepalive: null,
    routeToken: null,
    routeRenewAt: 0,
    credRenewAt: 0,
    routeRenewBusy: false,
    routeRenewRevokedCount: 0,
    routeRenewFailureCount: 0,
    deadlockTerminating: false,
    interruptSignaled: false,
    interruptSnapDone: null,
    deadlockReapDone: null,
    processTreeSnapshot: null,
    turnReapTag: 'test-tag',
    releaseRelayTrace: null,
    sawOutput: false,
    terminal: false,
    deliveredSuccess: false,
    procClosed: true,
    abandoned: false,
    interrupted: false,
    interruptReason: null,
    errorDetail: null,
    firstOwnStepIndex: null,
    usageSteps: new Set(),
    inputBytes: 5,
    stdoutEvents: 1,
    stepEvents: 1,
    resultResponseBytes: 0,
    preludeErrorDetail: null,
    trailingErrorStep: false,
    trailingErrorDetail: null,
    ownErrorStep: false,
    resumedLaunch: false,
    elidedPlatformContext: false,
    promptInputsKey: null,
    promptSlotHashes: null,
    exitCode: 0,
    awaitingExitSince: null,
    swarmWatcher: null,
    unregisterSwarmWake: null,
    swarmBlockId: null,
    swarmEventOrdinal: undefined,
    swarmCommitted: false,
    lastEmittedSwarmSnapshot: null,
    workerUsageDelta: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, thinkingTokens: 0 },
    releaseSwarmSlot: null,
    workspaceCwd: null,
    toolBackfiller: null,
    resolveSummary: (summary: TurnSummary | null) => {
      resolvedSummary = summary as AntigravityTerminalSummary | null
    },
    resolveDrain: null,
    ...overrides,
  }
  const host: AntigravityStreamHost = {
    sessionKey: 'agent:main:webchat:dm:ocp03-test',
    deliveryDeps: {},
    getTimingHooks: () => null,
    ensureSwarmWatcher: () => {},
    stopKeepalive: () => {},
    commitTerminalSwarmBoard: () => {},
    reapTurnProcessGroupBounded: async () => true,
    commitNativeId: () => {},
    emitAdapterEvent: () => {},
  }
  return {
    ctx,
    host,
    events,
    getSummary: () => resolvedSummary,
  }
}

describe('P1 #12 finishAntigravityTurn — OCP-03 structured terminal classification wiring', () => {
  test('Antigravity account verification is actionable without echoing provider detail', () => {
    for (const errorDetail of [
      'eligibility check failed: HTTP 403: verify your account (private)',
      '403 VALIDATION_REQUIRED',
      'POST /v1internal:streamGenerateContent failed: HTTP 403 PERMISSION_DENIED (private)',
      'antigravity_http_403:reason=PERMISSION_DENIED,rpc=streamGenerateContent',
    ]) {
      const { ctx, host, getSummary } = makeFinishTurnFixture({ errorDetail, exitCode: 1 })
      finishAntigravityTurn(ctx, 1, host)
      const result = getSummary()
      assert.equal(result?.errorKind, 'auth')
      assert.equal(result?.ocpErrorClass, 'REAUTH')
      assert.match(result?.errorDetail ?? '', /^ANTIGRAVITY_AUTH_REQUIRED: .*验证/)
      assert.doesNotMatch(result?.errorDetail ?? '', /private/)
    }
    for (const other of [
      'HTTP 403: unrelated tool',
      'HTTP 403 PERMISSION_DENIED: cannot read /etc/shadow',
      'eligibility check HTTP 503',
      'account details',
    ]) {
      assert.equal(normalizeAntigravityErrorDetail(other), other)
    }
  })

  test('attaches RETRYABLE class and reasonCode on network timeout while preserving legacy errorKind/errorDetail', () => {
    const { ctx, host, events, getSummary } = makeFinishTurnFixture({
      errorDetail: 'ETIMEDOUT: upstream socket timed out',
      exitCode: 1,
    })
    finishAntigravityTurn(ctx, 1, host)

    const errEv = events.find((e) => e.kind === 'error') as AntigravityErrorEvent | undefined
    assert.ok(errEv)
    assert.equal(errEv.error, 'ETIMEDOUT: upstream socket timed out')
    assert.equal(errEv.ocpErrorClass, 'RETRYABLE')
    assert.equal(errEv.ocpReasonCode, 'RETRYABLE_TIMEOUT')
    assert.equal(errEv.ocpRecommendedAction, 'retry_with_backoff')

    const finalEv = events.find((e) => e.kind === 'final') as AntigravityFinalEvent | undefined
    assert.ok(finalEv)
    assert.equal(finalEv.meta.stopReason, 'error')
    assert.equal(finalEv.meta.ocpErrorClass, 'RETRYABLE')
    assert.equal(finalEv.meta.ocpReasonCode, 'RETRYABLE_TIMEOUT')

    const summary = getSummary()
    assert.ok(summary)
    assert.equal(summary.isError, true)
    assert.equal(summary.errorKind, 'other')
    assert.equal(summary.errorDetail, 'ETIMEDOUT: upstream socket timed out')
    assert.equal(summary.ocpErrorClass, 'RETRYABLE')
    assert.equal(summary.ocpReasonCode, 'RETRYABLE_TIMEOUT')
    assert.equal(summary.ocpRecommendedAction, 'retry_with_backoff')
  })

  test('attaches PERMANENT_CANCELLED (never RESYNC) when resumed turn is cancelled by user before result', () => {
    const requestedId = '11111111-1111-4111-8111-111111111111'
    const { ctx, host, events, getSummary } = makeFinishTurnFixture({
      resumedLaunch: true,
      requestedConversationId: requestedId,
      initConversationId: requestedId,
      resultConversationId: null,
      interrupted: true,
      interruptReason: 'user',
      errorDetail: null,
    })
    finishAntigravityTurn(ctx, 0, host)

    const errEv = events.find((e) => e.kind === 'error') as AntigravityErrorEvent | undefined
    assert.ok(errEv)
    assert.equal(errEv.ocpErrorClass, 'PERMANENT')
    assert.equal(errEv.ocpReasonCode, 'PERMANENT_CANCELLED')

    const summary = getSummary()
    assert.ok(summary)
    assert.equal(summary.stopReason, 'interrupted')
    assert.equal(summary.ocpErrorClass, 'PERMANENT')
    assert.equal(summary.ocpReasonCode, 'PERMANENT_CANCELLED')
  })

  test('clean successful turn emits zero OCP error metadata', () => {
    const convId = '11111111-1111-4111-8111-111111111111'
    const { ctx, host, events, getSummary } = makeFinishTurnFixture({
      assistantText: 'done',
      answerText: 'done',
      conversationId: convId,
      initConversationId: convId,
      resultConversationId: convId,
      requestedConversationId: convId,
      errorDetail: null,
      interrupted: false,
      exitCode: 0,
    })
    finishAntigravityTurn(ctx, 1, host)

    assert.equal(events.some((e) => e.kind === 'error'), false)
    const finalEv = events.find((e) => e.kind === 'final') as AntigravityFinalEvent | undefined
    assert.ok(finalEv)
    assert.equal(finalEv.meta.stopReason, 'end_turn')
    assert.equal(finalEv.meta.ocpErrorClass, undefined)
    assert.equal(finalEv.meta.ocpReasonCode, undefined)

    const summary = getSummary()
    assert.ok(summary)
    assert.equal(summary.isError, false)
    assert.equal(summary.ocpErrorClass, undefined)
    assert.equal(summary.ocpReasonCode, undefined)
  })
})
