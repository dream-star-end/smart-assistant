/**
 * V3 S12e frame schema 测试 — 验证 traceId / clientTraceId 字段:
 *   1) 不带这俩字段的老 frame Value.Check 通过(向后兼容硬合同)
 *   2) 带合法 traceId / clientTraceId 通过
 *   3) 带非法值(bad-charset / too-short / too-long) Value.Check 拒
 *
 * 注意:Value.Check 用于 schema 测试,**不在**热路径上跑;运行时实际校验
 * 走 parseTraceIdCandidate(参见 ../traceId.ts 的设计动机)。
 */
import * as assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { Value } from '@sinclair/typebox/value'

import {
  InboundControlStop,
  InboundMessage,
  InboundPermissionResponse,
  OutboundCallUsage,
  OutboundCodexBilling,
  OutboundExternalEngineBilling,
  OutboundError,
  OutboundMessage,
  OutboundPermissionRequest,
  OutboundControlReceipt,
  ControlCancelModelSwitch,
  ControlPrepareModelSwitch,
  OutboundModelSwitchPrepared,
  OutboundTurnStatus,
  OutboundAck,
  SessionSnapshot,
  isClientMessageId,
  isControlId,
  isPersistedClientMessageId,
} from '../frames.js'
import { automaticRetryStatus } from '../automaticRetryStatus.js'

// 共用 fixture 构造器 —— 一处构造 base frame,后续 spread 覆盖单字段验各种 trace 输入
const peer = { id: 'p1', kind: 'dm' as const }

describe('additive delivery and recovery contracts', () => {
  it('accepts legacy ACKs and a separate container acceptance without admission', () => {
    assert.equal(Value.Check(OutboundAck, { type: 'outbound.ack', peer, clientMessageId: 'cm-1', admitted: true }), true)
    const accepted = { type: 'outbound.ack', peer, clientMessageId: 'cm-1', accepted: true }
    assert.equal(Value.Check(OutboundAck, accepted), true)
    assert.equal('admitted' in accepted, false)
    assert.equal(Value.Check(OutboundAck, { ...accepted, accepted: 'true' }), false)
  })
  it('preserves old snapshots and validates optional in-flight retry truth', () => {
    const snapshot = {
      v: 1, sessionId: 'session', dispatch: null, streamKey: null, lastFrameSeq: null, lastFrameAt: null,
      engineReady: null, turnStatus: null, reconcile: null, pendingPermissions: { items: [], completeness: 'complete' },
      usage: null, credits: null, frames: [], nextAfterSeq: 0, hasMore: false, gap: null, asOf: 1,
    }
    assert.equal(Value.Check(SessionSnapshot, snapshot), true)
    assert.equal(Value.Check(SessionSnapshot, { ...snapshot, recovery: null }), true)
    const recovery = { status: 'queued', attempt: 2, maxAttempts: 3, retryStatus: automaticRetryStatus('scheduled', 2, 3) }
    assert.equal(Value.Check(SessionSnapshot, { ...snapshot, recovery }), true)
    assert.equal(Value.Check(SessionSnapshot, { ...snapshot, recovery: { ...recovery, status: 'paused' } }), false)
    assert.equal(Value.Check(SessionSnapshot, { ...snapshot, recovery: { ...recovery, attempt: 0 } }), false)
  })
})

function baseInbound(): unknown {
  return {
    type: 'inbound.message',
    idempotencyKey: 'idem-1',
    channel: 'webchat',
    peer,
    content: { text: 'hi' },
    ts: 1714000000000,
  }
}

function baseOutboundMsg(): unknown {
  return {
    type: 'outbound.message',
    sessionKey: 'sess-1',
    channel: 'webchat',
    peer,
    blocks: [],
    isFinal: false,
  }
}

function baseOutboundError(): unknown {
  return {
    type: 'outbound.error',
    sessionKey: 'sess-1',
    channel: 'webchat',
    peer,
    code: 'upstream_failed',
    message: 'boom',
    isFinal: false,
  }
}

function baseOutboundCodexBilling(): unknown {
  return {
    type: 'outbound.codex_billing',
    sessionKey: 'sess-1',
    channel: 'webchat',
    peer,
    requestId: 'req-1',
    status: 'success',
    durationMs: 100,
  }
}

