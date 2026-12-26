/**
 * Turn status / error / interrupt frame builders and private-routing stripping
 *
 * Moved verbatim out of server.ts (FINDINGS §7.6, OCV5-484); server.ts re-exports
 * these names, so importers are unchanged.
 */
import {
  type OutboundError,
  type OutboundMessage,
  type OutboundTurnStatus,
  type SysContextRebuilt,
  type Peer,
  type TurnErrorCode,
  TURN_ERROR_TAXONOMY,
  USER_ERROR_CATALOG,
  getUserError,
  newTraceId,
  parseTraceIdCandidate,
  isDisplayableServerMessage,
  turnErrorSemantics,
} from '@openclaude/protocol'
import { classifiedMessageForCode, classifyRunError } from './errorClassify.js'
import type {
  GatewayEngineErrorEvent,
  GatewayTerminalErrorCode,
  GatewayTurnPhase,
} from './ccbMessageParser.js'
import type { Logger } from './logger.js'

// Keep the historical frame API for server.ts and existing turn consumers.
export {
  ACTIVE_TURN_REPLAY_CANDIDATE_MAX,
  _helloTurnStatusResendPhase,
  _matchActiveTurnReplayCandidate,
  _noteActiveTurnReplayServed,
  _shouldInterruptUnknownInFlight,
  _shouldPushTurnInterruptedFinal,
  _turnStatusWireFields,
  _unservedActiveTurnReplay,
  preparedModelSwitchCatchupFrame,
} from './contracts/routeHelloReplay.js'
export {
  type PrivateRoutingFields,
  _parseConnectionTraceIdFromUpgrade,
  _stripPrivateRoutingFields,
} from './contracts/routeWireFrames.js'

// ── V3 S12e CG7 — turn-level trace helpers ──

/**
 * Compute the per-turn trace context at dispatchInbound entry.
 *
 * ── CG7 traceId 双权威源收口(2026-07-10)──
 *
 * turnTraceId 是本 turn 钉在**每一个 outbound 帧**、并折进 messages[i].usage.traceId
 * 成为前端底部"请求ID"展示、也作为 submit 传参传给 runner 的 canonical。它的**唯一
 * 权威源是 master**,不是容器 gateway 自铸。三级优先:
 *
 *   1. master 注入 frame.traceId(权威)—— v5 商业版容器 gateway 只从 master 桥
 *      (commercial userChatBridge CG2a)经 secret 闸收帧。master 在 inbound.message
 *      入口 `newTraceId()` 铸造 canonical,rewrite 注入到转发帧的 `traceId` 字段,并
 *      **同步登记 PG turn_traces 表(CG2d)** —— 那是运维"请求ID一键定位"的唯一持久
 *      落点。容器必须原样采用 master 注入值作为 turnTraceId,前端底部展示的请求ID 才
 *      能与 turn_traces 对上。历史 bug:此函数曾无条件 `newTraceId()` 自铸、无视 master
 *      注入,导致底部请求ID(自造)查 turn_traces(master 登记)查不到(实锤会话
 *      webmrevafa0pvo3qm:底部 cc395cf5… vs turn_traces 5e08cfbc…)。
 *   2. 自铸(fallback)—— 个人版直连场景 master 不注入 frame.traceId(缺省),或注入
 *      值畸形/伪造时,回落 `newTraceId()` 自铸,保证 turn 一定有合法 canonical。
 *   3. clientTraceId 永远只是 observation echo,**绝不**参与 turnTraceId 选取。若 client
 *      提供且合法则原样回显供 submit 层日志关联;非法只记 issue 枚举。
 *
 * 信任边界:容器 gateway 信任 frame.traceId 的前提是 secret 闸保证"只有 master 能送帧"
 * (v5 商业版)。个人版直连场景客户端理论上能在 inbound JSON 里塞 traceId —— 但
 * turnTraceId 只是观测/关联 id(个人版无 master turn_traces 可被冒充),且
 * `parseTraceIdCandidate` 兜底畸形/伪造值(格式合法性 + anti-log-injection),故"信任 +
 * 格式校验"的组合在两种部署形态下都安全。
 *
 * Anti-log-injection:所有 warn ctx 只带 `issue` 枚举,绝不带 raw candidate 值。
 */
