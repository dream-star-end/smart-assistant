/**
 * Tests for {@link classifyRunError} — P1-3 流式错误分类。
 *
 * Run: npx tsx --test packages/gateway/src/__tests__/errorClassify.test.ts
 */
import * as assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { supportsAutomaticTurnRecovery } from '@openclaude/protocol'
import {
  classifiedMessageForCode,
  classifyCodexErrorInfo,
  classifyCodexTurnError,
  classifyDelegateOutputError,
  classifyRunError,
  isCodexUsageLimitError,
} from '../errorClassify.js'
import { _tapeErrorCodeForGenericFailure } from '../sessionManager.js'
import { extractTurnFailureCode } from '../turnFailureCodeExtractor.js'
import { _buildEngineErrorFrame } from '../turnFrames.js'

describe('classifyRunError', () => {
  it('preserves the Antigravity observation failure on wire/tape without automatic recovery', () => {
    for (const raw of [
      'timeout waiting for cascade to start running',
      'ANTIGRAVITY_START_OBSERVATION_FAILED: timeout waiting for cascade to start running',
    ]) {
      const cls = classifyRunError(raw)
      assert.equal(cls.code, 'antigravity_start_observation_failed')
      assert.match(cls.message, /可能已有操作完成/)
      const frame = _buildEngineErrorFrame({ sessionKey: 'sk', channel: 'webchat',
        peer: { id: 'u3', kind: 'dm' } }, { kind: 'error', error: raw })
      assert.equal(frame.code, cls.code)
      assert.equal(_tapeErrorCodeForGenericFailure(raw), cls.code)
      assert.equal(supportsAutomaticTurnRecovery(cls.code), false)
    }
    assert.notEqual(classifyRunError('timeout waiting for a network connection').code,
      'antigravity_start_observation_failed')
    assert.equal(supportsAutomaticTurnRecovery(classifyRunError('upstream 503 unavailable').code), true)
  })

  it('OCV5-649 Box slot 409 stays box_capacity_held on the wire and tape and allows bounded automatic recovery', () => {
    // The exact production terminal (commercial uid 4, 10-28 trace 5adf074e).
    const raw = JSON.stringify({ subtype: 'success',
      result: 'API Error: 409 {"error":{"code":"BOX_CAPACITY_HELD","message":"Box slot busy"},"request_id":"065f563d454c692b1f828fd3d36d49c3"}' })
    const classified = classifyRunError(raw)
    assert.equal(classified.code, 'box_capacity_held')
    assert.match(classified.message, /已有进度已保留/)
    assert.doesNotMatch(classified.message, /尚未开始|未开始处理/)
    const frame = _buildEngineErrorFrame({ sessionKey: 'sk', channel: 'webchat',
      peer: { id: 'u4', kind: 'dm' } }, { kind: 'error', error: raw })
    assert.equal(frame.code, 'box_capacity_held')
    assert.equal(_tapeErrorCodeForGenericFailure(raw), 'box_capacity_held')
    assert.equal(supportsAutomaticTurnRecovery(frame.code), true)
    assert.equal(supportsAutomaticTurnRecovery(_tapeErrorCodeForGenericFailure(raw)), true)
  })
  it('model_config_changed_retry_turn: production model-authority 409', () => {
    const raw =
      'API Error: 409 {"error":{"code":"MODEL_CONFIG_CHANGED_RETRY_TURN","message":"model configuration changed, please retry in a new turn"},"request_id":"req-1"}'
    const r = classifyRunError(raw)
    assert.equal(r.code, 'model_config_changed_retry_turn')
    assert.equal(r.message, '模型配置已更新，请重发')
    assert.equal(
      classifyRunError(JSON.stringify({ subtype: 'success', result: raw })).code,
      'model_config_changed_retry_turn',
    )
  })

  it('model_config_changed_retry_turn: similar codes do not match', () => {
    const raw =
      'API Error: 409 {"error":{"code":"MODEL_CONFIG_CHANGED_RETRY_TURN_LATER","message":"different contract"}}'
    assert.equal(classifyRunError(raw).code, 'unknown')
  })

  it('model_config_changed_retry_turn: CCB-unwrapped plain-text 409 diagnostic', () => {
    for (const raw of [
      'API Error: 409 model configuration changed, please retry in a new turn',
      JSON.stringify({
        subtype: 'success',
        result: 'API Error: 409 model configuration changed, please retry in a new turn',
      }),
      'API Error: 409 model configuration changed, please resend',
      '409 MODEL_CONFIG_CHANGED_RETRY_TURN: epoch drift',
    ]) {
      const r = classifyRunError(raw)
      assert.equal(r.code, 'model_config_changed_retry_turn', raw)
      assert.equal(r.message, '模型配置已更新，请重发')
      const frame = _buildEngineErrorFrame(
        { sessionKey: 'sk', channel: 'webchat', peer: { id: 'u3', kind: 'dm' } },
        { kind: 'error', error: raw },
      )
      assert.equal(frame.code, 'model_config_changed_retry_turn', raw)
      assert.equal(_tapeErrorCodeForGenericFailure(raw), 'model_config_changed_retry_turn', raw)
      assert.equal(extractTurnFailureCode(raw), 'MODEL_CONFIG_CHANGED_RETRY_TURN', raw)
    }
    assert.notEqual(
      classifyRunError('API Error: 503 model configuration changed, please retry in a new turn').code,
      'model_config_changed_retry_turn',
    )
  })

  it('insufficient_credits: anthropicProxy 402 INSUFFICIENT_CREDITS', () => {
    const r = classifyRunError(
      '402 INSUFFICIENT_CREDITS: insufficient credits: balance=10 required=500',
    )
    assert.equal(r.code, 'insufficient_credits')
    assert.equal(r.message, '积分已耗尽，请充值')
  })

  it('insufficient_credits: 大小写无关', () => {
    const r = classifyRunError('insufficient credits, balance too low')
    assert.equal(r.code, 'insufficient_credits')
  })

  it('rate_limited: HTTP 429', () => {
    const r = classifyRunError('429 Too Many Requests from upstream')
    assert.equal(r.code, 'rate_limited')
  })

  it('rate_limited: RATE_LIMITED literal', () => {
    const r = classifyRunError('RATE_LIMITED: account quota exhausted')
    assert.equal(r.code, 'rate_limited')
  })

  it('context_too_long: Codex exact context exhaustion error', () => {
    const r = classifyRunError(
      "Codex ran out of room in the model's context window. Start a new thread or clear earlier history before retrying.",
    )
    assert.equal(r.code, 'context_too_long')
    assert.equal(r.message, '上下文长度超过模型上限')
  })

  it('context_too_long: proxy PROMPT_TOO_LONG is provider-confirmed overflow', () => {
    const r = classifyRunError(
      'API Error: 413 {"error":{"code":"PROMPT_TOO_LONG","message":"Prompt exceeds the model context window"}}',
    )
    assert.equal(r.code, 'context_too_long')
  })

  it('context_too_long: Antigravity stdin limit refusal is not an internal error', () => {
    const r = classifyRunError('ANTIGRAVITY_PROMPT_TOO_LARGE: 371964 bytes > 307200')
    assert.equal(r.code, 'context_too_long')
  })

  it('context_too_long: CCB canonical prompt-too-long success envelope', () => {
    const raw = JSON.stringify({
      subtype: 'success',
      result: 'Prompt is too long',
    })
    const r = classifyRunError(raw)
    assert.equal(r.code, 'context_too_long')
    assert.equal(r.message, '上下文长度超过模型上限')
  })

  it('bad_request: generic upstream invalid request is not called an outage', () => {
    const apiError =
      'API Error: 400 {"error":{"code":"INVALID_REQUEST","message":"The upstream provider rejected this request"}}'
    for (const raw of [apiError, JSON.stringify({
      subtype: 'error_during_execution',
      result: apiError,
    })]) {
      const r = classifyRunError(raw)
      assert.equal(r.code, 'bad_request')
      assert.match(r.message, /无法被模型处理/)
    }
  })

  it('Cursor Sand Box transport fault is an upstream outage, not a bad request (INC-20260909-CURSOR-SAND-BOX-NOT-RUNNING)', () => {
    // Exact production terminal row (oc-v5-u3, trace b7ab039c, 2026-09-09T15:41:50Z):
    // the relay wraps every CursorSandBoxError as a 400 invalid_request_error with
    // the internal [non-retryable] marker so CCB's own request loop stops; the
    // gateway must still see transient infrastructure, not user content.
    const production =
      '{"subtype":"success","result":"API Error: 400 {\\"type\\":\\"error\\",\\"error\\":{\\"type\\":\\"invalid_request_error\\",\\"message\\":\\"CURSOR_SAND_BOX_NOT_RUNNING [non-retryable]\\"}}"}'
    const r = classifyRunError(production)
    assert.equal(r.code, 'upstream_failed')
    assert.equal(r.message, classifiedMessageForCode('upstream_failed'))
    assert.doesNotMatch(r.message, /调整内容/)
    // Every other Box transport code that the relay can emit takes the same path.
    for (const code of [
      'NOT_RUNNING', 'NOT_READY', 'RELAY_NOT_READY', 'UPSTREAM_FAILED', 'STREAM_FAILED',
      'CONNECTION_REJECTED', 'CONTROL_UNAVAILABLE', 'CONTROL_FAILED', 'CONTROL_RESPONSE_INVALID',
      'CONTROL_RESPONSE_TOO_LARGE', 'DESCRIPTOR_INVALID', 'IDENTITY_MISMATCH', 'POLICY_INVALID',
      'POLICY_UNAVAILABLE', 'CANCELLED',
    ]) {
      const raw = `API Error: 400 {"type":"error","error":{"type":"invalid_request_error","message":"CURSOR_SAND_BOX_${code} [non-retryable]"}}`
      assert.equal(classifyRunError(raw).code, 'upstream_failed', code)
      assert.equal(classifyDelegateOutputError(raw)?.code, 'upstream_failed', `delegate ${code}`)
    }
  })

  it('transient retry circuit-open marker classifies as capacity with switch-engine CTA copy', () => {
    const raw =
      'TRANSIENT_CIRCUIT_OPEN: 连续 3 次同类上游失败（upstream_failed），已停止自动重试。请切换引擎后再试。'
    const r = classifyRunError(raw)
    assert.equal(r.code, 'model_capacity')
    assert.match(r.message, /切换引擎/)
    assert.doesNotMatch(r.message, /请稍后重试$/)
  })

  it('Cursor Sand Box BUSY is model capacity (retry later or switch), not a bad request', () => {
    const raw =
      'API Error: 400 {"type":"error","error":{"type":"invalid_request_error","message":"CURSOR_SAND_BOX_BUSY [non-retryable]"}}'
    const r = classifyRunError(raw)
    assert.equal(r.code, 'model_capacity')
    assert.equal(r.message, classifiedMessageForCode('model_capacity'))
  })

  it('Cursor Sand Box INFERENCE_TICKET_REJECTED keeps its terminal classification (INC-20260909-CURSOR-SAND-BOX-TRANSPORT)', () => {
    // The ticket rejection is the account-level credential decision that the
    // Box transport incident locked as no-retry; the transport rule above must
    // not widen it into an auto-recovering outage.
    const raw =
      'API Error: 400 {"type":"error","error":{"type":"invalid_request_error","message":"CURSOR_SAND_BOX_INFERENCE_TICKET_REJECTED [non-retryable]"}}'
    const r = classifyRunError(raw)
    assert.notEqual(r.code, 'upstream_failed')
    assert.notEqual(r.code, 'model_capacity')
    assert.equal(r.code, 'bad_request')
  })

  it('generic 400 invalid request without a Box marker still stays bad_request', () => {
    // Guard the new rules' boundary: only the CURSOR_SAND_BOX_ prefix is a
    // transport fault; a 400 that merely mentions "sand" or "box" is not.
    assert.equal(
      classifyRunError('API Error: 400 {"error":{"code":"INVALID_REQUEST","message":"the sand box parameter is invalid"}}').code,
      'bad_request',
    )
    assert.equal(
      classifyRunError('API Error: 400 {"error":{"code":"INVALID_REQUEST","message":"CURSOR_SAND_NOT_A_BOX_CODE"}}').code,
      'bad_request',
    )
  })

  it('upstream_failed: 502', () => {
    const r = classifyRunError('Anthropic returned 502 Bad Gateway')
    assert.equal(r.code, 'upstream_failed')
  })

  it('upstream_failed: 通用 5xx(500/511/599,审计 R1 不再只认 50[234])', () => {
    // 审计 R1:`\b5\d{2}\b` 覆盖全部 5xx。逐个钉死此前会漏成 unknown 的码。
    assert.equal(classifyRunError('500 Internal Server Error').code, 'upstream_failed')
    assert.equal(classifyRunError('gateway said 511 Network Authentication Required').code, 'upstream_failed')
    assert.equal(classifyRunError('HTTP 599 from relay').code, 'upstream_failed')
  })

  it('upstream_failed: 边界不误伤嵌字词数字(审计 R1,与旧 \\b50[234]\\b 同量级)', () => {
    // "523ms" 里 3 与 m 之间无 \b → 不命中 5xx 档 → 保持 unknown(误伤面不扩大)。
    assert.equal(classifyRunError('request took 523ms then failed with TypeError').code, 'unknown')
  })

  it('upstream_failed: ECONNRESET', () => {
    const r = classifyRunError('socket hang up: ECONNRESET')
    assert.equal(r.code, 'upstream_failed')
  })

  it('upstream_failed: ECONNREFUSED / EAI_AGAIN(审计 R1 补网络错误)', () => {
    assert.equal(classifyRunError('connect ECONNREFUSED 127.0.0.1:443').code, 'upstream_failed')
    assert.equal(classifyRunError('getaddrinfo EAI_AGAIN api.anthropic.com').code, 'upstream_failed')
  })

  it('upstream_failed: Codex chatgpt.com Responses websocket direct', () => {
    assert.equal(
      classifyRunError(
        'failed to connect to websocket: IO error: Network unreachable (os error 101), url: wss://chatgpt.com/backend-api/codex/responses',
      ).code,
      'upstream_failed',
    )
    assert.equal(
      classifyRunError('CODEX_CHATGPT_WS_DIRECT: Codex Responses websocket bypassed loopback relay').code,
      'upstream_failed',
    )
  })

  it('upstream_failed: ACCOUNT_POOL_BUSY', () => {
    // "all accounts busy" 里的 "busy" 不带前置 "model" → 不误判 model_capacity,
    // 仍归 upstream(词族边界回归)。
    const r = classifyRunError('ACCOUNT_POOL_BUSY: all accounts busy')
    assert.equal(r.code, 'upstream_failed')
  })

  it('auth_error: 401 / unauthorized / invalid api key / AUTH_ERROR 词族', () => {
    assert.equal(
      classifyRunError('API Error: 401 {"error":{"type":"authentication_error","message":"invalid x-api-key"}}').code,
      'auth_error',
    )
    assert.equal(classifyRunError('401 Unauthorized from upstream').code, 'auth_error')
    assert.equal(classifyRunError('invalid api key provided').code, 'auth_error')
    assert.equal(classifyRunError('AUTH_ERROR: credential rejected').code, 'auth_error')
    assert.equal(
      classifyRunError('invalid api key provided').message,
      classifiedMessageForCode('auth_error'),
    )
  })

  it('auth_error 词族刻意窄:511 Network Authentication Required 仍归 upstream', () => {
    assert.equal(
      classifyRunError('gateway said 511 Network Authentication Required').code,
      'upstream_failed',
    )
  })

  it('OCV5-780: Claude Code synthetic verification_required / account / login blocks classify as non-recoverable auth_error', () => {
    for (const raw of [
      "API Error: Your account can't receive replies from Claude right now. You can find the next step in the Anthropic Verification Portal: https://portal.anthropic.com/verify?org=6d4224c6-68b1-48ee-964d-0268130d4f10",
      'CC_ACCOUNT_VERIFICATION_REQUIRED',
      'CC_AUTH_ERROR',
      'verification_required',
      'Login expired · Please run /login',
      'API Error: {"type":"error","error":{"type":"authentication_failed","message":"token expired"}}',
    ]) {
      const cls = classifyRunError(raw)
      assert.equal(cls.code, 'auth_error', raw)
      assert.equal(supportsAutomaticTurnRecovery(cls.code), false, raw)
      const frame = _buildEngineErrorFrame(
        { sessionKey: 'sk', channel: 'webchat', peer: { id: 'u3', kind: 'dm' } },
        { kind: 'error', error: raw },
      )
      assert.equal(frame.code, 'auth_error', raw)
      assert.equal(_tapeErrorCodeForGenericFailure(raw), 'auth_error', raw)
    }
    // Non-auth synthetic command output or 511 must NOT become auth_error
    assert.equal(classifyRunError('gateway said 511 Network Authentication Required').code, 'upstream_failed')
  })

  it('model_not_available: grok route expired (bare + JSON wrap)', () => {
    const bare =
      'Internal error: {"message":"API error (status 404 Not Found): grok route expired","http_status":404}'
    const wrapped = JSON.stringify({
      subtype: 'error_during_execution',
      result: bare,
    })
    for (const raw of [bare, wrapped, 'API error (status 404 Not Found): grok route expired']) {
      const r = classifyRunError(raw)
      assert.equal(r.code, 'model_not_available', raw)
      assert.equal(r.message, '当前模型不可用，请切换模型后再试')
    }
  })

  it('OCV5-407: Codex at-capacity + try a different model is model_capacity (bare + JSON wrap)', () => {
    // Exact production text (commercial uid 4, dispatch 2e11133a, 2026-10-13).
    const bare = 'Selected model is at capacity. Please try a different model.'
    const wrapped = JSON.stringify({
      subtype: 'error_during_execution',
      result: bare,
    })
    for (const raw of [bare, wrapped, `[turn failed: ${bare}]`]) {
      const r = classifyRunError(raw)
      assert.equal(r.code, 'model_capacity', raw)
      assert.equal(r.message, '模型繁忙，请稍后重试或切换模型')
    }
  })

  it('OCV5-407: any capacity word keeps try a different model on model_capacity', () => {
    for (const raw of [
      'The model is overloaded. Please try a different model.',
      'API Error: 529 Please try a different model',
      'Model is busy right now, try a different model.',
      'Capacity limit exceeded; try a different model.',
    ]) {
      assert.equal(classifyRunError(raw).code, 'model_capacity', raw)
    }
  })

  it('model_not_available: try a different model without capacity wording stays deterministic', () => {
    const bare = 'This model has been retired. Please try a different model.'
    const wrapped = JSON.stringify({
      subtype: 'error_during_execution',
      result: bare,
    })
    for (const raw of [bare, wrapped]) {
      const r = classifyRunError(raw)
      assert.equal(r.code, 'model_not_available', raw)
      assert.equal(r.message, '当前模型不可用，请切换模型后再试')
    }
  })

  it('ordinary at-capacity without "try a different model" stays model_capacity', () => {
    const raw =
      'The model is currently at capacity due to high demand. Please try again in a few minutes, or use a higher service tier'
    assert.equal(classifyRunError(raw).code, 'model_capacity')
  })

  it('model_not_available: MOONSHOT_NOT_CONFIGURED (bare + JSON wrap)', () => {
    const bare = 'API Error: 503 MOONSHOT_NOT_CONFIGURED'
    const wrapped = JSON.stringify({
      subtype: 'error_during_execution',
      result:
        'API Error: 503 {"error":{"code":"MOONSHOT_NOT_CONFIGURED","message":"moonshot upstream not configured"}}',
    })
    for (const raw of [bare, wrapped]) {
      const r = classifyRunError(raw)
      assert.equal(r.code, 'model_not_available', raw)
      assert.equal(r.message, '当前模型不可用，请切换模型后再试')
    }
  })

  it('generic 503 without MOONSHOT_NOT_CONFIGURED stays upstream_failed', () => {
    assert.equal(classifyRunError('API Error: 503 Service Unavailable').code, 'upstream_failed')
  })

  it('CURSOR_SAND_BOX_* [non-retryable] classification is unchanged (OCV5-252 regression)', () => {
    // These markers only stop CCB's in-request loop; turn-level class must
    // stay the 2026-09-09 mapping. Do not let new rules steal them.
    assert.equal(
      classifyRunError('CURSOR_SAND_BOX_NOT_RUNNING [non-retryable]').code,
      'upstream_failed',
    )
    assert.equal(
      classifyRunError('CURSOR_SAND_BOX_BUSY [non-retryable]').code,
      'model_capacity',
    )
    assert.equal(
      classifyRunError('CURSOR_SAND_BOX_CONTROL_FAILED [non-retryable]').code,
      'upstream_failed',
    )
  })

  it('model_capacity: overloaded', () => {
    assert.equal(classifyRunError('model is overloaded').code, 'model_capacity')
  })

  it('model_capacity: model ... busy', () => {
    assert.equal(
      classifyRunError('The model is currently busy, retry shortly').code,
      'model_capacity',
    )
  })

  it('model_capacity: capacity limit exceeded', () => {
    assert.equal(classifyRunError('capacity limit exceeded for this deployment').code, 'model_capacity')
  })

  it('model_capacity 优先于 upstream:529 Overloaded', () => {
    // Anthropic 529 "Overloaded" 串含 overloaded → 命中容量档(排在 upstream 之前)。
    assert.equal(
      classifyRunError('529 {"type":"error","error":{"type":"overloaded_error"}}').code,
      'model_capacity',
    )
  })

  it('裸 529 → model_capacity(审计 R1:Anthropic 529=overloaded,容量语义)', () => {
    // 审计 R1 改判:529 是 Anthropic overloaded 状态码,语义=容量满载(可重试/
    // 可换模型),故显式命中容量档(排在通用 5xx upstream 之前),不再落 unknown。
    assert.equal(classifyRunError('HTTP 529 returned by gateway').code, 'model_capacity')
    // 与词族命中同码时 message 一致。
    assert.equal(
      classifyRunError('HTTP 529 returned by gateway').message,
      classifiedMessageForCode('model_capacity'),
    )
  })

  it('upstream_timeout: 识别上游超时词族并保留 antigravity 观测失败优先', () => {
    for (const raw of [
      'UPSTREAM_TIMEOUT: provider did not respond',
      'connect ETIMEDOUT 10.0.0.1:443',
      '504 Gateway Timeout',
      'Request timed out after 30s',
      'UND_ERR_HEADERS_TIMEOUT',
      'context deadline exceeded',
    ]) {
      const r = classifyRunError(raw)
      assert.equal(r.code, 'upstream_timeout', raw)
      assert.equal(r.message, classifiedMessageForCode('upstream_timeout'))
    }
  })

  it('network_error: 识别高确定性网络传输故障且不破坏既有 upstream_failed 回归集', () => {
    for (const raw of [
      'NETWORK_ERROR: link interrupted',
      'getaddrinfo ENOTFOUND api.anthropic.com',
      'TypeError: fetch failed',
      'write EPIPE',
      'socket hang up',
      'TLS handshake failed',
    ]) {
      const r = classifyRunError(raw)
      assert.equal(r.code, 'network_error', raw)
      assert.equal(r.message, classifiedMessageForCode('network_error'))
    }
  })

  it('classifiedMessageForCode 与 PATTERNS 同源(无平行文案表)', () => {
    assert.equal(classifiedMessageForCode('model_capacity'), '模型繁忙，请稍后重试或切换模型')
    assert.equal(classifiedMessageForCode('rate_limited'), '请求暂时较多，请稍后再试')
    assert.equal(classifiedMessageForCode('insufficient_credits'), '积分已耗尽，请充值')
    // 不绑定具体厂商(E7):同一分类被 CCB/Codex/多提供商路径共用。
    assert.equal(classifiedMessageForCode('upstream_failed'), '模型服务上游暂时异常，请稍后重试')
    assert.equal(classifiedMessageForCode('upstream_timeout'), '模型响应超时，请稍后重试')
    assert.equal(classifiedMessageForCode('network_error'), '网络波动导致本轮中断，请检查连接后重试')
    assert.equal(classifiedMessageForCode('auth_error'), '模型服务认证失败，请重新登录或检查凭据后重试')
    assert.equal(classifiedMessageForCode('model_not_available'), '当前模型不可用，请切换模型后再试')
    // classifyRunError 命中同码时,message 与 classifiedMessageForCode 完全一致。
    assert.equal(
      classifyRunError('model is overloaded').message,
      classifiedMessageForCode('model_capacity'),
    )
  })

  it('confirmed Box egress failure keeps the shared model-unavailable message and switch action', () => {
    const failure = classifyRunError('API Error: 409 {"error":{"code":"BOX_EGRESS_NOT_CONFIGURED"}}')
    assert.equal(failure.code, 'model_not_available')
    assert.equal(failure.message, classifiedMessageForCode('model_not_available'))
  })

  it('unknown: 普通运行时错误', () => {
    const r = classifyRunError('TypeError: Cannot read property foo of undefined')
    assert.equal(r.code, 'unknown')
    assert.equal(r.message, '')
  })

  it('legacy OC_ERRORCLASSIFY_JEV_SHADOW env var is safely ignored as a no-op (OCV5-829)', () => {
    const prevFlag = process.env.OC_ERRORCLASSIFY_JEV_SHADOW
    const prevKey = process.env.OC_JEV_API_KEY
    process.env.OC_ERRORCLASSIFY_JEV_SHADOW = '1'
    process.env.OC_JEV_API_KEY = 'legacy-unused-key'
    try {
      const r = classifyRunError('TypeError: unrecognized error under retired shadow env')
      assert.equal(r.code, 'unknown')
      assert.equal(r.message, '')
    } finally {
      if (prevFlag === undefined) delete process.env.OC_ERRORCLASSIFY_JEV_SHADOW
      else process.env.OC_ERRORCLASSIFY_JEV_SHADOW = prevFlag
      if (prevKey === undefined) delete process.env.OC_JEV_API_KEY
      else process.env.OC_JEV_API_KEY = prevKey
    }
  })

  it('unknown: 空 / null / undefined', () => {
    assert.equal(classifyRunError('').code, 'unknown')
    assert.equal(classifyRunError(null).code, 'unknown')
    assert.equal(classifyRunError(undefined).code, 'unknown')
  })

  it('insufficient_credits 优先级高于 unknown', () => {
    // 同时包含的字符串以最先匹配的为准 —— PATTERNS 顺序定义优先级
    const r = classifyRunError('something something INSUFFICIENT_CREDITS something')
    assert.equal(r.code, 'insufficient_credits')
  })

  it('delegate output: API Error 402 is treated as a failed delegation', () => {
    const r = classifyDelegateOutputError(
      'API Error: 402 {"error":{"code":"INSUFFICIENT_CREDITS","message":"insufficient credits: balance=284 required=293"}}',
    )
    assert.ok(r)
    assert.equal(r.code, 'insufficient_credits')
    assert.equal(r.message, '积分已耗尽，请充值')
  })

  it('delegate output: API Error 400 BAD_BODY is treated as bad_request', () => {
    const r = classifyDelegateOutputError(
      'API Error: 400 {"error":{"code":"BAD_BODY","message":"invalid request body"}}',
    )
    assert.ok(r)
    assert.equal(r.code, 'bad_request')
    assert.equal(r.message, '子 agent 请求体无效，请降低思考深度或稍后重试')
  })

  it('delegate output: ordinary prose mentioning API Error is not classified', () => {
    assert.equal(classifyDelegateOutputError('请在文档里解释 API Error 这个概念'), null)
  })

  it('OCV5-1132: remote node/lane capacity exhaustion maps to model_capacity with readable Chinese copy and preserves failure code', () => {
    for (const raw of [
      'REMOTE_NODE_PROFILE_CAPACITY_EXHAUSTED',
      'REMOTE_NODE_PROFILE_CAPACITY_EXHAUSTED: 当前远端执行节点并发槽位已满（上限 8），请稍后重试或切换其他模型',
      'REMOTE_LANE_CAPACITY_EXHAUSTED',
    ]) {
      const classified = classifyRunError(raw)
      assert.equal(classified.code, 'model_capacity')
      assert.match(classified.message, /并发槽位已满/)
    }
    const memClassified = classifyRunError('REMOTE_NODE_MEMORY_EXHAUSTED')
    assert.equal(memClassified.code, 'model_capacity')
    assert.match(memClassified.message, /资源紧张/)

    assert.equal(
      extractTurnFailureCode('REMOTE_NODE_PROFILE_CAPACITY_EXHAUSTED'),
      'REMOTE_NODE_PROFILE_CAPACITY_EXHAUSTED',
    )
    assert.equal(
      extractTurnFailureCode('REMOTE_LANE_CAPACITY_EXHAUSTED'),
      'REMOTE_LANE_CAPACITY_EXHAUSTED',
    )
    assert.equal(
      extractTurnFailureCode('REMOTE_NODE_MEMORY_EXHAUSTED'),
      'REMOTE_NODE_MEMORY_EXHAUSTED',
    )
    assert.equal(
      extractTurnFailureCode('REMOTE_NODE_TASKS_EXHAUSTED'),
      'REMOTE_NODE_TASKS_EXHAUSTED',
    )
  })

  it('Google AI Ultra / Gemini high-demand transient overload classifies as model_capacity', () => {
    const raw =
      'gemini-4-neon is currently experiencing high demand, spikes in demand are usually temporary. Please try again later.'
    const cls = classifyRunError(raw)
    assert.equal(cls.code, 'model_capacity')
    assert.match(cls.message, /模型繁忙/)
    assert.equal(supportsAutomaticTurnRecovery(cls.code), true)
  })

  it('OCV5-1347: Codex unsupported/modelNotFound errors map deterministically to model_not_available', () => {
    const prodMsg =
      "The 'gpt-6.3-astra-400k' model is not supported when using Codex with a ChatGPT account."
    const variants = [
      prodMsg,
      JSON.stringify({ subtype: 'error_during_execution', result: prodMsg }),
      'The "gpt-6.3-astra-400k" model is not supported when using Codex with a ChatGPT account.',
      JSON.stringify({
        subtype: 'error_during_execution',
        result: 'The "gpt-6.3-astra-400k" model is not supported when using Codex with a ChatGPT account.',
      }),
      "The model 'gpt-6.3-astra-400k' is not supported for this account.",
      'This model is not supported when using Codex.',
      'API Error: 400 {"error":{"message":"The model does not exist","type":"invalid_request_error","code":"model_not_found"}}',
      '{"errMsg":"upstream error","codexErrorInfo":"modelNotFound"}',
      JSON.stringify({
        subtype: 'error_during_execution',
        result: '{"errMsg":"model unsupported","codexErrorInfo":"modelNotFound"}',
      }),
      '{"errMsg":"opaque","codexErrorInfo":{"modelNotFound":{"model":"gpt-6.3-astra-400k"}}}',
      '{"errMsg":"opaque","codexErrorInfo":{"type":"modelNotFound"}}',
    ]
    for (const raw of variants) {
      const cls = classifyRunError(raw)
      assert.equal(cls.code, 'model_not_available', raw)
      assert.equal(cls.message, classifiedMessageForCode('model_not_available'), raw)
      assert.equal(supportsAutomaticTurnRecovery(cls.code), false, raw)
      assert.equal(_tapeErrorCodeForGenericFailure(raw), 'model_not_available', raw)
      const frame = _buildEngineErrorFrame(
        { sessionKey: 'sk', channel: 'webchat', peer: { id: 'u3', kind: 'dm' } },
        { kind: 'error', error: raw },
      )
      assert.equal(frame.code, 'model_not_available', raw)
    }
  })

  it('OCV5-1347: classifyCodexErrorInfo & classifyCodexTurnError handle structured modelNotFound regardless of errMsg', () => {
    for (const info of [
      'modelNotFound',
      'model_not_found',
      'MODEL_NOT_FOUND',
      'modelnotfound',
      { modelNotFound: { model: 'gpt-6.3-astra-400k' } },
      { modelNotFound: null },
      { type: 'modelNotFound' },
      { kind: 'model_not_found' },
      { code: 'modelNotFound' },
    ]) {
      assert.equal(classifyCodexErrorInfo(info), 'model_not_available')
      assert.equal(classifyCodexTurnError('当前账号不支持该模型', info), 'model_not_available')
      assert.equal(classifyCodexTurnError('API Error: 503 Service Unavailable', info), 'model_not_available')
      assert.equal(classifyCodexTurnError(undefined, info), 'model_not_available')
    }
  })

  it('OCV5-1347: negative regressions keep capacity, generic 503, other codexErrorInfo, and non-model unsupported text unchanged', () => {
    assert.equal(
      classifyRunError('Selected model is at capacity. Please try a different model.').code,
      'model_capacity',
    )
    assert.equal(
      classifyRunError("The 'gpt-6.3-astra-400k' model is not supported right now because it is at capacity.").code,
      'model_capacity',
    )
    assert.equal(
      classifyRunError('Permission prompts are not supported in headless webchat sessions').code,
      'unknown',
    )
    for (const info of ['other', { httpConnectionFailed: { httpStatusCode: 503 } }, { modelNotFound: false }, null, undefined]) {
      assert.equal(classifyCodexErrorInfo(info), undefined)
    }
    assert.equal(classifyCodexTurnError('API Error: 503 Service Unavailable', 'other'), 'upstream_failed')
    assert.equal(
      classifyCodexTurnError('Selected model is at capacity. Please try a different model.', 'other'),
      'model_capacity',
    )
    assert.equal(classifyCodexTurnError('some weird failure', 'other'), undefined)
  })

  it('OCV5-1371: Codex usageLimitExceeded & hit-your-usage-limit variants map to rate_limited', () => {
    const unicodeProdMsg =
      'You’ve hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit https://chatgpt.com/codex/settings/usage to purchase more credits or try again at 9:42 PM.'
    const variants = [
      unicodeProdMsg,
      JSON.stringify({ subtype: 'error_during_execution', result: unicodeProdMsg }),
      "You've hit your usage limit. Please try again later.",
      'usage_limit_reached',
      'usage_limit_exceeded',
      'usageLimitExceeded',
      'Usage limit reached for this account',
      'Usage limit exceeded',
      '{"errMsg":"opaque","codexErrorInfo":"usageLimitExceeded"}',
    ]
    for (const raw of variants) {
      const cls = classifyRunError(raw)
      assert.equal(cls.code, 'rate_limited', raw)
      assert.equal(cls.message, classifiedMessageForCode('rate_limited'), raw)
      assert.equal(_tapeErrorCodeForGenericFailure(raw), 'rate_limited', raw)
      const frame = _buildEngineErrorFrame(
        { sessionKey: 'sk', channel: 'webchat', peer: { id: 'u3', kind: 'dm' } },
        { kind: 'error', error: raw },
      )
      assert.equal(frame.code, 'rate_limited', raw)
    }
  })

  it('OCV5-1371: classifyCodexErrorInfo / classifyCodexTurnError / isCodexUsageLimitError handle structured usageLimit tags', () => {
    for (const info of [
      'usageLimitExceeded',
      'usage_limit_exceeded',
      'USAGE_LIMIT_EXCEEDED',
      'usage_limit_reached',
      'usageLimitReached',
      { usageLimitExceeded: {} },
      { usageLimitExceeded: null },
      { usage_limit_reached: true },
      { usage_limit_exceeded: { resetsAt: 1734500000 } },
      { type: 'usageLimitExceeded' },
      { kind: 'usage_limit_exceeded' },
      { code: 'usage_limit_reached' },
    ]) {
      assert.equal(classifyCodexErrorInfo(info), 'rate_limited')
      assert.equal(classifyCodexTurnError('当前账号已触顶', info), 'rate_limited')
      assert.equal(classifyCodexTurnError(undefined, info), 'rate_limited')
      assert.equal(isCodexUsageLimitError('当前账号已触顶', info), true)
    }

    assert.equal(isCodexUsageLimitError('You’ve hit your usage limit.', 'other'), true)
    assert.equal(isCodexUsageLimitError('usage_limit_reached', undefined), true)
    // Negative regressions
    assert.equal(classifyCodexErrorInfo({ usageLimitExceeded: false }), undefined)
    assert.equal(isCodexUsageLimitError('429 Too Many Requests', 'other'), false)
    assert.equal(isCodexUsageLimitError('Selected model is at capacity.', 'other'), false)
    assert.equal(isCodexUsageLimitError('You’ve hit your usage limit.', 'modelNotFound'), false)
  })

  it('OCV5-1412: extractTurnFailureCode preserves SYSTEM_INTERRUPT, REMOTE_DISALLOWED_ITEM, REMOTE_CATALOG_DRIFT_ON_LANE and aligns DISPATCH_NOT_ACCEPTED', () => {
    assert.equal(extractTurnFailureCode('SYSTEM_INTERRUPT'), 'SYSTEM_INTERRUPT')
    assert.equal(
      extractTurnFailureCode({ errorCode: 'SYSTEM_INTERRUPT', errorDetail: '本轮因系统调度中断。' }),
      'SYSTEM_INTERRUPT',
    )
    assert.equal(extractTurnFailureCode('REMOTE_DISALLOWED_ITEM'), 'REMOTE_DISALLOWED_ITEM')
    assert.equal(
      extractTurnFailureCode('REMOTE_DISALLOWED_ITEM: non_ocbridge_tool_call'),
      'REMOTE_DISALLOWED_ITEM',
    )
    assert.equal(extractTurnFailureCode('REMOTE_CATALOG_DRIFT_ON_LANE'), 'REMOTE_CATALOG_DRIFT_ON_LANE')
    assert.equal(extractTurnFailureCode('DISPATCH_NOT_ACCEPTED'), 'DURABLE_DISPATCH_UNAVAILABLE')
  })
})