function baseOutboundExternalBilling(): unknown {
  return {
    type: 'outbound.external_engine_billing',
    sessionKey: 'sess-1', channel: 'webchat', peer,
    requestId: 'a'.repeat(32), engine: 'cursor', status: 'success', durationMs: 100,
  }
}

function baseOutboundPermissionRequest(): unknown {
  return {
    type: 'outbound.permission_request',
    sessionKey: 'sess-1',
    channel: 'webchat',
    peer,
    requestId: 'req-1',
    toolName: 'Bash',
  }
}

const VALID_TRACE = '0123456789abcdef0123456789abcdef' // 32 hex, 合法
const VALID_TRACE_SHORT = 'aaaaaaaaaaaaaaaa' // 16 chars 下边界
const VALID_TRACE_LONG = 'a'.repeat(64) // 64 chars 上边界
const BAD_TRACE_CHARSET = '../etc/passwd_abc' // 含 . /
const BAD_TRACE_SHORT = 'short' // 5 chars
const BAD_TRACE_LONG = 'a'.repeat(65) // 65 chars

describe('client message id contracts', () => {
  it('keeps new frame ids strict while persisted readers cover legacy colon ids', () => {
    assert.equal(isClientMessageId('a'.repeat(128)), true)
    assert.equal(isClientMessageId('cm:user:large'), false)
    assert.equal(isPersistedClientMessageId('a'.repeat(128)), true)
    assert.equal(isPersistedClientMessageId('cm:user:large'), true)
    assert.equal(isPersistedClientMessageId('a'.repeat(129)), false)
    assert.equal(isPersistedClientMessageId(`${'a'.repeat(80)}:x`), false)
  })

  it('binds Stop to an optional exact clientMessageId without breaking legacy frames', () => {
    const legacy = {
      type: 'inbound.control.stop',
      channel: 'webchat',
      peer,
      agentId: 'main',
    }
    assert.equal(Value.Check(InboundControlStop, legacy), true)
    assert.equal(Value.Check(InboundControlStop, {
      ...legacy,
      clientMessageId: 'm-stop-exact-1',
    }), true)
    assert.equal(Value.Check(InboundControlStop, {
      ...legacy,
      clientMessageId: 'bad:colon',
    }), false)
  })

  it('accepts stable control identities and rejects wire-unsafe values', () => {
    assert.equal(isControlId('ctrl.stop:session_1-2'), true)
    assert.equal(isControlId('bad/control'), false)
    const stop = {
      type: 'inbound.control.stop',
      controlId: 'ctrl-stop-1',
      channel: 'webchat',
      peer,
    }
    assert.equal(Value.Check(InboundControlStop, stop), true)
    assert.equal(Value.Check(InboundPermissionResponse, {
      type: 'inbound.permission_response',
      controlId: 'ctrl-permission-1',
      channel: 'webchat',
      peer,
      requestId: 'permission-1',
      behavior: 'allow',
    }), true)
    assert.equal(Value.Check(OutboundControlReceipt, {
      type: 'outbound.control.receipt',
      controlId: 'ctrl-stop-1',
      controlKind: 'stop',
      status: 'persisted',
      peer,
      clientMessageId: 'm-stop-exact-1',
    }), true)
  })
})