export function _buildTurnTraceContext(
  masterRaw: unknown,
  clientRaw: unknown,
  log: Logger,
): { traceId: string; clientTraceId?: string } {
  // ── 权威:master 注入 frame.traceId(合法则直接采用,不再自铸)──
  let turnTraceId: string | undefined
  if (masterRaw !== undefined) {
    const parsedMaster = parseTraceIdCandidate(masterRaw)
    if (parsedMaster.ok) {
      turnTraceId = parsedMaster.traceId
    } else {
      // master 注入值畸形/伪造:回落自铸,只记 issue 枚举(anti-log-injection)。
      log.warn('inbound.master_trace_invalid', { issue: parsedMaster.issue })
    }
  }
  // ── fallback:无 master 注入 / master 注入非法 → 自铸 ──
  if (turnTraceId === undefined) {
    turnTraceId = newTraceId()
  }

  // ── clientTraceId:observation-only echo,与 turnTraceId 选取完全解耦 ──
  if (clientRaw !== undefined) {
    const parsed = parseTraceIdCandidate(clientRaw)
    if (parsed.ok) {
      return { traceId: turnTraceId, clientTraceId: parsed.traceId }
    }
    log.warn('inbound.client_trace_invalid', { issue: parsed.issue })
  }
  return { traceId: turnTraceId }
}

export interface TrustedUpstreamQuotaMetadata {
  source: 'upstream'
  provider: 'grok' | 'xai' | 'cursor-sand'
  upstreamStatus: 429
  code: 'upstream_rate_limited'
}

const LOCAL_RATE_LIMIT_RE = /\b(?:local|gateway|platform|box_gpt_web_busy|self_rate_limit)\b/i
const UPSTREAM_429_OR_QUOTA_RE =
  /(?:\b429\b|too many requests|rate[_ -]?limit(?:_?exceeded)?|insufficient[_ -]?quota|quota[_ -]?exhausted)/i

/**
 * Extract structured upstream 429/quota provenance ONLY when the raw error came
 * from a trusted upstream provider adapter (never local/gateway rate_limited).
 */
export function _extractTrustedUpstreamQuotaError(
  rawError: string,
  code: OutboundError['code'],
): TrustedUpstreamQuotaMetadata | undefined {
  if (code !== 'rate_limited') return undefined
  if (!rawError || LOCAL_RATE_LIMIT_RE.test(rawError)) return undefined
  if (!UPSTREAM_429_OR_QUOTA_RE.test(rawError)) return undefined
  // Reject bare local `RATE_LIMITED` without explicit upstream provider evidence
  if (/^\s*RATE_LIMITED\s*$/i.test(rawError)) return undefined
  if (/\b(?:xai|x\.ai|api\.x\.ai)\b/i.test(rawError)) {
    return { source: 'upstream', provider: 'xai', upstreamStatus: 429, code: 'upstream_rate_limited' }
  }
  if (/\bgrok(?:[-_ ]?build|[-_ ]?api|[-_ ]?upstream|[-_ ]?relay)?\b/i.test(rawError)) {
    return { source: 'upstream', provider: 'grok', upstreamStatus: 429, code: 'upstream_rate_limited' }
  }
  if (/\bcursor[-_ ]?sand\b/i.test(rawError)) {
    return {
      source: 'upstream',
      provider: 'cursor-sand',
      upstreamStatus: 429,
      code: 'upstream_rate_limited',
    }
  }
  return undefined
}

/** Keep the legacy visible notification and agentId, but identify its origin
 * independently of the wording. A crash may precede the very first model token. */
export function buildSessionCrashNotice(
  ev: { sessionKey: string; peerId: string; agentId: string },
): OutboundMessage & { agentId: string } {
  return {
    type: 'outbound.message',
    sessionKey: ev.sessionKey,
    channel: 'webchat',
    peer: { id: ev.peerId, kind: 'dm' },
    agentId: ev.agentId,
    systemNotice: 'session_crashed',
    blocks: [{ kind: 'text', text: '⚠️ AI 进程异常退出，下一条消息将自动恢复上下文。' }],
    isFinal: true,
  }
}

