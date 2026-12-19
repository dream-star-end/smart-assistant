/**
 * 契约锚 — gateway 侧一切 turn 级错误码必须 ∈ protocol turnErrorTaxonomy(唯一
 * 权威语义表)。三处 key 集合靠本测试同源,不靠 import 同一份文案:
 *   1. classifyRunError 的产出码(provider 原文粗分类);
 *   2. wire OutboundError.code 枚举(前端按码渲染红卡 + CTA);
 *   3. tape _errorCode 新写入的小写语义码(回看/遥测细分);
 *   4. legacy 大写控制码经 normalizeTurnErrorCode 归一后仍是已知语义码。
 *
 * 新增错误码时,若忘了同步加进 protocol TURN_ERROR_TAXONOMY,本测试即红。
 *
 * Run: npx tsx --test packages/gateway/src/__tests__/turnErrorTaxonomyContract.test.ts
 */
import * as assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { Value } from '@sinclair/typebox/value'
import {
  OutboundError,
  isKnownTurnErrorCode,
  normalizeTurnErrorCode,
} from '@openclaude/protocol'
import { classifyDelegateOutputError, classifyRunError } from '../errorClassify.js'
import { _wireTerminalCodeForTape } from '../session/sessionUtils.js'
import { _tapeErrorCodeForGenericFailure } from '../sessionManager.js'
import { ALLOWED_TURN_FAILURE_CODES } from '../turnFailureCodeExtractor.js'
import { _buildEngineErrorFrame } from '../turnFrames.js'
import { readClassifiedErrorCodes } from './helpers/classifiedErrorCodes.js'

/** 用代表性错误串驱动 classifyRunError,收集所有非 unknown 产出码(行为断言,
 *  不读源码正则)。每类各喂一条已知命中该码的串。 */
const CLASSIFY_SAMPLES: Array<{ input: string; code: string }> = [
  { input: 'timeout waiting for cascade to start running', code: 'antigravity_start_observation_failed' },
  { input: 'Request too large (max 20MB). Try with a smaller file.', code: 'request_too_large' },
  { input: '本轮资料未能完整处理，文件和对话均已保留。', code: 'request_too_large' },
  {
    input:
      'API Error: 409 {"error":{"code":"MODEL_CONFIG_CHANGED_RETRY_TURN","message":"model configuration changed, please retry in a new turn"}}',
    code: 'model_config_changed_retry_turn',
  },
  { input: '402 INSUFFICIENT_CREDITS: balance=1 required=9', code: 'insufficient_credits' },
  { input: '429 Too Many Requests', code: 'rate_limited' },
  { input: 'model is overloaded', code: 'model_capacity' },
  { input: 'Selected model is at capacity. Please try a different model.', code: 'model_capacity' },
  { input: 'This model has been retired. Please try a different model.', code: 'model_not_available' },
  { input: 'Anthropic returned 502 Bad Gateway', code: 'upstream_failed' },
  { input: 'Request timed out after 30s (UPSTREAM_TIMEOUT)', code: 'upstream_timeout' },
  { input: 'getaddrinfo ENOTFOUND api.anthropic.com', code: 'network_error' },
  {
    input: "prompt is too long: ran out of room in the model's context window",
    code: 'context_too_long',
  },
  {
    input: 'API Error: 400 {"error":{"code":"INVALID_REQUEST","message":"upstream rejected the request"}}',
    code: 'bad_request',
  },
  {
    input: 'API Error: 401 {"error":{"type":"authentication_error","message":"invalid x-api-key"}}',
    code: 'auth_error',
  },
  {
    input: 'agent executor error: generating and executing: request failed: Post \"http://127.0.0.1:18789/internal/v5/antigravity-relay/route/<route>/v1internal:streamGenerateContent?alt=sse\": oauth2: token expired and refresh token is not set',
    code: 'platform_credential_expired',
  },
  {
    input: 'API Error: 409 {"error":{"code":"BOX_CAPACITY_HELD","message":"Box slot busy"}}',
    code: 'box_capacity_held',
  },
]

/** Delegate-specific input shapes that still share the ClassifiedErrorCode
 * value domain. BAD_BODY keeps its more actionable sub-agent copy. */