describe('InboundMessage schema', () => {
  it('accepts frame without traceId / clientTraceId (backward compat)', () => {
    assert.equal(Value.Check(InboundMessage, baseInbound()), true)
  })
  it('restricts personal chat snapshots to known pairs and never accepts a group inventory', () => {
    const valid = (context: unknown) =>
      Value.Check(InboundMessage, { ...(baseInbound() as object), _chatAppsContext: context })
    assert.equal(valid({ group: false, states: { qq: 'online', wechat: 'paused' } }), true)
    assert.equal(valid({ group: false, states: { qq: 'pending' } }), false)
    assert.equal(valid({ group: false, states: { qq: 'online' }, sender: 'raw-id' }), false)
    assert.equal(valid({ group: true, platform: 'wecom' }), true)
    assert.equal(valid({ group: true, platform: 'wecom', states: { qq: 'online' } }), false)
  })
  it('accepts only declared master workspace modes', () => {
    assert.equal(Value.Check(InboundMessage, {
      ...(baseInbound() as object),
      _workspaceMode: 'legacy',
    }), true)
    assert.equal(Value.Check(InboundMessage, {
      ...(baseInbound() as object),
      _workspaceMode: 'isolated_v1',
    }), true)
    assert.equal(Value.Check(InboundMessage, {
      ...(baseInbound() as object),
      _workspaceMode: 'isolated_v2',
    }), false)
  })
  it('accepts exact browser displayText alongside a different model prompt', () => {
    assert.equal(Value.Check(InboundMessage, {
      ...(baseInbound() as object),
      content: { text: '模型正文\n[附件提示]', displayText: '模型正文' },
    }), true)
  })
  it('accepts only the declared Cursor context tiers (300k / 1m) and stays optional', () => {
    assert.equal(Value.Check(InboundMessage, baseInbound()), true)
    assert.equal(Value.Check(InboundMessage, { ...(baseInbound() as object), contextTier: '300k' }), true)
    assert.equal(Value.Check(InboundMessage, { ...(baseInbound() as object), contextTier: '1m' }), true)
    assert.equal(Value.Check(InboundMessage, { ...(baseInbound() as object), contextTier: '1M' }), false)
    assert.equal(Value.Check(InboundMessage, { ...(baseInbound() as object), contextTier: '200k' }), false)
    assert.equal(Value.Check(InboundMessage, { ...(baseInbound() as object), contextTier: 1000000 }), false)
    assert.equal(Value.Check(InboundMessage, { ...(baseInbound() as object), contextTier: null }), false)
  })
  it('OCV5-434 / OCV5-798: serviceTier accepts fast, ultrafast, or explicit standard (null) only', () => {
    assert.equal(Value.Check(InboundMessage, { ...(baseInbound() as object), serviceTier: 'fast' }), true)
    assert.equal(Value.Check(InboundMessage, { ...(baseInbound() as object), serviceTier: 'ultrafast' }), true)
    assert.equal(Value.Check(InboundMessage, { ...(baseInbound() as object), serviceTier: null }), true)
    assert.equal(Value.Check(InboundMessage, baseInbound()), true)
    for (const bad of ['priority', 'default', 'standard', 'Fast', 'Ultrafast', 1, true]) {
      assert.equal(Value.Check(InboundMessage, { ...(baseInbound() as object), serviceTier: bad }), false)
    }
  })
  it('accepts complete retry lineage plus the rolling legacy first hop, and rejects partial lineage', () => {
    assert.equal(Value.Check(InboundMessage, {
      ...(baseInbound() as object),
      clientMessageId: 'm-recover-abc',
      content: {
        text: 'continue',
        recovery: {
          sourceClientMessageId: 'cm-source',
          mode: 'checkpoint',
          automatic: true,
          rootClientMessageId: 'cm-source',
          attempt: 2,
          max: 10,
        },
      },
    }), true)
    assert.equal(Value.Check(InboundMessage, {
      ...(baseInbound() as object),
      clientMessageId: 'm-recover-legacy',
      content: {
        text: 'continue',
        recovery: {
          sourceClientMessageId: 'cm-source',
          mode: 'checkpoint',
          automatic: true,
        },
      },
    }), true)
    assert.equal(Value.Check(InboundMessage, {
      ...(baseInbound() as object),
      clientMessageId: 'm-recover-abc',
      content: {
        text: 'continue',
        recovery: {
          sourceClientMessageId: 'cm-source',
          mode: 'checkpoint',
          automatic: true,
          rootClientMessageId: 'cm-source',
          attempt: 2,
        },
      },
    }), false)
  })
  it('accepts an exact reply snapshot and rejects malformed reply identities', () => {
    assert.equal(Value.Check(InboundMessage, {
      ...(baseInbound() as object),
      replyToId: 'assistant-1',
      content: {
        text: '请解释这一段',
        replyTo: {
          messageId: 'assistant-1',
          role: 'assistant',
          text: '完整历史回答',
        },
      },
    }), true)
    assert.equal(Value.Check(InboundMessage, {
      ...(baseInbound() as object),
      content: {
        text: 'bad role',
        replyTo: { messageId: 'assistant-1', role: 'tool', text: 'x' },
      },
    }), false)
    assert.equal(Value.Check(InboundMessage, {
      ...(baseInbound() as object),
      content: {
        text: 'bad id',
        replyTo: { messageId: 'line\nbreak', role: 'assistant', text: 'x' },
      },
    }), false)
  })
  it('accepts valid clientTraceId', () => {
    assert.equal(
      Value.Check(InboundMessage, { ...(baseInbound() as object), clientTraceId: VALID_TRACE }),
      true,
    )
  })
  it('accepts 16-char and 64-char clientTraceId (boundary)', () => {
    assert.equal(
      Value.Check(InboundMessage, {
        ...(baseInbound() as object),
        clientTraceId: VALID_TRACE_SHORT,
      }),
      true,
    )
    assert.equal(
      Value.Check(InboundMessage, {
        ...(baseInbound() as object),
        clientTraceId: VALID_TRACE_LONG,
      }),
      true,
    )
  })
  it('rejects clientTraceId with bad charset', () => {
    assert.equal(
      Value.Check(InboundMessage, {
        ...(baseInbound() as object),
        clientTraceId: BAD_TRACE_CHARSET,
      }),
      false,
    )
  })
  it('rejects clientTraceId too short / too long', () => {
    assert.equal(
      Value.Check(InboundMessage, {
        ...(baseInbound() as object),
        clientTraceId: BAD_TRACE_SHORT,
      }),
      false,
    )
    assert.equal(
      Value.Check(InboundMessage, {
        ...(baseInbound() as object),
        clientTraceId: BAD_TRACE_LONG,
      }),
      false,
    )
  })
})