/** Build the exact structured error wire frame used by dispatchInbound.
 *  参数形状为 GatewayEngineErrorEvent(engine 原生 error 事件 ⊆ 该形状):
 *  sessionManager 经 _asEngineErrorEvent 发射的 gateway 权威终态码在此恢复精度。 */
export function _buildEngineErrorFrame(
  routing: ReturnType<typeof _inheritOutboundRouting>,
  event: GatewayEngineErrorEvent,
): OutboundError & { _userId?: string; upstreamError?: TrustedUpstreamQuotaMetadata } {
  if (event.errorCode === 'user_cancelled') {
    // event.error 是 gateway 自产的受控停止文案(「本轮已由用户停止。」),不是
    // 上游原文;detail 保留原值 —— 旧前端 rolling 兼容窗口按该 detail 反推取消。
    return {
      type: 'outbound.error',
      ...routing,
      code: 'user_cancelled',
      message: event.error,
      detail: event.error,
      isFinal: false,
    }
  }
  // gateway 权威终态码(handleExit 分类的 runner_crashed/service_restart、tape
  // AUTH_ERROR、持久化降级 session_persist_unavailable)直接透传,不再被下面的
  // 原文正则分类压成 upstream_failed(E4.2)。
  if (event.errorCode) {
    const detail = _safeErrorFrameDetail(event.errorCode, event.error, routing.traceId)
    const upstreamError = _extractTrustedUpstreamQuotaError(event.error, event.errorCode)
    return {
      type: 'outbound.error',
      ...routing,
      code: event.errorCode,
      message:
        GATEWAY_TERMINAL_CODE_MESSAGES[event.errorCode] ?? getUserError(event.errorCode).message,
      ...(detail !== undefined ? { detail } : {}),
      ...(upstreamError !== undefined ? { upstreamError } : {}),
      isFinal: false,
    }
  }
  const preClass = event.errorClass
  const classified =
    preClass && preClass !== 'unknown'
      ? { code: preClass, message: classifiedMessageForCode(preClass) }
      : classifyRunError(event.error)
  const code = classified.code === 'unknown' ? 'upstream_failed' : classified.code
  const detail = _safeErrorFrameDetail(code, event.error, routing.traceId)
  const upstreamError = _extractTrustedUpstreamQuotaError(event.error, code)
  return {
    type: 'outbound.error',
    ...routing,
    code,
    message:
      classified.code === 'unknown' ? '任务执行暂时中断，请直接重试本条消息' : classified.message,
    ...(detail !== undefined ? { detail } : {}),
    ...(upstreamError !== undefined ? { upstreamError } : {}),
    isFinal: false,
  }
}

/**
 * 早期拒帧(创建 runner 之前的模型路由 / 本地执行拒绝)的结构化双帧构造。
 *
 * 返回**有序**二元组 `[结构化 outbound.error, 兼容 [error] final]`,调用方按序
 * deliver():新客户端识别 outbound.error 渲染红卡 + CTA、按相邻 frameSeq 抑制其后
 * 的裸 `[error]` 文本;旧客户端无视 outbound.error,仍靠 `[error]` final 终止本
 * turn(终止器语义不变)。此处尚无主 `out`,路由字段手工继承入参。
 *
 * `_` 前缀 = 契约测试 seam(锁双帧顺序 + 路由一致)。
 */