const DELEGATE_ONLY_SAMPLES: Array<{ input: string; code: string }> = [
  {
    input: 'API Error: 400 {"error":{"code":"BAD_BODY","message":"invalid request body"}}',
    code: 'bad_request',
  },
]

// ── 覆盖率权威:errorClassify 声明的产出码全集(不再手工维护第二份清单)────────
//
// 2026-07-26 门禁审计:本文件原来只手工列 4 条样例,却用全称措辞断言"**所有**非
// unknown 产出码 ∈ TURN_ERROR_TAXONOMY" —— 实现只遍历自己列的那 4 条,
// context_too_long / bad_request 从没被任何一条断言碰过(它们恰好是"上下文超长自动
// 重建历史"和"子 agent 请求体无效"两条用户可见 UX 分支的码)。
//
// 值域派生收口在 helpers/classifiedErrorCodes.ts(与 terminalErrorSurfaceMatrix 共用
// 同一份权威,避免两个门各自解析出两套"全集")。锚点失效时该 helper 抛错,不会静默
// 退化成空集。
const DECLARED_PRODUCED_CODES: readonly string[] = (await readClassifiedErrorCodes()).allCodes

describe('turnErrorTaxonomy 契约 — 产出码覆盖率(全集派生,漏一个即红)', () => {
  it('锚点有效:派生出的码集合包含已知核心码且数量合理', () => {
    // 锚点/正则若被未来的声明改写悄悄打空,这条先炸,避免覆盖率门静默降为 0 条。
    for (const core of ['insufficient_credits', 'rate_limited', 'bad_request']) {
      assert.ok(
        DECLARED_PRODUCED_CODES.includes(core),
        `派生码集合缺少核心码 ${core}(锚点已失效)`,
      )
    }
    assert.ok(
      DECLARED_PRODUCED_CODES.length >= 6,
      `派生的非 unknown 产出码只有 ${DECLARED_PRODUCED_CODES.length} 个,锚点可能已失效`,
    )
  })

  it('每个声明的产出码都有代表串(新增码必须补样例,否则红)', () => {
    const covered = new Set([
      ...CLASSIFY_SAMPLES.map((s) => s.code),
      ...DELEGATE_ONLY_SAMPLES.map((s) => s.code),
    ])
    const uncovered = DECLARED_PRODUCED_CODES.filter((code) => !covered.has(code))
    assert.deepEqual(
      uncovered,
      [],
      `errorClassify 声明能产出但本测试无任何代表串的码:${uncovered.join(', ')};` +
        '修法=在 CLASSIFY_SAMPLES(classifyRunError 可命中)或 DELEGATE_ONLY_SAMPLES ' +
        '补一条真实命中该码的错误串。没有样例 = 该码的 taxonomy/UX 语义从未被任何门校验。',
    )
    // 反向:样例集不许出现声明之外的幽灵码(否则覆盖率是假的)。
    const ghosts = [...covered].filter((code) => !DECLARED_PRODUCED_CODES.includes(code))
    assert.deepEqual(ghosts, [], `样例集里的码不在 errorClassify 声明值域内:${ghosts.join(', ')}`)
  })

  it('每个声明的产出码 ∈ TURN_ERROR_TAXONOMY(全集,不只样例)', () => {
    for (const code of DECLARED_PRODUCED_CODES) {
      assert.ok(
        isKnownTurnErrorCode(code),
        `errorClassify 产出码 ${code} 不在 protocol TURN_ERROR_TAXONOMY —— ` +
          '前端按码渲染红卡/CTA 会落到 unknown 分支',
      )
    }
  })

  it('delegate 面代表串真的命中预期码(driver 有效)', () => {
    for (const s of DELEGATE_ONLY_SAMPLES) {
      const out = classifyDelegateOutputError(s.input)
      assert.equal(out?.code, s.code, `delegate sample: ${s.input}`)
    }
  })
})