describe('InboundMessage.imageEdit — annotated / outpaint (v5 图片体验)', () => {
  const withImageEdit = (imageEdit: Record<string, unknown>) => ({
    ...(baseInbound() as object),
    content: { text: 'edit', media: [], imageEdit },
  })
  it('accepts a legacy annotated imageEdit without mode (backward compat)', () => {
    assert.equal(
      Value.Check(
        InboundMessage,
        withImageEdit({
          clientJobId: '0'.repeat(32),
          sourceIndex: 0,
          maskIndex: 1,
          guideIndex: 2,
          width: 1024,
          height: 768,
        }),
      ),
      true,
    )
  })
  it('accepts an outpaint imageEdit with mode + targetAspect and no maskIndex', () => {
    assert.equal(
      Value.Check(
        InboundMessage,
        withImageEdit({
          clientJobId: '0'.repeat(32),
          mode: 'outpaint',
          sourceIndex: 0,
          guideIndex: 1,
          targetAspect: '16:9',
          width: 1024,
          height: 768,
        }),
      ),
      true,
    )
  })
  it('rejects an unsupported targetAspect literal', () => {
    assert.equal(
      Value.Check(
        InboundMessage,
        withImageEdit({
          clientJobId: '0'.repeat(32),
          mode: 'outpaint',
          sourceIndex: 0,
          guideIndex: 1,
          targetAspect: '2:1',
          width: 1024,
          height: 768,
        }),
      ),
      false,
    )
  })
})

describe('OutboundMessage schema', () => {
  it('accepts frame without traceId (backward compat)', () => {
    assert.equal(Value.Check(OutboundMessage, baseOutboundMsg()), true)
  })
  it('accepts an image-edit delivery frame carrying imageEditJobId', () => {
    assert.equal(
      Value.Check(OutboundMessage, { ...(baseOutboundMsg() as object), imageEditJobId: 'a'.repeat(32) }),
      true,
    )
  })
  it('rejects a malformed imageEditJobId (not 32 hex)', () => {
    assert.equal(
      Value.Check(OutboundMessage, { ...(baseOutboundMsg() as object), imageEditJobId: 'nope' }),
      false,
    )
  })
  it('accepts valid traceId', () => {
    assert.equal(
      Value.Check(OutboundMessage, { ...(baseOutboundMsg() as object), traceId: VALID_TRACE }),
      true,
    )
  })
  it('rejects invalid traceId charset', () => {
    assert.equal(
      Value.Check(OutboundMessage, {
        ...(baseOutboundMsg() as object),
        traceId: BAD_TRACE_CHARSET,
      }),
      false,
    )
  })
})