export function _earlyRejectErrorFrames(args: {
  sessionKey: string
  channel: string
  peer: Peer
  userId: string
  traceId: string
  code: OutboundError['code']
  message: string
  legacyErrorText: string
  clientMessageId?: string
}): readonly [OutboundError & { _userId?: string }, OutboundMessage & { _userId?: string }] {
  const structured: OutboundError & { _userId?: string } = {
    type: 'outbound.error',
    sessionKey: args.sessionKey,
    channel: args.channel,
    peer: args.peer,
    code: args.code,
    recoveryDisposition: 'terminal',
    message: args.message,
    isFinal: false,
    traceId: args.traceId,
    ...(args.clientMessageId ? { clientMessageId: args.clientMessageId } : {}),
    _userId: args.userId,
  }
  const legacyFinal: OutboundMessage & { _userId?: string } = {
    type: 'outbound.message',
    sessionKey: args.sessionKey,
    channel: args.channel,
    peer: args.peer,
    blocks: [{ kind: 'text', text: args.legacyErrorText }],
    isFinal: true,
    traceId: args.traceId,
    ...(args.clientMessageId ? { clientMessageId: args.clientMessageId } : {}),
    _userId: args.userId,
  }
  return [structured, legacyFinal] as const
}

export { userSentTurnFrames } from './contracts/routeWireFrames.js'

/** The public code of a session-start failure: its leading CODE, never internal detail. */
export function sessionStartFailureCode(err: unknown): string {
  if (err instanceof Error && err.name === 'EngineNotEnabledError') return 'ENGINE_NOT_ENABLED'
  const head = err instanceof Error ? err.message.split(':', 1)[0]!.trim() : ''
  return /^[A-Z][A-Z0-9_]{2,63}$/.test(head) ? head : 'SESSION_START_FAILED'
}

const NEW_CHAT_REQUIRED = new Set([
  'CC5_BACKEND_REQUIRES_NEW_SESSION', 'CC5_BACKEND_SCOPE_CHANGED_NEW_CHAT_REQUIRED',
  'CC5_BACKEND_SCOPE_CHANGED', 'CC5_TEST_REMOTE_RESUME_UNSUPPORTED',
])

export function sessionStartFailureErrorCode(code: string): 'new_session_required' | 'engine_error' {
  return NEW_CHAT_REQUIRED.has(code) ? 'new_session_required' : 'engine_error'
}

export function sessionStartFailureMessage(code: string): string {
  if (NEW_CHAT_REQUIRED.has(code)) {
    return '这个对话的历史没法接到当前模型上继续。这一轮还没有开始，也不会计费。请新开一个对话再发送，或换回原来的模型。'
  }
  if (code === 'MODEL_SWITCH_IN_PROGRESS') return '模型正在切换，这一轮还没有开始，也不会计费。请稍后重新发送。'
  return '这一轮没能开始，不会计费。请稍后重新发送；反复出现可以换个模型或新开对话。'
}

/**
 * Copy the routing tuple(+ public traceId)from the main `out` frame onto a
 * derived outbound frame(outbound.error / outbound.permission_request /
 * outbound.codex_billing).
 *
 * **Explicit field list — not a spread.** We deliberately do NOT
 * `...out` here, because future additions to `out` that are *not* routing
 * fields(e.g. block accumulators, per-turn meta)would otherwise leak into
 * every derived frame. This helper is the single audit point for known
 * routing fields:
 *
 *   - `sessionKey` / `channel` / `peer` — public schema fields used by
 *     `deliver()` to compute peerKey + ring slot.
 *   - `clientMessageId`                — exact browser turn identity.
 *   - `traceId`                        — CG7 public schema field.
 *   - `_userId`                        — private routing stamp consumed by
 *     `_stripPrivateRoutingFields` inside `deliver()`.
 *
 * Adding a new routing field requires updating this helper explicitly. That
 * is the desired property — accidental drift between main and derived frames
 * is the failure mode CG7 is closing.
 */
export function _inheritOutboundRouting(out: OutboundMessage & { _userId?: string }): {
  sessionKey: string
  channel: string
  peer: Peer
  clientMessageId?: string
  _userId?: string
  traceId?: string
} {
  return {
    sessionKey: out.sessionKey,
    channel: out.channel,
    peer: out.peer,
    ...(out.clientMessageId ? { clientMessageId: out.clientMessageId } : {}),
    ...(out._userId ? { _userId: out._userId } : {}),
    ...(out.traceId ? { traceId: out.traceId } : {}),
  }
}