describe('turnErrorTaxonomy 契约 — classifyRunError 产出码', () => {
  it('每个代表串真的命中预期码(锚定驱动集有效)', () => {
    for (const s of CLASSIFY_SAMPLES) {
      assert.equal(classifyRunError(s.input).code, s.code, `sample: ${s.input}`)
    }
  })

  it('所有非 unknown 产出码 ∈ TURN_ERROR_TAXONOMY', () => {
    for (const s of CLASSIFY_SAMPLES) {
      const { code } = classifyRunError(s.input)
      assert.ok(isKnownTurnErrorCode(code), `classify code 不在 taxonomy: ${code}`)
    }
  })

  it("unknown 不进 taxonomy(caller 压成 upstream_failed 后才上 wire)", () => {
    assert.equal(classifyRunError('TypeError: boom').code, 'unknown')
    assert.equal(isKnownTurnErrorCode('unknown'), false)
    assert.equal(isKnownTurnErrorCode('upstream_failed'), true)
  })
})

describe('turnErrorTaxonomy 契约 — wire OutboundError.code 枚举', () => {
  it('OutboundError.code 每个字面量 ∈ TURN_ERROR_TAXONOMY', () => {
    const wireCodes = (OutboundError as any).properties.code.anyOf.map(
      (s: { const: string }) => s.const,
    ) as string[]
    assert.ok(wireCodes.length >= 4, 'wire 枚举应至少 4 个码')
    for (const code of wireCodes) {
      assert.ok(isKnownTurnErrorCode(code), `wire code 不在 taxonomy: ${code}`)
    }
    // model_capacity 是本批新增 wire 码,显式钉死其在枚举里(防被摘掉)。
    assert.ok(wireCodes.includes('model_capacity'))
    assert.ok(wireCodes.includes('model_config_changed_retry_turn'))
    assert.ok(wireCodes.includes('model_not_available'))
    assert.ok(wireCodes.includes('user_cancelled'))
    // E4 — gateway 权威终态透传码 + E6 持久化降级码,钉死在 wire 枚举里。
    for (const code of [
      'upstream_timeout',
      'network_error',
      'runner_crashed',
      'service_restart',
      'engine_error',
      'auth_error',
      'antigravity_start_observation_failed',
      'platform_credential_expired',
      'box_capacity_held',
      'session_persist_unavailable',
      'new_session_required',
    ]) {
      assert.ok(wireCodes.includes(code), `wire 枚举缺 ${code}`)
    }
  })
})

describe('turnErrorTaxonomy 契约 — tape 新写入语义码', () => {
  it('generic 失败细分出的小写语义码 ∈ taxonomy', () => {
    // 驱动真实 tape 细分函数(不复制其逻辑),命中的语义码必须都是已知码。
    for (const s of CLASSIFY_SAMPLES) {
      const tapeCode = _tapeErrorCodeForGenericFailure(s.input)
      assert.equal(tapeCode, s.code)
      assert.ok(isKnownTurnErrorCode(tapeCode), `tape code 不在 taxonomy: ${tapeCode}`)
    }
  })

  it("unknown 明细保持大写 'ENGINE_ERROR'(值域不变,归一后仍 known)", () => {
    const tapeCode = _tapeErrorCodeForGenericFailure('TypeError: boom')
    assert.equal(tapeCode, 'ENGINE_ERROR')
    assert.ok(isKnownTurnErrorCode(normalizeTurnErrorCode(tapeCode)))
  })
})