describe('OutboundError schema', () => {
  it('accepts frame without traceId', () => {
    assert.equal(Value.Check(OutboundError, baseOutboundError()), true)
  })
  it('accepts model_config_changed_retry_turn', () => {
    assert.equal(
      Value.Check(OutboundError, {
        ...(baseOutboundError() as object),
        code: 'model_config_changed_retry_turn',
      }),
      true,
    )
  })
  it('accepts model_not_available', () => {
    assert.equal(
      Value.Check(OutboundError, {
        ...(baseOutboundError() as object),
        code: 'model_not_available',
      }),
      true,
    )
  })
  it('accepts valid traceId', () => {
    assert.equal(
      Value.Check(OutboundError, { ...(baseOutboundError() as object), traceId: VALID_TRACE }),
      true,
    )
  })
  it('rejects bad traceId', () => {
    assert.equal(
      Value.Check(OutboundError, {
        ...(baseOutboundError() as object),
        traceId: BAD_TRACE_CHARSET,
      }),
      false,
    )
  })
})

describe('OutboundCodexBilling schema', () => {
  it('accepts legacy frames without either traceId or engineSessionId', () => {
    const legacy = baseOutboundCodexBilling() as object
    assert.ok(!('traceId' in legacy) && !('engineSessionId' in legacy))
    assert.equal(Value.Check(OutboundCodexBilling, legacy), true)
  })
  it('accepts valid traceId', () => {
    assert.equal(
      Value.Check(OutboundCodexBilling, {
        ...(baseOutboundCodexBilling() as object),
        traceId: VALID_TRACE,
      }),
      true,
    )
  })
  it('rejects bad traceId', () => {
    assert.equal(
      Value.Check(OutboundCodexBilling, {
        ...(baseOutboundCodexBilling() as object),
        traceId: BAD_TRACE_SHORT,
      }),
      false,
    )
  })
  it('accepts only a canonical optional lossless turnKey', () => {
    assert.equal(
      Value.Check(OutboundCodexBilling, {
        ...(baseOutboundCodexBilling() as object),
        turnKey: 'ab'.repeat(32),
      }),
      true,
    )
    for (const bad of ['a'.repeat(63), 'A'.repeat(64), 'g'.repeat(64)]) {
      assert.equal(
        Value.Check(OutboundCodexBilling, {
          ...(baseOutboundCodexBilling() as object),
          turnKey: bad,
        }),
        false,
      )
    }
  })
  it('accepts canonical delegate billing attribution and rejects malformed locators', () => {
    assert.equal(
      Value.Check(OutboundCodexBilling, {
        ...(baseOutboundCodexBilling() as object),
        turnKey: 'ab'.repeat(32),
        parentTurnKey: 'cd'.repeat(32),
        parentSessionId: 'web-parent-1',
        delegateAgentId: 'researcher_2',
      }),
      true,
    )
    assert.equal(
      Value.Check(OutboundCodexBilling, {
        ...(baseOutboundCodexBilling() as object),
        parentTurnKey: 'A'.repeat(64),
      }),
      false,
    )
    assert.equal(
      Value.Check(OutboundCodexBilling, {
        ...(baseOutboundCodexBilling() as object),
        delegateAgentId: 'bad agent',
      }),
      false,
    )
  })
  // M2 — engineSessionId(engine-reported 计费的稳定会话维度)。
  // Optional(渐进部署:旧容器镜像不带)+ 形状钉死 'oceng-' + 48 hex 小写。
  it('accepts valid engineSessionId (oceng- + 48 hex)', () => {
    assert.equal(
      Value.Check(OutboundCodexBilling, {
        ...(baseOutboundCodexBilling() as object),
        engineSessionId: `oceng-${'a1'.repeat(24)}`,
      }),
      true,
    )
  })
  it('rejects engineSessionId with bad shape', () => {
    for (const bad of [
      'oceng-short', // hex 段不足 48
      `OCENG-${'a'.repeat(48)}`, // 前缀大小写错
      `oceng-${'A'.repeat(48)}`, // 大写 hex(算法产出恒小写)
      `oceng-${'a'.repeat(49)}`, // 超长
      `${'a'.repeat(54)}`, // 无前缀
      'container-123', // 旧 v3 containerId 占位口径(已废弃)
    ]) {
      assert.equal(
        Value.Check(OutboundCodexBilling, {
          ...(baseOutboundCodexBilling() as object),
          engineSessionId: bad,
        }),
        false,
        `must reject: ${bad}`,
      )
    }
  })
})