/**
 * 构造完整 outbound.turn_status wire 帧(带路由继承)。显式按判别联合分支构造,
 * 避免把 union 型 status 字段 spread 进单个 literal(TS 无法归约回 OutboundTurnStatus
 * 判别联合)。`ts`/`frameSeq` 交给 deliver() 落地 stamp。
 */
export function _buildTurnStatusFrame(
  routing: ReturnType<typeof _inheritOutboundRouting>,
  phase: GatewayTurnPhase,
): OutboundTurnStatus & { _userId?: string } {
  if (phase && typeof phase === 'object') {
    if (phase.status === 'working') {
      return {
        type: 'outbound.turn_status',
        ...routing,
        status: 'working',
        ...(phase.detail ? { detail: phase.detail } : {}),
      }
    }
    return { type: 'outbound.turn_status', ...routing, status: 'retrying', retry: phase.retry }
  }
  return { type: 'outbound.turn_status', ...routing, status: phase }
}

/**
 * 构造 sys.context_rebuilt 提示帧(§2.3 boss 硬指标 3)。
 *
 * 路由三件套 + `_userId` + 可选 traceId 从主 `out` 继承(_inheritOutboundRouting,
 * deliver() 会 strip 掉 `_userId`);`ts` 交给 deliver() 落地统一 stamp。返回带
 * `_userId` 私有字段的帧,直接喂 `deliver()`。
 */
export function _buildContextRebuiltFrame(
  out: OutboundMessage & { _userId?: string },
  agentId: string,
  messageCount: number,
  reason?: 'engine-switch' | 'native-resume-loss',
  clientMessageId?: string,
): SysContextRebuilt & { _userId?: string } {
  return {
    type: 'sys.context_rebuilt',
    ...(reason ? { reason } : {}),
    ...(clientMessageId ? { clientMessageId, noticeId: `${clientMessageId}:${agentId}` } : {}),
    ..._inheritOutboundRouting(out),
    agentId,
    messageCount,
  }
}

const GATEWAY_TERMINAL_MESSAGE_OVERRIDES: Partial<
  Record<Exclude<GatewayTerminalErrorCode, 'user_cancelled'>, string>
> = {
  runner_crashed: '执行环境意外中断，你的消息已保留，请直接重试本条消息',
  service_restart: '服务正在更新，本轮已中断，请直接重试本条消息',
  engine_error: '任务执行遇到内部错误，请直接重试本条消息',
  auth_error: '模型服务认证失败，请重新登录或检查凭据后重试',
  session_persist_unavailable: '回复已生成，但会话存储暂时不可用，内容已安全排队待写入',
}

/** gateway 权威预分类码的受控中文文案(特判覆盖 + errorClassify + USER_ERROR_CATALOG 兜底)。 */
export const GATEWAY_TERMINAL_CODE_MESSAGES = Object.fromEntries(
  (Object.keys(TURN_ERROR_TAXONOMY) as TurnErrorCode[])
    .filter((c): c is Exclude<GatewayTerminalErrorCode, 'user_cancelled'> => c !== 'user_cancelled')
    .map((c) => [
      c,
      GATEWAY_TERMINAL_MESSAGE_OVERRIDES[c] ??
        (classifiedMessageForCode(c as never) ||
          USER_ERROR_CATALOG[c]?.message ||
          getUserError(c).message),
    ]),
) as Record<Exclude<GatewayTerminalErrorCode, 'user_cancelled'>, string>

/** E4.3 — detail 收口:默认不下发原始 event.error。仅当该码在 taxonomy 中
 *  allowPublicServerMessage 且文本过 isDisplayableServerMessage 守卫时携带
 *  服务端说明;否则只带 traceId(若有)供用户反馈时关联日志。原文只进日志。 */
export function _safeErrorFrameDetail(
  code: string,
  rawError: string,
  traceId: string | undefined,
): string | undefined {
  if (
    turnErrorSemantics(code).allowPublicServerMessage === true &&
    isDisplayableServerMessage(rawError)
  ) {
    return rawError
  }
  return traceId || undefined
}