describe('turnErrorTaxonomy 契约 — 免单码不得进 errorClass 细分路径(审计 R9)', () => {
  // 来源:commercial internalTurnWaive.ts —— 按大写 tape `_errorCode` 精确匹配的
  // 自动免单集(LIVENESS_TIMEOUT/IDLE_TIMEOUT/NO_RESPONSE/PHANTOM_TURN)。硬编码
  // 在此(不跨包 import commercial),用途是防未来把这些码搬进 gateway 的
  // classifyRunError / errorClass 细分产出路径 —— 那会让"平台故障自动免单"与
  // "用户可见细分错误"两套语义落在同一码上打架(免单查询按大写精确匹配存量,
  // 细分路径按小写语义码派生 UX;两者归一后必须不相交)。
  const WAIVE_UPPERCASE_CODES = ['LIVENESS_TIMEOUT', 'IDLE_TIMEOUT', 'NO_RESPONSE', 'PHANTOM_TURN']

  it('细分路径产出的小写语义码集合与免单码归一后无交集', () => {
    // tape 新写入的小写语义码 = errorClass 细分路径能产出的全部非 unknown 码。
    // 用本文件的代表性驱动集 + 真实 tape 细分函数收集(不复制其正则)。
    const detailedLowerCodes = new Set<string>()
    for (const s of CLASSIFY_SAMPLES) {
      const cls = classifyRunError(s.input).code
      if (cls !== 'unknown') detailedLowerCodes.add(cls)
      const tapeCode = _tapeErrorCodeForGenericFailure(s.input)
      // 细分路径产出的**小写**语义码才算(大写 ENGINE_ERROR 兜底不属于细分,跳过)。
      if (tapeCode === tapeCode.toLowerCase()) detailedLowerCodes.add(tapeCode)
    }
    for (const raw of WAIVE_UPPERCASE_CODES) {
      const norm = normalizeTurnErrorCode(raw) // 归一到小写语义码
      assert.ok(
        !detailedLowerCodes.has(norm),
        `免单码 ${raw} 归一为 ${norm} 落入了 errorClass 细分产出集(会与免单查询抢语义)`,
      )
    }
  })
})

describe('turnErrorTaxonomy 契约 — legacy 大写控制码与 ALLOWED_TURN_FAILURE_CODES 全集归一 (OCV5-1180)', () => {
  const LEGACY_CODES = [
    'ENGINE_ERROR',
    'AUTH_ERROR',
    'MODEL_AUTHORITY_EXPIRED',
    'NO_RESPONSE',
    'PHANTOM_TURN',
    'IDLE_TIMEOUT',
    'LIVENESS_TIMEOUT',
    'TURN_LIMIT',
    'USER_CANCELLED',
    'SYSTEM_INTERRUPT',
    'REMOTE_DISALLOWED_ITEM',
    'REMOTE_CATALOG_DRIFT_ON_LANE',
  ]

  it('每个 legacy 大写码 normalizeTurnErrorCode 后 ∈ taxonomy 且 _wireTerminalCodeForTape 不退化为 undefined', () => {
    const routing = {
      sessionKey: 'agent:main:webchat:dm:tax-contract',
      channel: 'webchat',
      peer: { id: 'tax-contract', kind: 'dm' as const },
    }
    for (const raw of LEGACY_CODES) {
      const norm = normalizeTurnErrorCode(raw)
      assert.ok(
        isKnownTurnErrorCode(norm),
        `legacy ${raw} 归一到 ${norm} 不在 taxonomy`,
      )
      const wireCode = _wireTerminalCodeForTape(raw)
      assert.equal(wireCode, norm, `_wireTerminalCodeForTape(${raw}) 必须返回 ${norm}`)
      const frame = _buildEngineErrorFrame(routing, {
        kind: 'error',
        error: '内部诊断详情',
        errorCode: wireCode,
      })
      assert.equal(frame.code, norm)
      assert.ok(frame.message.trim().length > 0, `${raw} wire error frame 必须有非空中文文案`)
      assert.equal(Value.Check(OutboundError, frame), true, `OutboundError schema 校验失败: ${raw} -> ${norm}`)
    }
  })

  it('ALLOWED_TURN_FAILURE_CODES 全集 100% 归一为已知 TurnErrorCode 且保留远端并发满槽独立码', () => {
    assert.ok(ALLOWED_TURN_FAILURE_CODES.size >= 70)
    for (const raw of ALLOWED_TURN_FAILURE_CODES) {
      const norm = normalizeTurnErrorCode(raw)
      assert.equal(
        isKnownTurnErrorCode(norm),
        true,
        `ALLOWED_TURN_FAILURE_CODES 中的 ${raw} 归一后为 ${norm}，不在 TURN_ERROR_TAXONOMY`,
      )
      assert.equal(_wireTerminalCodeForTape(raw), norm)
    }
    assert.equal(
      normalizeTurnErrorCode('REMOTE_NODE_PROFILE_CAPACITY_EXHAUSTED'),
      'remote_node_profile_capacity_exhausted',
    )
    assert.equal(
      normalizeTurnErrorCode('REMOTE_LANE_CAPACITY_EXHAUSTED'),
      'remote_lane_capacity_exhausted',
    )
  })
})