describe('OutboundExternalEngineBilling Cursor pool identity', () => {
  it('accepts a complete immutable generation identity', () => {
    assert.equal(Value.Check(OutboundExternalEngineBilling, {
      ...(baseOutboundExternalBilling() as object),
      cursorAccountId: '42',
      cursorPoolGeneration: 'gen-0123456789abcdef01234567',
      cursorKeyFingerprint: '0123456789abcdef',
      cursorSlotResults: [{ slot: 2, result: 'ok' }],
    }), true)
  })
  it('rejects malformed stable account, generation, or fingerprint values', () => {
    for (const patch of [
      { cursorAccountId: '0' },
      { cursorPoolGeneration: 'legacy' },
      { cursorKeyFingerprint: 'XYZ' },
      { cursorAccountId: '42' },
      { cursorPoolGeneration: 'gen-0123456789abcdef01234567' },
      { cursorKeyFingerprint: '0123456789abcdef' },
      {
        cursorAccountId: '42',
        cursorPoolGeneration: 'gen-0123456789abcdef01234567',
      },
    ]) {
      assert.equal(Value.Check(OutboundExternalEngineBilling, {
        ...(baseOutboundExternalBilling() as object), ...patch,
      }), false)
    }
  })
})

describe('OutboundPermissionRequest schema', () => {
  it('accepts frame without traceId', () => {
    assert.equal(Value.Check(OutboundPermissionRequest, baseOutboundPermissionRequest()), true)
  })
  it('accepts valid traceId', () => {
    assert.equal(
      Value.Check(OutboundPermissionRequest, {
        ...(baseOutboundPermissionRequest() as object),
        traceId: VALID_TRACE,
      }),
      true,
    )
  })
  it('rejects bad traceId', () => {
    assert.equal(
      Value.Check(OutboundPermissionRequest, {
        ...(baseOutboundPermissionRequest() as object),
        traceId: BAD_TRACE_LONG,
      }),
      false,
    )
  })
  it('accepts a valid clientMessageId and rejects an invalid turn id', () => {
    assert.equal(
      Value.Check(OutboundPermissionRequest, {
        ...(baseOutboundPermissionRequest() as object),
        clientMessageId: 'm-user_permission-1',
      }),
      true,
    )
    assert.equal(
      Value.Check(OutboundPermissionRequest, {
        ...(baseOutboundPermissionRequest() as object),
        clientMessageId: 'contains spaces',
      }),
      false,
    )
  })
  it('accepts optional expiresAt and detachedAskUser without requiring them', () => {
    assert.equal(
      Value.Check(OutboundPermissionRequest, {
        ...(baseOutboundPermissionRequest() as object),
        expiresAt: Date.now() + 24 * 60 * 60_000,
        detachedAskUser: true,
      }),
      true,
    )
    assert.equal(Value.Check(OutboundPermissionRequest, baseOutboundPermissionRequest()), true)
  })
  it('rejects a non-integer expiresAt', () => {
    assert.equal(
      Value.Check(OutboundPermissionRequest, {
        ...(baseOutboundPermissionRequest() as object),
        expiresAt: 'tomorrow',
      }),
      false,
    )
  })
})

describe('OutboundCallUsage schema', () => {
  const valid = {
    type: 'outbound.call_usage',
    sessionKey: 'agent:main:webchat:dm:p1',
    channel: 'webchat',
    peer,
    clientMessageId: 'm-user-1',
    call: {
      callId: 'a1-ccb-1',
      targetIds: ['tool-use-1', 'assistant-s0'],
      usage: {
        totalTokens: 123456,
        inputTokens: 120000,
        outputTokens: 3456,
      },
    },
  }

  it('accepts one exact model call mapped to one or more durable card targets', () => {
    assert.equal(Value.Check(OutboundCallUsage, valid), true)
  })

  it('rejects missing call identity, targets, or invalid token counts', () => {
    assert.equal(
      Value.Check(OutboundCallUsage, {
        ...valid,
        call: { ...valid.call, callId: undefined },
      }),
      false,
    )
    assert.equal(
      Value.Check(OutboundCallUsage, {
        ...valid,
        call: { ...valid.call, targetIds: undefined },
      }),
      false,
    )
    assert.equal(
      Value.Check(OutboundCallUsage, {
        ...valid,
        call: { ...valid.call, targetIds: [] },
      }),
      false,
    )
    assert.equal(
      Value.Check(OutboundCallUsage, {
        ...valid,
        call: { ...valid.call, usage: { totalTokens: -1 } },
      }),
      false,
    )
  })
})

describe('OutboundTurnStatus schema', () => {
  const base = {
    type: 'outbound.turn_status' as const,
    sessionKey: 'sess-1',
    channel: 'webchat',
    peer,
  }
  it('accepts compacting / null (legacy clients)', () => {
    assert.equal(Value.Check(OutboundTurnStatus, { ...base, status: 'compacting' }), true)
    assert.equal(Value.Check(OutboundTurnStatus, { ...base, status: null }), true)
  })
  it('accepts working with optional detail', () => {
    assert.equal(Value.Check(OutboundTurnStatus, { ...base, status: 'working' }), true)
    assert.equal(
      Value.Check(OutboundTurnStatus, { ...base, status: 'working', detail: 'Read foo.ts' }),
      true,
    )
  })
  it('rejects unknown status (controlled enum)', () => {
    assert.equal(Value.Check(OutboundTurnStatus, { ...base, status: 'subtask' }), false)
  })
  it('accepts engine cold-start phases (engine_starting / engine_resuming)', () => {
    assert.equal(Value.Check(OutboundTurnStatus, { ...base, status: 'engine_starting' }), true)
    assert.equal(Value.Check(OutboundTurnStatus, { ...base, status: 'engine_resuming' }), true)
  })
  it('old compacting frame without detail still matches', () => {
    assert.equal(Value.Check(OutboundTurnStatus, { ...base, status: 'compacting' }), true)
  })
})



describe('native model switch control schema', () => {
  it('accepts prepared switch controls and first-turn generation ids', () => {
    const requestId = 'model-switch:test:1'
    assert.equal(Value.Check(ControlCancelModelSwitch, {
      type: 'control.session.cancel_model_switch', sessionKey: 'agent:main:webchat:dm:p1', requestId,
    }), true)
    assert.equal(Value.Check(ControlPrepareModelSwitch, {
      type: 'control.session.prepare_model_switch', sessionKey: 'agent:main:webchat:dm:p1',
      requestId, sourceModel: 'glm-5.3', targetModel: 'gpt-5.6-sol',
    }), true)
    assert.equal(Value.Check(InboundMessage, { ...(baseInbound() as Record<string, unknown>), model: 'gpt-5.6-sol', modelSwitchId: requestId }), true)
    assert.equal(Value.Check(OutboundModelSwitchPrepared, {
      type: 'outbound.model_switch.prepared', requestId, sessionKey: 'agent:main:webchat:dm:p1',
      sourceModel: 'glm-5.3', targetModel: 'gpt-5.6-sol', status: 'completed',
    }), true)
  })
})

describe('OCV5-1154 clientDeviceClass on inbound.message', () => {
  it('is optional (legacy clients) and strictly enumerated', () => {
    assert.equal(Value.Check(InboundMessage, baseInbound()), true)
    for (const clientDeviceClass of ['desktop', 'tablet', 'mobile']) {
      assert.equal(
        Value.Check(InboundMessage, { ...(baseInbound() as Record<string, unknown>), clientDeviceClass }),
        true,
      )
    }
    for (const bad of ['phone', 'unknown', '', 1, null]) {
      assert.equal(
        Value.Check(InboundMessage, {
          ...(baseInbound() as Record<string, unknown>),
          clientDeviceClass: bad,
        }),
        false,
      )
    }
  })
})

describe('OCV5-1151 outbound.message runtime meta markers', () => {
  it('accepts interrupted / reconcile / reconcileSource and stays backward compatible', () => {
    const base = baseOutboundMsg() as Record<string, unknown>
    assert.equal(Value.Check(OutboundMessage, base), true)
    assert.equal(
      Value.Check(OutboundMessage, {
        ...base,
        meta: { interrupted: 'service_restart', reconcile: 'turn_completed', reconcileSource: 'tape_commit' },
      }),
      true,
    )
    assert.equal(Value.Check(OutboundMessage, { ...base, meta: { reconcile: 1 } }), false)
  })
})

