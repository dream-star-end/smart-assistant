import { afterEach, describe, expect, test, vi } from "vitest";
import {
  applyPartialJsonDelta,
  backoffDelay,
  classifyClose,
  classifyEmptyTurn,
  nextReconnectDelay,
  RECONNECT_BACKOFF_RESET_MS,
  serverRestartFirstDelay,
  contextRebuiltNotice,
  countAnswerBlocks,
  deriveConnBanner,
  EXPECTED_TURN_ERR_CODES,
  findOrCreateStreamingRow,
  friendlyBridgeErrorMessage,
  getFrameSeqCursor,
  loadOlderHistoryLabel,
  nonAuthPolicyCloseInfo,
  normalizeBridgeErrorCode,
  onopenSetInitialStatus,
  parsePartialJson,
  PROBE_TIMEOUT_VISIBILITY_MS,
  VISIBILITY_PROBE_GRACE_AFTER_OPEN_MS,
  safeBridgeErrorDetail,
  shouldAutoContinueEmptyTurn,
  isRecoveryControlUserTurn,
  lastRealUserTurn,
  computeTypingLabel,
  isPlatedAssistantMessage,
  problemCardPresentation,
  MODEL_THINKING_WORKING_DETAIL,
  STALE_WARN_MS,
} from "./pure";
import {
  addMessage,
  type ChatMessage,
  clearTurnTiming,
  createSession,
  isRetryingTurnStatus,
  isServerAuthoredRow,
  resetReplyTracker,
  shouldApplyGoalSnapshot,
} from "./model";
import {
  applyCallUsage,
  applyCostCharged,
  applyCostWaived,
  applyLegacyBridgeError,
  applyOutboundError,
  shouldSuppressStaleOutboundError,
  applyOutboundMessage,
  applyPermissionRequest,
  applyPermissionSettled,
  applyResumeFailed,
  applyTurnStatus,
  applyTurnUsage,
  isSettledPermissionRequestId,
  normalizeDelegateCards,
  normalizeGoalCards,
  rememberSettledPermissionRequestId,
  resetFrameSeqCursor,
  SETTLED_PERMISSION_REQUEST_IDS_MAX,
  type FrameEffects,
} from "./reducer";
import { CONTROL_PERSIST_TIMEOUT_MS } from "./controlReceipts";
import { writeSessionServiceTier } from "../sessionServiceTier";
import {
  ChatSocket,
  LIVE_JOURNAL_MAX_PAGES,
  UNPUBLISHED_TAPE_RETRY_MAX_MS,
  automaticTurnRecoveryTarget,
  exactUserReplayPayload,
  interruptedContinuationIdentity,
  interruptedContinuationTarget,
  messageAttemptIdempotencyKey,
  preciseRetryEligible,
  type ChatSocketDeps,
} from "./socket";
import type {
  OutboundMessageWire,
  OutboundPermissionRequestWire,
  OutboundPermissionSettledWire,
} from "./frames";
import { childSignature, messageSignature } from "./render";
import { reduceLiveFrames, type LiveFrameInput } from "@openclaude/protocol/browser";

// ─── helpers ──────────────────────────────────────────────────────────
function sess(id = "s1", agentId = "main") {
  const s = createSession({ id, agentId });
  return s;
}
type AnyFrame = Record<string, unknown>;
function sessionSnapshotFrame(sessId: string, over: Record<string, unknown>) {
  return JSON.stringify({
    type: "outbound.session_snapshot", channel: "webchat", peer: { id: sessId, kind: "dm" },
    snapshot: {
      v: 1, sessionId: sessId, dispatch: null, streamKey: null, lastFrameSeq: null, lastFrameAt: null,
      engineReady: null, turnStatus: null, reconcile: null, pendingPermissions: { items: [], completeness: "complete" },
      usage: null, credits: null, frames: [], nextAfterSeq: 0, hasMore: false, gap: null, asOf: 1, ...over,
    },
  });
}
const snapshotDispatch = (clientMessageId: string) => ({
  id: "77777777-7777-4777-8777-777777777777", clientMessageId, agentId: "main", status: "accepted",
  outcome: null, attempt: 1, since: 5, acceptedAt: 6, terminalAt: null,
});
const snapshotFlush = async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); };
/** Recovery grace verification reads this: the recovery child is open on the server. */
const recoveryChildRunning = (sessId: string) => async () => JSON.parse(sessionSnapshotFrame(sessId, {
  dispatch: snapshotDispatch("m-recover-child"),
})).snapshot;

function msgFrame(over: AnyFrame): OutboundMessageWire {
  return {
    type: "outbound.message",
    sessionKey: "agent:main:webchat:dm:s1",
    channel: "webchat",
    peer: { id: "s1", kind: "dm" },
    blocks: [],
    isFinal: false,
    ...over,
  } as unknown as OutboundMessageWire;
}

// ═══════════════ §8 partialJson offset 累加器 ═══════════════
describe("applyPartialJsonDelta (§8)", () => {
  test("offset===length → set (append)", () => {
    expect(applyPartialJsonDelta("", { partialJsonDelta: '{"a"', partialJsonOffset: 0 })).toEqual({
      action: "set",
      value: '{"a"',
    });
    expect(applyPartialJsonDelta('{"a"', { partialJsonDelta: ":1}", partialJsonOffset: 4 })).toEqual({
      action: "set",
      value: '{"a":1}',
    });
  });
  test("offset mismatch (dup/reorder/ring overlap) → drop", () => {
    expect(applyPartialJsonDelta('{"a"', { partialJsonDelta: "x", partialJsonOffset: 0 })).toEqual({ action: "drop" });
    expect(applyPartialJsonDelta('{"a"', { partialJsonDelta: "x", partialJsonOffset: 99 })).toEqual({ action: "drop" });
  });
  test("no delta fields → keep", () => {
    expect(applyPartialJsonDelta("x", {})).toEqual({ action: "keep" });
    expect(applyPartialJsonDelta("x", { partialJsonDelta: "y" })).toEqual({ action: "keep" });
  });
  test("recovery: after drop, offset===0 frame reseeds from null", () => {
    expect(applyPartialJsonDelta(null, { partialJsonDelta: "{", partialJsonOffset: 0 })).toEqual({
      action: "set",
      value: "{",
    });
  });
});

describe("parsePartialJson", () => {
  test("complete object", () => {
    expect(parsePartialJson('{"file_path":"/a","x":1}')).toEqual({ file_path: "/a", x: 1 });
  });
  test("partial trailing string value extracted", () => {
    expect(parsePartialJson('{"old_string":"hel')).toEqual({ old_string: "hel" });
  });
  test("top-level non-object → {}", () => {
    expect(parsePartialJson("[1,2]")).toEqual({});
    expect(parsePartialJson("garbage")).toEqual({});
  });
  test("never throws on adversarial input", () => {
    for (const s of ["", "{", '{"', '{"a":', '{"a":{', '{"a":"\\u', "{}}}", '{"a":\\']) {
      expect(() => parsePartialJson(s)).not.toThrow();
    }
  });
});

// ═══════════════ §3 frameSeq 游标 ═══════════════
describe("getFrameSeqCursor (§3 严禁全局单游标)", () => {
  test("peer: prefix falls back to legacy single cursor", () => {
    expect(getFrameSeqCursor(undefined, 7, "peer:s1")).toBe(7);
  });
  test("agent-scoped sessionKey never inherits legacy cursor (starts at 0)", () => {
    // A 容器推到 50 后 B 容器从 1 起的帧不能被全局游标当 dup 丢掉。
    expect(getFrameSeqCursor({ "agent:a:webchat:dm:s1": 50 }, 50, "agent:b:webchat:dm:s1")).toBe(0);
  });
  test("byKey hit wins", () => {
    expect(getFrameSeqCursor({ "agent:a:webchat:dm:s1": 12 }, 0, "agent:a:webchat:dm:s1")).toBe(12);
  });
});

// ═══════════════ 空轮分类 + auto-continue cap ═══════════════
describe("classifyEmptyTurn / shouldAutoContinueEmptyTurn", () => {
  test("thinking is NOT an answer (GLM 想了没说 bug)", () => {
    const messages = [
      { id: "u1", role: "user" },
      { id: "t1", role: "thinking" },
    ];
    const r = classifyEmptyTurn({ messages, targetMsgId: "u1", hasAnswerOutput: false, stopReason: "end_turn" });
    expect(r.insert).toBe(true);
  });
  test("answer-bearing message after target → no notice", () => {
    const messages = [
      { id: "u1", role: "user" },
      { id: "a1", role: "assistant" },
    ];
    expect(classifyEmptyTurn({ messages, targetMsgId: "u1", hasAnswerOutput: false }).insert).toBe(false);
  });
  test("countAnswerBlocks whitelist excludes thinking/tool_result", () => {
    expect(countAnswerBlocks([{ kind: "thinking" }, { kind: "tool_result" }])).toBe(0);
    expect(countAnswerBlocks([{ kind: "text" }, { kind: "tool_use" }, { kind: "plan" }])).toBe(3);
  });
  test("auto-continue only on end_turn, capped once", () => {
    const messages = [{ id: "u1", role: "user" }];
    expect(shouldAutoContinueEmptyTurn({ messages, targetMsgId: "u1", stopReason: "end_turn" })).toBe(true);
    expect(shouldAutoContinueEmptyTurn({ messages, targetMsgId: "u1", stopReason: "max_tokens" })).toBe(false);
    const withAuto = [
      { id: "u1", role: "user" },
      { id: "u2", role: "user", _isAutoRetry: true },
    ];
    expect(shouldAutoContinueEmptyTurn({ messages: withAuto, targetMsgId: "u1", stopReason: "end_turn" })).toBe(false);
  });
});

describe("isRecoveryControlUserTurn / lastRealUserTurn", () => {
  test("lineage-only recovery child is a control row even after _isAutoRetry is lost", () => {
    expect(isRecoveryControlUserTurn({
      role: "user",
      _recoveryOfClientMessageId: "u-real",
    })).toBe(true);
    expect(isRecoveryControlUserTurn({
      role: "user",
      _recoveryMode: "checkpoint",
    })).toBe(true);
    expect(isRecoveryControlUserTurn({
      role: "user",
      _isAutoRetry: true,
    })).toBe(true);
    expect(isRecoveryControlUserTurn({
      role: "user",
      text: "真实提问",
    })).toBe(false);
    expect(isRecoveryControlUserTurn({
      role: "assistant",
      _recoveryOfClientMessageId: "u-real",
    })).toBe(false);
  });

  test("regenerate walks past a lineage-only recovery child to the real user question", () => {
    const real = { id: "u-real", role: "user" as const, text: "原始提问" };
    const child = {
      id: "u-child",
      role: "user" as const,
      text: "↻ 从断点继续",
      _recoveryOfClientMessageId: "u-real",
    };
    expect(lastRealUserTurn([real, child])?.id).toBe("u-real");
    expect(lastRealUserTurn([real, child])?.text).toBe("原始提问");
    expect(lastRealUserTurn([
      real,
      { id: "u-legacy", role: "user" as const, text: "↻ 自动重试", _isAutoRetry: true },
    ])?.id).toBe("u-real");
  });
});

// ═══════════════ §5 close code 语义 ═══════════════
describe("classifyClose / nonAuthPolicyCloseInfo (§5)", () => {
  test("4503 reads retryAfterSec clamp [1s,60s] (12-min loop fix)", () => {
    const d = classifyClose(4503, JSON.stringify({ retryAfterSec: 5, reason: "provisioning" }));
    expect(d.action).toBe("reconnect");
    expect(d.serverHintedDelay).toBeGreaterThanOrEqual(5000);
    expect(d.serverHintedDelay).toBeLessThan(6000);
    expect(d.provisioning).toBe(true);
  });
  test("4503 retryAfterSec clamped to 60s upper bound", () => {
    const d = classifyClose(4503, JSON.stringify({ retryAfterSec: 9999, reason: "starting" }));
    expect(d.serverHintedDelay).toBeGreaterThanOrEqual(60000);
    expect(d.serverHintedDelay).toBeLessThan(60600);
  });
  test("1008 → auth refresh path", () => {
    expect(classifyClose(1008, "").action).toBe("auth_1008");
  });
  test("4506 insufficient_credits → policy + billing", () => {
    const d = classifyClose(4506, "");
    expect(d.action).toBe("policy");
    expect(d.policy?.billing).toBe(true);
  });
  test("plain 1006 → standard reconnect, no server hint", () => {
    const d = classifyClose(1006, "");
    expect(d.action).toBe("reconnect");
    expect(d.serverHintedDelay).toBe(0);
  });
  test("nonAuthPolicyCloseInfo recognizes reason strings", () => {
    expect(nonAuthPolicyCloseInfo(0, "too_many_connections")?.status).toBe("连接数超限");
    expect(nonAuthPolicyCloseInfo(0, "unauthorized_model")?.status).toBe("模型未开通");
    expect(nonAuthPolicyCloseInfo(1006, "")).toBeNull();
  });
  test("4503 provisioning now carries a friendly closeReasonLabel too", () => {
    const d = classifyClose(4503, JSON.stringify({ retryAfterSec: 3, reason: "provisioning" }));
    expect(d.provisioning).toBe(true);
    expect(d.closeReasonLabel).toContain("环境启动中");
  });
  test("4504 starting sets label but NOT provisioning boolean (gate is 4503-only)", () => {
    const d = classifyClose(4504, JSON.stringify({ retryAfterSec: 3, reason: "starting" }));
    expect(d.provisioning).toBe(false);
    expect(d.closeReasonLabel).toContain("环境启动中");
  });
  test("known error reason still maps to its label", () => {
    const d = classifyClose(4503, JSON.stringify({ retryAfterSec: 3, reason: "image_outdated" }));
    expect(d.closeReasonLabel).toBe("运行环境更新中，稍后自动重试");
  });
  test("4509 服务重启 → 瞬态 reconnect + fastFirstReconnect + 「服务更新中」横幅,绝不落 policy/错误路径", () => {
    const d = classifyClose(4509, "server_restart");
    expect(d.action).toBe("reconnect");
    expect(d.serverHintedDelay).toBe(0);
    expect(d.fastFirstReconnect).toBe(true);
    expect(d.provisioning).toBe(false);
    expect(d.closeReasonLabel).toContain("服务更新中");
    expect(serverRestartFirstDelay(() => 0)).toBe(250);
    expect(serverRestartFirstDelay(() => 0.9999)).toBeLessThan(600);
    expect(serverRestartFirstDelay(() => 0.9999)).toBeGreaterThanOrEqual(250);
    const first = nextReconnectDelay(d, 0, () => 0.5);
    expect(first).toEqual({ delay: 425, nextAttempts: 1 });
    const second = nextReconnectDelay(d, first.nextAttempts, () => 0.5);
    expect(second.delay).toBeGreaterThanOrEqual(4000);
    expect(second.delay).toBeLessThan(5001);
    expect(second.nextAttempts).toBe(2);
  });
  test("4509 不被误判为连接数超限(与 4505 kick 语义分流)", () => {
    expect(nonAuthPolicyCloseInfo(4509, "server_restart")).toBeNull();
  });
  test("backoff 2/4/8/16/30s ladder + jitter cap", () => {
    expect(backoffDelay(0)).toBeGreaterThanOrEqual(2000);
    expect(backoffDelay(0)).toBeLessThan(3001);
    expect(backoffDelay(10)).toBeLessThan(31001); // capped 30s + jitter
  });
});

describe("deriveConnBanner (弱网重连三态)", () => {
  test("connected → 不显条 (null)", () => {
    expect(
      deriveConnBanner({ cls: "connected", label: "已连接", browserOnline: true, provisioning: false }),
    ).toBeNull();
  });
  test("浏览器离线 → 「网络已断开」warning (无倒计时归因用户侧断网)", () => {
    const b = deriveConnBanner({ cls: "disconnected", label: "离线", browserOnline: false, provisioning: false });
    expect(b).toEqual({ tone: "warning", text: "网络已断开，恢复后自动重连" });
  });
  test("provisioning(在线) → 「环境启动中」info", () => {
    const b = deriveConnBanner({
      cls: "disconnected",
      label: "环境启动中，正在为你准备工作区 · 3 秒后重试…",
      browserOnline: true,
      provisioning: true,
    });
    expect(b).toEqual({ tone: "info", text: "环境启动中，正在为你准备工作区…" });
  });
  test("服务端重连(在线,非供给) → 呈现 status.label(含 closeReasonLabel + 倒计时)", () => {
    const b = deriveConnBanner({
      cls: "disconnected",
      label: "运行镜像更新中，稍后自动重试 · 8 秒后重试…",
      browserOnline: true,
      provisioning: false,
    });
    expect(b).toEqual({ tone: "warning", text: "运行镜像更新中，稍后自动重试 · 8 秒后重试…" });
  });
  test("connecting cls → info tone", () => {
    const b = deriveConnBanner({ cls: "connecting", label: "连接中…", browserOnline: true, provisioning: false });
    expect(b).toEqual({ tone: "info", text: "连接中…" });
  });
  test("离线优先级高于 provisioning(两者同真时归因断网)", () => {
    const b = deriveConnBanner({ cls: "disconnected", label: "x", browserOnline: false, provisioning: true });
    expect(b?.text).toBe("网络已断开，恢复后自动重连");
  });
});

describe("onopenSetInitialStatus / bridge error", () => {
  test("non-empty offline queue shows 补发 not 已连接", () => {
    expect(onopenSetInitialStatus(3)).toEqual(["补发离线消息… (3)", "connecting"]);
    expect(onopenSetInitialStatus(0)).toEqual(["已连接", "connected"]);
  });
  test("normalize + friendly", () => {
    expect(normalizeBridgeErrorCode("ERR_INSUFFICIENT_CREDITS")).toBe("insufficient_credits");
    expect(friendlyBridgeErrorMessage("INSUFFICIENT_CREDITS")).toMatch(/免费额度已用完/);
  });
});

// 模型权威 gate 的拒帧(bridge / egress;方案 §4 R3-m12)。此前这些码全落进"系统暂时不可用"
// 的通用兜底 —— 用户既不知道发生了什么，也不知道可以保留进度继续。
describe("模型权威拒帧的用户向文案(MODEL_CONFIG_CHANGED_RETRY_TURN 等)", () => {
  test("MODEL_CONFIG_CHANGED_RETRY_TURN → 归一 + 明确告知可继续，且不是通用兜底", () => {
    expect(normalizeBridgeErrorCode("MODEL_CONFIG_CHANGED_RETRY_TURN")).toBe(
      "model_config_changed_retry_turn",
    );
    const msg = friendlyBridgeErrorMessage("MODEL_CONFIG_CHANGED_RETRY_TURN");
    expect(msg).toMatch(/模型配置/);
    expect(msg).toMatch(/继续/);
    expect(msg).not.toMatch(/原样重发/);
    expect(msg).not.toMatch(/系统暂时不可用/);
  });

  // 2026-10-06 个人版:一轮 Box 回合跑了 22 次调用(275 积分)后,第 23 次被 egress 的 epoch fence 拒掉,
  // 卡片却写「本轮已停止(不计费)」。拒帧可以发生在回合中途,整轮不计费这句话不成立;
  // 手动继续保留之前的上下文，不能借旧 regenerate 入口原样重发。
  test("MODEL_CONFIG_CHANGED_RETRY_TURN 文案不声称整轮不计费,按钮名与卡片实际一致", () => {
    const msg = friendlyBridgeErrorMessage("MODEL_CONFIG_CHANGED_RETRY_TURN");
    expect(msg).not.toMatch(/本轮已停止（不计费）|本轮不计费|本轮未扣费|本轮不收费/);
    expect(msg).toMatch(/已完成的调用照常计费/);
    expect(msg).toMatch(/被拒的这一次不计费/);
    expect(msg).toMatch(/继续/);
    expect(msg).not.toMatch(/「重新尝试」|「重试」|原样重发/);
  });

  test("MODEL_NOT_AVAILABLE / UNRESOLVED_AGENT_MODEL → 引导换模型,而非「稍后重试」", () => {
    expect(friendlyBridgeErrorMessage("MODEL_NOT_AVAILABLE")).toMatch(/模型/);
    expect(friendlyBridgeErrorMessage("MODEL_NOT_AVAILABLE")).not.toMatch(/系统暂时不可用/);
    expect(friendlyBridgeErrorMessage("UNRESOLVED_AGENT_MODEL")).toMatch(/选择模型/);
  });

  test("MODEL_AUTHORITY_UNAVAILABLE / MODEL_CATALOG_UNAVAILABLE → 稍后重试文案", () => {
    expect(friendlyBridgeErrorMessage("MODEL_AUTHORITY_UNAVAILABLE")).toMatch(/稍后/);
    expect(friendlyBridgeErrorMessage("MODEL_CATALOG_UNAVAILABLE")).toMatch(/稍后/);
  });

  test("DURABLE_DISPATCH_UNAVAILABLE → 派发未接入执行通道,非通用兜底", () => {
    expect(normalizeBridgeErrorCode("DURABLE_DISPATCH_UNAVAILABLE")).toBe(
      "durable_dispatch_unavailable",
    );
    const msg = friendlyBridgeErrorMessage("DURABLE_DISPATCH_UNAVAILABLE");
    expect(msg).toMatch(/执行通道/);
    expect(msg).toMatch(/继续/);
    expect(msg).not.toMatch(/系统暂时不可用/);
  });

  test("配置变更/模型下架 = 预期业务态(不自动上报);catalog 不可用 = 基建故障(要上报)", () => {
    expect(EXPECTED_TURN_ERR_CODES.has("model_config_changed_retry_turn")).toBe(true);
    expect(EXPECTED_TURN_ERR_CODES.has("model_not_available")).toBe(true);
    expect(EXPECTED_TURN_ERR_CODES.has("model_authority_unavailable")).toBe(false);
    expect(EXPECTED_TURN_ERR_CODES.has("model_catalog_unavailable")).toBe(false);
  });
});

// friendlyBridgeErrorMessage 服务端 message 白名单透传(任务①/⑥)。
describe("friendlyBridgeErrorMessage · 服务端 message 白名单", () => {
  test("container_outdated(allowPublicServerMessage) 带合法 message → 透传服务端原因", () => {
    const msg = friendlyBridgeErrorMessage("container_outdated", "运行环境已升级到 v9，请刷新页面。");
    expect(msg).toBe("运行环境已升级到 v9，请刷新页面。");
  });

  test("container_outdated 带 JSON 形态 message → 回按码文案(不透传技术串)", () => {
    const msg = friendlyBridgeErrorMessage(
      "container_outdated",
      '{"error":"image_missing","status":503}',
    );
    expect(msg).not.toMatch(/image_missing|503|\{/);
    expect(msg).toMatch(/刷新页面/); // 按码文案仍指向「刷新」而非「重试」
  });

  test("非白名单码(rate_limited)即便带合法 message 也不透传 → 按码文案", () => {
    const msg = friendlyBridgeErrorMessage("rate_limited", "slow down please");
    expect(msg).not.toMatch(/slow down/);
    expect(msg).toMatch(/稍后|重试/);
  });

  test("model_capacity → 引导稍后重试或切换模型(新增码,非兜底)", () => {
    const msg = friendlyBridgeErrorMessage("model_capacity");
    expect(msg).not.toMatch(/系统暂时不可用/);
    expect(msg).toMatch(/切换|模型|重试/);
  });

  test("container_outdated 正文指向刷新页面(不是重试)", () => {
    expect(friendlyBridgeErrorMessage("container_outdated")).toMatch(/刷新页面/);
  });
});

describe("模型路由错误的公开文案与详情", () => {
  test("route unavailable 使用供应商中性文案，不泄露 GPT 路由名", () => {
    const message = friendlyBridgeErrorMessage("CODEX_ROUTE_UNAVAILABLE");
    expect(message).toBe("模型服务暂时不可用，你的消息已保留，请稍后重试。");
    expect(message).not.toContain("GPT");
  });

  test("无 trace 时不生成重复详情，有 trace 时只展示安全请求 ID", () => {
    expect(safeBridgeErrorDetail("CODEX_ROUTE_UNAVAILABLE")).toBe("");
    expect(safeBridgeErrorDetail("CODEX_ROUTE_UNAVAILABLE", " trace-12345678 "))
      .toBe("请求 ID：trace-12345678");
  });
});

// ═══════════════ applyTurnStatus retrying 软提示(任务③)═══════════════
function turnStatusFrame(over: AnyFrame): Parameters<typeof applyTurnStatus>[1] {
  return {
    type: "outbound.turn_status",
    sessionKey: "agent:main:webchat:dm:s1",
    channel: "webchat",
    peer: { id: "s1", kind: "dm" },
    ...over,
  } as unknown as Parameters<typeof applyTurnStatus>[1];
}

function turnUsageFrame(over: AnyFrame): Parameters<typeof applyTurnUsage>[1] {
  return {
    type: "outbound.turn_usage",
    sessionKey: "agent:main:webchat:dm:s1",
    channel: "webchat",
    peer: { id: "s1", kind: "dm" },
    clientMessageId: "u1",
    usage: { totalTokens: 1 },
    ...over,
  } as unknown as Parameters<typeof applyTurnUsage>[1];
}

function callUsageFrame(over: AnyFrame): Parameters<typeof applyCallUsage>[1] {
  return {
    type: "outbound.call_usage",
    sessionKey: "agent:main:webchat:dm:s1",
    channel: "webchat",
    peer: { id: "s1", kind: "dm" },
    clientMessageId: "u1",
    call: {
      callId: "a1-ccb-1",
      targetIds: ["tool-block-1"],
      usage: { totalTokens: 1 },
    },
    ...over,
  } as unknown as Parameters<typeof applyCallUsage>[1];
}

describe("applyTurnStatus retrying 判别联合", () => {
  test("OCV5-1215: gateway retry uses real scheduled count and deadline, not legacy max", () => {
    const s = sess();
    const retryAt = Date.now() + 30_000;
    applyTurnStatus(s, turnStatusFrame({ status: "retrying", retry: { attempt: 4, max: 5, delayMs: 30_000, retryAt } }));
    expect(s._turnStatus).toMatchObject({ retryStatus: { state: "scheduled", attempt: 4, maxAttempts: 5, retryAt } });
  });
  test("status=retrying → _turnStatus 建模为 {kind,attempt,max,retryAt}", () => {
    const s = sess();
    const retryAt = Date.now() + 5000;
    applyTurnStatus(s, turnStatusFrame({ status: "retrying", retry: { attempt: 2, max: 3, delayMs: 5000, retryAt } }));
    expect(isRetryingTurnStatus(s._turnStatus)).toBe(true);
    expect(s._turnStatus).toEqual({ kind: "retrying", attempt: 2, max: 10, retryAt });
  });

  test("compacting 现状不变(字符串态)", () => {
    const s = sess();
    applyTurnStatus(s, turnStatusFrame({ status: "compacting" }));
    expect(s._turnStatus).toBe("compacting");
  });

  // OCV5-704: 「正在压缩上下文 (Ns)」 counted from turn start (1943s at minute 32 of a turn
  // whose compaction took 56s). The phase keeps its own start.
  test("compacting 记录阶段起点;重复 compacting 帧不重置;null 清除", () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(1_000_000);
      const s = sess();
      s._turnStartedAt = 1_000;
      applyTurnStatus(s, turnStatusFrame({ status: "compacting" }));
      expect(s._turnStatusSince).toBe(1_000_000);
      vi.setSystemTime(1_030_000);
      applyTurnStatus(s, turnStatusFrame({ status: "compacting" }));
      expect(s._turnStatusSince).toBe(1_000_000);
      applyTurnStatus(s, turnStatusFrame({ status: null }));
      expect(s._turnStatusSince).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  test("waiting_for_user → 明确的人类等待态", () => {
    const s = sess();
    applyTurnStatus(s, turnStatusFrame({ status: "waiting_for_user" }));
    expect(s._turnStatus).toBe("waiting_for_user");
  });

  test("status=null 复位帧 → 清 retrying 软提示", () => {
    const s = sess();
    applyTurnStatus(s, turnStatusFrame({ status: "retrying", retry: { attempt: 1, max: 3, delayMs: 2000, retryAt: Date.now() + 2000 } }));
    expect(isRetryingTurnStatus(s._turnStatus)).toBe(true);
    applyTurnStatus(s, turnStatusFrame({ status: null }));
    expect(s._turnStatus).toBeNull();
  });

  test("null 帧丢失时,下一 attempt 的内容帧自动清 retrying(防粘住)", () => {
    const s = sess();
    s._sendingInFlight = true;
    applyTurnStatus(s, turnStatusFrame({ status: "retrying", retry: { attempt: 2, max: 3, delayMs: 3000, retryAt: Date.now() + 3000 } }));
    expect(isRetryingTurnStatus(s._turnStatus)).toBe(true);
    // 引擎在下一 attempt 产出真实文本内容(非 tail-only)→ 流恢复,软提示自动消解。
    applyOutboundMessage(
      s,
      msgFrame({ blocks: [{ kind: "text", text: "重试成功后的回复" }], frameSeq: 1 }),
      {},
    );
    expect(s._turnStatus).toBeNull();
  });

  test("tool_output_tail-only 帧不清 retrying(不是内容恢复)", () => {
    const s = sess();
    s._sendingInFlight = true;
    applyTurnStatus(s, turnStatusFrame({ status: "retrying", retry: { attempt: 2, max: 3, delayMs: 3000, retryAt: Date.now() + 3000 } }));
    applyOutboundMessage(
      s,
      msgFrame({ blocks: [{ kind: "tool_output_tail", blockId: "b1", tail: "x", totalBytes: 1 }], frameSeq: 1 }),
      {},
    );
    expect(isRetryingTurnStatus(s._turnStatus)).toBe(true);
  });

  test("终态 error 帧 → clearTurnTiming 清 _turnStatus", () => {
    const s = sess();
    s._sendingInFlight = true;
    s._activeClientMessageId = "u1";
    applyTurnStatus(s, turnStatusFrame({ status: "retrying", retry: { attempt: 3, max: 3, delayMs: 0, retryAt: Date.now() } }));
    applyOutboundError(s, {
      type: "outbound.error",
      sessionKey: "k",
      channel: "webchat",
      peer: { id: "s1", kind: "dm" },
      code: "model_capacity",
      message: "at capacity",
      clientMessageId: "u1",
      isFinal: false,
    } as never);
    expect(s._turnStatus).toBeNull();
  });

  test("status=working → 刷新 lastFrameAt、写入 hint、不落消息行", () => {
    const s = sess();
    const before = s.messages.length;
    applyTurnStatus(s, turnStatusFrame({ status: "working", detail: "Read foo.ts" }));
    expect(s._turnProgressHint).toBe("Read foo.ts");
    expect(s._turnStatus == null).toBe(true);
    expect(s._lastFrameAt).toEqual(expect.any(Number));
    expect(s.messages.length).toBe(before);
  });

  test("旧前端兼容: unknown status 不抛、不落消息行、仍刷新 lastFrameAt", () => {
    const s = sess();
    const before = s.messages.length;
    applyTurnStatus(s, turnStatusFrame({ status: "subtask" }));
    expect(s._turnStatus).toBeNull();
    expect(s.messages.length).toBe(before);
    expect(s._lastFrameAt).toEqual(expect.any(Number));
  });

  test("engine_starting / engine_resuming → 写入阶段态,null 帧清除", () => {
    const s = sess();
    const before = s.messages.length;
    applyTurnStatus(s, turnStatusFrame({ status: "engine_starting" }));
    expect(s._turnStatus).toBe("engine_starting");
    applyTurnStatus(s, turnStatusFrame({ status: "engine_resuming" }));
    expect(s._turnStatus).toBe("engine_resuming");
    expect(s.messages.length).toBe(before);
    applyTurnStatus(s, turnStatusFrame({ status: null }));
    expect(s._turnStatus).toBeNull();
  });

  test("INC-20261028-STALE-ENGINE-STARTING: hello detached 快照记录时刻并补起算点", () => {
    const s = sess();
    s._turnStartedAt = null;
    applyTurnStatus(s, turnStatusFrame({ status: "engine_starting" }));
    applyTurnStatus(s, turnStatusFrame({ status: null, meta: { detached: true, since: 1_793_188_004_000 } }));
    expect(s._turnStatus).toBeNull();
    expect(s._turnDetachedAt).toEqual(expect.any(Number));
    expect(s._turnStartedAt).toBe(1_793_188_004_000);
    expect(s._lastFrameAt! <= s._turnDetachedAt!).toBe(true);
  });

  test("无 meta.detached 的普通 turn_status 不标 detached、不改起算点", () => {
    const s = sess();
    s._turnStartedAt = 123;
    applyTurnStatus(s, turnStatusFrame({ status: null }));
    expect(s._turnDetachedAt).toBeUndefined();
    expect(s._turnStartedAt).toBe(123);
  });

  test("清态 null 帧丢失时,首个内容帧兜底清 engine_*(防启动态粘住)", () => {
    const s = sess();
    s._sendingInFlight = true;
    applyTurnStatus(s, turnStatusFrame({ status: "engine_resuming" }));
    expect(s._turnStatus).toBe("engine_resuming");
    applyOutboundMessage(
      s,
      msgFrame({ blocks: [{ kind: "thinking", text: "首个思考增量" }], frameSeq: 1 }),
      {},
    );
    expect(s._turnStatus).toBeNull();
  });

  test("tool_output_tail-only 帧不清 engine_*(不是内容恢复)", () => {
    const s = sess();
    s._sendingInFlight = true;
    applyTurnStatus(s, turnStatusFrame({ status: "engine_starting" }));
    applyOutboundMessage(
      s,
      msgFrame({ blocks: [{ kind: "tool_output_tail", blockId: "b1", tail: "x", totalBytes: 1 }], frameSeq: 1 }),
      {},
    );
    expect(s._turnStatus).toBe("engine_starting");
  });

  test("status=null 清 working hint", () => {
    const s = sess();
    applyTurnStatus(s, turnStatusFrame({ status: "working", detail: "Grep keepalive" }));
    expect(s._turnProgressHint).toBe("Grep keepalive");
    applyTurnStatus(s, turnStatusFrame({ status: null }));
    expect(s._turnProgressHint).toBeUndefined();
  });

  test("clearTurnTiming 清 working hint", () => {
    const s = sess();
    applyTurnStatus(s, turnStatusFrame({ status: "working", detail: "Bash npx tsc" }));
    clearTurnTiming(s);
    expect(s._turnProgressHint).toBeUndefined();
  });
});

describe("模型思考阶段(空思考也要让用户感知 agent 在响应)", () => {
  test("engine_starting → null → working(thinking):阶段态清空,hint 记为 thinking", () => {
    const s = sess();
    applyTurnStatus(s, turnStatusFrame({ status: "engine_starting" }));
    applyTurnStatus(s, turnStatusFrame({ status: null }));
    applyTurnStatus(s, turnStatusFrame({ status: "working", detail: MODEL_THINKING_WORKING_DETAIL }));
    expect(s._turnStatus).toBeNull();
    expect(s._turnProgressHint).toBe(MODEL_THINKING_WORKING_DETAIL);
  });

  test("null 清态帧丢失:单凭 working(thinking) 也结束 engine_*,其它 working 不动启动态", () => {
    const s = sess();
    applyTurnStatus(s, turnStatusFrame({ status: "engine_resuming" }));
    applyTurnStatus(s, turnStatusFrame({ status: "working", detail: "Bash npx tsc" }));
    expect(s._turnStatus).toBe("engine_resuming");
    applyTurnStatus(s, turnStatusFrame({ status: "working", detail: MODEL_THINKING_WORKING_DETAIL }));
    expect(s._turnStatus).toBeNull();
    expect(s._turnProgressHint).toBe(MODEL_THINKING_WORKING_DETAIL);
  });

  test("思考中:文案为「深度思考中 (Ns)」,不再是「正在启动引擎」,也不是「执行操作」", () => {
    const out = computeTypingLabel({
      name: "全能助手",
      secs: 8,
      silenceMs: 2_000,
      progressHint: MODEL_THINKING_WORKING_DETAIL,
    });
    expect(out.text).toBe("全能助手 深度思考中 (8s)");
    const long = computeTypingLabel({
      name: "全能助手",
      secs: 136,
      silenceMs: 4_000,
      progressHint: MODEL_THINKING_WORKING_DETAIL,
    });
    expect(long.text).toContain("深度思考中 (136s)");
    expect(long.text).not.toContain("启动引擎");
    expect(long.text).not.toContain("无新数据");
    expect(long.cls).toBe("long-thinking");
  });

  test("keepalive 断了(真静默)仍按静默升级,但不再展示焦虑的「无新数据」", () => {
    const out = computeTypingLabel({
      name: "助手",
      secs: 136,
      silenceMs: STALE_WARN_MS,
      progressHint: MODEL_THINKING_WORKING_DETAIL,
    });
    expect(out.cls).toBe("stale-warn");
    expect(out.text).toContain("深度思考中");
    expect(out.text).not.toContain("无新数据");
  });

  test("null 复位帧丢失:正文内容帧兜底清 thinking hint,思考增量帧不清", () => {
    const s = sess();
    s._sendingInFlight = true;
    applyTurnStatus(s, turnStatusFrame({ status: "working", detail: MODEL_THINKING_WORKING_DETAIL }));
    applyOutboundMessage(s, msgFrame({ blocks: [{ kind: "thinking", text: "思考增量" }], frameSeq: 1 }), {});
    expect(s._turnProgressHint).toBe(MODEL_THINKING_WORKING_DETAIL);
    applyOutboundMessage(s, msgFrame({ blocks: [{ kind: "text", text: "正文" }], frameSeq: 2 }), {});
    expect(s._turnProgressHint).toBeUndefined();
  });
});

describe("computeTypingLabel progressHint vs stall", () => {
  test("progressHint 在 silence 低于 warn 时展示中文动作，不回显工具名/路径", () => {
    const out = computeTypingLabel({
      name: "助手",
      secs: 20,
      silenceMs: 5_000,
      progressHint: "Read foo.ts",
    });
    expect(out.text).toContain("读取文件");
    expect(out.text).not.toContain("Read");
    expect(out.text).not.toContain("foo.ts");
    expect(out.text).not.toContain("无新数据");
  });

  test("stall 文案盖过 leftover progressHint，不假装在动且不展示「无新数据」", () => {
    const out = computeTypingLabel({
      name: "助手",
      secs: 120,
      silenceMs: STALE_WARN_MS,
      progressHint: "Read foo.ts",
    });
    expect(out.cls).toBe("stale-warn");
    expect(out.text).toContain("深度思考中");
    expect(out.text).not.toContain("无新数据");
    expect(out.text).not.toContain("Read foo.ts");
    expect(out.text).not.toContain("读取文件");
  });

  test("keepalive 刷新 silence 时按已耗时升级「深度思考中」预期管理文案", () => {
    // 思考型模型推理期:帧不断到达(silence 低)但首字未出,不能无限停留在「思考中 (Xs)」。
    const out = computeTypingLabel({ name: "助手", secs: 26, silenceMs: 2_000 });
    expect(out.text).toContain("深度思考中 (26s)");
    expect(out.text).toContain("可随时停止");
    expect(out.cls).toBe("long-thinking");
    // 阈值之下维持原「思考中」文案
    const early = computeTypingLabel({ name: "助手", secs: 15, silenceMs: 2_000 });
    expect(early.text).toContain("思考中 (15s)");
    expect(early.text).not.toContain("可随时停止");
  });

  test("上桌后不再回落「思考中」，厨房粘滞在 hint 空窗时保持动作", () => {
    const plated = computeTypingLabel({
      name: "助手",
      secs: 12,
      silenceMs: 1_000,
      hasPlated: true,
    });
    expect(plated.text).toContain("正在生成内容");
    expect(plated.text).not.toContain("思考中");

    const sticky = computeTypingLabel({
      name: "助手",
      secs: 20,
      silenceMs: 2_000,
      kitchenStickyHint: "Read foo.ts",
    });
    expect(sticky.text).toContain("读取文件");
    expect(sticky.text).not.toContain("思考中");
  });

  test("isPlatedAssistantMessage 只认助手正文，thinking/tool 是厨房", () => {
    expect(isPlatedAssistantMessage({ role: "assistant", text: "你好" })).toBe(true);
    expect(isPlatedAssistantMessage({ role: "thinking", text: "先想想" })).toBe(false);
    expect(isPlatedAssistantMessage({ role: "tool", text: "Read" })).toBe(false);
    expect(isPlatedAssistantMessage({ role: "assistant", text: "   " })).toBe(false);
  });

  test("Cursor StrReplace working-detail 活动行只显示写入文件", () => {
    const out = computeTypingLabel({
      name: "全能助手",
      secs: 1385,
      silenceMs: 1_000,
      progressHint:
        "StrReplace /home/agent/work/display-hardening/packages/commercial/src/db/pgSessionsBackend.ts",
    });
    expect(out.text).toContain("全能助手 写入文件 (1385s)");
    expect(out.text).not.toContain("StrReplace");
    expect(out.text).not.toContain("/home/");
  });
});

describe("applyTurnUsage 实时 token 权威快照", () => {
  test("上游暂无 exact usage 时按真实流式增量显示约数，exact 到达后重新锚定", () => {
    const s = sess();
    const user = addMessage(s, "user", "abcd", { id: "u1", status: "sent" });
    s._activeClientMessageId = user.id;
    s._sendingInFlight = true;

    applyOutboundMessage(s, msgFrame({
      frameSeq: 1,
      clientMessageId: user.id,
      blocks: [{ kind: "thinking", text: "efgh" }],
    }));
    const first = s._liveTurnUsage?.usage.totalTokens ?? 0;
    expect(s._liveTurnUsage?.usage.estimated).toBe(true);

    applyOutboundMessage(s, msgFrame({
      frameSeq: 2,
      clientMessageId: user.id,
      blocks: [{ kind: "text", text: "ijklmnop" }],
    }));
    const second = s._liveTurnUsage?.usage.totalTokens ?? 0;
    expect(second).toBeGreaterThan(first);

    applyTurnUsage(s, turnUsageFrame({
      frameSeq: 3,
      clientMessageId: user.id,
      usage: { totalTokens: 100, inputTokens: 90, outputTokens: 10 },
    }));
    expect(s._liveTurnUsage?.usage).toMatchObject({
      totalTokens: 100,
      inputTokens: 90,
      outputTokens: 10,
    });
    expect(s._liveTurnUsage?.usage.estimated).toBeUndefined();

    applyOutboundMessage(s, msgFrame({
      frameSeq: 4,
      clientMessageId: user.id,
      blocks: [{ kind: "text", text: "qrst" }],
    }));
    expect(s._liveTurnUsage?.usage).toMatchObject({
      totalTokens: 101,
      inputTokens: 90,
      outputTokens: 10,
      estimated: true,
    });
  });

  test("累计 tool input 快照只计算正向增量，重复 frameSeq 与跨 turn 帧不计", () => {
    const s = sess();
    const user = addMessage(s, "user", "run", { id: "u1", status: "sent" });
    s._activeClientMessageId = user.id;
    s._sendingInFlight = true;

    applyOutboundMessage(s, msgFrame({
      frameSeq: 1,
      clientMessageId: user.id,
      blocks: [{
        kind: "tool_use",
        blockId: "tool-live",
        toolName: "Bash",
        partialJsonDelta: "{\"command\":\"echo",
        partialJsonOffset: 0,
        partial: true,
      }],
    }));
    const first = s._liveTurnUsage?.usage.totalTokens ?? 0;

    applyOutboundMessage(s, msgFrame({
      frameSeq: 2,
      clientMessageId: user.id,
      blocks: [{
        kind: "tool_use",
        blockId: "tool-live",
        toolName: "Bash",
        partialJsonDelta: "{\"command\":\"echo",
        partialJsonOffset: 0,
        partial: true,
      }],
    }));
    expect(s._liveTurnUsage?.usage.totalTokens).toBe(first);

    applyOutboundMessage(s, msgFrame({
      frameSeq: 3,
      clientMessageId: user.id,
      blocks: [{
        kind: "tool_use",
        blockId: "tool-live",
        toolName: "Bash",
        inputJson: { command: "echo ok" },
        partial: false,
      }],
    }));
    const completed = s._liveTurnUsage?.usage.totalTokens ?? 0;
    expect(completed).toBeGreaterThanOrEqual(first);

    applyOutboundMessage(s, msgFrame({
      frameSeq: 3,
      clientMessageId: user.id,
      blocks: [{ kind: "text", text: "duplicate" }],
    }));
    expect(s._liveTurnUsage?.usage.totalTokens).toBe(completed);

    applyOutboundMessage(s, msgFrame({
      frameSeq: 4,
      clientMessageId: "other-turn",
      blocks: [{ kind: "text", text: "stale" }],
    }));
    expect(s._liveTurnUsage?.usage.totalTokens).toBe(completed);
  });

  test("只替换当前 exact turn，忽略 stale turn，并随终态清理", () => {
    const s = sess();
    s._activeClientMessageId = "u1";
    s._sendingInFlight = true;

    applyTurnUsage(s, turnUsageFrame({ frameSeq: 1, usage: { totalTokens: 128 } }));
    expect(s._liveTurnUsage).toMatchObject({
      clientMessageId: "u1",
      usage: { totalTokens: 128 },
    });

    applyTurnUsage(s, turnUsageFrame({
      frameSeq: 2,
      clientMessageId: "stale-turn",
      usage: { totalTokens: 999 },
    }));
    expect(s._liveTurnUsage?.usage.totalTokens).toBe(128);

    applyTurnUsage(s, turnUsageFrame({ frameSeq: 3, usage: { totalTokens: 256 } }));
    expect(s._liveTurnUsage?.usage.totalTokens).toBe(256);

    applyOutboundMessage(s, msgFrame({
      frameSeq: 4,
      clientMessageId: "u1",
      blocks: [],
      isFinal: true,
    }));
    expect(s._liveTurnUsage).toBeUndefined();
  });

  test("tool-only turn 的 final durable meta 接棒实时快照", () => {
    const s = sess();
    const user = addMessage(s, "user", "run", { id: "u1", status: "sent" });
    s._activeClientMessageId = user.id;
    s._sendingInFlight = true;
    applyOutboundMessage(s, msgFrame({
      frameSeq: 1,
      clientMessageId: user.id,
      blocks: [{
        kind: "tool_use",
        blockId: "tool-usage",
        toolName: "Bash",
        inputJson: { command: "pwd" },
        partial: false,
      }],
    }));
    expect(s._liveTurnUsage?.usage).toMatchObject({
      estimated: true,
    });
    applyTurnUsage(s, turnUsageFrame({
      frameSeq: 2,
      clientMessageId: user.id,
      usage: { totalTokens: 40 },
    }));
    applyOutboundMessage(s, msgFrame({
      frameSeq: 3,
      clientMessageId: user.id,
      blocks: [],
      isFinal: true,
      meta: { totalTokens: 42, inputTokens: 35, outputTokens: 7 },
    }));

    const tool = s.messages.find((message) => message.role === "tool");
    expect(tool?.usage).toMatchObject({
      totalTokens: 42,
      inputTokens: 35,
      outputTokens: 7,
    });
    expect(s._liveTurnUsage).toBeUndefined();
  });
});

describe("applyCallUsage 每张卡片调用 token 快照", () => {
  test("按 durable blockId 绑定工具卡并实时替换同一次调用的绝对值", () => {
    const s = sess();
    s._activeClientMessageId = "u1";
    const tool = addMessage(s, "tool", "", {
      id: "tool-message-1",
      blockId: "tool-block-1",
      toolName: "Bash",
    });
    s._blockIdToMsgId?.set("tool-block-1", tool.id);

    applyCallUsage(s, callUsageFrame({
      frameSeq: 1,
      call: {
        callId: "a1-ccb-1",
        targetIds: ["tool-block-1"],
        usage: { totalTokens: 128 },
      },
    }));
    expect(tool._callUsage).toEqual({
      callId: "a1-ccb-1",
      targetIds: ["tool-block-1"],
      usage: { totalTokens: 128 },
    });

    applyCallUsage(s, callUsageFrame({
      frameSeq: 2,
      call: {
        callId: "a1-ccb-1",
        targetIds: ["tool-block-1"],
        usage: { totalTokens: 2_048 },
      },
    }));
    expect(tool._callUsage?.usage.totalTokens).toBe(2_048);
  });

  test("同一次调用的并行卡片共享完整 exact 值，不做伪均分", () => {
    const s = sess();
    s._activeClientMessageId = "u1";
    const first = addMessage(s, "thinking", "分析一", { id: "thinking-1" });
    const second = addMessage(s, "thinking", "分析二", { id: "thinking-2" });
    applyCallUsage(s, callUsageFrame({
      frameSeq: 1,
      call: {
        callId: "a1-codex-1",
        targetIds: [first.id, second.id],
        usage: { totalTokens: 123_456 },
      },
    }));
    expect(first._callUsage?.usage.totalTokens).toBe(123_456);
    expect(second._callUsage).toEqual(first._callUsage);
  });

  test("按 plan blockId 贯穿绑定实时 plan 卡，而非只在刷新后恢复", () => {
    const s = sess();
    s._activeClientMessageId = "u1";
    applyOutboundMessage(s, msgFrame({
      frameSeq: 1,
      clientMessageId: "u1",
      blocks: [{
        kind: "plan",
        blockId: "codex-plan-turn-1",
        explanation: "执行计划",
        steps: [{ step: "实现", status: "inProgress" }],
      }],
    }));
    const plan = s.messages.find((message) => message.role === "plan");
    expect(plan?.id).not.toBe("codex-plan-turn-1");

    applyCallUsage(s, callUsageFrame({
      frameSeq: 2,
      call: {
        callId: "a1-codex-1",
        targetIds: ["codex-plan-turn-1"],
        usage: { totalTokens: 12_345 },
      },
    }));
    expect(plan?._callUsage).toEqual({
      callId: "a1-codex-1",
      targetIds: ["codex-plan-turn-1"],
      usage: { totalTokens: 12_345 },
    });
  });

  test("忽略跨 turn 与重复 frameSeq 的归属帧", () => {
    const s = sess();
    s._activeClientMessageId = "u1";
    const tool = addMessage(s, "tool", "", { id: "tool-block-1", toolName: "Bash" });
    applyCallUsage(s, callUsageFrame({
      frameSeq: 1,
      call: {
        callId: "a1-ccb-1",
        targetIds: [tool.id],
        usage: { totalTokens: 64 },
      },
    }));
    applyCallUsage(s, callUsageFrame({
      frameSeq: 1,
      call: {
        callId: "a1-ccb-1",
        targetIds: [tool.id],
        usage: { totalTokens: 999 },
      },
    }));
    applyCallUsage(s, callUsageFrame({
      frameSeq: 2,
      clientMessageId: "other-turn",
      call: {
        callId: "a1-ccb-2",
        targetIds: [tool.id],
        usage: { totalTokens: 777 },
      },
    }));
    expect(tool._callUsage?.usage.totalTokens).toBe(64);
  });
});

describe("findOrCreateStreamingRow (§9 canonical id upsert)", () => {
  test("rebinds to existing same-id+role row", () => {
    const rows: ChatMessage[] = [{ id: "srv-1", role: "assistant", text: "x", ts: 0 }];
    const created = vi.fn();
    const r = findOrCreateStreamingRow(rows, "assistant", "srv-1", (o) => {
      created();
      return { id: o.id ?? "new", role: "assistant", text: "", ts: 0 } as ChatMessage;
    });
    expect(r).toBe(rows[0]);
    expect(created).not.toHaveBeenCalled();
  });
});

// ═══════════════ reducer: §7/§9/§11 ═══════════════
describe("§11 stale 守卫 —— server 域截止 + teardown 时间窗", () => {
  test("teardown 时间窗过期后,非 final 帧正常渲染并复活发送态(多端新 turn 不被无界压制)", () => {
    const s = sess();
    s._localTeardownAt = Date.now() - 4 * 60_000; // stop 已过 4 分钟 > 3 分钟窗口
    applyOutboundMessage(
      s,
      msgFrame({ frameSeq: 1, ts: Date.now() - 1000, blocks: [{ kind: "text", text: "新一轮", messageId: "srv-9" }] }),
    );
    expect(s.messages.some((m) => m.text === "新一轮")).toBe(true);
    expect(s._sendingInFlight).toBe(true);
  });

  test("teardown 时间窗内,旧 turn 非 final 晚到帧仍被压制", () => {
    const s = sess();
    s._localTeardownAt = Date.now() - 10_000;
    applyOutboundMessage(
      s,
      msgFrame({ frameSeq: 1, ts: Date.now(), blocks: [{ kind: "text", text: "晚到", messageId: "srv-9" }] }),
    );
    expect(s.messages.some((m) => m.text === "晚到")).toBe(false);
    expect(s._sendingInFlight).toBeFalsy();
  });

  test("客户端时钟快于 server:reset 后新帧按 server 域截止放行,真 stale 帧仍拒", () => {
    const s = sess();
    // 模拟 server 时钟刻度远落后于客户端:reset 前见过的帧 server ts=1000。
    applyOutboundMessage(
      s,
      msgFrame({ frameSeq: 1, ts: 1_000, isFinal: true, blocks: [{ kind: "text", text: "旧轮", messageId: "srv-1" }] }),
    );
    resetReplyTracker(s); // stop/switch:_trackerResetAt=Date.now()(客户端钟,远大于 server 刻度)
    expect(s._trackerResetServerTs).toBe(1_000);
    // 新一轮:server ts=1500 > 截止 1000 → 放行。旧跨域实现会因 1500 < _trackerResetAt 整轮误杀。
    applyOutboundMessage(
      s,
      msgFrame({ frameSeq: 2, ts: 1_500, blocks: [{ kind: "text", text: "新轮", messageId: "srv-2" }] }),
    );
    expect(s.messages.some((m) => m.text === "新轮")).toBe(true);
    // 真 stale:server ts=900 ≤ 1000 → 拒(final 与非 final 同判)。
    applyOutboundMessage(
      s,
      msgFrame({ frameSeq: 3, ts: 900, blocks: [{ kind: "text", text: "stale", messageId: "srv-3" }] }),
    );
    expect(s.messages.some((m) => m.text === "stale")).toBe(false);
  });
});

describe("applyOutboundMessage (§3/§7/§9/§11)", () => {
  test("text streaming accumulates into one assistant row", () => {
    const s = sess();
    applyOutboundMessage(s, msgFrame({ frameSeq: 1, blocks: [{ kind: "text", text: "Hel", messageId: "srv-1" }] }));
    applyOutboundMessage(s, msgFrame({ frameSeq: 2, blocks: [{ kind: "text", text: "lo", messageId: "srv-1" }] }));
    const asst = s.messages.filter((m) => m.role === "assistant");
    expect(asst).toHaveLength(1);
    expect(asst[0].text).toBe("Hello");
    expect(asst[0].id).toBe("srv-1");
  });

  test("text/thinking 换 messageId 时开新行，不把后到段灌进旧气泡", () => {
    const s = sess();
    applyOutboundMessage(
      s,
      msgFrame({ frameSeq: 1, blocks: [{ kind: "text", text: "卡片前", messageId: "srv-main-t1-s0" }] }),
    );
    applyOutboundMessage(
      s,
      msgFrame({ frameSeq: 2, blocks: [{ kind: "text", text: "卡片后", messageId: "srv-main-t1-s1" }] }),
    );
    const asst = s.messages.filter((m) => m.role === "assistant");
    expect(asst.map((m) => [m.id, m.text])).toEqual([
      ["srv-main-t1-s0", "卡片前"],
      ["srv-main-t1-s1", "卡片后"],
    ]);

    applyOutboundMessage(
      s,
      msgFrame({ frameSeq: 3, blocks: [{ kind: "thinking", text: "先想", messageId: "srv-think-s0" }] }),
    );
    applyOutboundMessage(
      s,
      msgFrame({ frameSeq: 4, blocks: [{ kind: "thinking", text: "再想", messageId: "srv-think-s1" }] }),
    );
    const thinking = s.messages.filter((m) => m.role === "thinking");
    expect(thinking.map((m) => [m.id, m.text])).toEqual([
      ["srv-think-s0", "先想"],
      ["srv-think-s1", "再想"],
    ]);
  });

  test("text 缺省 messageId 时仍向当前流式指针追加", () => {
    const s = sess();
    applyOutboundMessage(s, msgFrame({ frameSeq: 1, blocks: [{ kind: "text", text: "Hel" }] }));
    applyOutboundMessage(s, msgFrame({ frameSeq: 2, blocks: [{ kind: "text", text: "lo" }] }));
    const asst = s.messages.filter((m) => m.role === "assistant");
    expect(asst).toHaveLength(1);
    expect(asst[0].text).toBe("Hello");
  });

  test("frameSeq dedupe drops replayed dup (no double text)", () => {
    const s = sess();
    applyOutboundMessage(s, msgFrame({ frameSeq: 1, blocks: [{ kind: "text", text: "A", messageId: "srv-1" }] }));
    applyOutboundMessage(s, msgFrame({ frameSeq: 1, blocks: [{ kind: "text", text: "A", messageId: "srv-1" }] }));
    expect(s.messages.filter((m) => m.role === "assistant")[0].text).toBe("A");
  });

  test("WS stream then live-frame replay after cursor reset does not double assistant text", () => {
    const s = sess();
    s._activeClientMessageId = "m-msy9xr0r-5-9sa2";
    const chunks = [
      { frameSeq: 814, text: "那批通知是我已经处理完的门禁…" },
      { frameSeq: 816, text: "守候进程正常运行，第 3 次轮询…" },
      { frameSeq: 818, text: "上一条里问你的两件事还等你定：…" },
    ];
    const frames = chunks.map((chunk) => msgFrame({
      frameSeq: chunk.frameSeq,
      clientMessageId: "m-msy9xr0r-5-9sa2",
      blocks: [{ kind: "text", text: chunk.text, messageId: "srv-webmsx0zsq1jvn4if-main-t14-s39" }],
    }));
    for (const frame of frames) applyOutboundMessage(s, frame);
    const row = s.messages.find((m) => m.id === "srv-webmsx0zsq1jvn4if-main-t14-s39");
    expect(row?.text).toBe(chunks.map((c) => c.text).join(""));
    const once = row!.text;

    // Incident shape after Stop: tape projection keeps the same-id row,
    // journal hydrate resets the session cursor and clears the stream pointer.
    row!._source = "server";
    row!._turnTapeId = "4c767b304d7879767665424a761fac0ded7cd7d604d90c80c079232aab58df0d";
    row!._turnTapeComplete = true;
    resetFrameSeqCursor(s, frames[0]);
    s._streamingAssistant = null;
    for (const frame of frames) applyOutboundMessage(s, frame);
    expect(s.messages.find((m) => m.id === "srv-webmsx0zsq1jvn4if-main-t14-s39")?.text).toBe(once);
  });

  test("tape snapshot then live-frame replay does not double assistant text", () => {
    const s = sess();
    const full = "那批通知是我已经处理完的门禁…守候进程正常运行，第 3 次轮询…上一条里问你的两件事还等你定：…";
    s.messages.push({
      id: "srv-webmsx0zsq1jvn4if-main-t14-s39",
      role: "assistant",
      text: full,
      ts: 1,
      _source: "server",
      _turnTapeId: "4c767b304d7879767665424a761fac0ded7cd7d604d90c80c079232aab58df0d",
      _turnTapeComplete: true,
      _clientMessageId: "m-msy9xr0r-5-9sa2",
    });
    for (const chunk of [
      { frameSeq: 814, text: "那批通知是我已经处理完的门禁…" },
      { frameSeq: 816, text: "守候进程正常运行，第 3 次轮询…" },
      { frameSeq: 818, text: "上一条里问你的两件事还等你定：…" },
    ]) {
      applyOutboundMessage(s, msgFrame({
        frameSeq: chunk.frameSeq,
        clientMessageId: "m-msy9xr0r-5-9sa2",
        blocks: [{ kind: "text", text: chunk.text, messageId: "srv-webmsx0zsq1jvn4if-main-t14-s39" }],
      }));
    }
    const asst = s.messages.filter((m) => m.id === "srv-webmsx0zsq1jvn4if-main-t14-s39");
    expect(asst).toHaveLength(1);
    expect(asst[0].text).toBe(full);
  });

  test("cursor reset replay of the same live row does not double without tape stamps", () => {
    const s = sess();
    applyOutboundMessage(s, msgFrame({ frameSeq: 1, blocks: [{ kind: "text", text: "Hel", messageId: "srv-1" }] }));
    applyOutboundMessage(s, msgFrame({ frameSeq: 2, blocks: [{ kind: "text", text: "lo", messageId: "srv-1" }] }));
    expect(s.messages.filter((m) => m.role === "assistant")[0].text).toBe("Hello");
    resetFrameSeqCursor(s, { sessionKey: "agent:main:webchat:dm:s1" });
    s._streamingAssistant = null;
    applyOutboundMessage(s, msgFrame({ frameSeq: 1, blocks: [{ kind: "text", text: "Hel", messageId: "srv-1" }] }));
    applyOutboundMessage(s, msgFrame({ frameSeq: 2, blocks: [{ kind: "text", text: "lo", messageId: "srv-1" }] }));
    expect(s.messages.filter((m) => m.role === "assistant")[0].text).toBe("Hello");
  });

  test("INC-20261015-LIVE-FENCE-TRIM-REPLAY: a long answer replayed after a cursor reset is not appended twice", () => {
    const s = sess();
    const frames = Array.from({ length: 1025 }, (_, i) => msgFrame({
      frameSeq: i + 1,
      blocks: [{ kind: "text", text: "A", messageId: "srv-1" }],
    }));
    for (const frame of frames) applyOutboundMessage(s, frame);
    const row = s.messages.find((m) => m.id === "srv-1")!;
    expect(row.text).toHaveLength(1025);
    resetFrameSeqCursor(s, { sessionKey: "agent:main:webchat:dm:s1" });
    s._streamingAssistant = null;
    for (const frame of frames) applyOutboundMessage(s, frame);
    expect(row.text).toHaveLength(1025);

    applyOutboundMessage(s, msgFrame({ frameSeq: 1026, blocks: [{ kind: "text", text: "B", messageId: "srv-1" }] }));
    const updatedRow = s.messages.find((m) => m.id === "srv-1")!;
    expect(updatedRow.text).toBe(`${"A".repeat(1025)}B`);
    // The fence stays compact: older seqs fold into one range instead of 1026 keys.
    expect(Object.keys(updatedRow._appliedFrameSeqs ?? {}).length).toBeLessThanOrEqual(1024);
    expect(updatedRow._appliedFrameSeqRanges?.length).toBe(1);
  });

  test("the folded frame fence keeps gaps that belong to other rows", () => {
    const s = sess();
    // Odd seqs go to the answer; even seqs belong to other rows and must stay unapplied for it.
    for (let seq = 1; seq <= 2101; seq += 2) {
      applyOutboundMessage(s, msgFrame({ frameSeq: seq, blocks: [{ kind: "text", text: "a", messageId: "srv-1" }] }));
    }
    expect(s.messages.find((m) => m.id === "srv-1")!.text).toHaveLength(1051);
    resetFrameSeqCursor(s, { sessionKey: "agent:main:webchat:dm:s1" });
    s._streamingAssistant = null;
    applyOutboundMessage(s, msgFrame({ frameSeq: 3, blocks: [{ kind: "text", text: "a", messageId: "srv-1" }] }));
    expect(s.messages.find((m) => m.id === "srv-1")!.text).toHaveLength(1051);
    applyOutboundMessage(s, msgFrame({ frameSeq: 4, blocks: [{ kind: "text", text: "b", messageId: "srv-1" }] }));
    expect(s.messages.find((m) => m.id === "srv-1")!.text).toHaveLength(1052);
  });

  test("incomplete tape row with same messageId still accepts later live frames and does not double replay", () => {
    const s = sess();
    s._activeClientMessageId = "m-recover";
    s.messages.push({
      id: "srv-s1-main-t3-s0",
      role: "assistant",
      text: "那批通知是我已经处理完的门禁…",
      ts: 1,
      _source: "server",
      _turnTapeId: "tape-rolling-not-complete",
      _clientMessageId: "m-recover",
    });
    applyOutboundMessage(s, msgFrame({
      frameSeq: 20,
      clientMessageId: "m-recover",
      blocks: [{ kind: "text", text: "守候进程正常运行，第 3 次轮询…", messageId: "srv-s1-main-t3-s0" }],
    }));
    const once = "那批通知是我已经处理完的门禁…守候进程正常运行，第 3 次轮询…";
    expect(s.messages.find((m) => m.id === "srv-s1-main-t3-s0")?.text).toBe(once);
    applyOutboundMessage(s, msgFrame({
      frameSeq: 20,
      clientMessageId: "m-recover",
      blocks: [{ kind: "text", text: "守候进程正常运行，第 3 次轮询…", messageId: "srv-s1-main-t3-s0" }],
    }));
    expect(s.messages.find((m) => m.id === "srv-s1-main-t3-s0")?.text).toBe(once);
  });

  test("a later frameSeq with the same words is still appended (model really repeated itself)", () => {
    const s = sess();
    applyOutboundMessage(s, msgFrame({
      frameSeq: 1,
      blocks: [{ kind: "text", text: "守候进程正常运行", messageId: "srv-1" }],
    }));
    applyOutboundMessage(s, msgFrame({
      frameSeq: 2,
      blocks: [{ kind: "text", text: "守候进程正常运行", messageId: "srv-1" }],
    }));
    expect(s.messages.filter((m) => m.role === "assistant")[0].text).toBe(
      "守候进程正常运行守候进程正常运行",
    );
  });

  test("per-sessionKey cursors are independent (multi-container parallel streams)", () => {
    const s = sess();
    // A 容器推到 frameSeq 5 并收尾（清流式指针）。
    applyOutboundMessage(s, msgFrame({ sessionKey: "agent:a:webchat:dm:s1", frameSeq: 5, isFinal: true, ts: 9e12, blocks: [{ kind: "text", text: "A", messageId: "srv-a" }] }));
    // B 容器从 frameSeq 1 起：用全局单游标会被 A 的 5 当 dup 丢掉；per-key 下必须被处理。
    applyOutboundMessage(s, msgFrame({ sessionKey: "agent:b:webchat:dm:s1", frameSeq: 1, blocks: [{ kind: "text", text: "B", messageId: "srv-b" }] }));
    expect(s.messages.find((m) => m.id === "srv-a")?.text).toBe("A");
    expect(s.messages.find((m) => m.id === "srv-b")?.text).toBe("B");
  });

  test("canonical id upsert across text→tool→text (no duplicate row)", () => {
    const s = sess();
    applyOutboundMessage(s, msgFrame({ frameSeq: 1, blocks: [{ kind: "text", text: "part1 ", messageId: "srv-1" }] }));
    applyOutboundMessage(s, msgFrame({ frameSeq: 2, blocks: [{ kind: "tool_use", toolName: "Read", blockId: "t1", partial: false, inputJson: {} }] }));
    applyOutboundMessage(s, msgFrame({ frameSeq: 3, blocks: [{ kind: "text", text: "part2", messageId: "srv-1" }] }));
    const asst = s.messages.filter((m) => m.role === "assistant" && m.id === "srv-1");
    expect(asst).toHaveLength(1);
    expect(asst[0].text).toBe("part1 part2");
  });

  test("native goal notifications update one stable platform card instead of spamming turns", () => {
    const s = sess();
    const platformGoalId = "11111111-1111-4111-8111-111111111111";
    applyOutboundMessage(s, msgFrame({
      frameSeq: 1,
      blocks: [{
        kind: "goal",
        blockId: "codex-turn-1",
        objective: "完成迁移",
        status: "active",
        tokensUsed: 10,
        platformGoalId,
        platformStateRevision: 1,
      }],
    }));
    applyOutboundMessage(s, msgFrame({
      frameSeq: 2,
      blocks: [{
        kind: "goal",
        blockId: "codex-turn-2",
        objective: "完成迁移并验证",
        status: "paused",
        tokensUsed: 25,
        platformGoalId,
        platformStateRevision: 2,
      }],
    }));
    const goals = s.messages.filter((m) => m.role === "goal");
    expect(goals).toHaveLength(1);
    expect(goals[0]).toMatchObject({
      text: "完成迁移并验证",
      blockId: `platform-goal-${platformGoalId}`,
      goalStatus: "paused",
      tokensUsed: 25,
      platformStateRevision: 2,
    });
  });

  test("hydrated per-turn goal rows collapse to the latest stable platform card", () => {
    const s = sess();
    const platformGoalId = "11111111-1111-4111-8111-111111111111";
    addMessage(s, "goal", "old", {
      blockId: "codex-goal-turn-1",
      platformGoalId,
      platformStateRevision: 1,
      goalStatus: "active",
      updatedAt: 10,
    });
    addMessage(s, "goal", "latest", {
      blockId: "codex-goal-turn-2",
      platformGoalId,
      platformStateRevision: 2,
      goalStatus: "paused",
      updatedAt: 20,
    });
    normalizeGoalCards(s);
    expect(s.messages.filter((message) => message.role === "goal")).toHaveLength(1);
    expect(s.messages.find((message) => message.role === "goal")).toMatchObject({
      text: "latest",
      blockId: `platform-goal-${platformGoalId}`,
      platformStateRevision: 2,
      goalStatus: "paused",
    });
  });

  test("F6 hydrate 折叠后目标卡固定在最早槽位（位置 min、内容 max），与实时一致", () => {
    const s = sess();
    const platformGoalId = "22222222-2222-4222-8222-222222222222";
    // 交错非目标消息以观测位置：user → goal(rev1,anchor) → assistant → goal(rev2,winner)。
    addMessage(s, "user", "u-before");
    const anchor = addMessage(s, "goal", "old", {
      blockId: "codex-goal-turn-1",
      platformGoalId,
      platformStateRevision: 1,
      goalStatus: "active",
      updatedAt: 10,
    });
    addMessage(s, "assistant", "a-mid");
    addMessage(s, "goal", "latest", {
      blockId: "codex-goal-turn-2",
      platformGoalId,
      platformStateRevision: 2,
      goalStatus: "paused",
      updatedAt: 20,
    });
    normalizeGoalCards(s);

    const goals = s.messages.filter((m) => m.role === "goal");
    expect(goals).toHaveLength(1);
    // 位置 min：卡片留在最早槽位（user 之后、assistant 之前），不跳到「最后更新 turn」的位置。
    expect(s.messages.map((m) => m.role)).toEqual(["user", "goal", "assistant"]);
    // 内容 max：取最高修订。
    expect(goals[0]).toMatchObject({
      text: "latest",
      blockId: `platform-goal-${platformGoalId}`,
      platformStateRevision: 2,
      goalStatus: "paused",
    });
    // 槽位 id 稳定（沿用最早 anchor 卡，对齐实时「首次创建的持久对象就地更新」）。
    expect(goals[0].id).toBe(anchor.id);
  });

  test("goal snapshot merge rejects REST/WS regression and accepts monotonic usage", () => {
    const current = {
      sessionId: "s1",
      goalId: "11111111-1111-4111-8111-111111111111",
      objective: "ship",
      status: "active" as const,
      tokenBudget: 100,
      creditBudget: "100",
      tokensUsed: 20,
      creditsUsed: "30",
      timeUsedSeconds: 10,
      stateRevision: 2,
      snapshotRevision: 5,
      createdAt: "2026-07-16T00:00:00.000Z",
      updatedAt: "2026-07-16T00:00:00.000Z",
      statusChangedAt: "2026-07-16T00:00:00.000Z",
    };
    expect(shouldApplyGoalSnapshot(current, { ...current, stateRevision: 1, snapshotRevision: 99 })).toBe(false);
    expect(shouldApplyGoalSnapshot(current, { ...current, snapshotRevision: 4, tokensUsed: 999 })).toBe(false);
    expect(shouldApplyGoalSnapshot(current, { ...current, timeUsedSeconds: 9 })).toBe(false);
    expect(shouldApplyGoalSnapshot(current, { ...current, timeUsedSeconds: 11 })).toBe(true);
    expect(shouldApplyGoalSnapshot(current, null)).toBe(false);
    expect(shouldApplyGoalSnapshot(current, {
      ...current,
      goalId: "22222222-2222-4222-8222-222222222222",
      stateRevision: 3,
    })).toBe(true);
  });

  test("tool partial→final: partialJson seeded then cleared on final", () => {
    const s = sess();
    applyOutboundMessage(s, msgFrame({ frameSeq: 1, blocks: [{ kind: "tool_use", toolName: "Edit", blockId: "t1", partial: true, partialJsonDelta: '{"a"', partialJsonOffset: 0 }] }));
    let tool = s.messages.find((m) => m.role === "tool" && m.blockId === "t1");
    expect(tool?.partialJson).toBe('{"a"');
    applyOutboundMessage(s, msgFrame({ frameSeq: 2, blocks: [{ kind: "tool_use", toolName: "Edit", blockId: "t1", partial: true, partialJsonDelta: ":1}", partialJsonOffset: 4 }] }));
    tool = s.messages.find((m) => m.role === "tool" && m.blockId === "t1");
    expect(tool?.partialJson).toBe('{"a":1}');
    applyOutboundMessage(s, msgFrame({ frameSeq: 3, blocks: [{ kind: "tool_use", toolName: "Edit", blockId: "t1", partial: false, inputJson: { a: 1 } }] }));
    tool = s.messages.find((m) => m.role === "tool" && m.blockId === "t1");
    expect(tool?.partialJson).toBeUndefined();
    expect(tool?.inputJson).toEqual({ a: 1 });
    expect(tool?._partial).toBe(false);
  });

  test("Codex fileChange cumulative snapshots update one live tool card in place", () => {
    const s = sess();
    const firstChanges = [{ path: "/tmp/live.ts", kind: { type: "update" }, diff: "-old\n+new" }];
    const latestChanges = [{ path: "/tmp/live.ts", kind: { type: "update" }, diff: "-old\n+new\n+more" }];
    applyOutboundMessage(s, msgFrame({
      frameSeq: 1,
      blocks: [{
        kind: "tool_use",
        toolName: "Edit",
        blockId: "patch-live-1",
        messageId: "srv-tool-patch-live-1",
        partial: true,
        inputJson: { file_path: "/tmp/live.ts", kind: "update", changes: firstChanges },
      }],
    }));
    const first = s.messages.find((m) => m.role === "tool" && m.blockId === "patch-live-1");
    expect(first?.id).toBe("srv-tool-patch-live-1");
    expect(first?._partial).toBe(true);
    expect(first?._inputRevision).toBe(1);
    const firstSignature = messageSignature(first!, { isLast: true, sending: true });

    applyOutboundMessage(s, msgFrame({
      frameSeq: 2,
      blocks: [{
        kind: "tool_use",
        toolName: "Edit",
        blockId: "patch-live-1",
        partial: true,
        inputJson: { file_path: "/tmp/live.ts", kind: "update", changes: latestChanges },
      }],
    }));
    const cards = s.messages.filter((m) => m.role === "tool" && m.blockId === "patch-live-1");
    expect(cards).toHaveLength(1);
    expect(cards[0].id).toBe(first?.id);
    expect(cards[0]._inputRevision).toBe(2);
    expect(messageSignature(cards[0], { isLast: true, sending: true })).not.toBe(firstSignature);
    expect(cards[0].inputJson).toEqual({
      file_path: "/tmp/live.ts",
      kind: "update",
      changes: latestChanges,
    });
    expect(cards[0]._partial).toBe(true);
  });

  test("delegate child structured snapshots update one tool and both child/parent signatures", () => {
    const s = sess();
    applyOutboundMessage(s, msgFrame({
      frameSeq: 1,
      blocks: [{
        kind: "tool_use",
        toolName: "delegate_task",
        blockId: "delegate-live-patch",
        partial: false,
        inputJson: { agentId: "hidden-reviewer", goal: "stream a patch" },
      }],
    }));
    applyOutboundMessage(s, msgFrame({
      frameSeq: 2,
      blocks: [{
        kind: "delegate_progress",
        runId: "delegate-live-patch-run",
        agentId: "hidden-reviewer",
        goal: "stream a patch",
        phase: "start",
        text: "开始",
      }],
    }));
    applyOutboundMessage(s, msgFrame({
      frameSeq: 3,
      blocks: [{
        kind: "delegate_progress",
        runId: "delegate-live-patch-run",
        agentId: "hidden-reviewer",
        phase: "tool",
        block: {
          kind: "tool_use",
          blockId: "child-live-patch",
          toolName: "Write",
          partial: true,
          inputJson: {
            file_path: "/tmp/child.ts",
            kind: "add",
            changes: [{ path: "/tmp/child.ts", kind: { type: "add" }, diff: "first" }],
          },
        },
      }],
    }));

    const group = s.messages.find((m) => m.role === "agent-group")!;
    const child = group.childBlocks!.find((block) => block.blockId === "child-live-patch")!;
    const firstChildSignature = childSignature(child);
    const firstParentSignature = messageSignature(group, { isLast: true, sending: true });
    expect(child._inputRevision).toBe(1);

    applyOutboundMessage(s, msgFrame({
      frameSeq: 4,
      blocks: [{
        kind: "delegate_progress",
        runId: "delegate-live-patch-run",
        agentId: "hidden-reviewer",
        phase: "tool",
        block: {
          kind: "tool_use",
          blockId: "child-live-patch",
          toolName: "Write",
          partial: true,
          inputJson: {
            file_path: "/tmp/child.ts",
            kind: "add",
            changes: [{ path: "/tmp/child.ts", kind: { type: "add" }, diff: "first\nsecond" }],
          },
        },
      }],
    }));

    const latestChildren = group.childBlocks!.filter((block) => block.blockId === "child-live-patch");
    expect(latestChildren).toHaveLength(1);
    expect(latestChildren[0]).toBe(child);
    expect(latestChildren[0]._inputRevision).toBe(2);
    expect(childSignature(latestChildren[0])).not.toBe(firstChildSignature);
    expect(messageSignature(group, { isLast: true, sending: true })).not.toBe(firstParentSignature);
    expect(latestChildren[0].inputJson).toMatchObject({
      changes: [{ diff: "first\nsecond" }],
    });
  });

  test("tool partial offset mismatch drops buffer (no torn JSON)", () => {
    const s = sess();
    applyOutboundMessage(s, msgFrame({ frameSeq: 1, blocks: [{ kind: "tool_use", toolName: "Edit", blockId: "t1", partial: true, partialJsonDelta: '{"a"', partialJsonOffset: 0 }] }));
    // wrong offset → drop
    applyOutboundMessage(s, msgFrame({ frameSeq: 2, blocks: [{ kind: "tool_use", toolName: "Edit", blockId: "t1", partial: true, partialJsonDelta: "X", partialJsonOffset: 99 }] }));
    const tool = s.messages.find((m) => m.role === "tool" && m.blockId === "t1");
    expect(tool?.partialJson).toBeUndefined();
  });

  test("tool_output_tail monotonic guard drops regressed totalBytes", () => {
    const s = sess();
    applyOutboundMessage(s, msgFrame({ frameSeq: 1, blocks: [{ kind: "tool_use", toolName: "Bash", blockId: "t1", partial: false, inputJson: {} }] }));
    applyOutboundMessage(s, msgFrame({ frameSeq: 2, blocks: [{ kind: "tool_output_tail", toolUseBlockId: "t1", tail: "100", totalBytes: 100, truncatedHead: false }] }));
    applyOutboundMessage(s, msgFrame({ frameSeq: 3, blocks: [{ kind: "tool_output_tail", toolUseBlockId: "t1", tail: "50", totalBytes: 50, truncatedHead: false }] }));
    const tool = s.messages.find((m) => m.role === "tool" && m.blockId === "t1");
    expect(tool?.bashTail?.totalBytes).toBe(100);
  });

  // C3:turn 终态后晚到的纯 tool_output_tail 帧(bg bash 每秒一条尾巴刷新)只做帧计活 + bash 卡原位
  // 刷新,其余生命周期信号(复活发送态/绑 reply tracker/标 user read/onLiveFrame)一律短路。
  test("tail-only 帧短路生命周期:不复活/不绑 tracker/不标 user read/不触发 onLiveFrame(但 bash 卡原位刷新)", () => {
    const s = sess();
    const onLiveFrame = vi.fn();
    // 旧 turn 留下的 Bash 工具卡。
    applyOutboundMessage(s, msgFrame({ frameSeq: 1, blocks: [{ kind: "tool_use", toolName: "Bash", blockId: "t1", partial: false, inputJson: {} }] }));
    // 模拟旧 turn 已收尾 + 新 turn 的用户行刚发出(尚未回复)。
    s._sendingInFlight = false;
    s._replyingToMsgId = null;
    const u = addMessage(s, "user", "新问题", { status: "sent" });
    // 旧 turn 的 bg bash tail 晚到(纯 tool_output_tail 帧)——与新 turn 用户行重叠。
    applyOutboundMessage(
      s,
      msgFrame({ frameSeq: 2, blocks: [{ kind: "tool_output_tail", toolUseBlockId: "t1", tail: "chunk", totalBytes: 5, truncatedHead: false }] }),
      { onLiveFrame },
    );
    expect(s._sendingInFlight).toBe(false); // 不复活发送态
    expect(s._replyingToMsgId).toBeFalsy(); // 不绑 reply tracker
    expect(u.status).toBe("sent"); // 新 user 行不被错标 read
    expect(onLiveFrame).not.toHaveBeenCalled(); // 不发 live 生命周期信号
    expect(s.messages.find((m) => m.blockId === "t1")?.bashTail?.tail).toBe("chunk"); // 但 bash 卡原位刷新
  });

  test("活跃 turn 中的 tail-only 帧也不触发 onLiveFrame(帧仍被处理:bash 卡刷新)", () => {
    const s = sess();
    const onLiveFrame = vi.fn();
    applyOutboundMessage(s, msgFrame({ frameSeq: 1, blocks: [{ kind: "tool_use", toolName: "Bash", blockId: "t1", partial: false, inputJson: {} }] }));
    s._sendingInFlight = true; // turn 仍在进行(长 bash 只发 tail)
    applyOutboundMessage(
      s,
      msgFrame({ frameSeq: 2, blocks: [{ kind: "tool_output_tail", toolUseBlockId: "t1", tail: "更多", totalBytes: 9, truncatedHead: false }] }),
      { onLiveFrame },
    );
    expect(onLiveFrame).not.toHaveBeenCalled(); // tail-only 不发 onLiveFrame
    expect(s._sendingInFlight).toBe(true); // 活跃态不受影响
    expect(s.messages.find((m) => m.blockId === "t1")?.bashTail?.tail).toBe("更多"); // 帧仍被处理(块循环原位刷新)
  });

  test("混合帧(tail + text)行为不变:复活发送态 + 触发 onLiveFrame + 绑 tracker + 标 user read", () => {
    const s = sess();
    const onLiveFrame = vi.fn();
    applyOutboundMessage(s, msgFrame({ frameSeq: 1, blocks: [{ kind: "tool_use", toolName: "Bash", blockId: "t1", partial: false, inputJson: {} }] }));
    s._sendingInFlight = false;
    s._replyingToMsgId = null;
    const u = addMessage(s, "user", "新问题", { status: "sent" });
    // tail + text 混合:text 代表模型确有新生成 → 生命周期一律照旧。
    applyOutboundMessage(
      s,
      msgFrame({ frameSeq: 2, blocks: [
        { kind: "tool_output_tail", toolUseBlockId: "t1", tail: "chunk", totalBytes: 5, truncatedHead: false },
        { kind: "text", text: "继续", messageId: "srv-x" },
      ] }),
      { onLiveFrame },
    );
    expect(s._sendingInFlight).toBe(true); // 复活
    expect(onLiveFrame).toHaveBeenCalledWith(s); // 生命周期信号照旧
    expect(s._replyingToMsgId).toBe(u.id); // 绑 tracker
    expect(u.status).toBe("read"); // 标 read
  });

  // leftover child-mirror: 父轮已 isFinal 后涌来的纯 delegate_progress 不得把父会话
  // 重新点亮成「正在生成」，新卡必须落在终态答复前（调用点），不能再 append 到会话末尾。
  test("progress-only 帧在父轮收尾后不复活发送态，卡片插在终态答复前", () => {
    const s = sess();
    const onLiveFrame = vi.fn();
    const u = addMessage(s, "user", "把计费搞起来", { id: "u-parent", status: "sent" });
    s._activeClientMessageId = u.id;
    s._sendingInFlight = true;
    applyOutboundMessage(s, msgFrame({
      frameSeq: 1,
      clientMessageId: u.id,
      blocks: [{ kind: "text", text: "技术点\\n- GPT 1M", messageId: "srv-final-answer" }],
    }));
    applyOutboundMessage(s, msgFrame({
      frameSeq: 2,
      clientMessageId: u.id,
      isFinal: true,
      blocks: [],
      meta: { stopReason: "end_turn" },
    }));
    expect(s._sendingInFlight).toBe(false);
    const next = addMessage(s, "user", "下一条", { status: "sent" });
    applyOutboundMessage(
      s,
      msgFrame({
        frameSeq: 3,
        blocks: [{
          kind: "delegate_progress",
          runId: "dlg-late",
          agentId: "auditor",
          phase: "start",
          goal: "审 diff",
          text: "开始委派给 auditor",
        }],
      }),
      { onLiveFrame },
    );
    expect(s._sendingInFlight).toBe(false);
    expect(s._replyingToMsgId).toBeFalsy();
    expect(next.status).toBe("sent");
    expect(onLiveFrame).not.toHaveBeenCalled();
    const roles = s.messages.map((m) => m.role);
    const cardAt = roles.lastIndexOf("delegate-progress");
    const answerAt = roles.indexOf("assistant");
    expect(cardAt).toBeGreaterThan(-1);
    expect(answerAt).toBeGreaterThan(-1);
    expect(cardAt).toBeLessThan(answerAt);
  });

  test("progress-only 帧不重复创建已有 tape/server 委派卡", () => {
    const s = sess();
    addMessage(s, "user", "审一下", { id: "u-tape", status: "replied" });
    addMessage(s, "delegate-progress", "委派子任务", {
      runId: "dlg-tape",
      agentId: "auditor",
      _source: "server",
      _completed: true,
      summary: "已完成",
    });
    addMessage(s, "assistant", "结论写完了", { _source: "server" });
    s._sendingInFlight = false;
    applyOutboundMessage(s, msgFrame({
      frameSeq: 9,
      blocks: [{
        kind: "delegate_progress",
        runId: "dlg-tape",
        agentId: "auditor",
        phase: "done",
        text: "我先核对未提交 diff",
      }],
    }));
    expect(s.messages.filter((m) => m.role === "delegate-progress")).toHaveLength(1);
    expect(s._sendingInFlight).toBe(false);
    expect(s.messages.map((m) => m.role)).toEqual(["user", "delegate-progress", "assistant"]);
  });

  test("跨轮后台子任务隔离: 新轮在飞时收到旧轮无 cmid 的 delegate_progress 帧，仅原地更新旧轮卡片，不冲掉新轮状态或污染新轮生命周期", () => {
    const s = sess();
    const onLiveFrame = vi.fn();
    addMessage(s, "user", "第一轮任务", { id: "m-turn-1", status: "replied" });
    const bgGroup = addMessage(s, "agent-group", "", {
      id: "ag-bg-1",
      agentId: "general-assistant",
      _delegateRunId: "dlg-bg-1",
      _delegateJobId: "dlgjob-bg-1",
      _turnOwnerId: "m-turn-1",
      childBlocks: [],
      _completed: false,
    });
    addMessage(s, "assistant", "已派发后台任务", { id: "a-turn-1", _clientMessageId: "m-turn-1" });

    // 用户发起第二轮，此时正在启动引擎 / 深度思考中
    const u2 = addMessage(s, "user", "第二轮新问题", { id: "m-turn-2", status: "sent" });
    s._activeClientMessageId = "m-turn-2";
    s._sendingInFlight = true;
    s._replyingToMsgId = null;
    s._turnStatus = "engine_starting";
    s._turnProgressHint = MODEL_THINKING_WORKING_DETAIL;

    // 第一轮后台子任务发来无 clientMessageId 的进度帧
    applyOutboundMessage(
      s,
      msgFrame({
        frameSeq: 10,
        clientMessageId: undefined,
        blocks: [
          {
            kind: "delegate_progress",
            runId: "dlg-bg-1",
            agentId: "general-assistant",
            phase: "tool_start",
            toolName: "Bash",
            text: "Bash",
            block: {
              kind: "tool_use",
              name: "Bash",
              input: JSON.stringify({ command: "echo bg" }),
              blockId: "b-bg-tool-1",
            },
          },
        ],
      }),
      { onLiveFrame },
    );

    // 1. 旧轮卡片原地收到子任务块，且归属仍为 m-turn-1
    expect(bgGroup.childBlocks).toHaveLength(1);
    expect(bgGroup._turnOwnerId).toBe("m-turn-1");
    // 2. 新轮的 engine_starting 与深度思考提示未被冲掉
    expect(s._turnStatus).toBe("engine_starting");
    expect(s._turnProgressHint).toBe(MODEL_THINKING_WORKING_DETAIL);
    // 3. 新轮 user 行未被提前标为 read，reply tracker 未被误绑，onLiveFrame 未被误触发
    expect(u2.status).toBe("sent");
    expect(s._replyingToMsgId).toBeNull();
    expect(onLiveFrame).not.toHaveBeenCalled();
    // 4. 新轮实时 token 估算未被旧轮后台子任务字节污染
    expect(s._liveTurnUsage).toBeUndefined();
  });

  test("applyTurnStatus 跨轮隔离与子任务提示消解: 忽略旧轮 cmid 的 working 帧，同步子任务 done 或父轮后续正文到达时自动清掉子任务提示", () => {
    const s = sess();
    s._activeClientMessageId = "m-turn-2";
    s._sendingInFlight = true;
    s._turnProgressHint = MODEL_THINKING_WORKING_DETAIL;

    // 1. 带旧轮 clientMessageId 的 working 帧被严格忽略
    applyTurnStatus(
      s,
      turnStatusFrame({
        frameSeq: 1,
        clientMessageId: "m-turn-1",
        status: "working",
        detail: "子任务 通用助手: Bash sleep 10",
      }),
    );
    expect(s._turnProgressHint).toBe(MODEL_THINKING_WORKING_DETAIL);

    // 2. 本轮同步子任务 working 帧正常写入提示
    applyTurnStatus(
      s,
      turnStatusFrame({
        frameSeq: 2,
        clientMessageId: "m-turn-2",
        status: "working",
        detail: "子任务 编程助手: Bash pytest",
      }),
    );
    expect(s._turnProgressHint).toBe("子任务 编程助手: Bash pytest");

    // 3. 同步子任务 done 帧到达时自动清掉残留的「子任务 …」提示
    applyOutboundMessage(
      s,
      msgFrame({
        frameSeq: 3,
        clientMessageId: "m-turn-2",
        blocks: [
          {
            kind: "delegate_progress",
            runId: "dlg-sync-2",
            agentId: "coding-assistant",
            phase: "done",
            text: "测试通过",
          },
        ],
      }),
      {},
    );
    expect(s._turnProgressHint).toBeUndefined();
  });

  test("混合帧(progress + text)行为不变:仍复活发送态", () => {
    const s = sess();
    const onLiveFrame = vi.fn();
    const u = addMessage(s, "user", "继续", { status: "sent" });
    s._sendingInFlight = false;
    s._replyingToMsgId = null;
    applyOutboundMessage(
      s,
      msgFrame({
        frameSeq: 1,
        blocks: [
          { kind: "delegate_progress", runId: "dlg-mix", agentId: "auditor", phase: "text", text: "审" },
          { kind: "text", text: "父轮还在写", messageId: "srv-mix" },
        ],
      }),
      { onLiveFrame },
    );
    expect(s._sendingInFlight).toBe(true);
    expect(onLiveFrame).toHaveBeenCalledWith(s);
    expect(u.status).toBe("read");
  });

  test("活跃轮首帧 progress-only 时卡片保持在新 user 行之后（不跨到上一轮答复前）", () => {
    const s = sess();
    addMessage(s, "user", "上一轮问题", { id: "u-prev", status: "replied" });
    addMessage(s, "assistant", "上一轮答复正文", { id: "a-prev" });
    const uNew = addMessage(s, "user", "新一轮请立刻委派", { id: "u-new", status: "sent" });
    s._sendingInFlight = true;
    s._activeClientMessageId = uNew.id;
    s._streamingAssistant = null;
    s._replyingToMsgId = null;
    applyOutboundMessage(s, msgFrame({
      frameSeq: 1,
      clientMessageId: uNew.id,
      blocks: [{
        kind: "delegate_progress",
        runId: "dlg-active",
        agentId: "auditor",
        phase: "start",
        goal: "审 diff",
        text: "开始委派给 auditor",
      }],
    }));
    expect(s.messages.map((m) => m.role)).toEqual([
      "user",
      "assistant",
      "user",
      "delegate-progress",
    ]);
    expect(s.messages[3]?.runId).toBe("dlg-active");
    expect(s.messages.findIndex((m) => m.id === uNew.id)).toBe(2);
  });

  test("活跃轮首帧 progress-only 仍绑 reply tracker 并标 user read", () => {
    const s = sess();
    const onLiveFrame = vi.fn();
    addMessage(s, "user", "上一轮问题", { id: "u-prev", status: "replied" });
    addMessage(s, "assistant", "上一轮答复正文", { id: "a-prev" });
    const uNew = addMessage(s, "user", "新一轮请立刻委派", { id: "u-new", status: "sent" });
    s._sendingInFlight = true;
    s._activeClientMessageId = uNew.id;
    s._streamingAssistant = null;
    s._replyingToMsgId = null;
    applyOutboundMessage(
      s,
      msgFrame({
        frameSeq: 1,
        clientMessageId: uNew.id,
        blocks: [{
          kind: "delegate_progress",
          runId: "dlg-active-b",
          agentId: "auditor",
          phase: "start",
          goal: "审 diff",
          text: "开始委派给 auditor",
        }],
      }),
      { onLiveFrame },
    );
    expect(s._sendingInFlight).toBe(true);
    expect(s._replyingToMsgId).toBe(uNew.id);
    expect(uNew.status).toBe("read");
    expect(onLiveFrame).toHaveBeenCalledWith(s);
  });


  // C2:采用引擎 messageId(srv- 前缀)的 live 生成行也应被盖上当前活跃轮的 _clientMessageId,
  // 否则 finalize 后无法按 _clientMessageId 精确去重(与 server 分段副本并存重复渲染)。
  test("采用引擎 messageId(srv-*)的 live assistant 行也盖 _clientMessageId", () => {
    const s = sess();
    const u = addMessage(s, "user", "hi", { status: "sent" });
    s._activeClientMessageId = u.id;
    applyOutboundMessage(s, msgFrame({ frameSeq: 1, blocks: [{ kind: "text", text: "答", messageId: "srv-peer-main-t1" }] }));
    const asst = s.messages.find((m) => m.id === "srv-peer-main-t1");
    expect(asst?.role).toBe("assistant");
    expect(asst?._clientMessageId).toBe(u.id);
  });

  test("§11 stale-final 早于最近 turn 边界的 server 截止 → 丢弃(不误 teardown)", () => {
    const s = sess();
    const u = addMessage(s, "user", "hi", { status: "sent", ts: 1000 });
    s._replyingToMsgId = u.id;
    s._sendingInFlight = true;
    // 上一轮 turn 边界(resetReplyTracker)定格的 server 域截止 = 1000。
    s._lastServerTs = 1000;
    s._trackerResetServerTs = 1000;
    // server ts=500 ≤ 截止 → stale late final → 丢弃,不误 teardown。
    applyOutboundMessage(s, msgFrame({ frameSeq: 1, isFinal: true, ts: 500, blocks: [] }));
    expect(s._sendingInFlight).toBe(true); // dropped → no teardown
  });

  test("§11 客户端钟快于 server:本轮合法 final 不被吞 → 正常 teardown(消除跨钟域卡「回复中」)", () => {
    const s = sess();
    // 设备钟比 server 快 5min:user 行客户端 ts 很大(addMessage 用 Date.now())。
    const u = addMessage(s, "user", "hi", { status: "sent", ts: Date.now() + 5 * 60_000 });
    s._replyingToMsgId = u.id;
    s._sendingInFlight = true;
    // server 域 turn 边界截止只有 1000(远小于客户端钟)。
    s._lastServerTs = 1000;
    s._trackerResetServerTs = 1000;
    // 本轮答案帧(server ts=1400 > 1000 → 放行,绑定并流出内容)。
    applyOutboundMessage(
      s,
      msgFrame({ frameSeq: 1, ts: 1400, blocks: [{ kind: "text", text: "答", messageId: "srv-1" }] }),
    );
    // 本轮合法 final(server ts=1500 > 截止 1000)。旧跨钟域实现会因 1500 < boundMsg.ts(客户端
    // +5min)误判 stale 丢弃 → _sendingInFlight 永不清 → 永久卡「回复中」。
    applyOutboundMessage(
      s,
      msgFrame({ frameSeq: 2, isFinal: true, ts: 1500, blocks: [], meta: { stopReason: "end_turn" } }),
    );
    expect(s._sendingInFlight).toBe(false); // 正常收尾
    expect(s.messages.some((m) => m.text === "答")).toBe(true);
  });

  test("reload 后新非 final 内容帧会在 guard 之后恢复 _sendingInFlight", () => {
    const s = sess();
    const onLiveFrame = vi.fn();
    applyOutboundMessage(
      s,
      msgFrame({ frameSeq: 1, blocks: [{ kind: "text", text: "仍在输出", messageId: "srv-1" }] }),
      { onLiveFrame },
    );
    expect(s._sendingInFlight).toBe(true);
    expect(onLiveFrame).toHaveBeenCalledWith(s);
  });

  test("stale/agent-switch guard 拦截的非 final 帧不会恢复 _sendingInFlight", () => {
    const stale = sess();
    stale._lastFrameSeqByKey = { "agent:main:webchat:dm:s1": 5 };
    const onLiveFrame = vi.fn();
    applyOutboundMessage(
      stale,
      msgFrame({ frameSeq: 4, blocks: [{ kind: "text", text: "旧帧", messageId: "old" }] }),
      { onLiveFrame },
    );
    expect(stale._sendingInFlight).not.toBe(true);
    expect(onLiveFrame).not.toHaveBeenCalled();

    const reset = sess();
    reset._trackerResetAt = Date.now();
    applyOutboundMessage(
      reset,
      msgFrame({
        frameSeq: 1,
        ts: reset._trackerResetAt - 1,
        blocks: [{ kind: "text", text: "stop 后迟到", messageId: "late" }],
      }),
      { onLiveFrame },
    );
    expect(reset._sendingInFlight).not.toBe(true);
    expect(reset.messages).toHaveLength(0);

    const localReset = sess();
    localReset._trackerResetAt = Date.now();
    localReset._localTeardownAt = localReset._trackerResetAt;
    applyOutboundMessage(
      localReset,
      msgFrame({
        frameSeq: 1,
        ts: localReset._trackerResetAt + 1,
        blocks: [{ kind: "text", text: "stop 后才 stamp 的迟到帧", messageId: "late-stamped" }],
      }),
      { onLiveFrame },
    );
    expect(localReset._sendingInFlight).not.toBe(true);
    expect(localReset.messages).toHaveLength(0);

    const localResetNoTs = sess();
    localResetNoTs._localTeardownAt = Date.now();
    applyOutboundMessage(
      localResetNoTs,
      msgFrame({ frameSeq: 1, ts: undefined, blocks: [{ kind: "text", text: "无 ts 迟到帧", messageId: "late-no-ts" }] }),
      { onLiveFrame },
    );
    expect(localResetNoTs._sendingInFlight).not.toBe(true);
    expect(localResetNoTs.messages).toHaveLength(0);

    const cron = sess();
    cron._localTeardownAt = Date.now();
    onLiveFrame.mockClear();
    applyOutboundMessage(
      cron,
      msgFrame({
        frameSeq: 1,
        cronJob: { label: "定时推送" },
        blocks: [{ kind: "text", text: "合法 cron 推送", messageId: "cron-1" }],
      }),
      { onLiveFrame },
    );
    expect(cron.messages.some((m) => m.text === "合法 cron 推送" && m.cronPush)).toBe(true);
    expect(cron._sendingInFlight).not.toBe(true);
    expect(onLiveFrame).not.toHaveBeenCalled();

    const switched = sess();
    switched._agentSwitchedAt = Date.now();
    applyOutboundMessage(
      switched,
      msgFrame({ frameSeq: 1, blocks: [{ kind: "text", text: "旧 agent", messageId: "old-agent" }] }),
      { onLiveFrame },
    );
    expect(switched._sendingInFlight).not.toBe(true);
    expect(switched.messages).toHaveLength(0);
  });

  test("isFinal teardown clears _sendingInFlight + streaming pointers", () => {
    const s = sess();
    addMessage(s, "user", "hi", { status: "sent", ts: 1 });
    s._sendingInFlight = true;
    applyOutboundMessage(s, msgFrame({ frameSeq: 1, blocks: [{ kind: "text", text: "ok", messageId: "srv-1" }] }));
    applyOutboundMessage(s, msgFrame({ frameSeq: 2, isFinal: true, ts: 999999999999, blocks: [], meta: { stopReason: "end_turn" } }));
    expect(s._sendingInFlight).toBe(false);
    expect(s._streamingAssistant).toBeNull();
  });

  test("every live Agent process role is stamped with its owning user turn", () => {
    const s = sess();
    const owner = "cm-owned-process";
    addMessage(s, "user", "run", { id: owner, status: "sent" });
    s._activeClientMessageId = owner;
    s._sendingInFlight = true;
    applyOutboundMessage(s, msgFrame({
      frameSeq: 1,
      clientMessageId: owner,
      blocks: [
        { kind: "text", text: "answer", messageId: "live-answer" },
        { kind: "thinking", text: "thought", messageId: "live-thinking" },
        { kind: "plan", blockId: "owned-plan", text: "plan", steps: [] },
        { kind: "goal", blockId: "owned-goal", objective: "goal", status: "active" },
        { kind: "tool_use", blockId: "owned-tool", toolName: "Bash", inputJson: { command: "true" } },
        { kind: "tool_use", blockId: "owned-agent", toolName: "Agent", inputJson: { description: "review" } },
        {
          kind: "delegate_progress",
          runId: "owned-run",
          agentId: "reviewer",
          phase: "start",
          goal: "review",
          text: "started",
        },
      ],
    }));

    const process = s.messages.filter((message) =>
      message.role !== "user" && message.role !== "permission" && message.role !== "system");
    expect(new Set(process.map((message) => message.role))).toEqual(new Set([
      "assistant", "thinking", "plan", "goal", "tool", "agent-group", "delegate-progress",
    ]));
    expect(process.every((message) => message._turnOwnerId === owner)).toBe(true);
  });

  test("empty turn (end_turn, no answer) schedules ONE auto-continue", () => {
    const s = sess();
    const u = addMessage(s, "user", "hi", { status: "sent", ts: 1 });
    s._replyingToMsgId = u.id;
    s._sendingInFlight = true;
    const scheduleAutoContinue = vi.fn();
    const effects: FrameEffects = { scheduleAutoContinue };
    applyOutboundMessage(
      s,
      msgFrame({ frameSeq: 1, isFinal: true, ts: 999999999999, blocks: [{ kind: "thinking", text: "hmm", messageId: "srv-t" }], meta: { stopReason: "end_turn" } }),
      effects,
    );
    expect(scheduleAutoContinue).toHaveBeenCalledTimes(1);
    expect(scheduleAutoContinue.mock.calls[0][1]).toBe(u.id);
  });

  test("empty turn (max_tokens, no auto) inserts a notice", () => {
    const s = sess();
    const u = addMessage(s, "user", "hi", { status: "sent", ts: 1 });
    s._replyingToMsgId = u.id;
    s._sendingInFlight = true;
    applyOutboundMessage(
      s,
      msgFrame({ frameSeq: 1, isFinal: true, ts: 999999999999, blocks: [], meta: { stopReason: "max_tokens" } }),
      {},
    );
    expect(s.messages.some((m) => m._emptyTurn)).toBe(true);
  });

  test("delegate_progress start before delegate_task tool_use is adopted into one agent-group", () => {
    const s = sess();
    const user = addMessage(s, "user", "开始委派", { id: "u-delegate-live", status: "sent" });
    s._activeClientMessageId = user.id;
    applyOutboundMessage(
      s,
      msgFrame({
        frameSeq: 1,
        clientMessageId: user.id,
        blocks: [
          {
            kind: "delegate_progress",
            runId: "dlg-1",
            agentId: "hidden-reviewer",
            phase: "start",
            text: "开始委派给 hidden-reviewer: 审查草稿",
            goal: "审查草稿",
          },
        ],
      }),
    );
    expect(s.messages.filter((m) => m.role === "delegate-progress")).toHaveLength(1);

    applyOutboundMessage(
      s,
      msgFrame({
        frameSeq: 2,
        clientMessageId: user.id,
        blocks: [
          {
            kind: "tool_use",
            toolName: "delegate_task",
            blockId: "tool-1",
            partial: false,
            inputJson: { agentId: "hidden-reviewer", goal: "审查草稿" },
          },
        ],
      }),
    );

    const groups = s.messages.filter((m) => m.role === "agent-group");
    expect(groups).toHaveLength(1);
    expect(groups[0]._delegateRunId).toBe("dlg-1");
    expect(groups[0]._turnOwnerId).toBe(user.id);
    expect(s.messages.filter((m) => m.role === "delegate-progress")).toHaveLength(0);
  });

  test("delegate usage is absolute per exact child run and survives standalone adoption", () => {
    const s = sess();
    applyOutboundMessage(
      s,
      msgFrame({
        frameSeq: 1,
        blocks: [{
          kind: "delegate_progress",
          runId: "visible-run",
          agentId: "hidden-reviewer",
          phase: "start",
          goal: "审查草稿",
        }],
      }),
    );
    applyOutboundMessage(
      s,
      msgFrame({
        frameSeq: 2,
        blocks: [{
          kind: "delegate_progress",
          runId: "visible-run",
          usageRunId: "nested-run",
          agentId: "coding-assistant",
          phase: "usage",
          usage: { totalTokens: 10 },
        }],
      }),
    );
    applyOutboundMessage(
      s,
      msgFrame({
        frameSeq: 3,
        blocks: [{
          kind: "delegate_progress",
          runId: "visible-run",
          usageRunId: "nested-run",
          agentId: "coding-assistant",
          phase: "usage",
          usage: { totalTokens: 25 },
        }],
      }),
    );
    applyOutboundMessage(
      s,
      msgFrame({
        frameSeq: 4,
        blocks: [{
          kind: "delegate_progress",
          runId: "visible-run",
          usageRunId: "visible-run",
          agentId: "hidden-reviewer",
          phase: "usage",
          usage: { totalTokens: 40 },
        }],
      }),
    );
    applyOutboundMessage(
      s,
      msgFrame({
        frameSeq: 5,
        blocks: [{
          kind: "tool_use",
          toolName: "delegate_task",
          blockId: "tool-usage-adopt",
          partial: false,
          inputJson: { agentId: "hidden-reviewer", goal: "审查草稿" },
        }],
      }),
    );

    const group = s.messages.find((message) => message.role === "agent-group");
    expect(group?._delegateUsageByRun).toEqual({
      "nested-run": { totalTokens: 25 },
      "visible-run": { totalTokens: 40 },
    });
    expect(s.messages.some((message) => message.role === "delegate-progress")).toBe(false);
  });

  test("fan-out delegate_tasks: 各 runId 物化独立 agent-group(非 delegate-progress), server 行折叠不重复", () => {
    const s = sess();
    // 队长复数 fan-out tool_use —— **不转组**,保持 role:"tool" 作紧凑头部。
    applyOutboundMessage(
      s,
      msgFrame({
        frameSeq: 1,
        blocks: [
          {
            kind: "tool_use",
            toolName: "mcp__openclaude-memory__delegate_tasks",
            blockId: "tool-fanout",
            partial: false,
            inputJson: {
              tasks: [
                { agentId: "coding-assistant", goal: "任务A" },
                { agentId: "office-assistant", goal: "任务B" },
              ],
            },
          },
        ],
      }),
    );
    expect(s.messages.filter((m) => m.role === "tool")).toHaveLength(1);
    expect(s.messages.filter((m) => m.role === "agent-group")).toHaveLength(0);

    // 两个子任务各自 start(独立 runId)。
    applyOutboundMessage(
      s,
      msgFrame({
        frameSeq: 2,
        blocks: [{ kind: "delegate_progress", runId: "dlg-a", agentId: "coding-assistant", phase: "start", goal: "任务A", text: "开始 A" }],
      }),
    );
    applyOutboundMessage(
      s,
      msgFrame({
        frameSeq: 3,
        blocks: [{ kind: "delegate_progress", runId: "dlg-b", agentId: "office-assistant", phase: "start", goal: "任务B", text: "开始 B" }],
      }),
    );

    // 兜底路径产出 agent-group(非 delegate-progress standalone)。
    expect(s.messages.filter((m) => m.role === "delegate-progress")).toHaveLength(0);
    const groups = s.messages.filter((m) => m.role === "agent-group");
    expect(groups).toHaveLength(2);
    expect(groups.map((g) => g._delegateRunId).sort()).toEqual(["dlg-a", "dlg-b"]);
    expect(groups.map((g) => g.text).sort()).toEqual(["任务A", "任务B"]);

    // 终态帧:A 完成 / B 失败,分别落到各自的组。
    applyOutboundMessage(
      s,
      msgFrame({ frameSeq: 4, blocks: [{ kind: "delegate_progress", runId: "dlg-a", agentId: "coding-assistant", phase: "done", text: "A 完成" }] }),
    );
    applyOutboundMessage(
      s,
      msgFrame({ frameSeq: 5, blocks: [{ kind: "delegate_progress", runId: "dlg-b", agentId: "office-assistant", phase: "error", text: "B 失败" }] }),
    );
    const ga = s.messages.find((m) => m._delegateRunId === "dlg-a")!;
    const gb = s.messages.find((m) => m._delegateRunId === "dlg-b")!;
    expect(ga._completed).toBe(true);
    expect(ga._isError).toBeFalsy();
    expect(ga._resultPreview).toBe("A 完成");
    expect(gb._completed).toBe(true);
    expect(gb._isError).toBe(true);

    // turn 末 server-authored agent-group 骨架行(同 runId)到达 → normalizeDelegateCards 按 runId 折叠,
    // 本地富卡 local-wins,不产生第三/四张卡。
    s.messages.push({
      id: "srv-a",
      role: "agent-group",
      text: "任务A",
      ts: Date.now(),
      _source: "server",
      _delegate: true,
      runId: "dlg-a",
      _delegateAgentId: "coding-assistant",
      _delegateGoal: "任务A",
      _completed: true,
      _delegateStatus: "ok",
    } as ChatMessage);
    s.messages.push({
      id: "srv-b",
      role: "agent-group",
      text: "任务B",
      ts: Date.now(),
      _source: "server",
      _delegate: true,
      runId: "dlg-b",
      _delegateAgentId: "office-assistant",
      _delegateGoal: "任务B",
      _completed: true,
      _delegateStatus: "failed",
    } as ChatMessage);
    normalizeDelegateCards(s);
    const finalGroups = s.messages.filter((m) => m.role === "agent-group");
    expect(finalGroups).toHaveLength(2);
    expect(finalGroups.every((m) => !isServerAuthoredRow(m))).toBe(true);
    // fan-out tool 卡始终保持 role:"tool"(未被 normalizeDelegateCards 误转组)。
    expect(s.messages.filter((m) => m.role === "tool")).toHaveLength(1);
  });

  test("mixed turn(fan-out tool 在场)+ 单数委派 progress 早于 tool_use → 复用物化组,不产生重复卡", () => {
    const s = sess();
    // 本轮已有 fan-out delegate_tasks tool 卡在场(令 hasActiveFanoutDelegate 命中)。
    applyOutboundMessage(
      s,
      msgFrame({
        frameSeq: 1,
        blocks: [
          {
            kind: "tool_use",
            toolName: "mcp__openclaude-memory__delegate_tasks",
            blockId: "tool-fanout",
            partial: false,
            inputJson: { tasks: [{ agentId: "coding-assistant", goal: "并行A" }] },
          },
        ],
      }),
    );
    // 单数委派的 progress start 先到(ordering-1)→ 兜底命中 fan-out 分支,物化成一张 agent-group。
    applyOutboundMessage(
      s,
      msgFrame({
        frameSeq: 2,
        blocks: [{ kind: "delegate_progress", runId: "dlg-solo", agentId: "hidden-reviewer", phase: "start", goal: "审查草稿", text: "开始审查" }],
      }),
    );
    expect(s.messages.filter((m) => m.role === "agent-group")).toHaveLength(1);
    // 随后单数 delegate_task tool_use 到达 → 复用同一张物化组,不新建重复卡。
    applyOutboundMessage(
      s,
      msgFrame({
        frameSeq: 3,
        blocks: [
          {
            kind: "tool_use",
            toolName: "delegate_task",
            blockId: "tool-solo",
            partial: false,
            inputJson: { agentId: "hidden-reviewer", goal: "审查草稿" },
          },
        ],
      }),
    );
    const groups = s.messages.filter((m) => m.role === "agent-group");
    expect(groups).toHaveLength(1);
    expect(groups[0]._delegateRunId).toBe("dlg-solo");
    expect(groups[0].blockId).toBe("tool-solo");
    expect(s.messages.filter((m) => m.role === "delegate-progress")).toHaveLength(0);
  });

  test("Codex native Agent tool_use preserves OpenClaude team fallback origin fields", () => {
    const s = sess();
    applyOutboundMessage(
      s,
      msgFrame({
        frameSeq: 1,
        blocks: [
          {
            kind: "tool_use",
            toolName: "Agent",
            blockId: "spawn-1",
            partial: false,
            inputJson: {
              description: "inspect repo",
              openclaudeOrigin: "codex-collab",
              openclaudeTeamFallback: true,
            },
          },
        ],
      }),
    );

    const group = s.messages.find((m) => m.role === "agent-group");
    expect(group?.text).toBe("inspect repo");
    expect(group?._delegate).toBeUndefined();
    expect(group?._agentGroupOrigin).toBe("codex-collab");
    expect(group?._teamFallback).toBe(true);
  });

  test("Agent tool_result keeps JSON result preview on completed group", () => {
    const s = sess();
    const exactOutput = `${"x".repeat(12_000)}EXACT_AGENT_RESULT_END`;
    applyOutboundMessage(
      s,
      msgFrame({
        frameSeq: 1,
        blocks: [
          {
            kind: "tool_use",
            toolName: "Agent",
            blockId: "spawn-json",
            partial: false,
            inputJson: { description: "return json" },
          },
        ],
      }),
    );
    applyOutboundMessage(
      s,
      msgFrame({
        frameSeq: 2,
        blocks: [
          {
            kind: "tool_result",
            toolName: "Agent",
            toolUseBlockId: "spawn-json",
            blockId: "spawn-json:result",
            preview: '{"ok":true}',
            output: exactOutput,
            isError: false,
          },
        ],
      }),
    );

    const group = s.messages.find((m) => m.role === "agent-group");
    expect(group?._completed).toBe(true);
    expect(group?._resultPreview).toBe('{"ok":true}');
    expect(group?.inputJson).toEqual({ description: "return json" });
    expect(group?.output).toBe(exactOutput);
  });

  test("standalone tool_result keeps complete output even when display preview is absent", () => {
    const s = sess();
    const exactOutput = `${"z".repeat(12_000)}EXACT_STANDALONE_RESULT_END`;
    const exactStructuredOutput = { future_field: { marker: "EXACT_STRUCTURED_RESULT" } };
    applyOutboundMessage(
      s,
      msgFrame({
        frameSeq: 1,
        blocks: [
          {
            kind: "tool_result",
            toolName: "Bash",
            blockId: "standalone-result",
            output: exactOutput,
            outputJson: exactStructuredOutput,
            isError: false,
          },
        ],
      }),
    );

    const tool = s.messages.find((m) => m.role === "tool");
    expect(tool?.output).toBe(exactOutput);
    expect(tool?.outputJson).toEqual(exactStructuredOutput);
  });

  test("adopted delegate_progress preserves completed summary on the group", () => {
    const s = sess();
    applyOutboundMessage(
      s,
      msgFrame({
        frameSeq: 1,
        blocks: [
          {
            kind: "delegate_progress",
            runId: "dlg-2",
            agentId: "hidden-reviewer",
            phase: "start",
            text: "开始委派给 hidden-reviewer: 审查草稿",
            goal: "审查草稿",
          },
        ],
      }),
    );
    applyOutboundMessage(
      s,
      msgFrame({
        frameSeq: 2,
        blocks: [{ kind: "delegate_progress", runId: "dlg-2", agentId: "hidden-reviewer", phase: "done", text: "PASS" }],
      }),
    );
    applyOutboundMessage(
      s,
      msgFrame({
        frameSeq: 3,
        blocks: [
          {
            kind: "tool_use",
            toolName: "delegate_task",
            blockId: "tool-2",
            partial: false,
            inputJson: { agentId: "hidden-reviewer", goal: "审查草稿" },
          },
        ],
      }),
    );

    const group = s.messages.find((m) => m.role === "agent-group");
    expect(group?._delegateRunId).toBe("dlg-2");
    expect(group?._resultPreview).toBe("PASS");
    expect(s.messages.some((m) => m.role === "delegate-progress")).toBe(false);
  });

  test("delegate_task tool_use before progress nests child output into same group", () => {
    const s = sess();
    applyOutboundMessage(
      s,
      msgFrame({
        frameSeq: 1,
        blocks: [
          {
            kind: "tool_use",
            toolName: "delegate_task",
            blockId: "tool-3",
            partial: false,
            inputJson: { agentId: "hidden-reviewer", goal: "审查草稿" },
          },
        ],
      }),
    );
    applyOutboundMessage(
      s,
      msgFrame({
        frameSeq: 2,
        blocks: [
          {
            kind: "delegate_progress",
            runId: "dlg-3",
            agentId: "hidden-reviewer",
            phase: "start",
            text: "开始委派给 hidden-reviewer: 审查草稿",
            goal: "审查草稿",
          },
        ],
      }),
    );
    applyOutboundMessage(
      s,
      msgFrame({
        frameSeq: 3,
        blocks: [
          {
            kind: "delegate_progress",
            runId: "dlg-3",
            agentId: "hidden-reviewer",
            phase: "text",
            text: "child output",
            block: { kind: "text", text: "child output" },
          },
        ],
      }),
    );

    const groups = s.messages.filter((m) => m.role === "agent-group");
    expect(groups).toHaveLength(1);
    expect(groups[0]._delegateRunId).toBe("dlg-3");
    expect(groups[0].childBlocks?.some((b) => b.kind === "text" && b.text === "child output")).toBe(true);
    expect(s.messages.some((m) => m.role === "delegate-progress")).toBe(false);
  });

  test("delegate child tool keeps complete output instead of its shortened preview", () => {
    const s = sess();
    const exactOutput = `${"y".repeat(12_000)}EXACT_CHILD_TOOL_END`;
    applyOutboundMessage(
      s,
      msgFrame({
        frameSeq: 1,
        blocks: [{
          kind: "tool_use",
          toolName: "delegate_task",
          blockId: "tool-child-exact",
          partial: false,
          inputJson: { agentId: "hidden-reviewer", goal: "检查完整输出" },
        }],
      }),
    );
    applyOutboundMessage(
      s,
      msgFrame({
        frameSeq: 2,
        blocks: [{
          kind: "delegate_progress",
          runId: "dlg-child-exact",
          agentId: "hidden-reviewer",
          goal: "检查完整输出",
          phase: "start",
          text: "开始",
        }],
      }),
    );
    applyOutboundMessage(
      s,
      msgFrame({
        frameSeq: 3,
        blocks: [{
          kind: "delegate_progress",
          runId: "dlg-child-exact",
          agentId: "hidden-reviewer",
          phase: "tool",
          block: {
            kind: "tool_use",
            toolName: "Read",
            blockId: "child-read",
            inputJson: { file_path: "/tmp/exact" },
            partial: false,
          },
        }],
      }),
    );
    applyOutboundMessage(
      s,
      msgFrame({
        frameSeq: 4,
        blocks: [{
          kind: "delegate_progress",
          runId: "dlg-child-exact",
          agentId: "hidden-reviewer",
          phase: "tool",
          block: {
            kind: "tool_result",
            toolName: "Read",
            toolUseBlockId: "child-read",
            preview: "short preview",
            output: exactOutput,
            isError: false,
          },
        }],
      }),
    );

    const group = s.messages.find((m) => m.role === "agent-group");
    const child = group?.childBlocks?.find((block) => block.kind === "tool_use" && block.blockId === "child-read");
    expect(child?.output).toBe(exactOutput);
  });


  test("Codex mcpToolCall delegate_task tool_use is rendered as one realtime agent-group", () => {
    const s = sess();
    const started = {
      type: "mcpToolCall",
      id: "call_codex_delegate",
      server: "openclaude_memory",
      tool: "delegate_task",
      status: "inProgress",
      arguments: { agentId: "coding-assistant", goal: "设计水箱模拟" },
    };
    applyOutboundMessage(
      s,
      msgFrame({
        frameSeq: 1,
        blocks: [
          {
            kind: "tool_use",
            toolName: "codex:mcpToolCall",
            blockId: "call_codex_delegate",
            partial: false,
            inputJson: started,
          },
        ],
      }),
    );
    expect(s.messages.filter((m) => m.role === "tool")).toHaveLength(0);

    applyOutboundMessage(
      s,
      msgFrame({
        frameSeq: 2,
        blocks: [
          {
            kind: "delegate_progress",
            runId: "dlg-codex",
            agentId: "coding-assistant",
            phase: "start",
            text: "开始委派给 coding-assistant: 设计水箱模拟",
            goal: "设计水箱模拟",
          },
        ],
      }),
    );
    applyOutboundMessage(
      s,
      msgFrame({
        frameSeq: 3,
        blocks: [
          {
            kind: "delegate_progress",
            runId: "dlg-codex",
            agentId: "coding-assistant",
            phase: "tool",
            toolName: "Bash",
            block: { kind: "tool_use", blockId: "child-bash", toolName: "Bash", inputJson: { command: "pwd" } },
          },
        ],
      }),
    );

    const groups = s.messages.filter((m) => m.role === "agent-group");
    expect(groups).toHaveLength(1);
    expect(groups[0].text).toBe("设计水箱模拟");
    expect(groups[0]._delegateAgentId).toBe("coding-assistant");
    expect(groups[0]._delegateRunId).toBe("dlg-codex");
    expect(groups[0].childBlocks?.some((b) => b.kind === "tool_use" && b.toolName === "Bash")).toBe(true);
    expect(s.messages.some((m) => m.role === "delegate-progress")).toBe(false);
  });

  test("partial Codex delegate mcpToolCall converts the early tool row into one agent-group", () => {
    const s = sess();
    applyOutboundMessage(
      s,
      msgFrame({
        frameSeq: 1,
        blocks: [
          {
            kind: "tool_use",
            toolName: "codex:mcpToolCall",
            blockId: "call_partial_delegate",
            partial: true,
            inputPreview: '{"type":"mcpToolCall",',
          },
        ],
      }),
    );
    expect(s.messages.filter((m) => m.role === "tool")).toHaveLength(1);

    applyOutboundMessage(
      s,
      msgFrame({
        frameSeq: 2,
        blocks: [
          {
            kind: "tool_use",
            toolName: "codex:mcpToolCall",
            blockId: "call_partial_delegate",
            partial: false,
            inputJson: {
              type: "mcpToolCall",
              id: "call_partial_delegate",
              server: "openclaude_memory",
              tool: "delegate_task",
              arguments: { agentId: "coding-assistant", goal: "设计水箱模拟" },
            },
          },
        ],
      }),
    );

    const groups = s.messages.filter((m) => m.role === "agent-group");
    expect(groups).toHaveLength(1);
    expect(groups[0].id).toBe(s.messages[0].id);
    expect(groups[0].text).toBe("设计水箱模拟");
    expect(s.messages.some((m) => m.role === "tool")).toBe(false);
  });

  test("Codex delegate progress before mcpToolCall is adopted into the same agent-group", () => {
    const s = sess();
    applyOutboundMessage(
      s,
      msgFrame({
        frameSeq: 1,
        blocks: [
          {
            kind: "delegate_progress",
            runId: "dlg-before-codex",
            agentId: "coding-assistant",
            phase: "start",
            text: "开始委派给 coding-assistant: 设计水箱模拟",
            goal: "设计水箱模拟",
          },
        ],
      }),
    );
    expect(s.messages.filter((m) => m.role === "delegate-progress")).toHaveLength(1);

    applyOutboundMessage(
      s,
      msgFrame({
        frameSeq: 2,
        blocks: [
          {
            kind: "tool_use",
            toolName: "codex:mcpToolCall",
            blockId: "call_codex_delegate_2",
            partial: false,
            inputJson: {
              type: "mcpToolCall",
              id: "call_codex_delegate_2",
              server: "openclaude_memory",
              tool: "delegate_task",
              arguments: { agentId: "coding-assistant", goal: "设计水箱模拟" },
            },
          },
        ],
      }),
    );

    const groups = s.messages.filter((m) => m.role === "agent-group");
    expect(groups).toHaveLength(1);
    expect(groups[0]._delegateRunId).toBe("dlg-before-codex");
    expect(s.messages.some((m) => m.role === "delegate-progress")).toBe(false);
  });

  test("legacy non-start delegate_progress entries are adopted without dropping output", () => {
    const s = sess();
    applyOutboundMessage(
      s,
      msgFrame({
        frameSeq: 1,
        blocks: [
          {
            kind: "delegate_progress",
            runId: "dlg-4",
            agentId: "hidden-reviewer",
            phase: "start",
            text: "开始委派给 hidden-reviewer: 审查草稿",
            goal: "审查草稿",
          },
        ],
      }),
    );
    applyOutboundMessage(
      s,
      msgFrame({
        frameSeq: 2,
        blocks: [{ kind: "delegate_progress", runId: "dlg-4", agentId: "hidden-reviewer", phase: "text", text: "legacy output" }],
      }),
    );
    applyOutboundMessage(
      s,
      msgFrame({
        frameSeq: 3,
        blocks: [
          {
            kind: "tool_use",
            toolName: "delegate_task",
            blockId: "tool-4",
            partial: false,
            inputJson: { agentId: "hidden-reviewer", goal: "审查草稿" },
          },
        ],
      }),
    );
    applyOutboundMessage(
      s,
      msgFrame({
        frameSeq: 4,
        blocks: [{ kind: "delegate_progress", runId: "dlg-4", agentId: "hidden-reviewer", phase: "text", text: " continued" }],
      }),
    );

    const group = s.messages.find((m) => m.role === "agent-group");
    expect(group?._delegateRunId).toBe("dlg-4");
    expect(group?.childBlocks?.some((b) => b.kind === "text" && b.text === "legacy output continued")).toBe(true);
    expect(s.messages.some((m) => m.role === "delegate-progress")).toBe(false);
  });

  test("mixed legacy entries and rich child blocks are adopted into one group", () => {
    const s = sess();
    applyOutboundMessage(
      s,
      msgFrame({
        frameSeq: 1,
        blocks: [
          {
            kind: "delegate_progress",
            runId: "dlg-5",
            agentId: "hidden-reviewer",
            phase: "start",
            text: "开始委派给 hidden-reviewer: 审查草稿",
            goal: "审查草稿",
          },
        ],
      }),
    );
    applyOutboundMessage(
      s,
      msgFrame({
        frameSeq: 2,
        blocks: [{ kind: "delegate_progress", runId: "dlg-5", agentId: "hidden-reviewer", phase: "text", text: "legacy output" }],
      }),
    );
    applyOutboundMessage(
      s,
      msgFrame({
        frameSeq: 3,
        blocks: [
          {
            kind: "delegate_progress",
            runId: "dlg-5",
            agentId: "hidden-reviewer",
            phase: "text",
            text: "rich output",
            block: { kind: "text", text: "rich output" },
          },
        ],
      }),
    );
    applyOutboundMessage(
      s,
      msgFrame({
        frameSeq: 4,
        blocks: [
          {
            kind: "tool_use",
            toolName: "delegate_task",
            blockId: "tool-5",
            partial: false,
            inputJson: { agentId: "hidden-reviewer", goal: "审查草稿" },
          },
        ],
      }),
    );

    const group = s.messages.find((m) => m.role === "agent-group");
    expect(group?._delegateRunId).toBe("dlg-5");
    expect(group?.childBlocks?.some((b) => b.kind === "text" && b.text === "legacy output")).toBe(true);
    expect(group?.childBlocks?.some((b) => b.kind === "text" && b.text === "rich output")).toBe(true);
    expect(s.messages.some((m) => m.role === "delegate-progress")).toBe(false);
  });

  test("adopted delegate_progress rebinds nested Agent child routing", () => {
    const s = sess();
    applyOutboundMessage(
      s,
      msgFrame({
        frameSeq: 1,
        blocks: [
          {
            kind: "delegate_progress",
            runId: "dlg-nested",
            agentId: "hidden-reviewer",
            phase: "start",
            text: "开始委派给 hidden-reviewer: 审查草稿",
            goal: "审查草稿",
          },
        ],
      }),
    );
    applyOutboundMessage(
      s,
      msgFrame({
        frameSeq: 2,
        blocks: [
          {
            kind: "delegate_progress",
            runId: "dlg-nested",
            agentId: "hidden-reviewer",
            phase: "tool",
            block: { kind: "tool_use", blockId: "nested-agent-live", toolName: "Agent", inputJson: { description: "nested" } },
          },
        ],
      }),
    );
    const standalone = s.messages.find((m) => m.role === "delegate-progress");
    expect(s._agentGroups?.get("nested-agent-live")).toBe(standalone?.id);

    applyOutboundMessage(
      s,
      msgFrame({
        frameSeq: 3,
        blocks: [
          {
            kind: "tool_use",
            toolName: "delegate_task",
            blockId: "tool-nested",
            partial: false,
            inputJson: { agentId: "hidden-reviewer", goal: "审查草稿" },
          },
        ],
      }),
    );
    const group = s.messages.find((m) => m.role === "agent-group");
    expect(s._agentGroups?.get("nested-agent-live")).toBe(group?.id);

    applyOutboundMessage(
      s,
      msgFrame({
        frameSeq: 4,
        blocks: [{ kind: "text", parentToolUseId: "nested-agent-live", text: "nested output" }],
      }),
    );

    expect(group?.childBlocks?.some((b) => b.kind === "text" && b.text === "nested output")).toBe(true);
    expect(s.messages.some((m) => m.role === "delegate-progress")).toBe(false);
  });

  test("persisted Codex delegate tool plus progress rows collapse into one agent-group", () => {
    const s = sess();
    const exactOutput = JSON.stringify({
      type: "mcpToolCall",
      id: "call_hist",
      server: "openclaude_memory",
      tool: "delegate_task",
      status: "completed",
      result: { content: [{ type: "text", text: `✅ 委派完成\n\n${"z".repeat(12_000)}EXACT_PERSISTED_DELEGATE_END` }] },
    });
    addMessage(s, "tool", "codex:mcpToolCall", {
      id: "tool-hist",
      ts: 1,
      toolName: "codex:mcpToolCall",
      blockId: "call_hist",
      inputJson: {
        type: "mcpToolCall",
        id: "call_hist",
        server: "openclaude_memory",
        tool: "delegate_task",
        arguments: { agentId: "coding-assistant", goal: "设计水箱模拟" },
      },
      _completed: true,
      output: exactOutput,
    });
    addMessage(s, "delegate-progress", "", {
      id: "progress-hist",
      ts: 2,
      runId: "dlg-hist",
      agentId: "coding-assistant",
      _delegateGoal: "设计水箱模拟",
      entries: [{ phase: "text", text: "实时输出", ts: 3 }],
      childBlocks: [{ kind: "tool_use", blockId: "nested-agent", toolName: "Agent", inputJson: { description: "nested" }, _completed: false }],
      _completed: true,
      summary: "最终方案",
    });

    normalizeDelegateCards(s);

    const groups = s.messages.filter((m) => m.role === "agent-group");
    expect(groups).toHaveLength(1);
    expect(groups[0].id).toBe("tool-hist");
    expect(groups[0]._delegateRunId).toBe("dlg-hist");
    expect(groups[0]._resultPreview).toContain("委派完成");
    expect(groups[0].output).toBe(exactOutput);
    expect(groups[0].childBlocks?.some((b) => b.kind === "text" && b.text === "实时输出")).toBe(true);
    expect(s._agentGroups?.get("nested-agent")).toBe("tool-hist");
    expect(s.messages.some((m) => m.role === "tool" || m.role === "delegate-progress")).toBe(false);
  });
});

describe("process-card turn ownership", () => {
  test("request uses exact clientMessageId and settlement retains the owner", () => {
    const s = sess();
    const user = addMessage(s, "user", "需要确认", { id: "u-permission", status: "sent" });
    s._activeClientMessageId = "different-active-turn";
    const request: OutboundPermissionRequestWire = {
      type: "outbound.permission_request",
      sessionKey: "agent:main:webchat:dm:s1",
      channel: "webchat",
      peer: { id: "s1", kind: "dm" },
      requestId: "req-owner",
      toolName: "AskUserQuestion",
      clientMessageId: user.id,
      frameSeq: 1,
    };

    const card = applyPermissionRequest(s, request)!;
    expect(card._turnOwnerId).toBe(user.id);

    const settled: OutboundPermissionSettledWire = {
      type: "outbound.permission_settled",
      sessionKey: request.sessionKey,
      channel: request.channel,
      peer: request.peer,
      requestId: request.requestId,
      behavior: "deny",
      reason: "disconnect",
      frameSeq: 2,
    };
    applyPermissionSettled(s, settled);
    expect(card._resolved).toBe(true);
    expect(card._turnOwnerId).toBe(user.id);
  });

  test("persisted delegate tool conversion retains its exact turn owner", () => {
    const s = sess();
    const user = addMessage(s, "user", "委派任务", { id: "u-delegate", status: "sent" });
    s._activeClientMessageId = user.id;
    const tool = addMessage(s, "tool", "delegate_task", {
      id: "tool-delegate",
      toolName: "delegate_task",
      blockId: "block-delegate",
      inputJson: { agentId: "coder", goal: "检查实现" },
      _completed: true,
    });
    expect(tool._clientMessageId).toBe(user.id);

    normalizeDelegateCards(s);

    expect(tool.role).toBe("agent-group");
    expect(tool._turnOwnerId).toBe(user.id);
  });
});

describe("normalizeDelegateCards — server-authored 团队行折叠(债A)", () => {
  test("本地富卡与 server 骨架同 runId → 丢弃 server 骨架(local-wins,保住 childBlocks)", () => {
    const s = sess();
    addMessage(s, "agent-group", "研究", {
      id: "m-g",
      ts: 1,
      _delegate: true,
      _delegateAgentId: "coder",
      _delegateGoal: "研究",
      _delegateRunId: "run-1",
      _completed: true,
      childBlocks: [{ kind: "text", text: "过程输出" }],
    });
    addMessage(s, "agent-group", "研究", {
      id: "srv-g",
      ts: 2,
      _source: "server",
      _delegate: true,
      _delegateRunId: "run-1",
      _completed: true,
      _delegateStatus: "ok",
      _resultPreview: "server 摘要",
    });

    normalizeDelegateCards(s);

    const groups = s.messages.filter((m) => m.role === "agent-group");
    expect(groups.map((g) => g.id)).toEqual(["m-g"]);
    expect(groups[0].childBlocks?.length).toBe(1);
  });

  test("多个 server 骨架共享同一 runId → 只留首个(去重)", () => {
    const s = sess();
    addMessage(s, "agent-group", "A", { id: "srv-a", ts: 1, _source: "server", _delegateRunId: "run-9", _completed: true, _delegateStatus: "ok" });
    addMessage(s, "agent-group", "A", { id: "srv-b", ts: 2, _source: "server", _delegateRunId: "run-9", _completed: true, _delegateStatus: "ok" });

    normalizeDelegateCards(s);

    const groups = s.messages.filter((m) => m.role === "agent-group");
    expect(groups.map((g) => g.id)).toEqual(["srv-a"]);
  });

  test("跨设备仅 server 骨架(无本地富卡)→ 保留渲染", () => {
    const s = sess();
    addMessage(s, "agent-group", "研究", {
      id: "srv-g",
      ts: 1,
      _source: "server",
      _delegate: true,
      _delegateRunId: "run-x",
      _completed: true,
      _delegateStatus: "ok",
      _resultPreview: "摘要",
    });

    normalizeDelegateCards(s);

    const groups = s.messages.filter((m) => m.role === "agent-group");
    expect(groups.map((g) => g.id)).toEqual(["srv-g"]);
  });

  test("live delegate_progress 绑回本地富卡,不落到同 runId 的 server 骨架(债A 守卫)", () => {
    const s = sess();
    // 本地富卡:delegate tool_use 产出,尚无 _delegateRunId。
    addMessage(s, "agent-group", "审查草稿", {
      id: "m-g",
      ts: 1,
      _delegate: true,
      _delegateAgentId: "hidden-reviewer",
      _delegateGoal: "审查草稿",
      childBlocks: [],
    });
    // server 骨架:同 runId,已带 _delegateRunId(跨设备终态)。
    addMessage(s, "agent-group", "审查草稿", {
      id: "srv-g",
      ts: 2,
      _source: "server",
      _delegate: true,
      _delegateAgentId: "hidden-reviewer",
      _delegateGoal: "审查草稿",
      _delegateRunId: "run-1",
      _completed: true,
      _delegateStatus: "ok",
    });

    applyOutboundMessage(
      s,
      msgFrame({
        frameSeq: 1,
        blocks: [{ kind: "delegate_progress", runId: "run-1", agentId: "hidden-reviewer", goal: "审查草稿", phase: "start" }],
      }),
    );
    applyOutboundMessage(
      s,
      msgFrame({
        frameSeq: 2,
        blocks: [{ kind: "delegate_progress", runId: "run-1", agentId: "hidden-reviewer", phase: "text", text: "审查进行中" }],
      }),
    );

    const local = s.messages.find((m) => m.id === "m-g")!;
    const server = s.messages.find((m) => m.id === "srv-g")!;
    expect(local._delegateRunId).toBe("run-1"); // 绑到本地富卡
    expect(local.childBlocks?.some((b) => b.kind === "text" && b.text === "审查进行中")).toBe(true);
    expect(server.childBlocks ?? []).toHaveLength(0); // server 骨架不接收 live childBlocks
    // 不新建独立 delegate-progress 兜底卡
    expect(s.messages.some((m) => m.role === "delegate-progress")).toBe(false);
  });
});

describe("applyOutboundError double-frame suppression (§11)", () => {
  test("[error] text isFinal at suppressed seq does not add a second bubble", () => {
    const s = sess();
    addMessage(s, "user", "hi", { status: "sent", ts: 1 });
    s._sendingInFlight = true;
    const persistSession = vi.fn();
    applyOutboundError(
      s,
      { type: "outbound.error", sessionKey: "k", channel: "webchat", peer: { id: "s1", kind: "dm" }, code: "insufficient_credits", message: "no credits", isFinal: false, frameSeq: 5 } as never,
      { persistSession },
    );
    expect(s.messages.filter((m) => m.role === "assistant")).toHaveLength(1);
    expect(s._suppressErrorBubbleAtSeq).toBe(6);
    expect(s._sendingInFlight).toBe(false);
    expect(s.messages.find((m) => m.role === "user")?.status).toBe("error");
    expect(persistSession).toHaveBeenCalledWith("s1");
    // following [error] text isFinal at seq 6 → suppressed bubble, still teardown.
    applyOutboundMessage(s, msgFrame({ frameSeq: 6, isFinal: true, ts: 999999999999, blocks: [{ kind: "text", text: "[error] no credits" }] }));
    expect(s.messages.filter((m) => m.role === "assistant")).toHaveLength(1);
    expect(s._sendingInFlight).toBe(false);
  });

  test("未知错误码不把内部 message 暴露到查看详情", () => {
    const s = sess();
    applyOutboundError(s, { type: "outbound.error", sessionKey: "k", channel: "webchat", peer: { id: "s1", kind: "dm" }, code: "some_new_code", message: "server shutting down", isFinal: true } as never);
    const err = s.messages.filter((m) => m.role === "assistant").at(-1)!;
    expect(err.text).toBe("系统暂时不可用，请稍后重试。"); // 友好通用,不抛裸英文
    expect(err._errorDetail).toBe("");
    expect(err._errorDetail).not.toMatch(/server shutting down/);
  });

  test("legacy Stop terminal renders as cancelled without telemetry or automatic recovery", () => {
    const s = sess();
    const user = addMessage(s, "user", "long task", { status: "sent", ts: 1 });
    s.messages.push({
      id: "m-placeholder",
      role: "system",
      text: "",
      ts: 2,
      _genPlaceholder: {
        jobId: "a".repeat(32),
        aspect: 1,
        status: "running",
        startedAt: 2,
      },
    });
    s._sendingInFlight = true;
    s._activeClientMessageId = user.id;
    const reportTurnError = vi.fn();
    const scheduleAutomaticRecovery = vi.fn();
    applyOutboundError(s, {
      type: "outbound.error",
      channel: "webchat",
      peer: { id: "s1", kind: "dm" },
      clientMessageId: user.id,
      code: "upstream_failed",
      message: "任务执行暂时中断，请直接重试本条消息",
      detail: "本轮已由用户停止。",
      isFinal: false,
    } as never, { reportTurnError, scheduleAutomaticRecovery });

    expect(s.messages.at(-1)).toMatchObject({
      role: "assistant",
      text: "本轮已取消。",
      _errorCode: "user_cancelled",
      _errorDetail: "",
    });
    expect(reportTurnError).not.toHaveBeenCalled();
    expect(scheduleAutomaticRecovery).not.toHaveBeenCalled();
    expect(user.status).toBe("sent");
    expect(s.messages.some((message) => message._genPlaceholder?.status === "running")).toBe(false);
  });

  test("only automatic-recovery taxonomy codes schedule recovery", () => {
    const nonRecoverable = vi.fn();
    applyOutboundError(sess(), {
      type: "outbound.error",
      channel: "webchat",
      peer: { id: "s1", kind: "dm" },
      code: "insufficient_credits",
      message: "no credits",
      isFinal: true,
    } as never, { scheduleAutomaticRecovery: nonRecoverable });
    expect(nonRecoverable).not.toHaveBeenCalled();

    const recoverable = vi.fn();
    applyOutboundError(sess(), {
      type: "outbound.error",
      channel: "webchat",
      peer: { id: "s1", kind: "dm" },
      code: "upstream_failed",
      message: "upstream failed",
      isFinal: true,
    } as never, { scheduleAutomaticRecovery: recoverable });
    expect(recoverable).toHaveBeenCalledWith("s1", undefined);
  });

  test("scoped stale error marks only its client row and cannot tear down a newer turn", () => {
    const s = sess();
    const older = addMessage(s, "user", "older", { status: "sent", ts: 1 });
    const newer = addMessage(s, "user", "newer", { status: "sent", ts: 2 });
    s._sendingInFlight = true;
    s._activeClientMessageId = newer.id;
    applyOutboundError(s, {
      type: "outbound.error",
      sessionKey: "k",
      channel: "webchat",
      peer: { id: "s1", kind: "dm" },
      clientMessageId: older.id,
      code: "upstream_failed",
      message: "任务执行暂时中断，请直接重试本条消息",
      detail: "raw provider detail",
      isFinal: false,
    } as never);
    expect(older.status).toBe("error");
    expect(newer.status).toBe("sent");
    expect(s._sendingInFlight).toBe(true);
    expect(s._activeClientMessageId).toBe(newer.id);
    expect(s.messages.at(-1)).toMatchObject({
      role: "assistant",
      _clientMessageId: older.id,
      _errorDetail: "",
    });
  });

  test("hydrate leftover outbound.error after a later completed tape → no phantom red card", () => {
    const s = sess();
    const older = addMessage(s, "user", "older", { status: "sent", ts: 1 });
    addMessage(s, "assistant", "older reply", { _clientMessageId: older.id, _turnTapeComplete: true, ts: 2 });
    const later = addMessage(s, "user", "later", { status: "sent", ts: 3 });
    addMessage(s, "assistant", "later reply", { _clientMessageId: later.id, _turnTapeComplete: true, ts: 4 });
    s._sendingInFlight = false;
    s._activeClientMessageId = undefined;
    const persistSession = vi.fn();
    applyOutboundError(s, {
      type: "outbound.error",
      sessionKey: "k",
      channel: "webchat",
      peer: { id: "s1", kind: "dm" },
      clientMessageId: older.id,
      code: "upstream_failed",
      message: "任务执行暂时中断，你的消息已保留，可直接重试。",
      detail: "API Error: 502",
      isFinal: false,
    } as never, { persistSession });
    expect(s.messages.filter((m) => m._errorCode)).toHaveLength(0);
    expect(persistSession).not.toHaveBeenCalled();
    expect(shouldSuppressStaleOutboundError(s, {
      type: "outbound.error",
      clientMessageId: older.id,
      code: "upstream_failed",
    } as never)).toBe(true);
  });

  test("late outbound.error after the same turn's tape completed → no red card", () => {
    const s = sess();
    const user = addMessage(s, "user", "hi", { status: "sent", ts: 1 });
    addMessage(s, "assistant", "done", { _clientMessageId: user.id, _turnTapeComplete: true, ts: 2 });
    s._sendingInFlight = false;
    s._activeClientMessageId = undefined;
    applyOutboundError(s, {
      type: "outbound.error",
      sessionKey: "k",
      channel: "webchat",
      peer: { id: "s1", kind: "dm" },
      clientMessageId: user.id,
      code: "upstream_failed",
      message: "任务执行暂时中断，你的消息已保留，可直接重试。",
      isFinal: false,
    } as never);
    expect(s.messages.filter((m) => m._errorCode)).toHaveLength(0);
  });

  test("suppressed stale outbound.error still arms _suppressErrorBubbleAtSeq so trailing [error] text never leaks into chat", () => {
    const s = sess();
    const user = addMessage(s, "user", "hi", { status: "replied", ts: 1 });
    addMessage(s, "assistant", "done", { _clientMessageId: user.id, _turnTapeComplete: true, ts: 2 });
    s._sendingInFlight = false;
    s._activeClientMessageId = undefined;

    applyOutboundError(s, {
      type: "outbound.error",
      sessionKey: "k",
      channel: "webchat",
      peer: { id: "s1", kind: "dm" },
      clientMessageId: "ccb-tn-bwwpm2hx7",
      code: "upstream_failed",
      message: "任务执行暂时中断，请直接重试本条消息",
      isFinal: false,
      frameSeq: 17526,
      ts: 10,
    } as never);
    expect(s._suppressErrorBubbleAtSeq).toBe(17527);

    applyOutboundMessage(s, msgFrame({
      clientMessageId: "ccb-tn-bwwpm2hx7",
      frameSeq: 17527,
      ts: 11,
      isFinal: true,
      blocks: [{ kind: "text", text: "[error] 任务执行暂时中断，请直接重试本条消息" }],
    }));
    expect(s.messages.some((m) => m.text.startsWith("[error]"))).toBe(false);
  });

  test("active ccb-tn-* callback error uses friendly continuation copy and skips deferred automatic retry", () => {
    const s = sess();
    s._sendingInFlight = true;
    s._activeClientMessageId = "ccb-tn-b025jhv1i";
    applyOutboundError(s, {
      type: "outbound.error",
      sessionKey: "k",
      channel: "webchat",
      peer: { id: "s1", kind: "dm" },
      clientMessageId: "ccb-tn-b025jhv1i",
      code: "upstream_failed",
      message: "任务执行暂时中断，请直接重试本条消息",
      isFinal: false,
      frameSeq: 17618,
      ts: 20,
    } as never);
    const errRow = s.messages.find((m) => m._errorCode === "upstream_failed");
    expect(errRow).toBeDefined();
    expect(errRow?.text).toBe("后台任务回传时执行中断，请发送消息继续后续步骤。");
    expect(errRow?.text).not.toContain("请直接重试本条消息");

    const sock = makeSocket();
    sock.sessions.set("s1", s);
    expect(sock.deferTerminalErrorForRecovery("s1", {
      normalized: "service_restart",
      text: "后台任务回传时执行中断，请发送消息继续后续步骤。",
      clientMessageId: "ccb-tn-b025jhv1i",
    }, true)).toBe(false);
    sock.stop();
  });

  test("active ccb-tn-* callback preserves specific semantic error copy and userError instead of overwriting with generic interruption text", () => {
    const s = sess();
    s._sendingInFlight = true;
    s._activeClientMessageId = "ccb-tn-bgspwa0qx";
    applyOutboundError(s, {
      type: "outbound.error",
      sessionKey: "k",
      channel: "webchat",
      peer: { id: "s1", kind: "dm" },
      clientMessageId: "ccb-tn-bgspwa0qx",
      code: "model_config_changed_retry_turn",
      message: "模型配置已更新，请重发",
      userError: {
        code: "model_config_changed_retry_turn",
        category: "config",
        retryable: true,
        userMessageKey: "errors.model_config_changed_retry_turn",
        message: "平台的模型配置刚刚更新，本轮在这里停止。停止前已完成的调用照常计费，被拒的这一次不计费。你的消息和已有进度已保留，可以在当前会话继续。",
        actions: ["retry"],
      },
      isFinal: false,
      frameSeq: 17619,
      ts: 30,
    } as never);
    const errRow = s.messages.find((m) => m._errorCode === "model_config_changed_retry_turn");
    expect(errRow).toBeDefined();
    expect(errRow?.text).toBe(friendlyBridgeErrorMessage("model_config_changed_retry_turn"));
    expect(errRow?.text).toContain("模型配置刚刚更新");
    expect(errRow?.text).not.toBe("后台任务回传时执行中断，请发送消息继续后续步骤。");
    expect(errRow?._userError?.message).toContain("模型配置刚刚更新");
    expect(errRow?._errorCardSnapshot?.disposition).toBe("card");
    if (errRow?._errorCardSnapshot?.disposition === "card") {
      expect(errRow._errorCardSnapshot.title).toBe("模型配置已更新，请重发");
      expect(errRow._errorCardSnapshot.message).toContain("模型配置刚刚更新");
    }
  });

  test("active ccb-tn-* callback also preserves insufficient_credits and user_cancelled copy", () => {
    const s1 = sess();
    s1._sendingInFlight = true;
    s1._activeClientMessageId = "ccb-tn-credit1";
    applyOutboundError(s1, {
      type: "outbound.error",
      sessionKey: "k",
      channel: "webchat",
      peer: { id: "s1", kind: "dm" },
      clientMessageId: "ccb-tn-credit1",
      code: "insufficient_credits",
      message: "积分已耗尽，请充值",
      isFinal: false,
      frameSeq: 101,
      ts: 40,
    } as never);
    const creditRow = s1.messages.find((m) => m._errorCode === "insufficient_credits");
    expect(creditRow?.text).toBe(friendlyBridgeErrorMessage("insufficient_credits"));
    expect(creditRow?.text).not.toBe("后台任务回传时执行中断，请发送消息继续后续步骤。");

    const s2 = sess();
    s2._sendingInFlight = true;
    s2._activeClientMessageId = "ccb-tn-stop1";
    applyOutboundError(s2, {
      type: "outbound.error",
      sessionKey: "k",
      channel: "webchat",
      peer: { id: "s2", kind: "dm" },
      clientMessageId: "ccb-tn-stop1",
      code: "upstream_failed",
      detail: "本轮已由用户停止。",
      message: "本轮已由用户停止。",
      isFinal: false,
      frameSeq: 102,
      ts: 41,
    } as never);
    const stopRow = s2.messages.find((m) => m._errorCode === "user_cancelled");
    expect(stopRow?.text).toBe(friendlyBridgeErrorMessage("user_cancelled"));
  });

  test("legacy bridge error 无 final：本地收尾后立即 persist false", () => {
    const s = sess();
    addMessage(s, "user", "hi", { status: "sent", ts: 1 });
    s._sendingInFlight = true;
    const persistSession = vi.fn();
    applyLegacyBridgeError(
      s,
      { type: "error", code: "ERR_INTERNAL", message: "boom", traceId: "t1" } as never,
      { persistSession },
    );
    expect(s._sendingInFlight).toBe(false);
    expect(s.messages.find((m) => m.role === "user")?.status).toBe("error");
    expect(persistSession).toHaveBeenCalledWith("s1");
  });

  test.each(["stopped", "user_cancelled"])(
    "legacy %s 保持用户消息已发送、清理运行中占位，且不自动恢复",
    (code) => {
      const s = sess();
      const user = addMessage(s, "user", "long task", { status: "sending", ts: 1 });
      s.messages.push({
        id: "m-placeholder",
        role: "system",
        text: "",
        ts: 2,
        _genPlaceholder: {
          jobId: "b".repeat(32),
          aspect: 1,
          status: "running",
          startedAt: 2,
        },
      });
      s._sendingInFlight = true;
      s._activeClientMessageId = user.id;
      const scheduleAutomaticRecovery = vi.fn();

      applyLegacyBridgeError(
        s,
        { type: "error", code, message: "cancelled", clientMessageId: user.id } as never,
        { scheduleAutomaticRecovery },
      );

      expect(user.status).toBe("sent");
      expect(s.messages.some((message) => message._genPlaceholder?.status === "running")).toBe(false);
      expect(scheduleAutomaticRecovery).not.toHaveBeenCalled();
    },
  );

  test("legacy SESSION_DELETED paints a non-retryable card and does not auto-recover", () => {
    const s = sess();
    const user = addMessage(s, "user", "hello", { status: "sending", ts: 1 });
    s._sendingInFlight = true;
    s._activeClientMessageId = user.id;
    const scheduleAutomaticRecovery = vi.fn();
    applyLegacyBridgeError(
      s,
      {
        type: "error",
        code: "SESSION_DELETED",
        message: "This conversation was deleted. Start a new one; retrying here will not bring it back.",
        clientMessageId: user.id,
        retryable: false,
        action: "new_session",
      } as never,
      { scheduleAutomaticRecovery },
    );
    expect(scheduleAutomaticRecovery).not.toHaveBeenCalled();
    expect(s._sendingInFlight).toBe(false);
    const card = s.messages.find((m) => m._errorCode);
    expect(card?._errorCode).toBe("session_deleted");
    expect(card?.text).toContain("删除");
  });

  test("无 clientMessageId 的取消只检查最近用户行，不改动更早的排队消息", () => {
    for (const legacy of [false, true]) {
      const s = sess();
      const older = addMessage(s, "user", "older queued", { status: "queued", ts: 1 });
      const recent = addMessage(s, "user", "recent sent", { status: "sent", ts: 2 });
      if (legacy) {
        applyLegacyBridgeError(s, { type: "error", code: "stopped", message: "cancelled" } as never);
      } else {
        applyOutboundError(s, {
          type: "outbound.error",
          channel: "webchat",
          peer: { id: "s1", kind: "dm" },
          code: "stopped",
          message: "cancelled",
          isFinal: true,
        } as never);
      }
      expect(recent.status).toBe("sent");
      expect(older.status).toBe("queued");
    }
  });
});

// 遥测上报口径:改用 REPORT_EXEMPT(reportable===false),与 expected 解耦(Codex 审计 R5c)。
describe("applyOutboundError 遥测上报口径(R5c:report-exempt 而非 expected)", () => {
  const fire = (code: string) => {
    const s = sess();
    addMessage(s, "user", "hi", { status: "sent", ts: 1 });
    s._sendingInFlight = true;
    const reportTurnError = vi.fn();
    applyOutboundError(
      s,
      { type: "outbound.error", channel: "webchat", peer: { id: "s1", kind: "dm" }, code, message: "x", isFinal: true } as never,
      { reportTurnError },
    );
    return reportTurnError;
  };

  test("rate_limited / model_capacity / service_restart / image_server_busy → 恢复上报(平台运营信号)", () => {
    for (const code of ["rate_limited", "model_capacity", "service_restart", "image_server_busy"]) {
      expect(fire(code)).toHaveBeenCalledWith(expect.objectContaining({ code }));
    }
  });

  test("stopped / user_cancelled / insufficient_credits / maintenance → 仍豁免上报(用户主动/业务拒绝)", () => {
    for (const code of ["stopped", "user_cancelled", "insufficient_credits", "maintenance"]) {
      expect(fire(code)).not.toHaveBeenCalled();
    }
  });

  test("基建故障(engine_error / model_authority_unavailable)→ 上报", () => {
    expect(fire("engine_error")).toHaveBeenCalled();
    expect(fire("model_authority_unavailable")).toHaveBeenCalled();
  });
});

// 精确重试资格(红卡 CTA 硬门 R4):与 retryMessage 实际读取字段严格对齐。
describe("preciseRetryEligible(Codex 审计 R4:精确重试完整性硬门)", () => {
  const base = (over: Partial<ChatMessage>): ChatMessage =>
    ({ id: "u1", role: "user", text: "hi", ts: 1, status: "error", ...over }) as ChatMessage;

  test("自带 _routing、无附件 → 可精确重试", () => {
    expect(preciseRetryEligible(base({ _routing: { model: "m", teamMode: false, effortLevel: null } }))).toBe(true);
  });

  test("无 _routing(依赖 _lastRouting 回退)→ 不可精确重试(不借用别轮快照)", () => {
    expect(preciseRetryEligible(base({ _routing: undefined }))).toBe(false);
  });

  test("带附件且 media 仍携带 url/base64 → 可精确重试", () => {
    expect(
      preciseRetryEligible(
        base({ _routing: { teamMode: false }, _media: [{ kind: "image", url: "https://x/a.png" }] }),
      ),
    ).toBe(true);
  });

  test("带附件但 media 只剩 localSrc(url/base64 均缺)→ 不可精确重试(重发证据已丢)", () => {
    expect(
      preciseRetryEligible(
        base({ _routing: { teamMode: false }, _media: [{ kind: "image", localSrc: "blob:abc" }] }),
      ),
    ).toBe(false);
  });

  test("_retryMedia 优先于 _media 作重发源(imageEdit 剥离 localSrc 的出站版本)", () => {
    // _media 只剩 localSrc,但 _retryMedia 带 url → 按 retryMessage 实读源(_retryMedia ?? _media)判为可重发。
    expect(
      preciseRetryEligible(
        base({
          _routing: { teamMode: false },
          _media: [{ kind: "image", localSrc: "blob:abc" }],
          _retryMedia: [{ kind: "image", url: "https://x/a.png" }],
        }),
      ),
    ).toBe(true);
  });

  test("超大 user locator 只依据落库时的精确 sidecar 能力元数据，不把附件塞回热行", () => {
    expect(preciseRetryEligible(base({
      _routing: { model: "m", teamMode: false, effortLevel: null },
      _userPayloadDeferred: true,
      _deferredRetryEligible: true,
    }))).toBe(true);
    expect(preciseRetryEligible(base({
      _routing: { model: "m", teamMode: false, effortLevel: null },
      _userPayloadDeferred: true,
      _deferredRetryEligible: false,
    }))).toBe(false);
  });
});

describe("interruptedContinuationTarget (durable 断点续跑)", () => {
  const routing = { model: "kimi-k3-ark", teamMode: false, effortLevel: "high" as const };
  const rows = (): ChatMessage[] => [
    {
      id: "u-interrupted",
      role: "user",
      text: "发布这张图",
      ts: 1,
      status: "read",
      _source: "server",
      _routing: routing,
      _media: [{ kind: "image", url: "https://example.test/original.png" }],
    },
    {
      id: "thinking-1",
      role: "thinking",
      text: "已经完成图片处理",
      ts: 2,
      _source: "server",
      _turnTapeId: "tape-1",
      _clientMessageId: "u-interrupted",
    },
    {
      id: "error-1",
      role: "assistant",
      text: "",
      ts: 3,
      _source: "server",
      _turnTapeId: "tape-1",
      _clientMessageId: "u-interrupted",
      _errorCode: "LIVENESS_TIMEOUT",
      usage: { waived: true },
    },
  ];

  test("刷新后 user status 非 error，仍凭原 routing + durable process 给出断点目标", () => {
    const messages = rows();
    const target = interruptedContinuationTarget(messages, messages[2], "s1");
    expect(target?.user.id).toBe("u-interrupted");
    expect(target?.clientMessageId).toMatch(/^m-recover-[A-Za-z0-9_-]+$/);
  });

  test("只有 user + terminal，或过程尚非 durable 时，不承诺断点续跑", () => {
    const messages = rows();
    messages.splice(1, 1);
    expect(interruptedContinuationTarget(messages, messages[1], "s1")).toBeUndefined();
    messages.splice(1, 0, {
      id: "local-thinking",
      role: "thinking",
      text: "仅本地乐观过程",
      ts: 2,
      _clientMessageId: "u-interrupted",
    });
    expect(interruptedContinuationTarget(messages, messages[2], "s1")).toBeUndefined();
  });

  test("已有后继 user/continuation 时旧错误不再可续，且 identity 跨实例稳定", () => {
    const first = interruptedContinuationIdentity("s1", "u-interrupted");
    const second = interruptedContinuationIdentity("s1", "u-interrupted");
    const other = interruptedContinuationIdentity("s1", "u-other");
    expect(first).toEqual(second);
    expect(first.clientMessageId).not.toBe(other.clientMessageId);
    const messages = rows();
    messages.push({
      id: first.clientMessageId,
      role: "user",
      text: "↻ 从断点继续",
      ts: 4,
      _idem: first.idempotencyKey,
      _continuationOfClientMessageId: "u-interrupted",
    });
    expect(interruptedContinuationTarget(messages, messages[2], "s1")).toBeUndefined();
  });

  test("自动恢复按 durable 过程选择 checkpoint；无过程才精确 replay", () => {
    const checkpointRows = rows();
    checkpointRows[2]._errorCode = "model_capacity";
    expect(
      automaticTurnRecoveryTarget(checkpointRows, checkpointRows[2], "s1")?.mode,
    ).toBe("checkpoint");

    const replayRows = rows();
    replayRows.splice(1, 1);
    replayRows[1]._errorCode = "upstream_failed";
    expect(
      automaticTurnRecoveryTarget(replayRows, replayRows[1], "s1")?.mode,
    ).toBe("replay");
  });

  test("未完成工具、结果未知和未解决审批只保留人工入口，不自动续跑", () => {
    const unsafeVariants: ChatMessage[][] = [
      [
        {
          id: "tool-pending",
          role: "tool",
          text: "Plugin write",
          ts: 2,
          _source: "server",
          _turnTapeId: "tape-1",
          _completed: false,
        },
      ],
      [
        {
          id: "tool-unknown",
          role: "tool",
          text: "Plugin write",
          ts: 2,
          _source: "server",
          _turnTapeId: "tape-1",
          _completed: true,
          outputJson: { status: "unknown" },
        },
      ],
      [
        {
          id: "permission-pending",
          role: "permission",
          text: "Write",
          ts: 2,
          _source: "server",
          _turnTapeId: "tape-1",
          _resolved: false,
        },
        {
          id: "thinking-after-permission",
          role: "thinking",
          text: "waiting",
          ts: 2.5,
          _source: "server",
          _turnTapeId: "tape-1",
        },
      ],
    ];
    for (const variant of unsafeVariants) {
      const messages = rows();
      messages.splice(1, 1, ...variant);
      expect(
        automaticTurnRecoveryTarget(messages, messages.at(-1)!, "s1"),
      ).toBeUndefined();
      expect(
        interruptedContinuationTarget(messages, messages.at(-1)!, "s1"),
      ).toBeDefined();
    }
  });

  test("自动恢复沿同一根单调推进至 10 次，认证/配额等不可自动码不进入", () => {
    const alreadyAutomatic = rows();
    alreadyAutomatic[0]._automaticRecovery = true;
    alreadyAutomatic[0]._automaticRecoveryRootClientMessageId = "u-interrupted";
    alreadyAutomatic[0]._automaticRecoveryAttempt = 1;
    expect(automaticTurnRecoveryTarget(
      alreadyAutomatic,
      alreadyAutomatic[2],
      "s1",
    )).toMatchObject({ rootClientMessageId: "u-interrupted", attempt: 2, max: 10 });
    alreadyAutomatic[2]._automaticRetryRootClientMessageId = "u-interrupted";
    alreadyAutomatic[2]._automaticRetryAttempt = 10;
    alreadyAutomatic[2]._automaticRetryMax = 10;
    expect(automaticTurnRecoveryTarget(
      alreadyAutomatic,
      alreadyAutomatic[2],
      "s1",
    )).toBeUndefined();

    const auth = rows();
    auth[2]._errorCode = "auth_error";
    expect(automaticTurnRecoveryTarget(auth, auth[2], "s1")).toBeUndefined();
    expect(interruptedContinuationTarget(auth, auth[2], "s1")).toBeUndefined();
  });

  test("fallback owner 对同血缘第二次静默超时熔断，不再推进 2..10", () => {
    const silent = rows();
    silent[0]._automaticRecovery = true;
    silent[0]._automaticRecoveryRootClientMessageId = "u-interrupted";
    silent[0]._automaticRecoveryAttempt = 1;
    silent[1] = {
      id: "runtime-only",
      role: "runtime-event",
      text: "",
      ts: 2,
      _source: "server",
      _turnTapeId: "tape-1",
      _runtimeEvent: { type: "turn_started", status: "working" },
    };
    expect(automaticTurnRecoveryTarget(silent, silent[2], "s1")).toBeUndefined();
  });
});

describe("applyCostWaived (turn 免单退款)", () => {
  test("迟到的 A 轮免单只修改精确 turnKey，不碰更新的 B 轮或无归属 pending", () => {
    const s = sess();
    const a = addMessage(s, "assistant", "A", {
      ts: 1,
      _turnKey: "a".repeat(64),
      usage: { costCredits: "11" },
    });
    const b = addMessage(s, "assistant", "B", {
      ts: 2,
      _turnKey: "b".repeat(64),
      usage: { costCredits: "7" },
    });
    s._pendingCostCredits = "6";
    const refreshBalance = vi.fn();
    applyCostWaived(s, {
      type: "outbound.cost_waived",
      sessionId: "x",
      turnKey: "a".repeat(64),
      refundedCredits: "11",
      balanceAfter: "100",
    }, { refreshBalance });
    expect(a.usage?.costCredits).toBe("11");
    expect(a.usage?.waived).toBe(true);
    expect(b.usage).toEqual({ costCredits: "7" });
    expect(s._pendingCostCredits).toBe("6");
    expect(refreshBalance).toHaveBeenCalledTimes(1);
  });
  test("零额退款仍给精确轮标 waived（无扣费轮也有站内信回执）", () => {
    const s = sess();
    const a = addMessage(s, "assistant", "无响应", { ts: 1, _turnKey: "c".repeat(64) });
    applyCostWaived(s, {
      type: "outbound.cost_waived",
      turnKey: "c".repeat(64),
      refundedCredits: "0",
    }, {});
    expect(a.usage?.waived).toBe(true);
  });
  test("无 session / turnKey 未命中 → 只刷余额，不猜最近一轮", () => {
    const refreshBalance = vi.fn();
    applyCostWaived(null, {
      type: "outbound.cost_waived",
      turnKey: "d".repeat(64),
      refundedCredits: "11",
      balanceAfter: "1",
    }, { refreshBalance });
    expect(refreshBalance).toHaveBeenCalledTimes(1);
    const s = sess();
    const forceSync = vi.fn();
    const latest = addMessage(s, "assistant", "B", {
      ts: 2,
      _turnKey: "e".repeat(64),
      usage: { costCredits: "9" },
    });
    s._pendingCostCredits = "4";
    applyCostWaived(s, {
      type: "outbound.cost_waived",
      turnKey: "f".repeat(64),
      refundedCredits: "9",
    }, { forceSync });
    expect(latest.usage).toEqual({ costCredits: "9" });
    expect(s._pendingCostCredits).toBe("4");
    expect(forceSync).toHaveBeenCalledWith(s.id);
  });
  test("滚动升级期间缺 turnKey 的旧帧不会命中同样未标记的历史消息", () => {
    const s = sess();
    const legacy = addMessage(s, "assistant", "旧消息", { ts: 1, usage: { costCredits: "8" } });
    applyCostWaived(s, {
      type: "outbound.cost_waived",
      turnKey: undefined as never,
      refundedCredits: "8",
    }, {});
    expect(legacy.usage).toEqual({ costCredits: "8" });
  });
});

describe("applyCostCharged (§3 requestId 去重、实扣归因)", () => {
  test("active multi-request turn reminder uses actual debit and dedupes requestId", () => {
    const s = sess();
    s._sendingInFlight = true;
    const a = addMessage(s, "assistant", "ans", { ts: 1, usage: {} });
    s._streamingAssistant = a;

    applyCostCharged(s, {
      type: "outbound.cost_charged",
      requestId: "req-1",
      costCredits: "600",
      debitedCredits: "300",
    }, {});
    applyCostCharged(s, {
      type: "outbound.cost_charged",
      requestId: "req-1",
      costCredits: "600",
      debitedCredits: "300",
    }, {});
    expect(s._turnCostCredits).toBe("300");
    expect(s._turnCostReminderCredits).toBeUndefined();
    // The response badge shares the requestId fence and actual-debit basis.
    expect(a.usage?.costCredits).toBe("300");

    applyCostCharged(s, {
      type: "outbound.cost_charged",
      requestId: "req-2",
      costCredits: "250",
      debitedCredits: "250",
    }, {});
    expect(s._turnCostCredits).toBe("550");
    expect(s._turnCostReminderCredits).toBe("550");
  });

  test("media/legacy frame without requestId and inactive turn never drive reminder", () => {
    const s = sess();
    s._sendingInFlight = true;
    applyCostCharged(s, {
      type: "outbound.cost_charged",
      costCredits: "900",
    }, {});
    expect(s._turnCostCredits).toBe("0");
    expect(s._turnCostReminderCredits).toBeUndefined();

    s._sendingInFlight = false;
    applyCostCharged(s, {
      type: "outbound.cost_charged",
      requestId: "late-1",
      costCredits: "900",
    }, {});
    expect(s._turnCostCredits).toBe("0");
    expect(s._turnCostReminderCredits).toBeUndefined();
  });

  test("turn cleanup clears reminder counter and request-id fence", () => {
    const s = sess();
    s._sendingInFlight = true;
    applyCostCharged(s, {
      type: "outbound.cost_charged",
      requestId: "req-clean",
      costCredits: "500",
    }, {});
    expect(s._turnCostReminderCredits).toBe("500");

    clearTurnTiming(s);
    expect(s._turnCostCredits).toBe("0");
    expect(s._turnCostReminderCredits).toBeUndefined();
    expect(s._turnCostSeenRequestIds?.size).toBe(0);
  });

  test("target with usage → accumulate (multi-API turn)", () => {
    const s = sess();
    const a = addMessage(s, "assistant", "ans", { ts: 1, usage: {} });
    s._streamingAssistant = a;
    applyCostCharged(s, { type: "outbound.cost_charged", sessionId: "s1", costCredits: "10", balanceAfter: "90" }, {});
    applyCostCharged(s, { type: "outbound.cost_charged", sessionId: "s1", costCredits: "10", balanceAfter: "80" }, {});
    expect(a.usage?.costCredits).toBe("20");
  });
  test("target without usage (mid-turn) → enqueue _pendingCostCredits, NOT written to row", () => {
    const s = sess();
    const a = addMessage(s, "assistant", "", { ts: 1 }); // no usage yet
    s._streamingAssistant = a;
    applyCostCharged(s, { type: "outbound.cost_charged", sessionId: "s1", costCredits: "15" }, {});
    expect(a.usage).toBeUndefined();
    expect(s._pendingCostCredits).toBe("15");
  });
  test("NO target 且 turn 未进行（turn 间晚到）→ DROP, only refreshBalance (no cross-turn pollution)", () => {
    const s = sess();
    const refreshBalance = vi.fn();
    // _sendingInFlight 默认 false → 不入队（避免错算到下一 turn）。
    applyCostCharged(s, { type: "outbound.cost_charged", sessionId: "s1", costCredits: "99", balanceAfter: "1" }, { refreshBalance });
    expect(s._pendingCostCredits).toBe("0"); // turn 间不 enqueue
    expect(refreshBalance).toHaveBeenCalledTimes(1);
  });
  test("NO target 但 turn 进行中（委派 cost 在子状态间到达）→ enqueue pending，不丢", () => {
    const s = sess();
    s._sendingInFlight = true; // 队长等子智能体：无 streamingAssistant，但本 turn 在飞
    applyCostCharged(s, { type: "outbound.cost_charged", sessionId: "s1", costCredits: "7" }, {});
    applyCostCharged(s, { type: "outbound.cost_charged", sessionId: "s1", costCredits: "3" }, {});
    expect(s._pendingCostCredits).toBe("10"); // 累加，待收尾 flush 到本轮响应
  });
  test("isFinal: 兜底 flush pending cost 到本轮最后一条助手消息（无 streamingAssistant 时）", () => {
    const s = sess();
    const a = addMessage(s, "assistant", "汇总", { ts: 1, usage: { traceId: "t1" } });
    s._sendingInFlight = true;
    s._pendingCostCredits = "20"; // turn 内入队、未被 meta-drain（收尾帧无 meta / 无流式助手）
    applyOutboundMessage(s, msgFrame({ isFinal: true }));
    expect(a.usage?.costCredits).toBe("20"); // flush 到响应 → 徽章可见
    expect(s._pendingCostCredits).toBe("0"); // 清零防泄漏到下一 turn
  });
  test("isFinal 兜底 flush 不跨轮：本轮无 assistant 时 pending 不落到上一轮 assistant", () => {
    const s = sess();
    const prev = addMessage(s, "assistant", "上一轮", { ts: 1, usage: { costCredits: "5" } });
    addMessage(s, "user", "本轮提问", { ts: 2 }); // 本轮起点；本轮只有 tool/thinking、无 assistant 汇总
    s._sendingInFlight = true;
    s._pendingCostCredits = "20";
    applyOutboundMessage(s, msgFrame({ isFinal: true }));
    expect(prev.usage?.costCredits).toBe("5"); // 上一轮 assistant 不被错算（不跨 turn）
    expect(s._pendingCostCredits).toBe("0"); // 本轮无响应可落 → 丢展示、清零防泄漏
  });

  // ── Fix B — 委派成本(parentSessionId)在飞时跳过陈旧 lastFinaled ──
  test("委派 cost + 队长 turn 在飞 + 60s 内 lastFinaled(上一轮)→ 入队本轮 pending,不错算上一轮", () => {
    const s = sess();
    const prevTurn = addMessage(s, "assistant", "上一轮响应", { ts: 1, usage: { costCredits: "5" } });
    s._lastFinaledAssistantId = prevTurn.id; // 上一轮刚 final(<60s)
    s._lastFinaledAt = Date.now();
    s._sendingInFlight = true; // 队长本轮在飞、等委派,无 streamingAssistant
    // 委派子智能体成本到达(带 parentSessionId)。旧逻辑会命中 60s lastFinaled → 错算到上一轮;
    // Fix B:委派 + 在飞 → 跳过 lastFinaled,入队本轮 pending。
    applyCostCharged(s, {
      type: "outbound.cost_charged", sessionId: "engine-deleg", parentSessionId: "s1", costCredits: "8",
    }, {});
    expect(prevTurn.usage?.costCredits).toBe("5"); // 上一轮不被污染
    expect(s._pendingCostCredits).toBe("8"); // 归入本轮,待队长 isFinal flush
  });

  test("普通 chat(无 parentSessionId)行为不变:在飞 + 60s lastFinaled → 仍累加到 lastFinaled", () => {
    const s = sess();
    const last = addMessage(s, "assistant", "刚收尾", { ts: 1, usage: { costCredits: "5" } });
    s._lastFinaledAssistantId = last.id;
    s._lastFinaledAt = Date.now();
    s._sendingInFlight = true;
    // 无 parentSessionId → 走既有启发式(命中 lastFinaled)。锁定普通 chat 零行为变化。
    applyCostCharged(s, { type: "outbound.cost_charged", sessionId: "s1", costCredits: "3" }, {});
    expect(last.usage?.costCredits).toBe("8"); // 5 + 3
    expect(s._pendingCostCredits).toBe("0");
  });

  test("委派 cost + 有 streamingAssistant → 仍直接落流式助手(优先级不变)", () => {
    const s = sess();
    const a = addMessage(s, "assistant", "队长流式", { ts: 1, usage: {} });
    s._streamingAssistant = a;
    s._sendingInFlight = true;
    applyCostCharged(s, {
      type: "outbound.cost_charged", sessionId: "engine-deleg", parentSessionId: "s1", costCredits: "6",
    }, {});
    expect(a.usage?.costCredits).toBe("6"); // streamingAssistant 优先,不受 parentSessionId 影响
  });
});

describe("service_restart 合成 final：无在途流 → 不生成 phantom 中断气泡（§11）", () => {
  // Bug 形态：idle 会话（agent 未在响应）在 master 重启后凭空出现「服务重启中断」持久卡。
  // 根因：gateway 对上报 inFlight 的 warm session 补推 service_restart final；旧代码让其
  // ⚠️ text 块走进 §7 block 循环 → findOrCreateStreamingRow 新建 assistant 气泡 → 持久落库。
  // 修复：仅「本地确有在途流式内容」才当真被掐断（续写）；否则带外静默收口、绝不建气泡。
  test("无 streamingAssistant + ⚠️ text 块（旧服务端形态）→ 不新建气泡、清发送态并调度 exact 恢复核验", () => {
    const s = sess();
    addMessage(s, "user", "问题", { status: "read", ts: 1 });
    const done = addMessage(s, "assistant", "上一轮答案", { ts: 2, completedAt: 3 });
    s._sendingInFlight = true; // stale：turn 早已结束但 flag 卡住（dropped final / tool-only 卡死）
    const before = s.messages.length;
    const scheduleAutomaticRecovery = vi.fn();
    const onFinal = vi.fn();
    applyOutboundMessage(
      s,
      msgFrame({
        frameSeq: 1,
        isFinal: true,
        ts: 9e12,
        blocks: [{ kind: "text", text: "\n\n⚠️ 上一轮对话被服务重启中断，请重新发送消息继续。" }],
        meta: { interrupted: "service_restart" },
      }),
      { scheduleAutomaticRecovery, onFinal },
    );
    expect(s.messages.length).toBe(before); // phantom 气泡不产生
    expect(s.messages.some((m) => (m.text ?? "").includes("上一轮对话被服务重启中断"))).toBe(false);
    expect(s._sendingInFlight).toBe(false);
    expect(scheduleAutomaticRecovery).toHaveBeenCalledWith(s.id, undefined);
    expect(onFinal).toHaveBeenCalledTimes(1);
    expect(done.text).toBe("上一轮答案"); // 已完成答案不受影响
  });

  test("空 blocks（新服务端对称形态）+ 无在途流 → 静默收口并调度 exact 恢复核验", () => {
    const s = sess();
    s._sendingInFlight = true;
    const before = s.messages.length;
    const scheduleAutomaticRecovery = vi.fn();
    applyOutboundMessage(
      s,
      msgFrame({ frameSeq: 1, isFinal: true, ts: 9e12, blocks: [], meta: { interrupted: "service_restart" } }),
      { scheduleAutomaticRecovery },
    );
    expect(s.messages.length).toBe(before);
    expect(s._sendingInFlight).toBe(false);
    expect(scheduleAutomaticRecovery).toHaveBeenCalledWith(s.id, undefined);
  });

  test("双发（12ms 内两帧，双 tab/双 reconnect）→ 都被拦，仍不建任何气泡", () => {
    const s = sess();
    s._sendingInFlight = true;
    const scheduleAutomaticRecovery = vi.fn();
    const restartFinal = (seq: number) =>
      msgFrame({
        frameSeq: seq,
        isFinal: true,
        ts: 9e12 + seq,
        blocks: [{ kind: "text", text: "\n\n⚠️ 上一轮对话被服务重启中断，请重新发送消息继续。" }],
        meta: { interrupted: "service_restart" },
      });
    applyOutboundMessage(s, restartFinal(1), { scheduleAutomaticRecovery });
    applyOutboundMessage(s, restartFinal(2), { scheduleAutomaticRecovery });
    expect(s.messages.some((m) => (m.text ?? "").includes("上一轮对话被服务重启中断"))).toBe(false);
    expect(scheduleAutomaticRecovery).toHaveBeenCalledTimes(2);
  });

  test("有在途流式正文（真·被上游断流掐断）→ 落通用 final：调度自动续写、清发送态、正文保留", () => {
    const s = sess();
    addMessage(s, "user", "写篇长文", { status: "read", ts: 1 });
    const streaming = addMessage(s, "assistant", "已经写了一半…", { ts: 2 });
    s._streamingAssistant = streaming;
    s._sendingInFlight = true;
    const scheduleAutomaticRecovery = vi.fn();
    applyOutboundMessage(
      s,
      msgFrame({ frameSeq: 1, isFinal: true, ts: 9e12, blocks: [], meta: { interrupted: "service_restart" } }),
      { scheduleAutomaticRecovery },
    );
    expect(scheduleAutomaticRecovery).toHaveBeenCalledWith(s.id, undefined);
    expect(s._sendingInFlight).toBe(false);
    expect(streaming.text).toContain("已经写了一半"); // 在途正文保留
  });

  test("有 queued user → 带外清扫不绑新轮、仅调度 exact 核验、不建气泡", () => {
    const s = sess();
    addMessage(s, "user", "已发", { status: "read", ts: 1 });
    const streaming = addMessage(s, "assistant", "半句", { ts: 2 });
    s._streamingAssistant = streaming;
    addMessage(s, "user", "排队中的下一条", { status: "queued", ts: 3 });
    s._sendingInFlight = true;
    const scheduleAutomaticRecovery = vi.fn();
    applyOutboundMessage(
      s,
      msgFrame({
        frameSeq: 1,
        isFinal: true,
        ts: 9e12,
        blocks: [{ kind: "text", text: "\n\n⚠️ 上一轮对话被服务重启中断，请重新发送消息继续。" }],
        meta: { interrupted: "service_restart" },
      }),
      { scheduleAutomaticRecovery },
    );
    expect(s._sendingInFlight).toBe(false);
    expect(scheduleAutomaticRecovery).toHaveBeenCalledWith(s.id, undefined);
    expect(s.messages.some((m) => m.role === "user" && m.status === "queued")).toBe(true); // 排队消息仍在
    expect(s.messages.some((m) => (m.text ?? "").includes("上一轮对话被服务重启中断"))).toBe(false);
  });
});

describe("applyResumeFailed (§4 layer 3)", () => {
  test("advances cursor to server currentLast and forces sync", () => {
    const s = sess();
    const forceSync = vi.fn();
    applyResumeFailed(s, { type: "outbound.resume_failed", sessionKey: "agent:main:webchat:dm:s1", channel: "webchat", peer: { id: "s1", kind: "dm" }, from: 0, to: 42, reason: "buffer_miss" } as never, { forceSync });
    expect(s._lastFrameSeqByKey?.["agent:main:webchat:dm:s1"]).toBe(42);
    expect(forceSync).toHaveBeenCalledWith("s1");
  });
});

describe("reconcile 合成 final (meta.reconcile==='turn_completed')", () => {
  test("清发送态 + forceSync + 不新增空 assistant 气泡", () => {
    const s = sess();
    const u = addMessage(s, "user", "问题", { status: "sent" });
    s._replyingToMsgId = u.id;
    s._sendingInFlight = true;
    const forceSync = vi.fn();
    const before = s.messages.length;
    applyOutboundMessage(
      s,
      msgFrame({ frameSeq: 1, isFinal: true, ts: Date.now(), blocks: [], meta: { reconcile: "turn_completed" } }),
      { forceSync },
    );
    expect(s._sendingInFlight).toBe(false);
    expect(forceSync).toHaveBeenCalledWith("s1");
    // 空 blocks final 不合成空轮气泡(内容其实已在服务端生成,靠 forceSync 拉回)。
    expect(s.messages.length).toBe(before);
    expect(s.messages.some((m) => m.role === "assistant")).toBe(false);
    expect(s.messages.some((m) => m._emptyTurn)).toBe(false);
  });

  test("普通空 blocks final(无 reconcile 标记)仍走既有空轮路径,不误触发 forceSync", () => {
    const s = sess();
    const u = addMessage(s, "user", "问题", { status: "sent" });
    s._replyingToMsgId = u.id;
    s._sendingInFlight = true;
    const forceSync = vi.fn();
    applyOutboundMessage(
      s,
      msgFrame({ frameSeq: 1, isFinal: true, ts: Date.now(), blocks: [], meta: { stopReason: "end_turn" } }),
      { forceSync },
    );
    expect(forceSync).not.toHaveBeenCalled();
    expect(s._sendingInFlight).toBe(false);
  });
});

// ═══════════════ §2 safeWsSend 背压 + §10 离线入队（ChatSocket）═══════════════
class FakeWS {
  static instances: FakeWS[] = [];
  static OPEN = 1;
  url: string;
  protocols?: string | string[];
  readyState = 0;
  bufferedAmount = 0;
  sent: string[] = [];
  onopen: (() => void) | null = null;
  onclose: ((e: { code: number; reason: string }) => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  closed?: { code: number; reason: string };
  constructor(url: string, protocols?: string | string[]) {
    this.url = url;
    this.protocols = protocols;
    FakeWS.instances.push(this);
  }
  send(d: string) {
    this.sent.push(d);
  }
  close(code: number, reason: string) {
    this.closed = { code, reason };
    this.readyState = 3;
    this.onclose?.({ code, reason });
  }
  open() {
    this.readyState = 1;
    this.onopen?.();
    this.onmessage?.({ data: JSON.stringify({ type: "sys.relay_ready" }) });
  }
}

function makeSocket(overrides: Partial<ChatSocketDeps> = {}) {
  return new ChatSocket({
    getToken: () => "tok",
    getAuthEpoch: () => 0,
    silentRefresh: async (epoch) => ({ kind: "transient", epoch, retryAfterMs: 500 }),
    onAuthExpired: () => {},
    defaultAgentId: "main",
    ...overrides,
  });
}

function unpublishedTimeline(sessionId: string): ChatMessage[] {
  const clientMessageId = `u-${sessionId}`;
  return [
    {
      id: clientMessageId,
      role: "user",
      text: "question",
      ts: 1,
      status: "sent",
      _source: "server",
      _seq: 1,
      _orderSeq: 1,
      _timelineRecord: true,
      _timelineUnitKey: `outer:${sessionId}:1`,
    },
    {
      id: `answer-${sessionId}`,
      role: "assistant",
      text: "final answer",
      ts: 5,
      _source: "server",
      _seq: 2,
      _orderSeq: 2,
      _clientMessageId: clientMessageId,
      _turnTapeId: `tape-${sessionId}`,
      _turnTapeSha256: "a".repeat(64),
      _turnTapeComplete: true,
      _dispatchOutcome: "completed",
      _timelineRecord: true,
      _timelineUnitKey: `tape-fallback:tape-${sessionId}`,
      _displayDegraded: true,
      _displayDegradeReason: "records_unpublished",
    },
  ] as ChatMessage[];
}

function exactTimeline(sessionId: string): ChatMessage[] {
  const clientMessageId = `u-${sessionId}`;
  const common = {
    _source: "server" as const,
    _seq: 2,
    _orderSeq: 2,
    _clientMessageId: clientMessageId,
    _turnTapeId: `tape-${sessionId}`,
    _turnTapeSha256: "a".repeat(64),
    _turnTapeComplete: true,
    _dispatchOutcome: "completed",
    _timelineRecord: true,
  };
  return [
    unpublishedTimeline(sessionId)[0]!,
    { id: `thinking-${sessionId}`, role: "thinking", text: "reasoning", ts: 2,
      ...common, _turnTapeOrdinal: 1, _timelineUnitKey: `tape:${sessionId}:1` },
    { id: `tool-${sessionId}`, role: "tool", text: "", toolName: "Bash", output: "ok", ts: 3,
      ...common, _turnTapeOrdinal: 2, _timelineUnitKey: `tape:${sessionId}:2` },
    { id: `plan-${sessionId}`, role: "plan", text: "plan", ts: 4,
      ...common, _turnTapeOrdinal: 3, _timelineUnitKey: `tape:${sessionId}:3` },
    { id: `answer-${sessionId}`, role: "assistant", text: "final answer", ts: 5,
      ...common, _turnTapeOrdinal: 4, _timelineUnitKey: `tape:${sessionId}:4` },
  ] as ChatMessage[];
}

describe("Phase-A final-only tape projection retry", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  test("materialization taking more than two minutes still converges to every exact semantic row", async () => {
    vi.useFakeTimers();
    const sessionId = "s-unpublished-long";
    const startedAt = Date.now();
    let sock!: ChatSocket;
    const syncSession = vi.fn<NonNullable<ChatSocketDeps["syncSession"]>>(async (_id, context) => {
      expect(context?.tapeProjectionOnly).toBe(true);
      if (Date.now() - startedAt < 3 * 60_000) return false;
      if (!context?.isCurrent?.()) return false;
      sock.applyServerMessages(sessionId, "main", exactTimeline(sessionId), true, 2, {
        serverUpdatedAt: 3,
        historyRevision: 2,
        timelineGeneration: 3,
      });
      return true;
    });
    sock = makeSocket({ syncSession });
    sock.ensureSession(sessionId, "main");
    sock.applyServerMessages(sessionId, "main", unpublishedTimeline(sessionId), true, 2, {
      serverUpdatedAt: 2,
      historyRevision: 1,
      timelineGeneration: 2,
    });

    await vi.advanceTimersByTimeAsync(3 * 60_000 + 2_000);
    expect(syncSession.mock.calls.length).toBeGreaterThan(5);
    expect(sock.sessions.get(sessionId)?.messages.map((message) => message.role)).toEqual([
      "user", "thinking", "tool", "plan", "assistant",
    ]);
    await vi.advanceTimersByTimeAsync(60_000);
    const completedCalls = syncSession.mock.calls.length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(syncSession).toHaveBeenCalledTimes(completedCalls);
    sock.stop();
  });

  test("repeated fallback applies share one timer and one in-flight sync", async () => {
    vi.useFakeTimers();
    const sessionId = "s-unpublished-singleflight";
    let release!: () => void;
    const pending = new Promise<void>((resolve) => { release = resolve; });
    const syncSession = vi.fn(async () => pending);
    const sock = makeSocket({ syncSession });
    sock.ensureSession(sessionId, "main");
    const apply = () => sock.applyServerMessages(
      sessionId,
      "main",
      unpublishedTimeline(sessionId),
      true,
      2,
      { serverUpdatedAt: 2, historyRevision: 1, timelineGeneration: 2 },
    );
    apply();
    apply();
    await vi.advanceTimersByTimeAsync(1000);
    expect(syncSession).toHaveBeenCalledTimes(1);
    apply();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(syncSession).toHaveBeenCalledTimes(1);
    release();
    await Promise.resolve();
    await Promise.resolve();
    sock.stop();
  });

  test.each(["stop", "remove", "reset"] as const)(
    "%s invalidates a deferred projection read before it can revive content",
    async (action) => {
      vi.useFakeTimers();
      const sessionId = `s-unpublished-${action}`;
      let release!: () => void;
      const pending = new Promise<void>((resolve) => { release = resolve; });
      let sock!: ChatSocket;
      const syncSession = vi.fn<NonNullable<ChatSocketDeps["syncSession"]>>(async (_id, context) => {
        await pending;
        if (context?.isCurrent?.()) {
          sock.applyServerMessages(sessionId, "main", exactTimeline(sessionId), true, 2, {
            serverUpdatedAt: 3,
            historyRevision: 2,
            timelineGeneration: 3,
          });
        }
      });
      sock = makeSocket({ syncSession });
      sock.ensureSession(sessionId, "main");
      sock.applyServerMessages(sessionId, "main", unpublishedTimeline(sessionId), true, 2, {
        serverUpdatedAt: 2,
        historyRevision: 1,
        timelineGeneration: 2,
      });
      await vi.advanceTimersByTimeAsync(1000);
      expect(syncSession).toHaveBeenCalledTimes(1);
      if (action === "stop") sock.stop();
      else if (action === "remove") sock.removeSession(sessionId);
      else sock.resetSessions();
      release();
      await Promise.resolve();
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(UNPUBLISHED_TAPE_RETRY_MAX_MS);
      expect(syncSession).toHaveBeenCalledTimes(1);
      const current = sock.sessions.get(sessionId);
      if (action === "stop") {
        expect(current?.messages.some((message) => message.role === "thinking")).toBe(false);
      } else {
        expect(current).toBeUndefined();
      }
      sock.stop();
    },
  );

  test("permanent materialization failure never starts unpublished polling", async () => {
    vi.useFakeTimers();
    const sessionId = "s-materialization-failed";
    const syncSession = vi.fn();
    const sock = makeSocket({ syncSession });
    sock.ensureSession(sessionId, "main");
    const failed = unpublishedTimeline(sessionId).map((message) =>
      message.role === "assistant"
        ? { ...message, _displayDegradeReason: "records_failed" }
        : message,
    );
    sock.applyServerMessages(sessionId, "main", failed, true, 2, {
      serverUpdatedAt: 2,
      historyRevision: 1,
      timelineGeneration: 2,
    });
    await vi.advanceTimersByTimeAsync(UNPUBLISHED_TAPE_RETRY_MAX_MS);
    expect(syncSession).not.toHaveBeenCalled();
    sock.stop();
  });

  test("records_unpublished full page keeps local live thinking/tool/plan and only adds final assistant", () => {
    const sessionId = "s-degrade-keep-live";
    const sock = makeSocket();
    const sess = sock.ensureSession(sessionId, "main");
    const clientMessageId = `u-${sessionId}`;
    sess.messages = [
      unpublishedTimeline(sessionId)[0]!,
      {
        id: `live-thinking-${sessionId}`,
        role: "thinking",
        text: "live reasoning",
        ts: 2,
        _clientMessageId: clientMessageId,
      },
      {
        id: `live-tool-${sessionId}`,
        role: "tool",
        text: "",
        toolName: "Bash",
        output: "ok",
        ts: 3,
        _clientMessageId: clientMessageId,
      },
      {
        id: `live-plan-${sessionId}`,
        role: "plan",
        text: "live plan",
        ts: 4,
        _clientMessageId: clientMessageId,
      },
    ];
    sock.applyServerMessages(sessionId, "main", unpublishedTimeline(sessionId), true, 2, {
      serverUpdatedAt: 2,
      historyRevision: 1,
      timelineGeneration: 2,
      completedClientMessageId: clientMessageId,
    });
    expect(sess.messages.map((message) => message.role)).toEqual([
      "user", "thinking", "tool", "plan", "assistant",
    ]);
    expect(sess.messages.some((message) => message.id === `live-thinking-${sessionId}`)).toBe(true);
    expect(sess.messages.some((message) => message.id === `live-tool-${sessionId}`)).toBe(true);
    expect(sess.messages.some((message) => message.id === `live-plan-${sessionId}`)).toBe(true);
    expect(sess.messages.some((message) => message.role === "assistant" && message.text === "final answer")).toBe(true);
    sock.stop();
  });

  test("Phase-A unpublished then empty live-units reset keeps thinking/tool/plan", () => {
    const sessionId = "s-units-reset-keep-live";
    const sock = makeSocket();
    const sess = sock.ensureSession(sessionId, "main");
    const clientMessageId = `u-${sessionId}`;
    sess._sendingInFlight = true;
    sess._activeClientMessageId = clientMessageId;
    sess.messages = [
      unpublishedTimeline(sessionId)[0]!,
      {
        id: `live-thinking-${sessionId}`,
        role: "thinking",
        text: "live reasoning",
        ts: 2,
        _clientMessageId: clientMessageId,
      },
      {
        id: `live-tool-${sessionId}`,
        role: "tool",
        text: "",
        toolName: "Bash",
        output: "ok",
        ts: 3,
        _clientMessageId: clientMessageId,
      },
      {
        id: `live-plan-${sessionId}`,
        role: "plan",
        text: "live plan",
        ts: 4,
        _clientMessageId: clientMessageId,
      },
    ];
    sock.applyServerMessages(sessionId, "main", unpublishedTimeline(sessionId), true, 2, {
      serverUpdatedAt: 2,
      historyRevision: 1,
      timelineGeneration: 2,
      completedClientMessageId: clientMessageId,
    });
    expect(sess._sendingInFlight).toBe(false);
    sock.applyLiveUnits(sessionId, [], [clientMessageId]);
    expect(sess.messages.map((message) => message.role)).toEqual([
      "user", "thinking", "tool", "plan", "assistant",
    ]);
    expect(sess.messages.some((message) => message.id === `live-thinking-${sessionId}`)).toBe(true);
    expect(sess.messages.some((message) => message.id === `live-tool-${sessionId}`)).toBe(true);
    expect(sess.messages.some((message) => message.id === `live-plan-${sessionId}`)).toBe(true);
    expect(sess.messages.some((message) =>
      message.role === "assistant" && message._displayDegradeReason === "records_unpublished",
    )).toBe(true);
    sock.stop();
  });

  test("Phase-A unpublished then retired live-frames reset keeps thinking/tool/plan", () => {
    const sessionId = "s-frames-reset-keep-live";
    const sock = makeSocket();
    const sess = sock.ensureSession(sessionId, "main");
    const clientMessageId = `u-${sessionId}`;
    sess._sendingInFlight = true;
    sess._activeClientMessageId = clientMessageId;
    sess.messages = [
      unpublishedTimeline(sessionId)[0]!,
      {
        id: `live-thinking-${sessionId}`,
        role: "thinking",
        text: "live reasoning",
        ts: 2,
        _clientMessageId: clientMessageId,
      },
      {
        id: `live-tool-${sessionId}`,
        role: "tool",
        text: "",
        toolName: "Bash",
        ts: 3,
        _clientMessageId: clientMessageId,
      },
      {
        id: `live-plan-${sessionId}`,
        role: "plan",
        text: "live plan",
        ts: 4,
        _clientMessageId: clientMessageId,
      },
    ];
    sock.applyServerMessages(sessionId, "main", unpublishedTimeline(sessionId), true, 2, {
      serverUpdatedAt: 2,
      historyRevision: 1,
      timelineGeneration: 2,
      completedClientMessageId: clientMessageId,
    });
    expect(sess._sendingInFlight).toBe(false);
    sock.applyDurableLiveFrames(sessionId, [], [clientMessageId]);
    expect(sess.messages.map((message) => message.role)).toEqual([
      "user", "thinking", "tool", "plan", "assistant",
    ]);
    expect(sess.messages.some((message) => message.id === `live-thinking-${sessionId}`)).toBe(true);
    expect(sess.messages.some((message) => message.id === `live-tool-${sessionId}`)).toBe(true);
    expect(sess.messages.some((message) => message.id === `live-plan-${sessionId}`)).toBe(true);
    expect(sess.messages.some((message) =>
      message.role === "assistant" && message._displayDegradeReason === "records_unpublished",
    )).toBe(true);
    sock.stop();
  });

  test("owner reset keeps an unresolved permission card and drops a resolved one (INC-20260903-PENDING-PERMISSION-LOST)", () => {
    const sessionId = "s-frames-reset-keep-permission";
    const sock = makeSocket();
    const sess = sock.ensureSession(sessionId, "main");
    const clientMessageId = `u-${sessionId}`;
    sess.messages = [
      { id: clientMessageId, role: "user", text: "q", ts: 1, _source: "server" },
      {
        id: `perm-open-${sessionId}`,
        role: "permission",
        text: "",
        ts: 2,
        _clientMessageId: clientMessageId,
        _turnOwnerId: clientMessageId,
        toolName: "AskUserQuestion",
        _resolved: false,
      } as ChatMessage,
      {
        id: `perm-done-${sessionId}`,
        role: "permission",
        text: "",
        ts: 3,
        _clientMessageId: clientMessageId,
        _turnOwnerId: clientMessageId,
        toolName: "Bash",
        requestId: `toolu-done-${sessionId}`,
        _resolved: true,
      } as ChatMessage,
      {
        id: `perm-expired-${sessionId}`,
        role: "permission",
        text: "",
        ts: 4,
        _clientMessageId: clientMessageId,
        _turnOwnerId: clientMessageId,
        toolName: "AskUserQuestion",
        _resolved: false,
        _askUserExpiresAt: 1,
      } as ChatMessage,
    ];
    sock.applyDurableLiveFrames(sessionId, [], [clientMessageId]);
    expect(sess.messages.map((message) => message.id)).toEqual([
      clientMessageId,
      `perm-open-${sessionId}`,
    ]);
    // INC-20260903-PENDING-PERMISSION-ZOMBIE: the dropped resolved card's
    // requestId stays known-settled so a stale hello replay cannot re-open it.
    expect(isSettledPermissionRequestId(sess, `toolu-done-${sessionId}`)).toBe(true);
    expect(applyPermissionRequest(sess, {
      type: "outbound.permission_request",
      sessionKey: `agent:main:webchat:dm:${sessionId}`,
      channel: "webchat",
      peer: { id: sessionId, kind: "dm" },
      requestId: `toolu-done-${sessionId}`,
      toolName: "Bash",
      clientMessageId,
    } as OutboundPermissionRequestWire)).toBeNull();
    expect(sess.messages.filter((m) => m.role === "permission")).toHaveLength(1);
    sock.stop();
  });

  test("live-units reset with thinking/tool for the same turn replaces live copies without duplicates", () => {
    const sessionId = "s-units-reset-replace-live";
    const sock = makeSocket();
    const sess = sock.ensureSession(sessionId, "main");
    const clientMessageId = `u-${sessionId}`;
    sess.messages = [
      unpublishedTimeline(sessionId)[0]!,
      {
        id: "srv-think-1",
        role: "thinking",
        text: "old live",
        ts: 2,
        _clientMessageId: clientMessageId,
      },
      {
        id: "tool:1:a",
        role: "tool",
        text: "Bash",
        toolName: "Bash",
        ts: 3,
        _clientMessageId: clientMessageId,
      },
    ];
    sock.applyServerMessages(sessionId, "main", unpublishedTimeline(sessionId), true, 2, {
      serverUpdatedAt: 2,
      historyRevision: 1,
      timelineGeneration: 2,
      completedClientMessageId: clientMessageId,
    });
    sock.applyLiveUnits(sessionId, [{
      id: "thinking:1:cm",
      kind: "thinking",
      messageId: "srv-think-1",
      seqFirst: 1,
      seqLast: 2,
      recordIdFirst: "10",
      recordIdLast: "11",
      open: false,
      clientMessageId,
      text: "unit thinking",
    }, {
      id: "tool:1:a",
      kind: "tool",
      seqFirst: 3,
      seqLast: 3,
      recordIdFirst: "12",
      recordIdLast: "12",
      open: false,
      clientMessageId,
      toolName: "Bash",
    }], [clientMessageId]);
    const thinking = sess.messages.filter((message) => message.role === "thinking");
    const tools = sess.messages.filter((message) => message.role === "tool");
    expect(thinking).toHaveLength(1);
    expect(tools).toHaveLength(1);
    expect(thinking[0]?.id).toBe("srv-think-1");
    expect(tools[0]?.id).toBe("tool:1:a");
    expect(sess.messages.some((message) =>
      message.role === "assistant" && message._displayDegradeReason === "records_unpublished",
    )).toBe(true);
    sock.stop();
  });

  test("a tail live-units pack keeps parent steps the pack did not cover", () => {
    const sessionId = "s-units-keep-uncovered-parent";
    const sock = makeSocket();
    const sess = sock.ensureSession(sessionId, "main");
    const clientMessageId = `u-${sessionId}`;
    sess._sendingInFlight = true;
    sess._activeClientMessageId = clientMessageId;
    sess.messages = [
      { id: clientMessageId, role: "user", text: "rebuild", ts: 1 },
      {
        id: "local-parent-tool",
        role: "tool",
        text: "",
        toolName: "Bash",
        blockId: "parent-old",
        output: "edited migration",
        _completed: true,
        ts: 2,
        _clientMessageId: clientMessageId,
        _turnOwnerId: clientMessageId,
      },
    ];
    sock.applyLiveUnits(sessionId, [{
      id: "agent_group:dlg",
      kind: "agent_group",
      seqFirst: 9,
      seqLast: 9,
      recordIdFirst: "90",
      recordIdLast: "90",
      open: true,
      clientMessageId,
      blockId: "dlg-tool",
      runId: "dlg-huge",
      agentId: "auditor",
      goal: "审查上下文",
      toolName: "delegate_task",
      children: [],
      completed: false,
    }], [clientMessageId]);
    expect(sess.messages.some((message) => message.id === "local-parent-tool" && message.output === "edited migration")).toBe(true);
    expect(sess.messages.some((message) => message.role === "agent-group" && message.runId === "dlg-huge")).toBe(true);
    sock.stop();
  });

  test("complete tape without degrade replaces live thinking/tool/plan", () => {
    const sessionId = "s-degrade-then-exact";
    const sock = makeSocket();
    const sess = sock.ensureSession(sessionId, "main");
    const clientMessageId = `u-${sessionId}`;
    sess.messages = [
      unpublishedTimeline(sessionId)[0]!,
      {
        id: `live-thinking-${sessionId}`,
        role: "thinking",
        text: "live reasoning",
        ts: 2,
        _clientMessageId: clientMessageId,
      },
      {
        id: `live-tool-${sessionId}`,
        role: "tool",
        text: "",
        toolName: "Bash",
        ts: 3,
        _clientMessageId: clientMessageId,
      },
    ];
    sock.applyServerMessages(sessionId, "main", unpublishedTimeline(sessionId), true, 2, {
      serverUpdatedAt: 2,
      historyRevision: 1,
      timelineGeneration: 2,
      completedClientMessageId: clientMessageId,
    });
    sock.applyServerMessages(sessionId, "main", exactTimeline(sessionId), true, 2, {
      serverUpdatedAt: 3,
      historyRevision: 2,
      timelineGeneration: 3,
      completedClientMessageId: clientMessageId,
    });
    expect(sess.messages.map((message) => message.role)).toEqual([
      "user", "thinking", "tool", "plan", "assistant",
    ]);
    expect(sess.messages.some((message) => message.id === `live-thinking-${sessionId}`)).toBe(false);
    expect(sess.messages.some((message) => message.id === `thinking-${sessionId}`)).toBe(true);
    sock.stop();
  });

  test("Phase-A unpublished then empty live-units reset keeps interleaved live assistant fragments", () => {
    const sessionId = "s-interleave-units";
    const sock = makeSocket();
    const sess = sock.ensureSession(sessionId, "main");
    const clientMessageId = `u-${sessionId}`;
    sess._sendingInFlight = true;
    sess._activeClientMessageId = clientMessageId;
    sess.messages = [
      unpublishedTimeline(sessionId)[0]!,
      {
        id: `live-thinking-${sessionId}`,
        role: "thinking",
        text: "live reasoning",
        ts: 2,
        _clientMessageId: clientMessageId,
      },
      {
        id: `live-a1-${sessionId}`,
        role: "assistant",
        text: "mid-1",
        ts: 3,
        _clientMessageId: clientMessageId,
      },
      {
        id: `live-tool-${sessionId}`,
        role: "tool",
        text: "",
        toolName: "Bash",
        output: "ok",
        ts: 4,
        _clientMessageId: clientMessageId,
      },
      {
        id: `live-a2-${sessionId}`,
        role: "assistant",
        text: "mid-2",
        ts: 5,
        _clientMessageId: clientMessageId,
      },
    ];
    const interleaveTimeline = unpublishedTimeline(sessionId).map((row) =>
      row.role === "assistant" ? { ...row, text: "mid-1mid-2" } : row,
    );
    sock.applyServerMessages(sessionId, "main", interleaveTimeline, true, 2, {
      serverUpdatedAt: 2,
      historyRevision: 1,
      timelineGeneration: 2,
      completedClientMessageId: clientMessageId,
    });
    expect(sess._sendingInFlight).toBe(false);
    sock.applyLiveUnits(sessionId, [], [clientMessageId]);
    expect(sess.messages.filter((message) => !message._hideUnpublishedFallback).map((message) => message.id)).toEqual([
      `u-${sessionId}`,
      `live-thinking-${sessionId}`,
      `live-a1-${sessionId}`,
      `live-tool-${sessionId}`,
      `live-a2-${sessionId}`,
    ]);
    expect(sess.messages.some((message) =>
      message.role === "assistant" && message._hideUnpublishedFallback === true,
    )).toBe(true);
    sock.stop();
  });

  test("Phase-A unpublished then retired live-frames reset keeps interleaved live assistant fragments", () => {
    const sessionId = "s-interleave-frames";
    const sock = makeSocket();
    const sess = sock.ensureSession(sessionId, "main");
    const clientMessageId = `u-${sessionId}`;
    sess._sendingInFlight = true;
    sess._activeClientMessageId = clientMessageId;
    sess.messages = [
      unpublishedTimeline(sessionId)[0]!,
      {
        id: `live-thinking-${sessionId}`,
        role: "thinking",
        text: "live reasoning",
        ts: 2,
        _clientMessageId: clientMessageId,
      },
      {
        id: `live-a1-${sessionId}`,
        role: "assistant",
        text: "mid-1",
        ts: 3,
        _clientMessageId: clientMessageId,
      },
      {
        id: `live-tool-${sessionId}`,
        role: "tool",
        text: "",
        toolName: "Bash",
        ts: 4,
        _clientMessageId: clientMessageId,
      },
      {
        id: `live-a2-${sessionId}`,
        role: "assistant",
        text: "mid-2",
        ts: 5,
        _clientMessageId: clientMessageId,
      },
    ];
    const interleaveTimeline = unpublishedTimeline(sessionId).map((row) =>
      row.role === "assistant" ? { ...row, text: "mid-1mid-2" } : row,
    );
    sock.applyServerMessages(sessionId, "main", interleaveTimeline, true, 2, {
      serverUpdatedAt: 2,
      historyRevision: 1,
      timelineGeneration: 2,
      completedClientMessageId: clientMessageId,
    });
    sock.applyDurableLiveFrames(sessionId, [], [clientMessageId]);
    expect(sess.messages.filter((message) => !message._hideUnpublishedFallback).map((message) => message.id)).toEqual([
      `u-${sessionId}`,
      `live-thinking-${sessionId}`,
      `live-a1-${sessionId}`,
      `live-tool-${sessionId}`,
      `live-a2-${sessionId}`,
    ]);
    expect(sess.messages.some((message) =>
      message.role === "assistant" && message._hideUnpublishedFallback === true,
    )).toBe(true);
    sock.stop();
  });

  test("Phase-B ordinal assistants replace interleaved live fragments without duplicates", () => {
    const sessionId = "s-interleave-exact";
    const sock = makeSocket();
    const sess = sock.ensureSession(sessionId, "main");
    const clientMessageId = `u-${sessionId}`;
    const user = unpublishedTimeline(sessionId)[0]!;
    sess.messages = [
      user,
      {
        id: `live-a1-${sessionId}`,
        role: "assistant",
        text: "mid-1",
        ts: 2,
        _clientMessageId: clientMessageId,
      },
      {
        id: `live-tool-${sessionId}`,
        role: "tool",
        text: "",
        toolName: "Bash",
        ts: 3,
        _clientMessageId: clientMessageId,
      },
      {
        id: `live-a2-${sessionId}`,
        role: "assistant",
        text: "mid-2",
        ts: 4,
        _clientMessageId: clientMessageId,
      },
    ];
    sock.applyServerMessages(sessionId, "main", unpublishedTimeline(sessionId), true, 2, {
      serverUpdatedAt: 2,
      historyRevision: 1,
      timelineGeneration: 2,
      completedClientMessageId: clientMessageId,
    });
    const common = {
      _source: "server" as const,
      _seq: 2,
      _orderSeq: 2,
      _clientMessageId: clientMessageId,
      _turnTapeId: `tape-${sessionId}`,
      _turnTapeSha256: "a".repeat(64),
      _turnTapeComplete: true,
      _dispatchOutcome: "completed" as const,
      _timelineRecord: true,
    };
    sock.applyServerMessages(sessionId, "main", [
      user,
      {
        id: `tape-a1-${sessionId}`,
        role: "assistant",
        text: "mid-1",
        ts: 2,
        ...common,
        _turnTapeOrdinal: 0,
        _timelineUnitKey: `tape:${sessionId}:0`,
      },
      {
        id: `tape-tool-${sessionId}`,
        role: "tool",
        text: "",
        toolName: "Bash",
        ts: 3,
        ...common,
        _turnTapeOrdinal: 1,
        _timelineUnitKey: `tape:${sessionId}:1`,
      },
      {
        id: `tape-a2-${sessionId}`,
        role: "assistant",
        text: "mid-2",
        ts: 4,
        ...common,
        _turnTapeOrdinal: 2,
        _timelineUnitKey: `tape:${sessionId}:2`,
      },
    ], true, 2, {
      serverUpdatedAt: 3,
      historyRevision: 2,
      timelineGeneration: 3,
      completedClientMessageId: clientMessageId,
    });
    expect(sess.messages.map((message) => message.id)).toEqual([
      `u-${sessionId}`,
      `tape-a1-${sessionId}`,
      `tape-tool-${sessionId}`,
      `tape-a2-${sessionId}`,
    ]);
    expect(sess.messages.some((message) => message.id === `live-a1-${sessionId}`)).toBe(false);
    expect(sess.messages.some((message) =>
      message.role === "assistant" && message._displayDegradeReason === "records_unpublished",
    )).toBe(false);
    sock.stop();
  });

  test("Phase-B deferred agent-group then empty live-units reset keeps live agent-group", () => {
    const sessionId = "s-phase-b-defer-ag";
    const sock = makeSocket();
    const sess = sock.ensureSession(sessionId, "main");
    const clientMessageId = `u-${sessionId}`;
    const user = unpublishedTimeline(sessionId)[0]!;
    sess.messages = [
      user,
      {
        id: `live-thinking-${sessionId}`,
        role: "thinking",
        text: "live reasoning",
        ts: 2,
        _clientMessageId: clientMessageId,
      },
      {
        id: `live-ag-${sessionId}`,
        role: "agent-group",
        text: "delegate result",
        ts: 4,
        _clientMessageId: clientMessageId,
        _delegateRunId: "run-defer-ag",
      },
    ];
    const common = {
      _source: "server" as const,
      _seq: 2,
      _orderSeq: 2,
      _clientMessageId: clientMessageId,
      _turnTapeId: `tape-${sessionId}`,
      _turnTapeSha256: "a".repeat(64),
      _turnTapeComplete: true,
      _dispatchOutcome: "completed",
      _timelineRecord: true,
    };
    sock.applyServerMessages(sessionId, "main", [
      user,
      {
        id: `thinking-${sessionId}`,
        role: "thinking",
        text: "reasoning",
        ts: 2,
        ...common,
        _turnTapeOrdinal: 1,
        _timelineUnitKey: `tape:${sessionId}:1`,
      },
      {
        id: `ag-${sessionId}`,
        role: "agent-group",
        text: "",
        ts: 4,
        ...common,
        _turnTapeOrdinal: 2,
        _timelineUnitKey: `tape:${sessionId}:2`,
        _payloadDeferred: true,
        _payloadBytes: 3_600_806,
        _delegateRunId: "run-defer-ag",
      },
      {
        id: `answer-${sessionId}`,
        role: "assistant",
        text: "final answer",
        ts: 5,
        ...common,
        _turnTapeOrdinal: 3,
        _timelineUnitKey: `tape:${sessionId}:3`,
      },
    ] as ChatMessage[], true, 2, {
      serverUpdatedAt: 3,
      historyRevision: 2,
      timelineGeneration: 3,
      completedClientMessageId: clientMessageId,
    });
    sock.applyLiveUnits(sessionId, [], [clientMessageId]);
    expect(sess.messages.some((message) => message.id === `live-ag-${sessionId}`)).toBe(true);
    expect(sess.messages.some((message) => message.id === `ag-${sessionId}` && message._payloadDeferred === true)).toBe(true);
    expect(sess.messages.some((message) => message.id === `live-thinking-${sessionId}`)).toBe(false);
    expect(sess.messages.some((message) => message.id === `thinking-${sessionId}`)).toBe(true);
    sock.stop();
  });

  test("Phase-B assistant without thinking/tool keeps live thinking/tool", () => {
    const sessionId = "s-phase-b-assist-only";
    const sock = makeSocket();
    const sess = sock.ensureSession(sessionId, "main");
    const clientMessageId = `u-${sessionId}`;
    sess.messages = [
      unpublishedTimeline(sessionId)[0]!,
      {
        id: `live-thinking-${sessionId}`,
        role: "thinking",
        text: "live reasoning",
        ts: 2,
        _clientMessageId: clientMessageId,
      },
      {
        id: `live-tool-${sessionId}`,
        role: "tool",
        text: "",
        toolName: "Bash",
        ts: 3,
        _clientMessageId: clientMessageId,
      },
    ];
    const user = unpublishedTimeline(sessionId)[0]!;
    sock.applyServerMessages(sessionId, "main", [
      user,
      {
        id: `answer-${sessionId}`,
        role: "assistant",
        text: "final answer",
        ts: 5,
        _source: "server",
        _seq: 2,
        _orderSeq: 2,
        _clientMessageId: clientMessageId,
        _turnTapeId: `tape-${sessionId}`,
        _turnTapeSha256: "a".repeat(64),
        _turnTapeComplete: true,
        _dispatchOutcome: "completed",
        _timelineRecord: true,
      },
    ] as ChatMessage[], true, 2, {
      serverUpdatedAt: 3,
      historyRevision: 2,
      timelineGeneration: 3,
      completedClientMessageId: clientMessageId,
    });
    sock.applyLiveUnits(sessionId, [], [clientMessageId]);
    expect(sess.messages.some((message) => message.id === `live-thinking-${sessionId}`)).toBe(true);
    expect(sess.messages.some((message) => message.id === `live-tool-${sessionId}`)).toBe(true);
    expect(sess.messages.some((message) => message.role === "assistant" && message.text === "final answer")).toBe(true);
    sock.stop();
  });

  test("Phase-B hydrated agent-group replaces live copy without duplicates", () => {
    const sessionId = "s-phase-b-hydrate-ag";
    const sock = makeSocket();
    const sess = sock.ensureSession(sessionId, "main");
    const clientMessageId = `u-${sessionId}`;
    const user = unpublishedTimeline(sessionId)[0]!;
    sess.messages = [
      user,
      {
        id: `live-ag-${sessionId}`,
        role: "agent-group",
        text: "delegate result",
        ts: 4,
        _clientMessageId: clientMessageId,
        _delegateRunId: "run-hydrate-ag",
      },
    ];
    const deferredGroup: ChatMessage = {
      id: `ag-${sessionId}`,
      role: "agent-group",
      text: "",
      ts: 4,
      _source: "server",
      _seq: 2,
      _orderSeq: 2,
      _clientMessageId: clientMessageId,
      _turnTapeId: `tape-${sessionId}`,
      _turnTapeSha256: "a".repeat(64),
      _turnTapeComplete: true,
      _dispatchOutcome: "completed",
      _timelineRecord: true,
      _payloadDeferred: true,
      _payloadBytes: 1_564_700,
      _delegateRunId: "run-hydrate-ag",
    };
    const assistant: ChatMessage = {
      id: `answer-${sessionId}`,
      role: "assistant",
      text: "final answer",
      ts: 5,
      _source: "server",
      _seq: 2,
      _orderSeq: 2,
      _clientMessageId: clientMessageId,
      _turnTapeId: `tape-${sessionId}`,
      _turnTapeSha256: "a".repeat(64),
      _turnTapeComplete: true,
      _dispatchOutcome: "completed",
      _timelineRecord: true,
    };
    sock.applyServerMessages(sessionId, "main", [user, deferredGroup, assistant], true, 2, {
      serverUpdatedAt: 3,
      historyRevision: 2,
      timelineGeneration: 3,
      completedClientMessageId: clientMessageId,
    });
    sock.applyLiveUnits(sessionId, [], [clientMessageId]);
    expect(sess.messages.some((message) => message.id === `live-ag-${sessionId}`)).toBe(true);

    const hydratedGroup: ChatMessage = {
      ...deferredGroup,
      text: "delegate result",
      _payloadDeferred: undefined,
      _payloadBytes: undefined,
    };
    sock.applyServerMessages(sessionId, "main", [user, hydratedGroup, assistant], true, 2, {
      serverUpdatedAt: 4,
      historyRevision: 3,
      timelineGeneration: 4,
      completedClientMessageId: clientMessageId,
    });
    const groups = sess.messages.filter((message) => message.role === "agent-group");
    expect(groups).toHaveLength(1);
    expect(groups[0]?.id).toBe(`ag-${sessionId}`);
    expect(groups[0]?._payloadDeferred).toBeUndefined();
    sock.stop();
  });
});

describe("legacy type:error must not fall back to firstSession", () => {
  afterEach(() => {
    FakeWS.instances = [];
    vi.unstubAllGlobals();
  });

  test("peer-less error binds the unique pre-admission in-flight session and clears it", () => {
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    const sock = makeSocket();
    sock.setGateReady(true);
    const ws = FakeWS.instances.at(-1)!;
    ws.open();
    const sessionA = sock.ensureSession("sess-a", "main");
    const sessionB = sock.ensureSession("sess-b", "main");
    sessionB._sendingInFlight = true;
    sessionB._activeClientMessageId = "cm-b";
    addMessage(sessionB, "user", "from B", { id: "cm-b", status: "sending", ts: 1 });
    ws.onmessage?.({
      data: JSON.stringify({
        type: "error",
        code: "MODEL_NOT_AVAILABLE",
        message: "model not available: retired-model",
      }),
    });
    expect(sessionA.messages.some((m) => m._errorCode)).toBe(false);
    expect(sessionA._sendingInFlight).toBeFalsy();
    expect(sessionB._sendingInFlight).toBe(false);
    expect(sessionB._activeClientMessageId).toBeUndefined();
    expect(sessionB.messages.some((m) => typeof m._errorCode === "string")).toBe(true);
    sock.stop();
  });

  test("peer-less error is dropped when two sessions are pre-admission in-flight", () => {
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    const sock = makeSocket();
    sock.setGateReady(true);
    const ws = FakeWS.instances.at(-1)!;
    ws.open();
    const sessionA = sock.ensureSession("sess-a", "main");
    const sessionB = sock.ensureSession("sess-b", "main");
    sessionA._sendingInFlight = true;
    sessionA._activeClientMessageId = "cm-a";
    addMessage(sessionA, "user", "from A", { id: "cm-a", status: "sending", ts: 1 });
    sessionB._sendingInFlight = true;
    sessionB._activeClientMessageId = "cm-b";
    addMessage(sessionB, "user", "from B", { id: "cm-b", status: "sending", ts: 1 });
    ws.onmessage?.({
      data: JSON.stringify({
        type: "error",
        code: "MODEL_NOT_AVAILABLE",
        message: "model not available: retired-model",
      }),
    });
    expect(sessionA._sendingInFlight).toBe(true);
    expect(sessionB._sendingInFlight).toBe(true);
    expect(sessionA.messages.some((m) => m._errorCode)).toBe(false);
    expect(sessionB.messages.some((m) => m._errorCode)).toBe(false);
    sock.stop();
  });

  test("peer-less error is dropped when the unique in-flight session already has durable admission", () => {
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    const sock = makeSocket();
    sock.setGateReady(true);
    const ws = FakeWS.instances.at(-1)!;
    ws.open();
    const sessionA = sock.ensureSession("sess-a", "main");
    const sessionB = sock.ensureSession("sess-b", "main");
    sessionB._sendingInFlight = true;
    sessionB._activeClientMessageId = "cm-b";
    addMessage(sessionB, "user", "from B", { id: "cm-b", status: "sending", ts: 1 });
    ws.onmessage?.({
      data: JSON.stringify({
        type: "outbound.ack",
        admitted: true,
        peer: { id: "sess-b", kind: "dm" },
        clientMessageId: "cm-b",
      }),
    });
    expect(sessionB._sendingInFlight).toBe(true);
    ws.onmessage?.({
      data: JSON.stringify({
        type: "error",
        code: "MODEL_NOT_AVAILABLE",
        message: "model not available: retired-model",
      }),
    });
    expect(sessionA.messages.some((m) => m._errorCode)).toBe(false);
    expect(sessionB._sendingInFlight).toBe(true);
    expect(sessionB._activeClientMessageId).toBe("cm-b");
    sock.stop();
  });

  test("Cursor rejection with peer+clientMessageId clears session B only", () => {
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    const sock = makeSocket();
    sock.setGateReady(true);
    const ws = FakeWS.instances.at(-1)!;
    ws.open();
    const sessionA = sock.ensureSession("sess-a", "main");
    const sessionB = sock.ensureSession("sess-b", "main");
    sessionA._sendingInFlight = false;
    sessionB._sendingInFlight = true;
    sessionB._activeClientMessageId = "cm-b";
    addMessage(sessionB, "user", "from B", { id: "cm-b", status: "sending", ts: 1 });
    ws.onmessage?.({
      data: JSON.stringify({
        type: "error",
        code: "CURSOR_UNAVAILABLE",
        message: "Cursor requires the account-owned local runtime",
        peer: { id: "sess-b", kind: "dm" },
        clientMessageId: "cm-b",
      }),
    });
    expect(sessionA._sendingInFlight).toBe(false);
    expect(sessionA.messages.some((m) => m._errorCode)).toBe(false);
    expect(sessionB._sendingInFlight).toBe(false);
    expect(sessionB._activeClientMessageId).toBeUndefined();
    expect(sessionB.messages.some((m) => m._errorCode === "cursor_unavailable" || m._errorCode === "CURSOR_UNAVAILABLE" || typeof m._errorCode === "string")).toBe(true);
    sock.stop();
  });
});

describe("ChatSocket interrupted continuation", () => {
  afterEach(() => {
    FakeWS.instances = [];
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  test("追加确定性 continuation，不改旧过程、不重传原 prompt/附件，重复点击只发一次", async () => {
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    const sock = makeSocket();
    sock.setGateReady(true);
    const ws = FakeWS.instances.at(-1)!;
    ws.open();
    const session = sock.ensureSession("s1", "main");
    session.messages.push(
      {
        id: "u-interrupted",
        role: "user",
        text: "原始任务",
        ts: 1,
        status: "read",
        _routing: { model: "kimi-k3-ark", teamMode: true, effortLevel: "high" },
        _media: [{ kind: "image", url: "https://example.test/original.png" }],
      },
      {
        id: "tool-1",
        role: "tool",
        text: "ImageEdit",
        ts: 2,
        _source: "server",
        _turnTapeId: "tape-1",
        _clientMessageId: "u-interrupted",
      },
      {
        id: "error-1",
        role: "assistant",
        text: "",
        ts: 3,
        _source: "server",
        _turnTapeId: "tape-1",
        _clientMessageId: "u-interrupted",
        _errorCode: "idle_timeout",
        usage: { waived: true },
      },
    );
    const before = session.messages.map((message) => structuredClone(message));

    sock.continueInterruptedTurn({ sessId: "s1", errorMessageId: "error-1", agentId: "main" });
    sock.continueInterruptedTurn({ sessId: "s1", errorMessageId: "error-1", agentId: "main" });
    await Promise.resolve();
    await Promise.resolve();

    expect(session.messages.slice(0, before.length)).toEqual(before);
    expect(session.messages).toHaveLength(before.length + 1);
    const continuation = session.messages.at(-1)!;
    const identity = interruptedContinuationIdentity("s1", "u-interrupted");
    expect(continuation).toMatchObject({
      id: identity.clientMessageId,
      role: "user",
      text: "↻ 从断点继续",
      _idem: identity.idempotencyKey,
      _continuationOfClientMessageId: "u-interrupted",
      _routing: { model: "kimi-k3-ark", teamMode: true, effortLevel: "high" },
    });
    const payloads = ws.sent
      .map((raw) => JSON.parse(raw) as Record<string, any>)
      .filter((payload) => payload.type === "inbound.message");
    expect(payloads).toHaveLength(1);
    expect(payloads[0]).toMatchObject({
      clientMessageId: identity.clientMessageId,
      idempotencyKey: identity.idempotencyKey,
      model: "kimi-k3-ark",
      teamMode: true,
      effortLevel: "high",
      content: { text: expect.stringContaining("从断点继续") },
    });
    expect(payloads[0].content.media).toBeUndefined();
    expect(payloads[0].content.text).not.toContain("原始任务");
    sock.stop();
  });

  test("OCV5-798: 中断后切模并显式选回标准时，手动继续不回退到旧轮 Ultrafast；保持 Ultrafast 则保留 6x", async () => {
    localStorage.clear();
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    try {
      const sock = makeSocket();
      sock.setGateReady(true);
      const ws = FakeWS.instances.at(-1)!;
      ws.open();
      const session = sock.ensureSession("s-cont-tier", "main");
      session.messages.push(
        {
          id: "u-ultra",
          role: "user",
          text: "task",
          ts: 1,
          status: "read",
          _routing: { model: "gpt-6.2-sol", serviceTier: "ultrafast" },
        },
        {
          id: "thinking-ultra",
          role: "thinking",
          text: "progress",
          ts: 2,
          _source: "server",
          _turnTapeId: "tape-ultra",
          _clientMessageId: "u-ultra",
        },
        {
          id: "err-ultra",
          role: "assistant",
          text: "",
          ts: 3,
          _source: "server",
          _turnTapeId: "tape-ultra",
          _clientMessageId: "u-ultra",
          _errorCode: "LIVENESS_TIMEOUT",
        },
      );
      sock.setSessionModel("s-cont-tier", "gpt-6.2-sol-1m");
      writeSessionServiceTier("s-cont-tier", null);
      sock.continueInterruptedTurn({ sessId: "s-cont-tier", errorMessageId: "err-ultra", agentId: "main" });
      await Promise.resolve();
      await Promise.resolve();
      const stdPayloads = ws.sent
        .map((raw) => JSON.parse(raw) as Record<string, unknown>)
        .filter((p) => p.type === "inbound.message");
      expect(stdPayloads).toHaveLength(1);
      expect(stdPayloads[0]?.model).toBe("gpt-6.2-sol-1m");
      expect("serviceTier" in stdPayloads[0]!).toBe(false);
      sock.stop();

      // Positive control: explicit ultrafast in current session IS preserved across manual continuation on Sol-1m.
      FakeWS.instances = [];
      const sock2 = makeSocket();
      sock2.setGateReady(true);
      const ws2 = FakeWS.instances.at(-1)!;
      ws2.open();
      const sess2 = sock2.ensureSession("s-cont-ultra", "main");
      sess2.messages.push(
        {
          id: "u-ultra-2",
          role: "user",
          text: "task",
          ts: 1,
          status: "read",
          _routing: { model: "gpt-6.2-sol", serviceTier: "ultrafast" },
        },
        {
          id: "thinking-ultra-2",
          role: "thinking",
          text: "progress",
          ts: 2,
          _source: "server",
          _turnTapeId: "tape-ultra-2",
          _clientMessageId: "u-ultra-2",
        },
        {
          id: "err-ultra-2",
          role: "assistant",
          text: "",
          ts: 3,
          _source: "server",
          _turnTapeId: "tape-ultra-2",
          _clientMessageId: "u-ultra-2",
          _errorCode: "LIVENESS_TIMEOUT",
        },
      );
      sock2.setSessionModel("s-cont-ultra", "gpt-6.2-sol-1m");
      writeSessionServiceTier("s-cont-ultra", "ultrafast");
      sock2.continueInterruptedTurn({ sessId: "s-cont-ultra", errorMessageId: "err-ultra-2", agentId: "main" });
      await Promise.resolve();
      await Promise.resolve();
      const ultraPayloads = ws2.sent
        .map((raw) => JSON.parse(raw) as Record<string, unknown>)
        .filter((p) => p.type === "inbound.message");
      expect(ultraPayloads).toHaveLength(1);
      expect(ultraPayloads[0]?.model).toBe("gpt-6.2-sol-1m");
      expect(ultraPayloads[0]?.serviceTier).toBe("ultrafast");
      sock2.stop();
    } finally {
      localStorage.clear();
    }
  });

  test("两个独立 tab 对同一中断轮生成相同 durable identity", async () => {
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    const sockets = [makeSocket(), makeSocket()];
    for (const sock of sockets) {
      sock.setGateReady(true);
      const ws = FakeWS.instances.at(-1)!;
      ws.open();
      const session = sock.ensureSession("s1", "main");
      session.messages.push(
        {
          id: "u-interrupted",
          role: "user",
          text: "task",
          ts: 1,
          status: "read",
          _routing: { model: "kimi-k3-ark", teamMode: false },
        },
        {
          id: "thinking-1",
          role: "thinking",
          text: "progress",
          ts: 2,
          _source: "server",
          _turnTapeId: "tape-1",
          _clientMessageId: "u-interrupted",
        },
        {
          id: "error-1",
          role: "assistant",
          text: "",
          ts: 3,
          _source: "server",
          _turnTapeId: "tape-1",
          _clientMessageId: "u-interrupted",
          _errorCode: "LIVENESS_TIMEOUT",
        },
      );
      sock.continueInterruptedTurn({ sessId: "s1", errorMessageId: "error-1", agentId: "main" });
    }
    await Promise.resolve();
    await Promise.resolve();
    const wires = FakeWS.instances.map((ws) =>
      ws.sent
        .map((raw) => JSON.parse(raw) as Record<string, any>)
        .find((payload) => payload.type === "inbound.message"),
    );
    expect(wires[0]?.clientMessageId).toBe(wires[1]?.clientMessageId);
    expect(wires[0]?.idempotencyKey).toBe(wires[1]?.idempotencyKey);
    sockets.forEach((sock) => sock.stop());
  });

  test("durable live-frame pages rebuild the exact interrupted process without deleting user or tape rows", () => {
    const persisted: string[] = [];
    const sock = makeSocket({ persistSession: (id) => persisted.push(id) });
    const session = sock.ensureSession("s-live-restore", "main");
    session.messages.push(
      {
        id: "cm-live-restore",
        role: "user",
        text: "long task",
        ts: 1,
        status: "sent",
        _source: "server",
      },
      {
        id: "stale-client-thinking",
        role: "thinking",
        text: "stale projection",
        ts: 2,
        _turnOwnerId: "cm-live-restore",
      },
      {
        id: "server-error",
        role: "assistant",
        text: "",
        ts: 9,
        _source: "server",
        _turnTapeId: "tape-crashed",
        _clientMessageId: "cm-live-restore",
        _errorCode: "service_restart",
      },
    );
    const record = (recordId: string, frameSeq: number, blocks: unknown[]) => ({
      recordId,
      streamKey: "dispatch:11111111-1111-4111-8111-111111111111:1",
      source: "gateway" as const,
      clientMessageId: "cm-live-restore",
      payload: {
        type: "outbound.message",
        sessionKey: "agent:main:webchat:dm:s-live-restore",
        frameSeq,
        peer: { id: "s-live-restore", kind: "dm" },
        clientMessageId: "cm-live-restore",
        blocks,
        isFinal: false,
        ts: frameSeq + 10,
      },
    });

    sock.applyDurableLiveFrames(
      "s-live-restore",
      [record("1", 1, [{ kind: "thinking", text: "exact thought" }])],
      ["cm-live-restore"],
    );
    sock.applyDurableLiveFrames(
      "s-live-restore",
      [
        record("2", 2, [{
          kind: "tool_use",
          blockId: "call-1",
          toolName: "exec_command",
          inputJson: { cmd: "echo exact" },
          partial: false,
        }]),
        record("3", 3, [{
          kind: "tool_result",
          blockId: "result-call-1",
          toolUseBlockId: "call-1",
          toolName: "exec_command",
          isError: false,
          output: "exact output",
        }]),
        record("4", 4, [{ kind: "text", text: "exact partial answer" }]),
      ],
    );

    expect(session.messages.find((message) => message.id === "stale-client-thinking")).toBeUndefined();
    expect(session.messages.find((message) => message.id === "cm-live-restore")?.text).toBe("long task");
    expect(session.messages.find((message) => message.id === "server-error")?._turnTapeId).toBe("tape-crashed");
    expect(session.messages.some((message) => message.role === "thinking" && message.text === "exact thought")).toBe(true);
    expect(session.messages.some((message) => message.role === "tool" && message.output === "exact output")).toBe(true);
    expect(session.messages.some((message) => message.role === "assistant" && message.text === "exact partial answer")).toBe(true);
    expect(persisted).toEqual(["s-live-restore", "s-live-restore"]);
    sock.stop();
  });

  test("durable final replay stays inside the current authoritative hydration", async () => {
    const syncSession = vi.fn(async () => true);
    const sock = makeSocket({ syncSession });
    const sessId = "s-live-final";
    const clientMessageId = "cm-live-final";
    const sessionKey = `agent:main:webchat:dm:${sessId}`;
    const session = sock.ensureSession(sessId, "main");
    session.messages.push({
      id: clientMessageId,
      role: "user",
      text: "long task",
      ts: 1,
      status: "sent",
    });
    session._sendingInFlight = true;
    session._activeClientMessageId = clientMessageId;

    await sock.runDurableLiveFrameHydration(sessId, async () => {
      sock.applyDurableLiveFrames(
        sessId,
        [{
          recordId: "final-1",
          streamKey: "dispatch:33333333-3333-4333-8333-333333333333:1",
          source: "gateway",
          clientMessageId,
          payload: {
            type: "outbound.message",
            sessionKey,
            frameSeq: 1,
            peer: { id: sessId, kind: "dm" },
            clientMessageId,
            blocks: [{ kind: "text", text: "exact final answer" }],
            isFinal: true,
            ts: 2,
          },
        }],
        [clientMessageId],
      );
    });

    expect(syncSession).not.toHaveBeenCalled();
    expect(session._sendingInFlight).toBe(false);
    expect(session.messages.some((message) =>
      message.role === "assistant" && message.text === "exact final answer"
    )).toBe(true);
    sock.stop();
  });

  test("durable journal rebuilds once, then appends only records after the shared cursor", async () => {
    const sock = makeSocket();
    const sessId = "s-live-cursor";
    const clientMessageId = "cm-live-cursor";
    const sessionKey = `agent:main:webchat:dm:${sessId}`;
    const session = sock.ensureSession(sessId, "main");
    session.messages.push(
      { id: clientMessageId, role: "user", text: "long task", ts: 1, status: "sent" },
      {
        id: "stale-before-cursor",
        role: "thinking",
        text: "stale",
        ts: 2,
        _turnOwnerId: clientMessageId,
      },
    );
    const record = (recordId: string, frameSeq: number, blocks: unknown[]) => ({
      recordId,
      streamKey: "dispatch:55555555-5555-4555-8555-555555555555:1",
      source: "gateway" as const,
      clientMessageId,
      payload: {
        type: "outbound.message",
        sessionKey,
        frameSeq,
        peer: { id: sessId, kind: "dm" },
        clientMessageId,
        blocks,
        isFinal: false,
        ts: frameSeq + 10,
      },
    });
    const initialAfter: string[] = [];
    await sock.hydrateDurableLiveFrameJournal(
      sessId,
      async (after) => {
        initialAfter.push(after);
        return after === "0"
          ? {
              frames: [record("1", 1, [{ kind: "thinking", text: "visible thought" }])],
              nextCursor: "1",
              hasMore: false,
              streamClientMessageIds: [clientMessageId],
              hasTapeProjection: false,
            }
          : {
              frames: [],
              nextCursor: null,
              hasMore: false,
              streamClientMessageIds: [clientMessageId],
              hasTapeProjection: false,
            };
      },
      async () => {},
    );
    expect(initialAfter).toEqual(["0", "1"]);
    expect(session.messages.find((message) => message.id === "stale-before-cursor")).toBeUndefined();

    const incrementalAfter: string[] = [];
    await sock.hydrateDurableLiveFrameJournal(
      sessId,
      async (after) => {
        incrementalAfter.push(after);
        return {
          frames: [record("2", 2, [{ kind: "text", text: "visible answer" }])],
          nextCursor: "2",
          hasMore: false,
          streamClientMessageIds: [clientMessageId],
          hasTapeProjection: false,
        };
      },
      async () => {},
    );
    expect(incrementalAfter).toEqual(["1"]);
    expect(session.messages.filter((m) => m.role === "thinking" && m.text === "visible thought")).toHaveLength(1);
    expect(session.messages.filter((m) => m.role === "assistant" && m.text === "visible answer")).toHaveLength(1);
    sock.stop();
  });

  test("durable journal resets the reducer cursor when a replacement container restarts frameSeq", async () => {
    const sock = makeSocket();
    const sessId = "s-live-container-generation";
    const sessionKey = `agent:main:webchat:dm:${sessId}`;
    const oldClientMessageId = "cm-live-old-container";
    const currentClientMessageId = "cm-live-current-container";
    const session = sock.ensureSession(sessId, "main");
    session.messages.push(
      { id: oldClientMessageId, role: "user", text: "old interrupted task", ts: 1, status: "sent" },
      {
        id: "old-durable-thinking",
        role: "thinking",
        text: "OLD_GENERATION_PROCESS",
        ts: 1_000,
        _source: "server",
        _turnOwnerId: oldClientMessageId,
      },
      {
        id: "old-durable-answer",
        role: "assistant",
        text: "OLD_GENERATION_PARTIAL",
        ts: 2_000,
        _source: "server",
        _turnOwnerId: oldClientMessageId,
      },
      { id: currentClientMessageId, role: "user", text: "current task", ts: 2, status: "sent" },
    );
    // This is the exact cold-refresh shape from production: IndexedDB still
    // carries the high cursor from the previous container generation.
    session._lastFrameSeqByKey = { [sessionKey]: 1_914 };
    session._lastFrameSeq = 1_914;
    session._sendingInFlight = true;
    session._activeClientMessageId = currentClientMessageId;

    const record = (
      recordId: string,
      streamKey: string,
      clientMessageId: string,
      frameSeq: number,
      blocks: unknown[],
      isFinal = false,
    ) => ({
      recordId,
      streamKey,
      source: "gateway" as const,
      clientMessageId,
      payload: {
        type: "outbound.message",
        sessionKey,
        frameSeq,
        peer: { id: sessId, kind: "dm" },
        clientMessageId,
        blocks,
        isFinal,
        // record_id order is also wall-clock order. A replacement container
        // resets frameSeq, not the outbound timestamp.
        ts: Number(recordId) * 1_000,
      },
    });
    const oldStream = "dispatch:77777777-7777-4777-8777-777777777777:1";
    const currentStream = "dispatch:88888888-8888-4888-8888-888888888888:1";
    const requests: string[] = [];

    await sock.hydrateDurableLiveFrameJournal(
      sessId,
      async (after) => {
        requests.push(after);
        return after === "0"
          ? {
              frames: [
                record("1", oldStream, oldClientMessageId, 998, [{
                  kind: "thinking", text: "OLD_GENERATION_PROCESS",
                }]),
                record("2", oldStream, oldClientMessageId, 1_914, [{
                  kind: "text", text: "OLD_GENERATION_PARTIAL",
                }], true),
                record("3", currentStream, currentClientMessageId, 1, [{
                  kind: "thinking", text: "CURRENT_GENERATION_PROCESS",
                }]),
                record("4", currentStream, currentClientMessageId, 2, [{
                  kind: "text", text: "CURRENT_GENERATION_ANSWER",
                }]),
              ],
              nextCursor: "4",
              hasMore: false,
              streamClientMessageIds: [oldClientMessageId, currentClientMessageId],
              hasTapeProjection: false,
            }
          : {
              frames: [], nextCursor: null, hasMore: false,
              streamClientMessageIds: [oldClientMessageId, currentClientMessageId],
              hasTapeProjection: false,
            };
      },
      async () => {},
    );

    expect(requests).toEqual(["0", "4"]);
    expect(session._lastFrameSeqByKey?.[sessionKey]).toBe(2);
    expect(session.messages.some((message) =>
      message.role === "thinking" && message.text === "OLD_GENERATION_PROCESS"
    )).toBe(true);
    expect(session.messages.some((message) =>
      message.role === "assistant" && message.text === "OLD_GENERATION_PARTIAL"
    )).toBe(true);
    expect(session.messages.some((message) =>
      message.role === "thinking" && message.text === "CURRENT_GENERATION_PROCESS"
    )).toBe(true);
    expect(session.messages.filter((message) =>
      message.role === "assistant" && message.text === "CURRENT_GENERATION_ANSWER"
    )).toHaveLength(1);

    await sock.hydrateDurableLiveFrameJournal(
      sessId,
      async (after) => {
        expect(after).toBe("4");
        return {
          frames: [record("5", currentStream, currentClientMessageId, 3, [{
            kind: "text", text: "CURRENT_GENERATION_INCREMENT",
          }])],
          nextCursor: "5",
          hasMore: false,
          streamClientMessageIds: [oldClientMessageId, currentClientMessageId],
          hasTapeProjection: false,
        };
      },
      async () => {},
    );
    expect(session._lastFrameSeqByKey?.[sessionKey]).toBe(3);
    const currentAnswer = session.messages
      .filter((message) =>
        message.role === "assistant" && message._turnOwnerId === currentClientMessageId
      )
      .map((message) => message.text)
      .join("");
    expect(currentAnswer).toContain("CURRENT_GENERATION_ANSWER");
    expect(currentAnswer.split("CURRENT_GENERATION_INCREMENT")).toHaveLength(2);
    sock.stop();
  });

  test("durable generation boundary keeps a newer live cursor below the old high-water mark", () => {
    const sock = makeSocket();
    const sessId = "s-live-generation-overlap";
    const sessionKey = `agent:main:webchat:dm:${sessId}`;
    const clientMessageId = "cm-live-generation-overlap";
    const session = sock.ensureSession(sessId, "main");
    session.messages.push({
      id: clientMessageId,
      role: "user",
      text: "current task",
      ts: 1,
      status: "sent",
    });
    const generationCursor = new Map([[sessionKey, {
      frameSeq: 1_914,
      consumedAuthoritativeResetEpoch: 0,
    }]]);
    const payload = {
      type: "outbound.message",
      sessionKey,
      frameSeq: 1,
      peer: { id: sessId, kind: "dm" },
      clientMessageId,
      blocks: [{ kind: "thinking", text: "LIVE_BEFORE_JOURNAL" }],
      isFinal: false,
      ts: 3_000,
    };
    // sys.cold_start/resume or the live socket already admitted frame 1 from
    // the replacement container before the durable copy reached the reducer.
    session._lastFrameSeqByKey = { [sessionKey]: 0 };
    session._lastFrameSeq = 0;
    applyOutboundMessage(session, payload as unknown as OutboundMessageWire, {});
    expect(session._lastFrameSeqByKey?.[sessionKey]).toBe(1);

    sock.applyDurableLiveFrames(
      sessId,
      [{
        recordId: "2",
        streamKey: "dispatch:99999999-9999-4999-8999-999999999999:1",
        source: "gateway",
        clientMessageId,
        payload,
      }],
      [],
      generationCursor,
    );

    expect(session._lastFrameSeqByKey?.[sessionKey]).toBe(1);
    expect(session.messages.filter((message) =>
      message.role === "thinking" && message.text === "LIVE_BEFORE_JOURNAL"
    )).toHaveLength(1);
    sock.stop();
  });

  test("durable generation boundary does not replay a new live cursor above the old high-water mark", () => {
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    const sock = makeSocket();
    const sessId = "s-live-generation-high-overlap";
    const sessionKey = `agent:main:webchat:dm:${sessId}`;
    const clientMessageId = "cm-live-generation-high-overlap";
    const session = sock.ensureSession(sessId, "main");
    session.messages.push({
      id: clientMessageId,
      role: "user",
      text: "current task",
      ts: 1,
      status: "sent",
    });
    session._lastFrameSeqByKey = { [sessionKey]: 1_914 };
    session._lastFrameSeq = 1_914;
    sock.setGateReady(true);
    const ws = FakeWS.instances.at(-1)!;
    ws.open();
    ws.onmessage?.({ data: JSON.stringify({
      type: "outbound.resume_failed",
      sessionKey,
      channel: "webchat",
      peer: { id: sessId, kind: "dm" },
      from: 1_914,
      to: 0,
      reason: "no_buffer",
    }) });
    const livePayload = {
      type: "outbound.message",
      sessionKey,
      frameSeq: 2_000,
      peer: { id: sessId, kind: "dm" },
      clientMessageId,
      blocks: [{ kind: "thinking", text: "HIGH_LIVE_BEFORE_JOURNAL" }],
      isFinal: false,
      ts: 4_000,
    };
    ws.onmessage?.({ data: JSON.stringify(livePayload) });
    expect(session._lastFrameSeqByKey?.[sessionKey]).toBe(2_000);

    sock.applyDurableLiveFrames(
      sessId,
      [{
        recordId: "2",
        streamKey: "dispatch:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa:1",
        source: "gateway",
        clientMessageId,
        payload: { ...livePayload, frameSeq: 1 },
      }],
      [],
      new Map([[sessionKey, {
        frameSeq: 1_914,
        consumedAuthoritativeResetEpoch: 0,
      }]]),
    );

    expect(session._lastFrameSeqByKey?.[sessionKey]).toBe(2_000);
    expect(session.messages.filter((message) =>
      message.role === "thinking" && message.text === "HIGH_LIVE_BEFORE_JOURNAL"
    )).toHaveLength(1);
    sock.stop();
  });

  test("failed incremental paging retries from the last committed cursor without duplicating frames", async () => {
    const sock = makeSocket();
    const sessId = "s-live-retry-cursor";
    const clientMessageId = "cm-live-retry-cursor";
    const sessionKey = `agent:main:webchat:dm:${sessId}`;
    const session = sock.ensureSession(sessId, "main");
    session.messages.push({ id: clientMessageId, role: "user", text: "long task", ts: 1, status: "sent" });
    const record = (recordId: string, frameSeq: number, text: string) => ({
      recordId,
      streamKey: "dispatch:66666666-6666-4666-8666-666666666666:1",
      source: "gateway" as const,
      clientMessageId,
      payload: {
        type: "outbound.message",
        sessionKey,
        frameSeq,
        peer: { id: sessId, kind: "dm" },
        clientMessageId,
        blocks: [{ kind: "text", text }],
        isFinal: false,
        ts: frameSeq + 10,
      },
    });
    await sock.hydrateDurableLiveFrameJournal(
      sessId,
      async () => ({
        frames: [], nextCursor: null, hasMore: false,
        streamClientMessageIds: [clientMessageId], hasTapeProjection: false,
      }),
      async () => {},
    );

    let failedPage = 0;
    await expect(sock.hydrateDurableLiveFrameJournal(
      sessId,
      async (after) => {
        failedPage += 1;
        if (failedPage === 1) {
          expect(after).toBe("0");
          return {
            frames: [record("1", 1, "first exact delta")], nextCursor: "1", hasMore: true,
            streamClientMessageIds: [clientMessageId], hasTapeProjection: false,
          };
        }
        throw new Error("page unavailable");
      },
      async () => {},
    )).rejects.toThrow("page unavailable");

    const retryAfter: string[] = [];
    await sock.hydrateDurableLiveFrameJournal(
      sessId,
      async (after) => {
        retryAfter.push(after);
        return after === "0"
          ? {
              frames: [record("1", 1, "first exact delta")], nextCursor: "1", hasMore: true,
              streamClientMessageIds: [clientMessageId], hasTapeProjection: false,
            }
          : {
              frames: [record("2", 2, "second exact delta")], nextCursor: "2", hasMore: false,
              streamClientMessageIds: [clientMessageId], hasTapeProjection: false,
            };
      },
      async () => {},
    );
    expect(retryAfter).toEqual(["0", "1"]);
    const assistantText = session.messages
      .filter((message) => message.role === "assistant")
      .map((message) => message.text)
      .join("");
    expect(assistantText.split("first exact delta")).toHaveLength(2);
    expect(assistantText.split("second exact delta")).toHaveLength(2);
    sock.stop();
  });

  test("a live owner projecting to tape triggers one authoritative cutover read", async () => {
    const sock = makeSocket();
    const sessId = "s-live-tape-cutover";
    const clientMessageId = "cm-live-tape-cutover";
    sock.ensureSession(sessId, "main");
    const applyTapeProjection = vi.fn(async () => {});
    const page = (owners: string[], hasTapeProjection: boolean) => async () => ({
      frames: [], nextCursor: null, hasMore: false,
      streamClientMessageIds: owners, hasTapeProjection,
    });

    await sock.hydrateDurableLiveFrameJournal(
      sessId,
      page([clientMessageId], false),
      applyTapeProjection,
    );
    expect(applyTapeProjection).not.toHaveBeenCalled();
    await sock.hydrateDurableLiveFrameJournal(sessId, page([], true), applyTapeProjection);
    expect(applyTapeProjection).toHaveBeenCalledTimes(1);
    await sock.hydrateDurableLiveFrameJournal(sessId, page([], true), applyTapeProjection);
    expect(applyTapeProjection).toHaveBeenCalledTimes(1);
    sock.stop();
  });

  test("tape projection version watermark heals cutovers that happen between hydrations", async () => {
    // codex 审计 blocker 场景:turn 在两次水合之间启动、断连期间完成 —— 前后
    // live owner 集都不含它,liveOwnerProjectedToTape 不触发;一次性布尔标记
    // 也已置位。版本水位(tape 投影流计数)增长 1→2 必须再次触发自愈。
    const sock = makeSocket();
    const sessId = "s-tape-version-heal";
    sock.ensureSession(sessId, "main");
    const applyTapeProjection = vi.fn(async () => {});
    const page = (version: number) => async () => ({
      frames: [], nextCursor: null, hasMore: false,
      streamClientMessageIds: [], hasTapeProjection: true,
      tapeProjectionVersion: version,
    });

    await sock.hydrateDurableLiveFrameJournal(sessId, page(1), applyTapeProjection);
    expect(applyTapeProjection).toHaveBeenCalledTimes(1);
    // 水位不变:常规对账不重复打全量。
    await sock.hydrateDurableLiveFrameJournal(sessId, page(1), applyTapeProjection);
    expect(applyTapeProjection).toHaveBeenCalledTimes(1);
    // 断连期间又有 turn 切到 tape:水位 1→2,即使从未观察到它的 live owner
    // 也要自愈补拉。
    await sock.hydrateDurableLiveFrameJournal(sessId, page(2), applyTapeProjection);
    expect(applyTapeProjection).toHaveBeenCalledTimes(2);
    await sock.hydrateDurableLiveFrameJournal(sessId, page(2), applyTapeProjection);
    expect(applyTapeProjection).toHaveBeenCalledTimes(2);
    sock.stop();
  });

  test("in-flight live owner is not wiped by historical tapeProjectionVersion", async () => {
    const sock = makeSocket();
    const sessId = "s-inflight-live-owner";
    const clientMessageId = "cm-inflight-live";
    const session = sock.ensureSession(sessId, "main");
    session._sendingInFlight = true;
    session._activeClientMessageId = clientMessageId;
    session._streamingAssistant = {
      id: "stream-1",
      role: "assistant",
      text: "partial live text",
      ts: 1,
    } as ChatMessage;
    const applyTapeProjection = vi.fn(async () => {
      sock.applyServerMessages(sessId, "main", [{
        id: "hist-1",
        role: "assistant",
        text: "historical tape",
        ts: 0,
        _source: "server",
      } as ChatMessage], true, 1);
    });
    await sock.hydrateDurableLiveFrameJournal(
      sessId,
      async () => ({
        frames: [],
        nextCursor: null,
        hasMore: false,
        streamClientMessageIds: [clientMessageId],
        hasTapeProjection: true,
        tapeProjectionVersion: 4,
      }),
      applyTapeProjection,
    );
    expect(applyTapeProjection).not.toHaveBeenCalled();
    expect(session._streamingAssistant?.text).toBe("partial live text");
    expect(session._sendingInFlight).toBe(true);
    sock.stop();
  });

  test("applyServerMessages keeps streaming when in-flight cmid is absent from REST msgs", () => {
    const sock = makeSocket();
    const sessId = "s-preserve-stream";
    const session = sock.ensureSession(sessId, "main");
    session._sendingInFlight = true;
    session._activeClientMessageId = "cm-live";
    session._streamingAssistant = {
      id: "stream-1",
      role: "assistant",
      text: "live",
      ts: 1,
    } as ChatMessage;
    sock.applyServerMessages(sessId, "main", [{
      id: "hist",
      role: "assistant",
      text: "old",
      ts: 0,
      _source: "server",
    } as ChatMessage], true, 1);
    expect(session._streamingAssistant?.text).toBe("live");
    sock.stop();
  });

  test("journal hydrate stops paging at the page cap and marks degraded retry", async () => {
    const sock = makeSocket();
    sock.ensureSession("s1", "main");
    let pages = 0;
    const applyTapeProjection = vi.fn(async () => {});
    await sock.hydrateDurableLiveFrameJournal(
      "s1",
      async (after) => {
        pages += 1;
        return {
          frames: [],
          nextCursor: String(Number(after) + 1),
          hasMore: true,
          streamClientMessageIds: ["u-long"],
          hasTapeProjection: false,
        };
      },
      applyTapeProjection,
    );
    expect(pages).toBe(LIVE_JOURNAL_MAX_PAGES);
    expect(sock.sessions.get("s1")?._liveJournalDegraded).toBe(true);
    expect(applyTapeProjection).toHaveBeenCalledTimes(1);
    sock.stop();
  });

  test("journal hydrate degrades on the first-page timeout and still pulls tape", async () => {
    const sock = makeSocket();
    sock.ensureSession("s1", "main");
    const applyTapeProjection = vi.fn(async () => {});
    await sock.hydrateDurableLiveFrameJournal(
      "s1",
      async () => {
        throw new DOMException("live-frames request timeout", "TimeoutError");
      },
      applyTapeProjection,
    );
    expect(sock.sessions.get("s1")?._liveJournalDegraded).toBe(true);
    expect(applyTapeProjection).toHaveBeenCalledTimes(1);
    sock.stop();
  });

  test("view=units first pack paints process rows, resumes, and catch-up uses resume.recordId", async () => {
    const sock = makeSocket();
    const sessId = "s-units";
    const clientMessageId = "cm-units";
    const sessionKey = `agent:main:webchat:dm:${sessId}`;
    const session = sock.ensureSession(sessId, "main");
    session._sendingInFlight = true;
    session._activeClientMessageId = clientMessageId;
    session._recoveryStatus = { kind: "waiting-service" };
    const afters: string[] = [];
    await sock.hydrateDurableLiveFrameJournal(
      sessId,
      async (after) => {
        afters.push(after);
        return {
          frames: [],
          nextCursor: null,
          hasMore: false,
          streamClientMessageIds: [clientMessageId],
          hasTapeProjection: false,
        };
      },
      async () => {},
      async () => ({
        view: "units",
        units: [{
          id: "thinking:1:cm-units",
          kind: "thinking",
          seqFirst: 1,
          seqLast: 2,
          recordIdFirst: "10",
          recordIdLast: "11",
          open: true,
          clientMessageId,
          text: "visible thought",
        }],
        n: 20,
        hasMoreBefore: false,
        beforeCursor: null,
        streamClientMessageIds: [clientMessageId],
        openDispatch: true,
        hasTapeProjection: false,
        tapeProjectionVersion: 0,
        reducerEpoch: "1",
        degraded: false,
        resume: { sessionKey, frameSeq: 11, recordId: "11" },
        throughFrameSeq: 11,
      }),
    );
    expect(session.messages.some((m) => m.role === "thinking" && m.text === "visible thought")).toBe(true);
    expect(session._recoveryStatus?.kind).toBe("resumed");
    expect(session._liveUnitsPackApplied).toBe(true);
    expect(session._lastFrameSeqByKey?.[sessionKey]).toBe(11);
    expect(afters[0]).toBe("11");
    sock.stop();
  });

  test("view=units degraded=fallback does not mint resume and pages after=0", async () => {
    const sock = makeSocket();
    const sessId = "s-units-fallback";
    const session = sock.ensureSession(sessId, "main");
    const afters: string[] = [];
    await sock.hydrateDurableLiveFrameJournal(
      sessId,
      async (after) => {
        afters.push(after);
        return {
          frames: [],
          nextCursor: after === "0" ? "1" : null,
          hasMore: after === "0",
          streamClientMessageIds: [],
          hasTapeProjection: false,
        };
      },
      async () => {},
      async () => ({
        view: "units",
        units: [],
        n: 20,
        hasMoreBefore: false,
        beforeCursor: null,
        streamClientMessageIds: [],
        openDispatch: true,
        hasTapeProjection: false,
        tapeProjectionVersion: 0,
        reducerEpoch: "1",
        degraded: "fallback",
      }),
    );
    expect(afters[0]).toBe("0");
    expect(session._liveUnitsPackApplied).toBeFalsy();
    sock.stop();
  });

  test("prependLiveUnits dedupes by stable unit id", () => {
    const sock = makeSocket();
    const sessId = "s-units-dedupe";
    const session = sock.ensureSession(sessId, "main");
    sock.applyLiveUnits(sessId, [{
      id: "tool:1:a",
      kind: "tool",
      seqFirst: 10,
      seqLast: 10,
      recordIdFirst: "10",
      recordIdLast: "10",
      open: false,
      clientMessageId: "cm",
      toolName: "Bash",
    }], ["cm"]);
    sock.prependLiveUnits(sessId, [{
      id: "tool:1:a",
      kind: "tool",
      seqFirst: 10,
      seqLast: 10,
      recordIdFirst: "10",
      recordIdLast: "10",
      open: false,
      clientMessageId: "cm",
      toolName: "Bash",
    }, {
      id: "tool:2:b",
      kind: "tool",
      seqFirst: 5,
      seqLast: 5,
      recordIdFirst: "5",
      recordIdLast: "5",
      open: false,
      clientMessageId: "cm",
      toolName: "Read",
    }]);
    expect(session.messages.filter((m) => m.id === "tool:1:a")).toHaveLength(1);
    expect(session.messages.some((m) => m.id === "tool:2:b")).toBe(true);
    sock.stop();
  });

  test("BL1 liveUnits fold matches web reducer parent cards for delegate_task", () => {
    const blocks: Record<string, unknown>[] = [
      {
        kind: "tool_use",
        toolName: "delegate_task",
        blockId: "tool-bl1",
        partial: false,
        inputJson: { agentId: "hidden-reviewer", goal: "审查草稿" },
      },
      {
        kind: "delegate_progress",
        runId: "dlg-bl1",
        agentId: "hidden-reviewer",
        goal: "审查草稿",
        phase: "start",
      },
      {
        kind: "delegate_progress",
        runId: "dlg-bl1",
        phase: "text",
        block: { kind: "text", text: "child output" },
      },
      {
        kind: "tool_result",
        toolUseBlockId: "tool-bl1",
        output: "PASS",
      },
    ];
    const s = sess();
    for (let i = 0; i < blocks.length; i++) {
      applyOutboundMessage(s, msgFrame({ frameSeq: i + 1, blocks: [blocks[i]] }));
    }
    const frames: LiveFrameInput[] = blocks.map((block, i) => ({
      recordId: String(i + 1),
      streamKey: "dispatch:00000000-0000-4000-8000-000000000001:1",
      clientMessageId: "cm-1",
      payload: {
        type: "outbound.message",
        sessionKey: "agent:main:webchat:dm:s1",
        frameSeq: i + 1,
        blocks: [block],
      },
    }));
    const reduced = reduceLiveFrames(frames);
    expect(reduced.ok).toBe(true);
    if (!reduced.ok) return;
    const webParents = s.messages.filter((m) => m.role !== "user");
    expect(webParents.filter((m) => m.role === "agent-group")).toHaveLength(1);
    expect(webParents.filter((m) => m.role === "tool")).toHaveLength(0);
    expect(reduced.state.units.filter((u) => u.kind === "agent_group")).toHaveLength(1);
    expect(reduced.state.units.filter((u) => u.kind === "tool")).toHaveLength(0);
    expect(reduced.state.units.length).toBe(webParents.length);
  });

  test("BL2 view=units open thinking continues the same row on the next WS delta", () => {
    const sock = makeSocket();
    const sessId = "s-bl2-think";
    const clientMessageId = "cm-bl2";
    const session = sock.ensureSession(sessId, "main");
    session._sendingInFlight = true;
    session._activeClientMessageId = clientMessageId;
    sock.applyLiveUnits(sessId, [{
      id: "thinking:1:cm-bl2",
      kind: "thinking",
      messageId: "srv-think-1",
      seqFirst: 1,
      seqLast: 2,
      recordIdFirst: "10",
      recordIdLast: "11",
      open: true,
      clientMessageId,
      text: "aaa",
    }], [clientMessageId]);
    const before = session.messages.filter((m) => m.role === "thinking");
    expect(before).toHaveLength(1);
    expect(before[0]?.id).toBe("srv-think-1");
    applyOutboundMessage(session, msgFrame({
      frameSeq: 12,
      blocks: [{ kind: "thinking", text: "bbb", messageId: "srv-think-1" }],
    }));
    const after = session.messages.filter((m) => m.role === "thinking");
    expect(after).toHaveLength(1);
    expect(after[0]?.id).toBe("srv-think-1");
    expect(after[0]?.text).toBe("aaabbb");
    sock.stop();
  });

  test("retired stream frames still reset local cache but are not live owners", async () => {
    vi.useFakeTimers();
    const sessId = "s-retired-stream";
    const clientMessageId = "cm-retired-stream";
    const sessionKey = `agent:main:webchat:dm:${sessId}`;
    let sock!: ChatSocket;
    const resetLists: string[][] = [];
    const syncSession = vi.fn(async () => {
      await sock.hydrateDurableLiveFrameJournal(
        sessId,
        async (after) => ({
          frames: after === "0"
            ? [{
                recordId: "1",
                streamKey: "dispatch:77777777-7777-4777-8777-777777777777:1",
                source: "gateway" as const,
                clientMessageId,
                payload: {
                  type: "outbound.message",
                  sessionKey,
                  frameSeq: 1,
                  peer: { id: sessId, kind: "dm" },
                  clientMessageId,
                  blocks: [{ kind: "text", text: "retired stream answer" }],
                  isFinal: true,
                  ts: 11,
                },
              }]
            : [],
          nextCursor: after === "0" ? "1" : null,
          hasMore: false,
          streamClientMessageIds: [],
          hasTapeProjection: true,
        }),
        async () => {},
      );
      return true;
    });
    sock = makeSocket({ syncSession });
    const apply = sock.applyDurableLiveFrames.bind(sock);
    sock.applyDurableLiveFrames = ((...args: Parameters<ChatSocket["applyDurableLiveFrames"]>) => {
      resetLists.push([...(args[2] ?? [])]);
      return apply(...args);
    }) as ChatSocket["applyDurableLiveFrames"];
    const now = Date.now();
    sock.loadStored({
      id: sessId,
      agentId: "main",
      title: "retired",
      messages: [
        { id: clientMessageId, role: "user", text: "please recover", ts: now, status: "sent" },
        {
          id: "stale-local-retired",
          role: "assistant",
          text: "stale local copy",
          ts: now + 1,
          _clientMessageId: clientMessageId,
        },
        {
          id: "srv-retired-visible",
          role: "assistant",
          text: "tape already has the answer",
          ts: now + 2,
          _source: "server",
          _clientMessageId: clientMessageId,
        },
      ],
      createdAt: now,
      lastAt: now,
      _sendingInFlight: true,
      _activeClientMessageId: clientMessageId,
      _turnStartedAt: now,
    });
    expect(syncSession).not.toHaveBeenCalled();
    await syncSession();

    const session = sock.sessions.get(sessId)!;
    expect(resetLists[0]).toEqual([clientMessageId]);
    expect(resetLists.slice(1).every((ids) => ids.length === 0)).toBe(true);
    expect(session.messages.find((message) => message.id === "stale-local-retired")).toBeUndefined();
    expect(session.messages.some((message) => message.text === "retired stream answer")).toBe(true);
    expect(session._sendingInFlight).toBe(false);
    sock.stop();
  });

  test("tape projection observed only after reconnect (stale checkpoint, no live cutover) still triggers one narrative read", async () => {
    // boss 2026-08-16 现场:页面在网关重启前打开(当时没有任何 tape 投影),重启
    // 断连期间 turn 完成并切到 tape 投影;重连水合带着旧 checkpoint(initial=false)
    // 且从未见过 live owner 切换 —— 旧行为两次触发都不命中,助手正文只剩存根。
    const sock = makeSocket();
    const sessId = "s-reconnect-tape-heal";
    sock.ensureSession(sessId, "main");
    const applyTapeProjection = vi.fn(async () => {});
    const page = (hasTapeProjection: boolean) => async () => ({
      frames: [], nextCursor: null, hasMore: false,
      streamClientMessageIds: [], hasTapeProjection,
    });

    // 打开会话时还没有任何 tape 投影:不触发。
    await sock.hydrateDurableLiveFrameJournal(sessId, page(false), applyTapeProjection);
    expect(applyTapeProjection).not.toHaveBeenCalled();
    // 网关重启、重连:同一页面(非 initial),此时才第一次观察到 tape 投影 → 恰好补拉一次。
    await sock.hydrateDurableLiveFrameJournal(sessId, page(true), applyTapeProjection);
    expect(applyTapeProjection).toHaveBeenCalledTimes(1);
    // 之后的常规对账不重复打全量。
    await sock.hydrateDurableLiveFrameJournal(sessId, page(true), applyTapeProjection);
    expect(applyTapeProjection).toHaveBeenCalledTimes(1);
    sock.stop();
  });

  test("journal page1 → overlapping WS frame → page2 applies thinking/tool/text exactly once", async () => {
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    const sock = makeSocket();
    const sessId = "s-live-overlap";
    const clientMessageId = "cm-live-overlap";
    const sessionKey = `agent:main:webchat:dm:${sessId}`;
    const session = sock.ensureSession(sessId, "main");
    session.messages.push({
      id: clientMessageId,
      role: "user",
      text: "long task",
      ts: 1,
      status: "sent",
    });
    session._lastFrameSeqByKey = { [sessionKey]: 99 };
    session._lastFrameSeq = 99;
    sock.setGateReady(true);
    const ws = FakeWS.instances.at(-1)!;
    ws.open();

    const payload = (frameSeq: number, blocks: unknown[]) => ({
      type: "outbound.message",
      sessionKey,
      frameSeq,
      peer: { id: sessId, kind: "dm" },
      clientMessageId,
      blocks,
      isFinal: false,
      ts: frameSeq + 10,
    });
    const record = (recordId: string, frameSeq: number, blocks: unknown[]) => ({
      recordId,
      streamKey: "dispatch:22222222-2222-4222-8222-222222222222:1",
      source: "gateway" as const,
      clientMessageId,
      payload: payload(frameSeq, blocks),
    });
    const overlapBlocks = [
      {
        kind: "tool_use",
        blockId: "call-overlap",
        toolName: "exec_command",
        inputJson: { cmd: "echo once" },
        partial: false,
      },
      {
        kind: "tool_result",
        blockId: "result-call-overlap",
        toolUseBlockId: "call-overlap",
        toolName: "exec_command",
        isError: false,
        output: "tool output once",
      },
      { kind: "text", text: "answer once" },
    ];

    await sock.runDurableLiveFrameHydration(sessId, async () => {
      const page1 = record("1", 1, [{ kind: "thinking", text: "thought once" }]);
      // This live frame is committed after page1 and will also be returned by page2.
      ws.onmessage?.({ data: JSON.stringify(payload(2, overlapBlocks)) } as MessageEvent);
      const page2 = record("2", 2, overlapBlocks);
      sock.applyDurableLiveFrames(sessId, [page1, page2], [clientMessageId]);
    });

    expect(session.messages.filter((m) => m.role === "thinking" && m.text === "thought once")).toHaveLength(1);
    expect(session.messages.filter((m) => m.role === "tool" && m.output === "tool output once")).toHaveLength(1);
    expect(session.messages.filter((m) => m.role === "assistant" && m.text === "answer once")).toHaveLength(1);
    expect(session._lastFrameSeqByKey?.[sessionKey]).toBe(2);
    sock.stop();
  });

  test("automatic checkpoint keeps the exact old tape and skipped ACK removes only its optimistic child", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    const sock = makeSocket({ syncSession: async () => {} });
    sock.setGateReady(true);
    const ws = FakeWS.instances.at(-1)!;
    ws.open();
    const session = sock.ensureSession("s-auto-checkpoint", "main");
    session.messages.push(
      {
        id: "u-auto-checkpoint",
        role: "user",
        text: "long task",
        ts: 1,
        status: "error",
        _source: "server",
        _routing: { model: "kimi-k3-ark", teamMode: false, effortLevel: "high" },
      },
      {
        id: "thinking-auto-checkpoint",
        role: "thinking",
        text: "finished step 1",
        ts: 2,
        _source: "server",
        _turnTapeId: "tape-auto-checkpoint",
        _clientMessageId: "u-auto-checkpoint",
      },
      {
        id: "error-auto-checkpoint",
        role: "assistant",
        text: "",
        ts: 3,
        _source: "server",
        _turnTapeId: "tape-auto-checkpoint",
        _clientMessageId: "u-auto-checkpoint",
        _errorCode: "model_capacity",
      },
    );
    const oldRows = structuredClone(session.messages);
    const waiting = (sock as any).autoRecoverTerminalTurn(
      "s-auto-checkpoint",
      "u-auto-checkpoint",
    );
    await vi.advanceTimersByTimeAsync(29_999);
    expect(session.messages).toEqual(oldRows);
    expect(ws.sent.some((raw) => JSON.parse(raw).type === "inbound.message")).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await waiting;

    expect(session.messages.slice(0, oldRows.length)).toEqual([
      { ...oldRows[0], _automaticRecoveryAttempted: true },
      ...oldRows.slice(1),
    ]);
    const recovery = session.messages.at(-1)!;
    expect(recovery).toMatchObject({
      text: "↻ 自动从断点继续",
      _recoveryOfClientMessageId: "u-auto-checkpoint",
      _recoveryMode: "checkpoint",
      _automaticRecovery: true,
    });
    const wire = ws.sent
      .map((raw) => JSON.parse(raw) as Record<string, any>)
      .find((payload) => payload.type === "inbound.message");
    expect(wire).toMatchObject({
      clientMessageId: recovery.id,
      content: {
        displayText: "↻ 自动从断点继续",
        recovery: {
          sourceClientMessageId: "u-auto-checkpoint",
          mode: "checkpoint",
          automatic: true,
          rootClientMessageId: "u-auto-checkpoint",
          attempt: 1,
          max: 10,
        },
      },
    });
    expect(wire?.content.media).toBeUndefined();

    ws.onmessage?.({
      data: JSON.stringify({
        type: "outbound.ack",
        recoverySkipped: true,
        recoverySkippedReason: "source_not_latest",
        sourceClientMessageId: "u-auto-checkpoint",
        peer: { id: "s-auto-checkpoint", kind: "dm" },
        clientMessageId: recovery.id,
      }),
    });
    expect(session.messages).toEqual([
      { ...oldRows[0], _automaticRecoveryAttempted: true },
      oldRows[1],
      {
        ...oldRows[2],
        _errorCardSnapshot: expect.objectContaining({ disposition: "card" }),
        _recoverySkippedNotice: "未从断点继续：会话已有更新，原任务仍已保留。请在最新消息后再试。",
        _recoverySkippedReason: "source_not_latest",
      },
    ]);
    expect(sock.getTransientNotice("s-auto-checkpoint")).toBeNull();
    expect(session._sendingInFlight).toBe(false);
    const sentRecoveries = () => ws.sent
      .map((raw) => JSON.parse(raw) as Record<string, any>)
      .filter((payload) => payload.type === "inbound.message").length;
    expect(sentRecoveries()).toBe(1);

    sock.applyServerMessages(
      "s-auto-checkpoint",
      "main",
      structuredClone(oldRows),
      true,
      undefined,
      { serverUpdatedAt: 10 },
    );
    expect(session.messages[0]._automaticRecoveryAttempted).toBe(true);
    await (sock as any).autoRecoverTerminalTurn(
      "s-auto-checkpoint",
      "u-auto-checkpoint",
    );
    await Promise.resolve();
    expect(sentRecoveries()).toBe(1);
    expect(sock.toStored("s-auto-checkpoint")?.messages[0]._automaticRecoveryAttempted).toBe(true);
    expect(sock.toStored("s-auto-checkpoint")?._automaticRecoveryDecisions?.["u-auto-checkpoint"]).toBe(true);
    sock.stop();
  });

  function masterRecoveryTape(sessionId: string): ChatMessage[] {
    const source = `u-${sessionId}`;
    return [
      {
        id: source,
        role: "user",
        text: "long task",
        ts: 1,
        status: "error",
        _source: "server",
        _routing: { model: "kimi-k3-ark", teamMode: false, effortLevel: "high" },
      },
      {
        id: `tool-${sessionId}`,
        role: "tool",
        text: "",
        ts: 2,
        _source: "server",
        _turnTapeId: `tape-${sessionId}`,
        _clientMessageId: source,
      },
      {
        id: `error-${sessionId}`,
        role: "assistant",
        text: "",
        ts: 3,
        _source: "server",
        _turnTapeId: `tape-${sessionId}`,
        _clientMessageId: source,
        _errorCode: "upstream_failed",
      },
    ];
  }

  test("master-owned automatic recovery ack adopts the m-recover row, hides the source card and shows the unified retrying hint", async () => {
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    const sock = makeSocket({ syncSession: async () => {} });
    sock.setGateReady(true);
    const ws = FakeWS.instances.at(-1)!;
    ws.open();
    ws.onmessage?.({
      data: JSON.stringify({ type: "sys.relay_ready", automaticRecoveryOwner: "master-v1" }),
    });
    const session = sock.ensureSession("s-master-recover", "main");
    session.messages.push(...masterRecoveryTape("s-master-recover"));
    const oldRows = structuredClone(session.messages);
    // Browser cedes automatic recovery to master: no browser-authored retry.
    await (sock as any).autoRecoverTerminalTurn("s-master-recover", "u-s-master-recover");
    await Promise.resolve();
    expect(ws.sent.map((raw) => JSON.parse(raw).type)).not.toContain("inbound.message");
    expect(session._sendingInFlight).toBeFalsy();

    const ack = {
      type: "outbound.ack",
      admitted: true,
      idempotencyKey: "recover-1",
      peer: { id: "s-master-recover", kind: "dm" },
      clientMessageId: "m-recover-abc123",
      recovery: {
        automatic: true,
        mode: "checkpoint",
        sourceClientMessageId: "u-s-master-recover",
        rootClientMessageId: "u-s-master-recover",
        attempt: 2,
        max: 10,
        agentId: "main",
        model: "kimi-k3-ark",
        displayText: "↻ 自动从断点继续",
      },
    };
    ws.onmessage?.({ data: JSON.stringify(ack) });

    expect(session.messages.slice(0, oldRows.length)).toEqual([
      { ...oldRows[0], _automaticRecoveryAttempted: true, status: "sent" },
      ...oldRows.slice(1),
    ]);
    expect(session.messages).toHaveLength(oldRows.length + 1);
    const recovery = session.messages.at(-1)!;
    expect(recovery).toMatchObject({
      id: "m-recover-abc123",
      role: "user",
      text: "↻ 自动从断点继续",
      status: "sent",
      _source: "server",
      _isAutoRetry: true,
      _recoveryOfClientMessageId: "u-s-master-recover",
      _recoveryMode: "checkpoint",
      _automaticRecovery: true,
      _automaticRecoveryRootClientMessageId: "u-s-master-recover",
      _automaticRecoveryAttempt: 2,
      _automaticRecoveryMax: 10,
      _routing: { model: "kimi-k3-ark", teamMode: false, effortLevel: "high" },
    });
    expect(session._sendingInFlight).toBe(true);
    expect(session._activeClientMessageId).toBe("m-recover-abc123");
    expect(session._activeAgentId).toBe("main");
    expect(session._turnStatus).toMatchObject({ kind: "retrying", attempt: 2, max: 10 });
    expect(sock.getTransientNotice("s-master-recover")).toBeNull();

    // Same broadcast reaching this tab twice (or REST sync already merged the
    // row) must not duplicate the recovery row nor reset the claimed turn.
    const startedAt = session._turnStartedAt;
    ws.onmessage?.({ data: JSON.stringify(ack) });
    expect(session.messages).toHaveLength(oldRows.length + 1);
    expect(session._activeClientMessageId).toBe("m-recover-abc123");
    expect(session._turnStartedAt).toBe(startedAt);

    // A plain admitted ack for a cmid the browser does not own is still ignored.
    const other = sock.ensureSession("s-master-plain", "main");
    other.messages.push(...masterRecoveryTape("s-master-plain"));
    ws.onmessage?.({
      data: JSON.stringify({
        type: "outbound.ack",
        admitted: true,
        peer: { id: "s-master-plain", kind: "dm" },
        clientMessageId: "m-recover-plain",
      }),
    });
    expect(other.messages).toHaveLength(3);
    expect(other._sendingInFlight).toBeFalsy();
    sock.stop();
  });

  test("sync history adopts a still-running master recovery row when master owns automatic recovery", () => {
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    const sock = makeSocket({ syncSession: async () => {} });
    sock.setGateReady(true);
    const ws = FakeWS.instances.at(-1)!;
    ws.open();
    ws.onmessage?.({
      data: JSON.stringify({ type: "sys.relay_ready", automaticRecoveryOwner: "master-v1" }),
    });
    const session = sock.ensureSession("s-master-sync", "main");
    const rows: ChatMessage[] = [
      ...masterRecoveryTape("s-master-sync"),
      {
        id: "m-recover-sync1",
        role: "user",
        text: "↻ 自动从断点继续",
        ts: 4,
        status: "sent",
        _source: "server",
        _isAutoRetry: true,
        _routing: { model: "kimi-k3-ark", teamMode: false, effortLevel: "high" },
        _recoveryOfClientMessageId: "u-s-master-sync",
        _recoveryMode: "checkpoint",
        _automaticRecovery: true,
        _automaticRecoveryRootClientMessageId: "u-s-master-sync",
        _automaticRecoveryAttempt: 3,
        _automaticRecoveryMax: 10,
      },
    ];
    sock.applyServerMessages(
      "s-master-sync",
      "main",
      structuredClone(rows),
      true,
      undefined,
      { serverUpdatedAt: 10 },
    );
    expect(session.messages.filter((m) => m.role === "user")).toHaveLength(2);
    expect(session._sendingInFlight).toBe(true);
    expect(session._activeClientMessageId).toBe("m-recover-sync1");
    expect(session._turnStatus).toMatchObject({ kind: "retrying", attempt: 3, max: 10 });
    expect(session.messages[0]._automaticRecoveryAttempted).toBe(true);

    // Once the recovery row is followed by a terminal assistant row the turn
    // is over: history sync must not re-claim it.
    const done = sock.ensureSession("s-master-done", "main");
    sock.applyServerMessages(
      "s-master-done",
      "main",
      [
        ...structuredClone(rows).map((m) => ({
          ...m,
          id: m.id.replace("s-master-sync", "s-master-done").replace("sync1", "done1"),
          _clientMessageId: m._clientMessageId?.replace("s-master-sync", "s-master-done"),
          _recoveryOfClientMessageId: m._recoveryOfClientMessageId?.replace("s-master-sync", "s-master-done"),
          _automaticRecoveryRootClientMessageId: m._automaticRecoveryRootClientMessageId?.replace("s-master-sync", "s-master-done"),
        })),
        {
          id: "answer-s-master-done",
          role: "assistant",
          text: "final answer",
          ts: 5,
          _source: "server",
          _turnTapeId: "tape-s-master-done-2",
          _clientMessageId: "m-recover-done1",
        },
      ],
      true,
      undefined,
      { serverUpdatedAt: 10 },
    );
    expect(done._sendingInFlight).toBeFalsy();
    expect(done._turnStatus).toBeFalsy();
    sock.stop();
  });

  test("recoverySkipped removes a lineage-only child after _isAutoRetry is lost and leaves the source error visible", async () => {
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    const sock = makeSocket({ syncSession: async () => {} });
    sock.setGateReady(true);
    const ws = FakeWS.instances.at(-1)!;
    ws.open();
    const session = sock.ensureSession("s-lineage-skip", "main");
    const sourceUser: ChatMessage = {
      id: "u-lineage-skip",
      role: "user",
      text: "long task",
      ts: 1,
      status: "error",
      _source: "server",
    };
    const sourceError: ChatMessage = {
      id: "error-lineage-skip",
      role: "assistant",
      text: "SOURCE_ERROR_SHOULD_REAPPEAR",
      ts: 2,
      _source: "server",
      _clientMessageId: "u-lineage-skip",
      _errorCode: "model_capacity",
    };
    const recoveryChild: ChatMessage = {
      id: "u-lineage-skip-child",
      role: "user",
      text: "↻ 自动从断点继续",
      ts: 3,
      _source: "server",
      _recoveryOfClientMessageId: "u-lineage-skip",
    };
    session.messages.push(sourceUser, sourceError, recoveryChild);

    ws.onmessage?.({
      data: JSON.stringify({
        type: "outbound.ack",
        recoverySkipped: true,
        recoverySkippedReason: "source_not_latest",
        sourceClientMessageId: "u-lineage-skip",
        peer: { id: "s-lineage-skip", kind: "dm" },
        clientMessageId: "u-lineage-skip-child",
      }),
    });

    expect(session.messages.map((message) => message.id)).toEqual([
      "u-lineage-skip",
      "error-lineage-skip",
    ]);
    expect(session.messages.some((message) => message._recoveryOfClientMessageId)).toBe(false);
    expect(session.messages.find((message) => message.id === "error-lineage-skip")).toMatchObject({
      _errorCode: "model_capacity",
      text: "SOURCE_ERROR_SHOULD_REAPPEAR",
      _clientMessageId: "u-lineage-skip",
      _recoverySkippedNotice: "未从断点继续：会话已有更新，原任务仍已保留。请在最新消息后再试。",
    });
    sock.stop();
  });

  test("automatic replay uses the exact original prompt, attachment and reply only when no process exists", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    const sock = makeSocket({ syncSession: async () => {} });
    sock.setGateReady(true);
    const ws = FakeWS.instances.at(-1)!;
    ws.open();
    const session = sock.ensureSession("s-auto-replay", "main");
    session.messages.push(
      {
        id: "u-auto-replay",
        role: "user",
        text: "visible original",
        ts: 1,
        status: "error",
        _source: "server",
        _modelText: "model original",
        _media: [{ kind: "image", url: "https://example.test/source.png" }],
        _replyTo: { messageId: "answer-1", role: "assistant", text: "quoted" },
        _routing: { model: "kimi-k3-ark", teamMode: true, effortLevel: null },
      },
      {
        id: "error-auto-replay",
        role: "assistant",
        text: "",
        ts: 2,
        _source: "server",
        _turnTapeId: "tape-auto-replay",
        _clientMessageId: "u-auto-replay",
        _errorCode: "upstream_timeout",
      },
    );
    const waiting = (sock as any).autoRecoverTerminalTurn("s-auto-replay", "u-auto-replay");
    await vi.advanceTimersByTimeAsync(30_000);
    await waiting;
    const wire = ws.sent
      .map((raw) => JSON.parse(raw) as Record<string, any>)
      .find((payload) => payload.type === "inbound.message");
    expect(wire).toMatchObject({
      teamMode: true,
      content: {
        text: "model original",
        displayText: "↻ 自动重试",
        media: [{ kind: "image", url: "https://example.test/source.png" }],
        replyTo: { messageId: "answer-1", role: "assistant", text: "quoted" },
        recovery: {
          sourceClientMessageId: "u-auto-replay",
          mode: "replay",
          automatic: true,
          rootClientMessageId: "u-auto-replay",
          attempt: 1,
          max: 10,
        },
      },
    });
    sock.stop();
  });

  test("historical non-tail error persists a no-recovery decision before sync", async () => {
    const syncSession = vi.fn();
    const persistSession = vi.fn();
    const sock = makeSocket({ syncSession, persistSession });
    const session = sock.ensureSession("s-historical-error", "main");
    session.messages.push(
      {
        id: "u-historical-error",
        role: "user",
        text: "old task",
        ts: 1,
        status: "error",
        _source: "server",
        _routing: { model: "kimi-k3-ark", teamMode: false, effortLevel: null },
      },
      {
        id: "error-historical-error",
        role: "assistant",
        text: "",
        ts: 2,
        _source: "server",
        _turnTapeId: "tape-historical-error",
        _clientMessageId: "u-historical-error",
        _errorCode: "upstream_failed",
      },
      {
        id: "u-newer",
        role: "user",
        text: "new task",
        ts: 3,
        status: "sent",
        _source: "server",
      },
    );

    await (sock as any).autoRecoverTerminalTurn("s-historical-error", "u-historical-error");
    await (sock as any).autoRecoverTerminalTurn("s-historical-error", "u-historical-error");

    expect(syncSession).not.toHaveBeenCalled();
    expect(persistSession).toHaveBeenCalledTimes(1);
    expect(session._automaticRecoveryDecisions?.["u-historical-error"]).toBe(true);
    expect(session.messages).toHaveLength(3);
    sock.stop();
  });

  test("user Stop persistently fences automatic recovery even after server history sync", async () => {
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    const sock = makeSocket({ syncSession: async () => {} });
    sock.setGateReady(true);
    const ws = FakeWS.instances.at(-1)!;
    ws.open();
    sock.sendMessage({
      sessId: "s-stop-recovery",
      agentId: "main",
      text: "long task",
      model: "kimi-k3-ark",
    });
    const session = sock.sessions.get("s-stop-recovery")!;
    const user = session.messages.find((message) => message.role === "user")!;
    ws.onmessage?.({ data: JSON.stringify({
      type: "outbound.ack",
      admitted: true,
      peer: { id: "s-stop-recovery", kind: "dm" },
      clientMessageId: user.id,
    }) });
    sock.stopTurn("s-stop-recovery");
    ws.sent.length = 0;

    user._source = "server";
    user.status = "error";
    session.messages.push(
      {
        id: "thinking-after-stop",
        role: "thinking",
        text: "partial",
        ts: 2,
        _source: "server",
        _turnTapeId: "tape-after-stop",
        _clientMessageId: user.id,
      },
      {
        id: "error-after-stop",
        role: "assistant",
        text: "",
        ts: 3,
        _source: "server",
        _turnTapeId: "tape-after-stop",
        _clientMessageId: user.id,
        _errorCode: "model_capacity",
      },
    );
    await (sock as any).autoRecoverTerminalTurn("s-stop-recovery", user.id);
    expect(ws.sent.some((raw) => JSON.parse(raw).type === "inbound.message")).toBe(false);

    const stored = sock.toStored("s-stop-recovery")!;
    expect(stored._cancelledAutomaticRecoveryIds?.[user.id]).toBe(true);
    const reloaded = makeSocket();
    reloaded.loadStored(stored);
    expect(
      reloaded.sessions.get("s-stop-recovery")?._cancelledAutomaticRecoveryIds?.[user.id],
    ).toBe(true);
    sock.stop();
    reloaded.stop();
  });

  test("known-settled permission requestIds survive toStored/loadStored so a post-reload hello replay cannot re-open them (INC-20260903-PENDING-PERMISSION-ZOMBIE)", () => {
    const sessionId = "s-settled-permission-persist";
    const sock = makeSocket();
    const session = sock.ensureSession(sessionId, "main");
    const frameBase = {
      sessionKey: `agent:main:webchat:dm:${sessionId}`,
      channel: "webchat",
      peer: { id: sessionId, kind: "dm" },
    };
    applyPermissionRequest(session, {
      ...frameBase, type: "outbound.permission_request", requestId: "toolu_persist", toolName: "Bash",
    } as OutboundPermissionRequestWire);
    applyPermissionSettled(session, {
      ...frameBase, type: "outbound.permission_settled", requestId: "toolu_persist", behavior: "deny", reason: "disconnect",
    } as OutboundPermissionSettledWire);

    const stored = sock.toStored(sessionId)!;
    expect(stored._settledPermissionRequestIds).toEqual({ toolu_persist: true });
    // Serialisable (no class instances / functions).
    expect(JSON.parse(JSON.stringify(stored))._settledPermissionRequestIds).toEqual({ toolu_persist: true });

    const reloaded = makeSocket();
    reloaded.loadStored(JSON.parse(JSON.stringify(stored)));
    const restored = reloaded.sessions.get(sessionId)!;
    expect(isSettledPermissionRequestId(restored, "toolu_persist")).toBe(true);
    restored.messages = restored.messages.filter((m) => m.role !== "permission");
    expect(applyPermissionRequest(restored, {
      ...frameBase, type: "outbound.permission_request", requestId: "toolu_persist", toolName: "Bash",
    } as OutboundPermissionRequestWire)).toBeNull();

    // A stored session without the field loads cleanly (older persisted shape).
    const legacy = makeSocket();
    const { _settledPermissionRequestIds: _dropped, ...legacyStored } = stored;
    legacy.loadStored({ ...legacyStored, _settledPermissionRequestIds: "garbage" } as unknown as typeof stored);
    expect(legacy.sessions.get(sessionId)!._settledPermissionRequestIds).toBeUndefined();
    sock.stop();
    reloaded.stop();
    legacy.stop();
  });
});

describe("ChatSocket deferred terminal error (master 自动恢复裁决,红卡延后)", () => {
  afterEach(() => {
    FakeWS.instances = [];
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  /** 起一条 master 拥有自动恢复、已 admitted 的在飞 turn,再喂一条可自动恢复的 outbound.error。 */
  function deferredErrorFixture(
    sessId: string,
    opts: { masterOwns?: boolean; earlyDecision?: boolean; snapshot?: () => Promise<unknown> } = {},
  ) {
    vi.useFakeTimers();
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    const sock = makeSocket({
      syncSession: async () => {},
      readSessionSnapshot: (opts.snapshot ?? recoveryChildRunning(sessId)) as never,
    });
    sock.setGateReady(true);
    const ws = FakeWS.instances.at(-1)!;
    ws.open();
    if (opts.masterOwns !== false) {
      ws.onmessage?.({
        data: JSON.stringify({ type: "sys.relay_ready", automaticRecoveryOwner: "master-v1" }),
      });
    }
    sock.sendMessage({ sessId, agentId: "main", text: "long task", model: "kimi-k3-ark" });
    const session = sock.sessions.get(sessId)!;
    const user = session.messages.find((m) => m.role === "user")!;
    ws.onmessage?.({ data: JSON.stringify({
      type: "outbound.ack", admitted: true, peer: { id: sessId, kind: "dm" }, clientMessageId: user.id,
    }) });
    ws.sent.length = 0;
    if (opts.earlyDecision !== undefined) ws.onmessage?.({ data: JSON.stringify({
      type: "sys.recovery_decision", peer: { id: sessId, kind: "dm" },
      sourceClientMessageId: user.id, errorCode: "model_capacity", scheduled: opts.earlyDecision,
      reason: "exhausted", attempt: 1, max: 10,
    }) });
    ws.onmessage?.({ data: JSON.stringify({
      type: "outbound.error", peer: { id: sessId, kind: "dm" }, clientMessageId: user.id,
      code: "model_capacity", message: "at capacity", frameSeq: 1, ts: Date.now(),
    }) });
    return { sock, ws, session, user };
  }

  const errorCards = (session: { messages: ChatMessage[] }) =>
    session.messages.filter((m) => m.role === "assistant" && !!m._errorCode);

  test("master owns recovery → outbound.error paints no red card, keeps in-flight with the retrying soft hint", () => {
    const { sock, session, user } = deferredErrorFixture("s-defer-soft");
    expect(errorCards(session)).toHaveLength(0);
    expect(session._sendingInFlight).toBe(true);
    expect(session._activeClientMessageId).toBe(user.id);
    expect(session._turnStatus).toMatchObject({ kind: "retrying", attempt: 1, max: 10 });
    expect(user.status).toBe("sent");
    // 兼容 [error] text final(frameSeq+1)只是终结符:不得清软状态。
    (sock as any).ws.onmessage?.({ data: JSON.stringify({
      type: "outbound.message", sessionKey: "agent:main:webchat:dm:s-defer-soft", channel: "webchat",
      peer: { id: "s-defer-soft", kind: "dm" }, clientMessageId: user.id, isFinal: true,
      frameSeq: 2, ts: Date.now(), blocks: [{ kind: "text", text: "[error] at capacity" }],
    }) });
    expect(session._sendingInFlight).toBe(true);
    expect(isRetryingTurnStatus(session._turnStatus)).toBe(true);
    expect(errorCards(session)).toHaveLength(0);
    expect(session.messages.some((m) => m.role === "assistant" && m.text.startsWith("[error]"))).toBe(false);
    sock.stop();
  });

  test("INC-20261019-RECOVERABLE-ERROR-RED-CARD: legacy recovery waits for its exact tape before painting", () => {
    const { sock, session, user } = deferredErrorFixture("s-defer-legacy", { masterOwns: false });
    expect(errorCards(session)).toHaveLength(0);
    expect(session._sendingInFlight).toBe(true);
    expect(user.status).toBe("sent");
    expect(isRetryingTurnStatus(session._turnStatus)).toBe(true);
    sock.stop();
  });

  test("INC-20261019-RECOVERABLE-ERROR-RED-CARD: declined before live error still paints one terminal card", () => {
    const { sock, session } = deferredErrorFixture("s-early-decline", { earlyDecision: false });
    expect(errorCards(session)).toHaveLength(1);
    expect(session._sendingInFlight).toBe(false);
    expect(session._deferredTerminalErrorClientMessageId).toBeUndefined();
    sock.stop();
  });

  test("INC-20261019-RECOVERABLE-ERROR-RED-CARD: scheduled before live error stays soft", () => {
    const { sock, session } = deferredErrorFixture("s-early-scheduled", { earlyDecision: true });
    expect(errorCards(session)).toHaveLength(0);
    expect(session._sendingInFlight).toBe(true);
    vi.advanceTimersByTime(60_000);
    expect(errorCards(session)).toHaveLength(0);
    sock.stop();
  });

  test("INC-20261019-RECOVERABLE-ERROR-RED-CARD: a queued new intent releases a declined legacy soft turn", async () => {
    const { sock, session, user } = deferredErrorFixture("s-legacy-next", { masterOwns: false });
    session.messages.push({ id: "m-next-intent", role: "user", text: "next", ts: Date.now(), status: "queued" });
    await (sock as any).autoRecoverTerminalTurn(session.id, user.id);
    expect(errorCards(session)).toHaveLength(1);
    expect(session._deferredTerminalErrorClientMessageId).toBeUndefined();
    expect(session._activeClientMessageId).not.toBe(user.id);
    sock.stop();
  });

  test("INC-20261019-RECOVERABLE-ERROR-RED-CARD: cold history waits for the durable job and exact empty snapshot releases terminal", () => {
    const sock = makeSocket({ syncSession: async () => {} });
    const id = "s-cold-recovery-job";
    const cmid = "m-cold-recovery-source";
    const rows: ChatMessage[] = [
      { id: cmid, role: "user", text: "finish", ts: 1, status: "error", _source: "server",
        _routing: { model: "box-api-claude-opus-5-5", teamMode: false } },
      { id: "cold-error", role: "assistant", text: "", ts: 2, _source: "server",
        _clientMessageId: cmid, _errorCode: "engine_error", _turnTapeId: "cold-tape",
        _turnTapeComplete: true, _dispatchOutcome: "error" },
    ];
    const job = { sourceClientMessageId: cmid, rootClientMessageId: cmid,
      clientMessageId: "m-cold-child", errorCode: "engine_error", mode: "checkpoint" as const, attempt: 1 };
    sock.applyServerMessages(id, "main", structuredClone(rows), true, 2, { automaticRecoveries: [job] });
    const session = sock.sessions.get(id)!;
    expect(session.messages.find((m) => m.id === "cold-error")?._errorHeldForRecovery).toBe(true);
    expect(session.messages.some((m) => m._errorCardSnapshot?.disposition === "card")).toBe(false);
    expect(session._sendingInFlight).toBe(true);
    expect(session.messages.find((message) => message.id === cmid)?.status).toBe("sent");
    const stored = sock.toStored(id)!;
    const reload = makeSocket({ syncSession: async () => {} });
    reload.loadStored(JSON.parse(JSON.stringify(stored)));
    const restored = reload.sessions.get(id)!;
    expect(restored._sendingInFlight).toBe(true);
    // An incremental page without the exact source cannot decide its outcome.
    reload.applyServerMessages(id, "main", [], false, 2, { automaticRecoveries: [] });
    expect(restored._deferredTerminalErrorClientMessageId).toBe(cmid);
    reload.applyServerMessages(id, "main", structuredClone(rows), true, 2, { automaticRecoveries: [] });
    expect(restored.messages.filter((m) => m._errorCardSnapshot?.disposition === "card")).toHaveLength(1);
    expect(restored._sendingInFlight).toBe(false);
    reload.applyServerMessages(id, "main", structuredClone(rows), true, 2, { automaticRecoveries: [] });
    expect(restored.messages.filter((m) => m._errorCardSnapshot?.disposition === "card")).toHaveLength(1);
    sock.stop(); reload.stop();
  });

  test("INC-20261019-RECOVERABLE-ERROR-RED-CARD: visible phase A is not a negative recovery decision", () => {
    const sock = makeSocket({ syncSession: async () => {} });
    const id = "s-phase-a-recovery";
    const cmid = "m-phase-a-recovery";
    const rows = [
      { id: cmid, role: "user", text: "finish", ts: 1, status: "error", _source: "server" },
      { id: "phase-a-error", role: "assistant", text: "", ts: 2, _source: "server",
        _clientMessageId: cmid, _errorCode: "engine_error", _turnTapeId: "phase-a-tape",
        _turnTapeComplete: true, _dispatchOutcome: "error", _automaticRecoveryDecisionPending: true },
    ] as ChatMessage[];
    sock.applyServerMessages(id, "main", structuredClone(rows), true, 2, { automaticRecoveries: [] });
    const session = sock.sessions.get(id)!;
    expect(session.messages.filter((message) => message._errorCardSnapshot?.disposition === "card")).toHaveLength(0);
    expect(session.messages.find((message) => message.id === "phase-a-error")?._errorHeldForRecovery).toBe(true);
    expect(isRetryingTurnStatus(session._turnStatus)).toBe(true);
    expect(session._sendingInFlight).toBe(true);
    sock.applyServerMessages(id, "main", structuredClone(rows), true, 2, { automaticRecoveries: [] });
    expect(session.messages.filter((message) => message._errorCardSnapshot?.disposition === "card")).toHaveLength(0);
    const finalized = rows.map((row) => ({ ...row, _automaticRecoveryDecisionPending: false }));
    sock.applyServerMessages(id, "main", finalized, true, 3, { automaticRecoveries: [] });
    expect(session.messages.filter((message) => message._errorCardSnapshot?.disposition === "card")).toHaveLength(1);
    expect(session.messages.find((message) => message.id === "phase-a-error")?._errorHeldForRecovery).toBeUndefined();
    expect(session._sendingInFlight).toBe(false);
    sock.stop();
  });

  test("INC-20261019-RECOVERABLE-ERROR-RED-CARD: explicit pre-run rejection is terminal without a recovery tape", () => {
    const { sock, ws, session, user } = deferredErrorFixture("s-pre-run-terminal", { masterOwns: false });
    ws.onmessage?.({ data: JSON.stringify({
      type: "outbound.error", peer: { id: session.id, kind: "dm" },
      code: "upstream_failed", message: "模型服务暂时不可用", recoveryDisposition: "terminal",
      frameSeq: 2, ts: Date.now(),
    }) });
    expect(errorCards(session)).toHaveLength(1);
    expect(session._sendingInFlight).toBe(false);
    expect(session._deferredTerminalErrorClientMessageId).toBeUndefined();
    expect(sock.toStored(session.id)?._deferredTerminalErrorPaint).toBeUndefined();
    vi.advanceTimersByTime(60_000);
    expect(session._sendingInFlight).toBe(false);
    expect(session._activeClientMessageId).not.toBe(user.id);
    sock.stop();
  });

  test("INC-20261019-RECOVERABLE-ERROR-RED-CARD: a failed authority read stays soft and reads again", async () => {
    const { sock, session, user } = deferredErrorFixture("s-legacy-read-fail", { masterOwns: false });
    const sync = vi.fn(async () => false);
    (sock as any).deps.syncSession = sync;
    await (sock as any).autoRecoverTerminalTurn(session.id, user.id);
    await vi.advanceTimersByTimeAsync(8_000);
    expect(sync.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(session._sendingInFlight).toBe(true);
    expect(errorCards(session)).toHaveLength(0);
    sock.stop();
  });

  test("INC-20261019-RECOVERABLE-ERROR-RED-CARD: Stop with a queued new prompt never materializes the source error", async () => {
    const { sock, session, user } = deferredErrorFixture("s-legacy-stop-queue", { masterOwns: false });
    sock.sendMessage({ sessId: session.id, agentId: "main", text: "next task", model: "kimi-k3-ark" });
    sock.stopTurn(session.id);
    await (sock as any).autoRecoverTerminalTurn(session.id, user.id);
    expect(session._cancelledAutomaticRecoveryIds?.[user.id]).toBe(true);
    expect(errorCards(session)).toHaveLength(0);
    sock.stop();
  });

  test("INC-20261019-RECOVERABLE-ERROR-RED-CARD: exact clean completion settles a deferred source", () => {
    const { sock, session, user } = deferredErrorFixture("s-defer-clean");
    sock.applyServerMessages(session.id, "main", [
      { ...user, status: "replied", _source: "server" },
      { id: "clean-final", role: "assistant", text: "done", ts: Date.now(), _source: "server",
        _clientMessageId: user.id, _turnTapeId: "clean-tape", _turnTapeComplete: true, _dispatchOutcome: "completed" },
    ], true, 2, { automaticRecoveries: [] });
    expect(session._sendingInFlight).toBe(false);
    expect(session._deferredTerminalErrorClientMessageId).toBeUndefined();
    expect(errorCards(session)).toHaveLength(0);
    sock.stop();
  });

  test.each(["stop", "master"] as const)("OCV5-1215: %s during a legacy retry cancels the pending browser dispatch", async (action) => {
    const { sock, ws, session, user } = deferredErrorFixture("s-legacy-fence", { masterOwns: false });
    user._source = "server";
    session.messages.push({ id: "err-old", role: "assistant", text: "", ts: Date.now(),
      _source: "server", _clientMessageId: user.id, _errorCode: "model_capacity", _turnTapeId: "old-tape" });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(session._turnStatus).toMatchObject({ retryStatus: { state: "scheduled", attempt: 1, maxAttempts: 5 } });
    if (action === "stop") sock.stopTurn(session.id);
    else ws.onmessage?.({ data: JSON.stringify({ type: "sys.relay_ready", automaticRecoveryOwner: "master-v1" }) });
    await vi.advanceTimersByTimeAsync(31_000);
    expect(ws.sent.some(raw => JSON.parse(raw).type === "inbound.message")).toBe(false);
    sock.stop();
  });

  test("OCV5-1215: no browser resend or premature error during the server wait; Stop fences the root", () => {
    const { sock, ws, session, user } = deferredErrorFixture("s-retry-deadline");
    const retryAt = Date.now() + 30_000;
    const sends = () => ws.sent.filter(raw => JSON.parse(raw).type === "inbound.message").length;
    const initial = sends();
    ws.onmessage?.({ data: JSON.stringify({
      type: "sys.recovery_decision", peer: { id: session.id, kind: "dm" },
      sourceClientMessageId: user.id, errorCode: "rate_limited", scheduled: true,
      rootClientMessageId: user.id, mode: "checkpoint", attempt: 1, max: 10,
      retryStatus: { state: "scheduled", attempt: 1, maxAttempts: 5, retryAt },
    }) });
    expect(session._automaticRetryStatus?.status).toMatchObject({ retryAt, maxAttempts: 5 });
    vi.advanceTimersByTime(31_000);
    expect(session._sendingInFlight).toBe(true);
    expect(errorCards(session)).toHaveLength(0);
    expect(sends()).toBe(initial);
    sock.stopTurn(session.id);
    vi.advanceTimersByTime(60_000);
    expect(session._sendingInFlight).toBe(false);
    expect(session._cancelledAutomaticRecoveryIds?.[user.id]).toBe(true);
    expect(sends()).toBe(initial);
    sock.stop();
  });

  test("sys.recovery_decision{scheduled:true} refines the attempt and extends the grace; ack adoption discards the deferred card", () => {
    const { sock, ws, session, user } = deferredErrorFixture("s-defer-sched");
    ws.onmessage?.({ data: JSON.stringify({
      type: "sys.recovery_decision", peer: { id: "s-defer-sched", kind: "dm" },
      sourceClientMessageId: user.id, errorCode: "model_capacity", scheduled: true,
      rootClientMessageId: user.id, mode: "checkpoint", attempt: 3, max: 10,
    }) });
    expect(session._turnStatus).toMatchObject({ kind: "retrying", attempt: 3 });
    // 决策宽限(20s)过去后仍在等 ack 领养(30s):不物化。
    vi.advanceTimersByTime(25_000);
    expect(errorCards(session)).toHaveLength(0);
    expect(session._sendingInFlight).toBe(true);

    ws.onmessage?.({ data: JSON.stringify({
      type: "outbound.ack", admitted: true, peer: { id: "s-defer-sched", kind: "dm" },
      clientMessageId: "m-recover-sched1",
      recovery: {
        automatic: true, mode: "checkpoint", sourceClientMessageId: user.id, rootClientMessageId: user.id,
        attempt: 3, max: 10, agentId: "main", model: "kimi-k3-ark",
      },
    }) });
    expect(session._activeClientMessageId).toBe("m-recover-sched1");
    expect(session._sendingInFlight).toBe(true);
    expect(session._deferredTerminalErrorClientMessageId).toBeUndefined();
    expect(session.messages.at(-1)).toMatchObject({ id: "m-recover-sched1", _automaticRecovery: true });
    // 领养后即便所有宽限耗尽也不再补红卡。
    vi.advanceTimersByTime(60_000);
    expect(errorCards(session)).toHaveLength(0);
    sock.stop();
  });

  test("OCV5-1177: full history sync arriving after WS recovery adoption keeps recovery child and holds source error", () => {
    const { sock, ws, session, user } = deferredErrorFixture("s-defer-full-race");
    ws.onmessage?.({ data: JSON.stringify({
      type: "outbound.ack", admitted: true, peer: { id: "s-defer-full-race", kind: "dm" },
      clientMessageId: "m-recover-race1",
      recovery: {
        automatic: true, mode: "replay", sourceClientMessageId: user.id, rootClientMessageId: user.id,
        attempt: 1, max: 10, agentId: "main", model: "antigravity-gemini-4-carbon",
      },
    }) });
    expect(session._activeClientMessageId).toBe("m-recover-race1");
    expect(session._deferredTerminalErrorClientMessageId).toBeUndefined();

    // Slightly older full sync (triggered by pre-error final) arrives with deletionAuthority (serverUpdatedAt)
    // and without m-recover-race1 in msgs.
    const now = Date.now();
    sock.applyServerMessages(
      "s-defer-full-race",
      "main",
      [
        { id: user.id, role: "user", text: user.text, ts: user.ts, status: "error", _source: "server", _orderSeq: 1 },
        {
          id: "srv-err-race", role: "assistant", text: "", ts: now - 50, _source: "server", _orderSeq: 2,
          _clientMessageId: user.id, _errorCode: "engine_error", _turnTapeId: "tape-race",
          _turnTapeComplete: true, _dispatchOutcome: "error",
        },
      ],
      true,
      2,
      { serverUpdatedAt: now, automaticRecoveries: [] },
    );

    expect(session.messages.some((m) => m.id === "m-recover-race1" && m._automaticRecovery === true)).toBe(true);
    const errRow = session.messages.find((m) => m.id === "srv-err-race");
    expect(errRow?._errorCardSnapshot).toBeUndefined();
    expect(errRow?._errorHeldForRecovery).toBe(true);
    expect(session.messages.some((m) => m._errorCardSnapshot?.disposition === "card")).toBe(false);
    expect(session.messages.find((m) => m.id === user.id)?.status).toBe("sent");
    expect(session._sendingInFlight).toBe(true);
    expect(session._activeClientMessageId).toBe("m-recover-race1");
    sock.stop();
  });

  test("OCV5-1177: full sync with openDispatch on recovery child and active automaticRecoveries holds source error even without child row", () => {
    const sock = makeSocket({ syncSession: async () => {} });
    const id = "s-open-recovery-race";
    const srcCmid = "m-open-src";
    const childCmid = "m-recover-open1";
    const now = Date.now();
    sock.applyServerMessages(
      id,
      "main",
      [
        { id: srcCmid, role: "user", text: "hi", ts: now - 200, status: "error", _source: "server", _orderSeq: 1 },
        {
          id: "srv-err-open", role: "assistant", text: "", ts: now - 100, _source: "server", _orderSeq: 2,
          _clientMessageId: srcCmid, _errorCode: "engine_error", _turnTapeId: "tape-open",
          _turnTapeComplete: true, _dispatchOutcome: "error",
        },
      ],
      true,
      2,
      {
        serverUpdatedAt: now,
        openDispatch: { dispatchId: "disp-open-1", clientMessageId: childCmid, status: "accepted", acceptedAt: now - 20 },
        automaticRecoveries: [{
          sourceClientMessageId: srcCmid,
          rootClientMessageId: srcCmid,
          clientMessageId: childCmid,
          errorCode: "engine_error",
          mode: "replay",
          attempt: 1,
          retryStatus: {
            state: "running",
            attempt: 1,
            maxAttempts: 3,
            message: "正在自动重试（1/3）",
            actions: ["wait"],
          },
        }],
      },
    );

    const session = sock.sessions.get(id)!;
    const errRow = session.messages.find((m) => m.id === "srv-err-open");
    expect(errRow?._errorCardSnapshot).toBeUndefined();
    expect(errRow?._errorHeldForRecovery).toBe(true);
    expect(session.messages.some((m) => m._errorCardSnapshot?.disposition === "card")).toBe(false);
    expect(session.messages.find((m) => m.id === srcCmid)?.status).toBe("sent");
    expect(session._sendingInFlight).toBe(true);
    expect(session._activeClientMessageId).toBe(childCmid);
    expect(session._automaticRetryStatus?.status).toMatchObject({ state: "running", attempt: 1, maxAttempts: 3 });
    sock.stop();
  });

  test("sys.recovery_decision{scheduled:false} materializes the red card through the same painter", () => {
    const { sock, ws, session, user } = deferredErrorFixture("s-defer-decline");
    ws.onmessage?.({ data: JSON.stringify({
      type: "sys.recovery_decision", peer: { id: "s-defer-decline", kind: "dm" },
      sourceClientMessageId: user.id, errorCode: "model_capacity", scheduled: false, reason: "exhausted",
    }) });
    const cards = errorCards(session);
    expect(cards).toHaveLength(1);
    expect(cards[0]).toMatchObject({ _errorCode: "model_capacity", _clientMessageId: user.id });
    expect(session._sendingInFlight).toBe(false);
    expect(session._activeClientMessageId).toBeUndefined();
    expect(session._turnStatus).toBeFalsy();
    expect(user.status).toBe("error");
    expect(session._deferredTerminalErrorClientMessageId).toBeUndefined();
    // 幂等:同一裁决重复到达不叠卡。
    ws.onmessage?.({ data: JSON.stringify({
      type: "sys.recovery_decision", peer: { id: "s-defer-decline", kind: "dm" },
      sourceClientMessageId: user.id, errorCode: "model_capacity", scheduled: false, reason: "exhausted",
    }) });
    expect(errorCards(session)).toHaveLength(1);
    sock.stop();
  });

  test("no decision within the grace window does not materialize an error card", () => {
    const { sock, session } = deferredErrorFixture("s-defer-timeout");
    vi.advanceTimersByTime(19_999);
    expect(errorCards(session)).toHaveLength(0);
    expect(session._sendingInFlight).toBe(true);
    vi.advanceTimersByTime(60_000);
    expect(errorCards(session)).toHaveLength(0);
    expect(session._sendingInFlight).toBe(true);
    sock.stop();
  });

  test("OD1: grace timeout with no recovery running on the server paints the card once and ends 重试中", async () => {
    const { sock, session } = deferredErrorFixture("s-defer-timeout-none", {
      snapshot: async () => JSON.parse(sessionSnapshotFrame("s-defer-timeout-none", {})).snapshot,
    });
    await vi.advanceTimersByTimeAsync(20_000);
    await snapshotFlush();
    expect(errorCards(session)).toHaveLength(1);
    expect(session._sendingInFlight).toBe(false);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(errorCards(session)).toHaveLength(1);
    sock.stop();
  });

  test("recoverySkipped ack for the deferred lineage lands the red card before the skip notice", () => {
    const { sock, ws, session, user } = deferredErrorFixture("s-defer-skip");
    ws.onmessage?.({ data: JSON.stringify({
      type: "outbound.ack", admitted: false, recoverySkipped: true, recoverySkippedReason: "stale_tape",
      peer: { id: "s-defer-skip", kind: "dm" }, clientMessageId: "m-recover-skip1",
      sourceClientMessageId: user.id,
    }) });
    expect(errorCards(session)).toHaveLength(1);
    expect(session._sendingInFlight).toBe(false);
    sock.stop();
  });

  test("user Stop during the soft state fences the lineage without painting an error card", () => {
    const { sock, ws, session, user } = deferredErrorFixture("s-defer-stop");
    sock.stopTurn("s-defer-stop");
    expect(errorCards(session)).toHaveLength(0);
    expect(session._sendingInFlight).toBe(false);
    expect(session._stopSettlement).toBeUndefined();
    expect(session._recoveryStatus).toEqual({ kind: "completed" });
    expect(session._cancelledAutomaticRecoveryIds?.[user.id]).toBe(true);
    expect(sock.isSessionBusy("s-defer-stop")).toBe(false);
    // 围栏 stop 控制确实上送 master(取消已入队的恢复子轮)。
    const stops = ws.sent.map((raw) => JSON.parse(raw)).filter((f) => f.type === "inbound.control.stop");
    expect(stops).toHaveLength(1);
    expect(stops[0]).toMatchObject({ clientMessageId: user.id, peer: { id: "s-defer-stop", kind: "dm" } });
    // 围栏 stop 的回执不改 UI 状态(不清任何发送态、不进入停止态)。
    ws.onmessage?.({ data: JSON.stringify({
      type: "outbound.control.receipt", controlId: stops[0].controlId, controlKind: "stop",
      status: "persisted", peer: { id: "s-defer-stop", kind: "dm" }, clientMessageId: user.id,
    }) });
    expect(session._recoveryStatus).toEqual({ kind: "completed" });
    ws.onmessage?.({ data: JSON.stringify({
      type: "outbound.control.receipt", controlId: stops[0].controlId, controlKind: "stop",
      status: "terminal", peer: { id: "s-defer-stop", kind: "dm" }, clientMessageId: user.id,
    }) });
    expect(session._sendingInFlight).toBe(false);

    // master 在 stop 落库前已发出的 ack 领养:不得重新拉回 in-flight。
    ws.onmessage?.({ data: JSON.stringify({
      type: "outbound.ack", admitted: true, peer: { id: "s-defer-stop", kind: "dm" },
      clientMessageId: "m-recover-stop1",
      recovery: {
        automatic: true, mode: "checkpoint", sourceClientMessageId: user.id, rootClientMessageId: user.id,
        attempt: 1, max: 10, agentId: "main",
      },
    }) });
    expect(session._sendingInFlight).toBe(false);
    expect(session.messages.some((m) => m.id === "m-recover-stop1")).toBe(false);
    // 后续的 scheduled 裁决同样无效(无 pending,且本轮不在飞)。
    ws.onmessage?.({ data: JSON.stringify({
      type: "sys.recovery_decision", peer: { id: "s-defer-stop", kind: "dm" },
      sourceClientMessageId: user.id, errorCode: "model_capacity", scheduled: true,
      rootClientMessageId: user.id, mode: "checkpoint", attempt: 1, max: 10,
    }) });
    expect(session._sendingInFlight).toBe(false);
    expect(errorCards(session)).toHaveLength(0);
    sock.stop();
  });

  test("a fence-only stop survives reload without resurrecting in-flight / stopping state", () => {
    const { sock, session, user } = deferredErrorFixture("s-defer-fence-reload");
    // 让控制停在 queued(未发出)以便被持久化后重放。
    (sock as any).ws.readyState = 0;
    sock.stopTurn("s-defer-fence-reload");
    const stored = sock.toStored("s-defer-fence-reload")!;
    const controls = (sock as any).controlQueue.filter((c: { sessId: string }) => c.sessId === "s-defer-fence-reload");
    expect(controls).toHaveLength(1);
    expect(controls[0].fenceOnly).toBe(true);
    const reloaded = makeSocket();
    reloaded.loadStored({ ...stored, _pendingControls: controls.map((c: object) => ({ ...c, status: "queued" })) });
    const restored = reloaded.sessions.get("s-defer-fence-reload")!;
    expect(restored._sendingInFlight).toBeFalsy();
    expect(restored._stopSettlement).toBeUndefined();
    expect(restored._recoveryStatus?.kind).not.toBe("stopping");
    expect(restored._cancelledAutomaticRecoveryIds?.[user.id]).toBe(true);
    expect(session._sendingInFlight).toBe(false);
    sock.stop();
    reloaded.stop();
  });
});

describe("ChatSocket problem card reporting", () => {
  afterEach(() => {
    FakeWS.instances = [];
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  type ProblemCardCall = {
    sessionId: string;
    rootCmid: string;
    code: string;
    outcome: string;
    path: string;
    presentation: string;
    reason?: string;
    attempts?: number;
    traceId?: string;
  };

  function problemCardFixture(
    sessId: string,
    opts: { masterOwns?: boolean; code?: string; snapshot?: () => Promise<unknown> } = {},
  ) {
    const reports: ProblemCardCall[] = [];
    vi.useFakeTimers();
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    const sock = makeSocket({
      syncSession: async () => {},
      reportProblemCard: (p) => { reports.push({ ...p }); },
      readSessionSnapshot: (opts.snapshot ?? recoveryChildRunning(sessId)) as never,
    });
    sock.setGateReady(true);
    const ws = FakeWS.instances.at(-1)!;
    ws.open();
    if (opts.masterOwns !== false) {
      ws.onmessage?.({
        data: JSON.stringify({ type: "sys.relay_ready", automaticRecoveryOwner: "master-v1" }),
      });
    }
    sock.sendMessage({ sessId, agentId: "main", text: "long task", model: "kimi-k3-ark" });
    const session = sock.sessions.get(sessId)!;
    const user = session.messages.find((m) => m.role === "user")!;
    ws.onmessage?.({ data: JSON.stringify({
      type: "outbound.ack", admitted: true, peer: { id: sessId, kind: "dm" }, clientMessageId: user.id,
    }) });
    ws.sent.length = 0;
    ws.onmessage?.({ data: JSON.stringify({
      type: "outbound.error", peer: { id: sessId, kind: "dm" }, clientMessageId: user.id,
      code: opts.code ?? "upstream_failed", message: "boom", frameSeq: 1, ts: Date.now(),
    }) });
    return { sock, ws, session, user, reports };
  }

  test("legacy owner reports one pending/deferred/soft until the exact recovery decision", () => {
    const { sock, user, reports } = problemCardFixture("s-pc-legacy", { masterOwns: false });
    expect(reports).toHaveLength(1);
    expect(reports[0]).toMatchObject({
      sessionId: "s-pc-legacy",
      rootCmid: user.id,
      code: "upstream_failed",
      outcome: "pending",
      path: "deferred",
      presentation: "soft",
    });
    sock.stop();
  });

  test("recoverable capacity uses the same pending soft presentation", () => {
    const { sock, reports } = problemCardFixture("s-pc-yellow", { masterOwns: false, code: "model_capacity" });
    expect(reports).toHaveLength(1);
    expect(reports[0]).toMatchObject({
      code: "model_capacity",
      outcome: "pending",
      path: "deferred",
      presentation: "soft",
    });
    sock.stop();
  });

  test("master-owner recoverable code pending/deferred then recovered on clean child final", () => {
    const { sock, ws, session, user, reports } = problemCardFixture("s-pc-recover", { code: "model_capacity" });
    expect(reports).toHaveLength(1);
    expect(reports[0]).toMatchObject({
      outcome: "pending",
      path: "deferred",
      presentation: "soft",
      rootCmid: user.id,
      code: "model_capacity",
      attempts: 1,
    });
    ws.onmessage?.({ data: JSON.stringify({
      type: "sys.recovery_decision", peer: { id: "s-pc-recover", kind: "dm" },
      sourceClientMessageId: user.id, errorCode: "model_capacity", scheduled: true,
      rootClientMessageId: user.id, mode: "checkpoint", attempt: 1, max: 10,
    }) });
    ws.onmessage?.({ data: JSON.stringify({
      type: "outbound.ack", admitted: true, peer: { id: "s-pc-recover", kind: "dm" },
      clientMessageId: "m-recover-pc1",
      recovery: {
        automatic: true, mode: "checkpoint", sourceClientMessageId: user.id, rootClientMessageId: user.id,
        attempt: 1, max: 10, agentId: "main", model: "kimi-k3-ark",
      },
    }) });
    expect(session.messages.at(-1)).toMatchObject({ id: "m-recover-pc1", _automaticRecovery: true });
    ws.onmessage?.({ data: JSON.stringify({
      type: "outbound.message", sessionKey: "agent:main:webchat:dm:s-pc-recover", channel: "webchat",
      peer: { id: "s-pc-recover", kind: "dm" }, clientMessageId: "m-recover-pc1", isFinal: true,
      frameSeq: 2, ts: Date.now(), blocks: [{ kind: "text", text: "recovered answer" }],
    }) });
    expect(reports.map((r) => `${r.outcome}/${r.path}`)).toEqual([
      "pending/deferred",
      "recovered/recovery_adopted",
    ]);
    expect(reports[1]).toMatchObject({
      rootCmid: user.id,
      code: "model_capacity",
      presentation: "soft",
      attempts: 1,
    });
    sock.stop();
  });

  test("decision_declined reports reason and does not also report decision_timeout", () => {
    const { sock, ws, reports } = problemCardFixture("s-pc-decline");
    ws.onmessage?.({ data: JSON.stringify({
      type: "sys.recovery_decision", peer: { id: "s-pc-decline", kind: "dm" },
      sourceClientMessageId: reports[0]?.rootCmid, errorCode: "upstream_failed",
      scheduled: false, reason: "checkpoint_unsafe",
    }) });
    expect(reports.filter((r) => r.outcome === "failed")).toEqual([
      expect.objectContaining({
        path: "decision_declined",
        reason: "checkpoint_unsafe",
        presentation: "red",
      }),
    ]);
    vi.advanceTimersByTime(60_000);
    expect(reports.filter((r) => r.path === "decision_timeout")).toHaveLength(0);
    sock.stop();
  });

  test("20s grace timeout does not report a failed card", () => {
    const { sock, reports } = problemCardFixture("s-pc-dtimeout");
    vi.advanceTimersByTime(19_999);
    expect(reports.filter((r) => r.outcome === "failed")).toHaveLength(0);
    vi.advanceTimersByTime(60_000);
    expect(reports.filter((r) => r.outcome === "failed")).toHaveLength(0);
    expect(reports.filter((r) => r.path === "decision_timeout")).toHaveLength(0);
    sock.stop();
  });

  test("OD1: grace timeout with no recovery on the server reports failed/decision_timeout once", async () => {
    const { sock, reports } = problemCardFixture("s-pc-dtimeout-none", {
      snapshot: async () => JSON.parse(sessionSnapshotFrame("s-pc-dtimeout-none", {})).snapshot,
    });
    await vi.advanceTimersByTimeAsync(20_000);
    await snapshotFlush();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(reports.filter((r) => r.outcome === "failed").map((r) => r.path)).toEqual(["decision_timeout"]);
    sock.stop();
  });

  test("scheduled:true then 30s without ack does not report a failed card", () => {
    const { sock, ws, user, reports } = problemCardFixture("s-pc-atimeout");
    ws.onmessage?.({ data: JSON.stringify({
      type: "sys.recovery_decision", peer: { id: "s-pc-atimeout", kind: "dm" },
      sourceClientMessageId: user.id, errorCode: "upstream_failed", scheduled: true,
      rootClientMessageId: user.id, mode: "checkpoint", attempt: 1, max: 10,
    }) });
    vi.advanceTimersByTime(29_999);
    expect(reports.filter((r) => r.outcome === "failed")).toHaveLength(0);
    vi.advanceTimersByTime(60_000);
    expect(reports.filter((r) => r.outcome === "failed")).toHaveLength(0);
    expect(reports.filter((r) => r.path === "adoption_timeout")).toHaveLength(0);
    sock.stop();
  });

  test("recoverySkipped ack reports failed/recovery_skipped", () => {
    const { sock, ws, user, reports } = problemCardFixture("s-pc-skip");
    ws.onmessage?.({ data: JSON.stringify({
      type: "outbound.ack", admitted: false, recoverySkipped: true, recoverySkippedReason: "stale_tape",
      peer: { id: "s-pc-skip", kind: "dm" }, clientMessageId: "m-recover-skip-pc",
      sourceClientMessageId: user.id,
    }) });
    expect(reports.filter((r) => r.outcome === "failed")).toEqual([
      expect.objectContaining({ path: "recovery_skipped" }),
    ]);
    sock.stop();
  });

  test("soft-state Stop reports only cancelled/stop_fenced", () => {
    const { sock, reports } = problemCardFixture("s-pc-stop");
    sock.stopTurn("s-pc-stop");
    expect(reports.map((r) => `${r.outcome}/${r.path}`)).toEqual([
      "pending/deferred",
      "cancelled/stop_fenced",
    ]);
    expect(reports.some((r) => r.outcome === "failed")).toBe(false);
    sock.stop();
  });

  test("same key reports once; different paths each report once", () => {
    const { sock, ws, session, user, reports } = problemCardFixture("s-pc-dedupe", { masterOwns: false });
    ws.onmessage?.({ data: JSON.stringify({
      type: "outbound.error", peer: { id: "s-pc-dedupe", kind: "dm" }, clientMessageId: user.id,
      code: "upstream_failed", message: "boom again", frameSeq: 2, ts: Date.now(),
    }) });
    expect(reports.filter((r) => r.path === "deferred")).toHaveLength(1);
    expect(reports.some((r) => r.outcome === "failed")).toBe(false);
    sock.stop();

    const second = problemCardFixture("s-pc-paths");
    vi.advanceTimersByTime(20_000);
    expect(second.reports.map((r) => `${r.outcome}/${r.path}`)).toEqual([
      "pending/deferred",
    ]);
    second.sock.stop();
    expect(session.id).toBe("s-pc-dedupe");
  });

  test("stopped / user_cancelled / REPORT_EXEMPT codes are not reported", () => {
    const stopped = problemCardFixture("s-pc-stopped", { masterOwns: false, code: "stopped" });
    expect(stopped.reports).toHaveLength(0);
    stopped.sock.stop();

    const exempt = problemCardFixture("s-pc-exempt", { masterOwns: false, code: "insufficient_credits" });
    expect(exempt.reports).toHaveLength(0);
    exempt.sock.stop();

    vi.useFakeTimers();
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    const reports: ProblemCardCall[] = [];
    const sock = makeSocket({
      syncSession: async () => {},
      reportProblemCard: (p) => { reports.push({ ...p }); },
    });
    sock.setGateReady(true);
    const ws = FakeWS.instances.at(-1)!;
    ws.open();
    sock.sendMessage({ sessId: "s-pc-uc", agentId: "main", text: "hi", model: "kimi-k3-ark" });
    const session = sock.sessions.get("s-pc-uc")!;
    const user = session.messages.find((m) => m.role === "user")!;
    ws.onmessage?.({ data: JSON.stringify({
      type: "outbound.ack", admitted: true, peer: { id: "s-pc-uc", kind: "dm" }, clientMessageId: user.id,
    }) });
    ws.onmessage?.({ data: JSON.stringify({
      type: "outbound.error", peer: { id: "s-pc-uc", kind: "dm" }, clientMessageId: user.id,
      code: "upstream_failed", detail: "本轮已由用户停止。", message: "cancelled", frameSeq: 1, ts: Date.now(),
    }) });
    expect(reports).toHaveLength(0);
    sock.stop();
  });

  test("historical hydration with an error card does not report", () => {
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    const reports: ProblemCardCall[] = [];
    const sock = makeSocket({ reportProblemCard: (p) => { reports.push({ ...p }); } });
    sock.applyServerMessages("s-pc-hydrate", "main", [
      {
        id: "u-hist", role: "user", text: "q", ts: 1, status: "error",
        _source: "server", _seq: 1, _orderSeq: 1,
      },
      {
        id: "a-hist", role: "assistant", text: "err", ts: 2,
        _errorCode: "upstream_failed", _clientMessageId: "u-hist",
        _source: "server", _seq: 2, _orderSeq: 2,
      },
    ] as ChatMessage[], true, 2);
    expect(reports).toHaveLength(0);
    sock.stop();
  });

  test("paintDeferredTerminalError early-return on adopted lineage does not report failed", () => {
    const { sock, session, user, reports } = problemCardFixture("s-pc-adopted");
    session.messages.push({
      id: "m-recover-already",
      role: "user",
      text: "retry",
      ts: Date.now(),
      _automaticRecovery: true,
      _recoveryOfClientMessageId: user.id,
    } as ChatMessage);
    vi.advanceTimersByTime(20_000);
    expect(reports.filter((r) => r.outcome === "failed")).toHaveLength(0);
    expect(reports.map((r) => `${r.outcome}/${r.path}`)).toEqual(["pending/deferred"]);
    sock.stop();
  });

  test("problemCardPresentation matches cards.tsx errorTone mapping", () => {
    expect(problemCardPresentation("model_capacity", false)).toBe("yellow");
    expect(problemCardPresentation("upstream_failed", false)).toBe("red");
    expect(problemCardPresentation("upstream_failed", true)).toBe("yellow");
    expect(problemCardPresentation("insufficient_credits", false)).toBe("yellow");
    expect(problemCardPresentation("unknown_code_xyz", false)).toBe("red");
  });
});

describe("ChatSocket 1008 auth recovery", () => {
  afterEach(() => {
    FakeWS.instances = [];
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  test("transient refresh keeps auth, retries while disconnected, then reconnects on success", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    let token = "expired-token";
    const expired = vi.fn();
    const silentRefresh = vi
      .fn<ChatSocketDeps["silentRefresh"]>()
      .mockResolvedValueOnce({ kind: "transient", epoch: 7, retryAfterMs: 500 })
      .mockImplementationOnce(async () => {
        token = "fresh-token";
        return { kind: "success", epoch: 7, result: { accessToken: token, accessExp: 999, remember: true } };
      });
    const sock = makeSocket({
      getToken: () => token,
      getAuthEpoch: () => 7,
      silentRefresh,
      onAuthExpired: expired,
    });
    sock.setGateReady(true);
    const first = FakeWS.instances.at(-1)!;
    first.readyState = 3;
    first.onclose?.({ code: 1008, reason: "expired" });
    await Promise.resolve();

    expect(expired).not.toHaveBeenCalled();
    expect(FakeWS.instances).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(500);
    expect(silentRefresh).toHaveBeenCalledTimes(2);
    expect(expired).not.toHaveBeenCalled();
    expect(FakeWS.instances).toHaveLength(2);
    expect(FakeWS.instances[1].protocols).toEqual(["bearer", "fresh-token"]);
    sock.stop();
  });

  test("explicit invalid refresh tears auth down exactly once", async () => {
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    const expired = vi.fn();
    const sock = makeSocket({
      getAuthEpoch: () => 3,
      silentRefresh: async () => ({ kind: "invalid", epoch: 3 }),
      onAuthExpired: expired,
    });
    sock.setGateReady(true);
    const ws = FakeWS.instances.at(-1)!;
    ws.readyState = 3;
    ws.onclose?.({ code: 1008, reason: "expired" });
    await Promise.resolve();
    await Promise.resolve();

    expect(expired).toHaveBeenCalledTimes(1);
    expect(expired).toHaveBeenCalledWith(3);
    expect(FakeWS.instances).toHaveLength(1);
    sock.stop();
  });

  test("stop cancels a scheduled transient auth retry", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    const silentRefresh = vi.fn(async (epoch: number) => ({ kind: "transient" as const, epoch, retryAfterMs: 500 }));
    const sock = makeSocket({ getAuthEpoch: () => 2, silentRefresh });
    sock.setGateReady(true);
    const ws = FakeWS.instances.at(-1)!;
    ws.readyState = 3;
    ws.onclose?.({ code: 1008, reason: "expired" });
    await Promise.resolve();
    sock.stop();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(silentRefresh).toHaveBeenCalledTimes(1);
  });
});

describe("ChatSocket GoalState reconnect recovery", () => {
  afterEach(() => {
    FakeWS.instances = [];
    vi.unstubAllGlobals();
  });

  test("every successful socket open refreshes the selected PG goal authority", async () => {
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    const syncGoalState = vi.fn<NonNullable<ChatSocketDeps["syncGoalState"]>>();
    const sock = makeSocket({ syncGoalState });
    sock.ensureSession("s-goal-reconnect", "main");
    sock.setActiveSession("s-goal-reconnect");
    sock.setGateReady(true);
    FakeWS.instances.at(-1)!.open();
    await Promise.resolve();
    expect(syncGoalState).toHaveBeenCalledTimes(1);
    expect(syncGoalState).toHaveBeenCalledWith("s-goal-reconnect");
    sock.stop();
  });
});

describe("ChatSocket safeWsSend backpressure (§2) + offline enqueue (§10)", () => {
  afterEach(() => {
    FakeWS.instances = [];
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  test("exact payload is durably journaled before physical send and cleared only by admitted ACK", async () => {
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    let releaseFirst!: () => void;
    const firstCommit = new Promise<void>((resolve) => { releaseFirst = resolve; });
    const persistPendingDispatch = vi.fn()
      .mockImplementationOnce(() => firstCommit)
      .mockResolvedValue(undefined);
    const deletePendingDispatch = vi.fn().mockResolvedValue(undefined);
    const sock = makeSocket({ persistPendingDispatch, deletePendingDispatch });
    sock.setGateReady(true);
    const ws = FakeWS.instances.at(-1)!;
    ws.open();

    sock.sendMessage({ sessId: "s1", agentId: "main", text: "must survive reload" });
    const user = sock.sessions.get("s1")!.messages.find((message) => message.role === "user")!;
    expect(persistPendingDispatch).toHaveBeenCalledWith(
      "s1",
      expect.objectContaining({ msgId: user.id, payload: expect.objectContaining({ clientMessageId: user.id }) }),
    );
    expect(ws.sent.some((raw) => JSON.parse(raw).type === "inbound.message")).toBe(false);

    releaseFirst();
    await vi.waitFor(() => expect(ws.sent.some((raw) => {
      const frame = JSON.parse(raw);
      return frame.type === "inbound.message" && frame.clientMessageId === user.id;
    })).toBe(true));
    expect(user.status).toBe("sending");
    expect(sock.sessions.get("s1")?._sendingInFlight).toBe(true);

    ws.onmessage?.({ data: JSON.stringify({
      type: "outbound.ack",
      admitted: true,
      peer: { id: "s1", kind: "dm" },
      clientMessageId: user.id,
    }) });
    expect(deletePendingDispatch).toHaveBeenCalledWith(
      "s1",
      user.id,
      expect.objectContaining({ attempt: 0, idempotencyKey: `web:${user.id}:0` }),
    );
    expect(user.status).toBe("sent");
    expect(sock.sessions.get("s1")?._sendingInFlight).toBe(true);
  });

  test("pending reconnect status promotes only after every journal item is admitted", async () => {
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    const sock = makeSocket();
    sock.setGateReady(true);
    const ws = FakeWS.instances.at(-1)!;
    sock.sendMessage({ sessId: "s1", agentId: "main", text: "first peer" });
    sock.sendMessage({ sessId: "s2", agentId: "main", text: "second peer" });
    const firstId = sock.sessions.get("s1")!.messages.find((message) => message.role === "user")!.id;
    const secondId = sock.sessions.get("s2")!.messages.find((message) => message.role === "user")!.id;

    ws.open();
    await vi.waitFor(() => expect(sock.getSnapshot().status)
      .toEqual({ label: "补发离线消息… (2)", cls: "connecting" }));
    ws.onmessage?.({ data: JSON.stringify({
      type: "outbound.ack",
      admitted: true,
      peer: { id: "s1", kind: "dm" },
      clientMessageId: firstId,
    }) });
    await vi.waitFor(() => expect(sock.getSnapshot().status.cls).toBe("connecting"));

    ws.onmessage?.({ data: JSON.stringify({
      type: "outbound.ack",
      admitted: true,
      peer: { id: "s2", kind: "dm" },
      clientMessageId: secondId,
    }) });
    await vi.waitFor(() => expect(sock.getSnapshot().status)
      .toEqual({ label: "已连接", cls: "connected" }));
  });

  test("relay ready promotes after the last pending item was cleared before relay attachment", async () => {
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    const sock = makeSocket();
    sock.setGateReady(true);
    const ws = FakeWS.instances.at(-1)!;
    sock.sendMessage({ sessId: "s1", agentId: "main", text: "already converged" });

    ws.readyState = 1;
    ws.onopen?.();
    await vi.waitFor(() => expect(sock.getSnapshot().status.cls).toBe("connecting"));
    sock.removeSession("s1");
    expect(sock.getSnapshot().status.cls).toBe("connecting");

    ws.onmessage?.({ data: JSON.stringify({ type: "sys.relay_ready" }) });
    await vi.waitFor(() => expect(sock.getSnapshot().status)
      .toEqual({ label: "已连接", cls: "connected" }));
  });

  test("journal storage failure sends once with neutral confirmation until durable admission", async () => {
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    let rejectCommit!: (error: Error) => void;
    const failedCommit = new Promise<void>((_resolve, reject) => { rejectCommit = reject; });
    const persistPendingDispatch = vi.fn(() => failedCommit);
    const sock = makeSocket({ persistPendingDispatch });
    sock.setGateReady(true);
    const ws = FakeWS.instances.at(-1)!;
    ws.open();

    sock.sendMessage({ sessId: "s1", agentId: "main", text: "wait for safe storage" });
    const user = sock.sessions.get("s1")!.messages.find((message) => message.role === "user")!;
    rejectCommit(new Error("quota"));
    await vi.waitFor(() => expect(ws.sent.filter((raw) => {
      const frame = JSON.parse(raw);
      return frame.type === "inbound.message" && frame.clientMessageId === user.id;
    })).toHaveLength(1));
    expect(persistPendingDispatch).toHaveBeenCalledTimes(1);
    expect(sock.getTransientNotice("s1")).toBeNull();
    expect(user.status).toBe("sending");
    expect(sock.sessions.get("s1")?._sendingInFlight).toBe(true);
    ws.onmessage?.({ data: JSON.stringify({
      type: "outbound.ack",
      admitted: true,
      peer: { id: "s1", kind: "dm" },
      clientMessageId: user.id,
    }) });
    expect(user.status).toBe("sent");
    expect(sock.sessions.get("s1")?._sendingInFlight).toBe(true);
    expect(sock.getTransientNotice("s1")).toBeNull();
  });

  test("journal-less unadmitted send reconnects with the exact same identity", async () => {
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    const persistPendingDispatch = vi.fn().mockRejectedValue(new Error("storage disabled"));
    const sock = makeSocket({ persistPendingDispatch });
    sock.setGateReady(true);
    const first = FakeWS.instances.at(-1)!;
    first.open();

    sock.sendMessage({ sessId: "s1", agentId: "main", text: "same logical send" });
    await vi.waitFor(() => expect(first.sent.some((raw) =>
      JSON.parse(raw).type === "inbound.message")).toBe(true));
    const firstFrame = first.sent.map((raw) => JSON.parse(raw))
      .find((frame) => frame.type === "inbound.message");

    first.close(1006, "network lost before ack");
    sock.connect();
    const second = FakeWS.instances.at(-1)!;
    second.open();
    await vi.waitFor(() => expect(second.sent.filter((raw) =>
      JSON.parse(raw).type === "inbound.message")).toHaveLength(1));
    const replay = second.sent.map((raw) => JSON.parse(raw))
      .find((frame) => frame.type === "inbound.message");
    expect(replay.clientMessageId).toBe(firstFrame.clientMessageId);
    expect(replay.idempotencyKey).toBe(firstFrame.idempotencyKey);
  });

  test("a pending journal commit survives reconnect without a racing second attempt", async () => {
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    let releaseCommit!: () => void;
    const commit = new Promise<void>((resolve) => { releaseCommit = resolve; });
    const persistPendingDispatch = vi.fn(() => commit);
    const sock = makeSocket({ persistPendingDispatch });
    sock.setGateReady(true);
    const first = FakeWS.instances.at(-1)!;
    first.open();

    sock.sendMessage({ sessId: "s1", agentId: "main", text: "one logical send" });
    first.close(1006, "network lost");
    sock.connect();
    const second = FakeWS.instances.at(-1)!;
    second.open();
    expect(persistPendingDispatch).toHaveBeenCalledTimes(1);
    expect(second.sent.some((raw) => JSON.parse(raw).type === "inbound.message")).toBe(false);

    releaseCommit();
    await vi.waitFor(() => expect(second.sent.filter((raw) =>
      JSON.parse(raw).type === "inbound.message")).toHaveLength(1));
    expect(persistPendingDispatch).toHaveBeenCalledTimes(1);
    expect(first.sent.some((raw) => JSON.parse(raw).type === "inbound.message")).toBe(false);
  });

  test("active stop/start replays one physically-sent unadmitted turn exactly once", () => {
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    const sock = makeSocket();
    sock.setGateReady(true);
    const first = FakeWS.instances.at(-1)!;
    first.open();
    sock.sendMessage({ sessId: "s1", agentId: "main", text: "survive active stop" });
    const firstFrame = first.sent.map((raw) => JSON.parse(raw))
      .find((frame) => frame.type === "inbound.message");

    sock.stop();
    sock.start();
    sock.connect();
    const second = FakeWS.instances.at(-1)!;
    second.open();
    const replayed = second.sent.map((raw) => JSON.parse(raw))
      .filter((frame) => frame.type === "inbound.message");
    expect(replayed).toHaveLength(1);
    expect(replayed[0].clientMessageId).toBe(firstFrame.clientMessageId);
    expect(replayed[0].idempotencyKey).toBe(firstFrame.idempotencyKey);
  });

  test("gate close/open replays one physically-sent unadmitted turn exactly once", () => {
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    const sock = makeSocket();
    sock.setGateReady(true);
    const first = FakeWS.instances.at(-1)!;
    first.open();
    sock.sendMessage({ sessId: "s1", agentId: "main", text: "survive gate close" });
    const firstFrame = first.sent.map((raw) => JSON.parse(raw))
      .find((frame) => frame.type === "inbound.message");

    sock.setGateReady(false);
    sock.setGateReady(true);
    const second = FakeWS.instances.at(-1)!;
    second.open();
    const replayed = second.sent.map((raw) => JSON.parse(raw))
      .filter((frame) => frame.type === "inbound.message");
    expect(replayed).toHaveLength(1);
    expect(replayed[0].clientMessageId).toBe(firstFrame.clientMessageId);
    expect(replayed[0].idempotencyKey).toBe(firstFrame.idempotencyKey);
  });

  test("admission keeps the peer FIFO slot until exact final, then sends the next prompt", () => {
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    const sock = makeSocket();
    sock.setGateReady(true);
    const ws = FakeWS.instances.at(-1)!;
    ws.open();
    sock.sendMessage({ sessId: "s1", agentId: "main", text: "first" });
    sock.sendMessage({ sessId: "s1", agentId: "main", text: "second" });
    const users = sock.sessions.get("s1")!.messages.filter((message) => message.role === "user");
    const inbound = () => ws.sent.map((raw) => JSON.parse(raw)).filter((frame) => frame.type === "inbound.message");
    expect(inbound().map((frame) => frame.content.text)).toEqual(["first"]);

    ws.onmessage?.({ data: JSON.stringify({
      type: "outbound.ack",
      admitted: true,
      peer: { id: "s1", kind: "dm" },
      clientMessageId: users[0]!.id,
    }) });
    expect(inbound().map((frame) => frame.content.text)).toEqual(["first"]);

    ws.onmessage?.({ data: JSON.stringify(msgFrame({
      frameSeq: 1,
      clientMessageId: users[0]!.id,
      blocks: [{ kind: "text", text: "done" }],
      isFinal: true,
    })) });
    expect(inbound().map((frame) => frame.content.text)).toEqual(["first", "second"]);
  });

  test("reload restores an unacknowledged exact dispatch with the same identity", () => {
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    const original = makeSocket();
    original.setGateReady(true);
    const firstWs = FakeWS.instances.at(-1)!;
    firstWs.open();
    original.sendMessage({ sessId: "s1", agentId: "main", text: "recover me" });
    const stored = original.toStored("s1")!;
    const pending = original.offlineQueue[0]!;
    const originalFrame = firstWs.sent.map((raw) => JSON.parse(raw))
      .find((frame) => frame.type === "inbound.message");

    const restored = makeSocket();
    restored.loadStored({
      ...stored,
      _pendingDispatches: [{
        msgId: pending.msgId,
        payload: pending.payload,
        enqueuedAt: pending.enqueuedAt,
      }],
    });
    restored.setGateReady(true);
    const secondWs = FakeWS.instances.at(-1)!;
    secondWs.open();
    const replay = secondWs.sent.map((raw) => JSON.parse(raw))
      .find((frame) => frame.type === "inbound.message");
    expect(replay.clientMessageId).toBe(originalFrame.clientMessageId);
    expect(replay.idempotencyKey).toBe(originalFrame.idempotencyKey);
    expect(replay.content).toEqual(originalFrame.content);
  });

  test("send while ws OPEN → ws.send called, msg sent, in-flight", () => {
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    const sock = makeSocket();
    sock.setGateReady(true); // connect
    const ws = FakeWS.instances.at(-1)!;
    ws.open();
    sock.sendMessage({ sessId: "s1", agentId: "main", text: "hi" });
    const inbound = ws.sent.find((d) => d.includes('"inbound.message"'));
    expect(inbound).toBeTruthy();
    const s = sock.sessions.get("s1")!;
    const user = s.messages.find((m) => m.role === "user")!;
    const payload = JSON.parse(inbound!);
    expect(payload.clientMessageId).toBe(user.id);
    expect(payload.idempotencyKey).toBe(messageAttemptIdempotencyKey(user.id, 0));
    expect(user._sendAttempt).toBe(0);
    expect(s._activeClientMessageId).toBe(user.id);
    expect(s._sendingInFlight).toBe(true);
    expect(user.status).toBe("sending");
    // Browser-only residue must be replaced at the first authoritative
    // admission of a new root turn, not carried into its reminder.
    s._turnCostCredits = "999";
    s._turnCostSeenRequestIds = new Set(["old-request"]);
    s._turnCostReminderCredits = "999";
    ws.onmessage?.({ data: JSON.stringify({
      type: "outbound.ack",
      admitted: true,
      peer: { id: "s1", kind: "dm" },
      clientMessageId: user.id,
    }) });
    expect(s._sendingInFlight).toBe(true);
    expect(user.status).toBe("sent");
    expect(s._turnCostCredits).toBe("0");
    expect(s._turnCostSeenRequestIds?.size).toBe(0);
    expect(s._turnCostReminderCredits).toBeUndefined();
  });

  test("cost_waived 同时刷新余额与站内信未读角标", () => {
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    const refreshBalance = vi.fn();
    const refreshInbox = vi.fn();
    const sock = makeSocket({ refreshBalance, refreshInbox });
    sock.setGateReady(true);
    const ws = FakeWS.instances.at(-1)!;
    ws.open();
    sock.sendMessage({ sessId: "s1", agentId: "main", text: "hi" });

    ws.onmessage?.({ data: JSON.stringify({
      type: "outbound.cost_waived",
      sessionId: "s1",
      turnKey: "9".repeat(64),
      refundedCredits: "259",
      balanceAfter: "1234",
      reason: "platform_authority_expired",
      inboxMessageId: "901",
    }) });

    expect(refreshBalance).toHaveBeenCalledTimes(1);
    expect(refreshInbox).toHaveBeenCalledTimes(1);
  });

  test("annotated image sends hidden source/mask to gateway but only shows the guide in the user bubble", () => {
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    const sock = makeSocket();
    sock.setGateReady(true);
    const ws = FakeWS.instances.at(-1)!;
    ws.open();
    sock.sendMessage({
      sessId: "s1",
      agentId: "main",
      text: "把杯子改成玻璃杯",
      media: [
        { kind: "image", url: "/api/media/source.png", hidden: true },
        { kind: "image", url: "/api/media/mask.png", hidden: true },
        { kind: "image", url: "/api/media/guide.png" },
      ],
      imageEdit: { clientJobId: "a".repeat(32), sourceIndex: 0, maskIndex: 1, guideIndex: 2, width: 100, height: 80 },
    });
    const inbound = ws.sent.map((raw) => JSON.parse(raw)).find((frame) => frame.type === "inbound.message");
    expect(inbound.content.media).toHaveLength(3);
    expect(inbound.content.imageEdit).toMatchObject({ sourceIndex: 0, maskIndex: 1, guideIndex: 2 });
    expect(sock.sessions.get("s1")!.messages.find((m) => m.role === "user")?._media).toEqual([
      { kind: "image", url: "/api/media/guide.png" },
    ]);
    const user = sock.sessions.get("s1")!.messages.find((m) => m.role === "user")!;
    user.status = "error";
    sock.sessions.get("s1")!._sendingInFlight = false;
    sock.retryMessage({ sessId: "s1", msgId: user.id, agentId: "main" });
    const retried = ws.sent.map((raw) => JSON.parse(raw)).filter((frame) => frame.type === "inbound.message").at(-1);
    expect(retried.content.media).toHaveLength(3);
    expect(retried.content.imageEdit.clientJobId).toBe("a".repeat(32));
  });

  test("lazy oversized user retries from the exact sidecar source without hydrating the hot locator", () => {
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    const sock = makeSocket();
    sock.setGateReady(true);
    const ws = FakeWS.instances.at(-1)!;
    ws.open();
    sock.ensureSession("s1", "main");
    const session = sock.sessions.get("s1")!;
    const locator = addMessage(session, "user", "", {
      status: "error",
      _userPayloadDeferred: true,
      _payloadDeferred: true,
      _payloadBytes: 8_000_000,
      _payloadSha256: "a".repeat(64),
      _routing: { model: "gpt-5.6-terra", teamMode: true, effortLevel: "max" },
      _deferredRetryEligible: true,
      _sendAttempt: 0,
    });
    const imageEdit = {
      clientJobId: "b".repeat(32),
      sourceIndex: 0,
      maskIndex: 1,
      guideIndex: 2,
      width: 100,
      height: 80,
    } as const;
    const exact: ChatMessage = {
      ...locator,
      text: "用户看到的原始问题",
      _modelText: "用户看到的原始问题\n[完整模型附件提示]",
      _media: [{ kind: "image", url: "/api/media/guide.png" }],
      _retryMedia: [
        { kind: "image", url: "/api/media/source.png", hidden: true },
        { kind: "image", url: "/api/media/mask.png", hidden: true },
        { kind: "image", url: "/api/media/guide.png" },
      ],
      _imageEdit: imageEdit,
      _userPayloadDeferred: undefined,
      _payloadDeferred: undefined,
    };

    expect(exactUserReplayPayload(exact)).toMatchObject({
      text: "用户看到的原始问题\n[完整模型附件提示]",
      displayText: "用户看到的原始问题",
      imageEdit,
    });
    sock.retryMessage({
      sessId: "s1",
      msgId: locator.id,
      agentId: "main",
      sourceOverride: exact,
    });

    const retried = ws.sent
      .map((raw) => JSON.parse(raw))
      .filter((frame) => frame.type === "inbound.message")
      .at(-1);
    expect(retried).toMatchObject({
      model: "gpt-5.6-terra",
      effortLevel: "max",
      teamMode: true,
      content: {
        text: "用户看到的原始问题\n[完整模型附件提示]",
        displayText: "用户看到的原始问题",
        imageEdit,
      },
    });
    expect(retried.content.media).toHaveLength(3);
    const stored = sock.toStored("s1")!.messages.find((message) => message.id === locator.id)!;
    expect(stored.text).toBe("");
    expect(stored._media).toBeUndefined();
    expect(stored._retryMedia).toBeUndefined();
    expect(stored._modelText).toBeUndefined();
    expect(stored._userPayloadDeferred).toBe(true);
  });

  test("optimistic localSrc: 气泡保留本地 blob 即时渲染,出站帧 + 持久化显式剥离", () => {
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    const sock = makeSocket();
    sock.setGateReady(true);
    const ws = FakeWS.instances.at(-1)!;
    ws.open();
    sock.sendMessage({
      sessId: "s1",
      agentId: "main",
      text: "看这张图",
      media: [{ kind: "image", url: "/api/media/x.png", localSrc: "blob:preview", filename: "x.png" }],
    });
    // 乐观气泡保留 localSrc → 上传成功即渲(不等服务端回显/签名)。
    expect(sock.sessions.get("s1")!.messages.find((m) => m.role === "user")?._media).toEqual([
      { kind: "image", url: "/api/media/x.png", localSrc: "blob:preview", filename: "x.png" },
    ]);
    // 出站帧剥离 localSrc:blob: URL 换端/刷新即死,不该进 server 历史污染回显。
    const inbound = ws.sent.map((raw) => JSON.parse(raw)).find((frame) => frame.type === "inbound.message");
    expect(inbound.content.media).toEqual([{ kind: "image", url: "/api/media/x.png", filename: "x.png" }]);
    // 持久化(IndexedDB)同样剥离 → reload 后媒体回落 url 走签名管线(needsSignedSrc)。
    const stored = sock.toStored("s1")!;
    expect(stored.messages.find((m) => m.role === "user")?._media).toEqual([
      { kind: "image", url: "/api/media/x.png", filename: "x.png" },
    ]);
  });

  test("WS admission payload carries the complete replay contract, including hidden image-edit refs", () => {
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    const sock = makeSocket({ ensureServerSession: async () => true });
    sock.setGateReady(true);
    const ws = FakeWS.instances.at(-1)!;
    ws.open();
    const imageEdit = {
      clientJobId: "c".repeat(32),
      sourceIndex: 0,
      maskIndex: 1,
      guideIndex: 2,
      width: 100,
      height: 80,
    } as const;
    sock.sendMessage({
      sessId: "s1",
      agentId: "main",
      text: "模型正文\n[附件提示]",
      displayText: "模型正文",
      media: [
        { kind: "image", url: "/api/media/source.png", hidden: true },
        { kind: "image", url: "/api/media/mask.png", hidden: true },
        { kind: "image", url: "/api/media/guide.png", localSrc: "blob:guide" },
      ],
      imageEdit,
      model: "gpt-5.6-sol",
      effortLevel: "high",
      teamMode: true,
    });
    const inbound = ws.sent.map((raw) => JSON.parse(raw))
      .find((frame) => frame.type === "inbound.message");
    expect(inbound).toMatchObject({
      content: {
        text: "模型正文\n[附件提示]",
        displayText: "模型正文",
        imageEdit,
        media: [
          { kind: "image", url: "/api/media/source.png", hidden: true },
          { kind: "image", url: "/api/media/mask.png", hidden: true },
          { kind: "image", url: "/api/media/guide.png" },
        ],
      },
      model: "gpt-5.6-sol",
      effortLevel: "high",
      teamMode: true,
    });
    const stored = sock.toStored("s1")!.messages.find((message) => message.role === "user")!;
    expect(stored).toMatchObject({
      text: "模型正文",
      _modelText: "模型正文\n[附件提示]",
      _routing: { model: "gpt-5.6-sol", effortLevel: "high", teamMode: true },
      _imageEdit: imageEdit,
      _sendAttempt: 0,
    });
  });

  test("reply snapshot is sent and cached once without duplicating it into current model text", () => {
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    const sock = makeSocket({ ensureServerSession: async () => true });
    sock.setGateReady(true);
    const ws = FakeWS.instances.at(-1)!;
    ws.open();
    const replyTo = {
      messageId: "assistant-exact",
      role: "assistant" as const,
      text: "完整历史回答",
    };
    sock.sendMessage({
      sessId: "s1",
      agentId: "main",
      text: "请解释这一段",
      replyTo,
    });

    const inbound = ws.sent
      .map((raw) => JSON.parse(raw))
      .find((frame) => frame.type === "inbound.message");
    expect(inbound.content).toEqual({ text: "请解释这一段", replyTo });
    expect(inbound.replyToId).toBe(replyTo.messageId);

    const user = sock.sessions.get("s1")!.messages.find((message) => message.role === "user")!;
    expect(user).toMatchObject({ text: "请解释这一段", _replyTo: replyTo });
    expect(user._modelText).toBeUndefined();
    expect(sock.toStored("s1")!.messages.find((message) => message.role === "user")).toMatchObject({
      text: "请解释这一段",
      _replyTo: replyTo,
    });
  });

  test("send caches optimistic user row and starts in-flight immediately", () => {
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    const persistSession = vi.fn();
    const sock = makeSocket({ persistSession });
    sock.setGateReady(true);
    const ws = FakeWS.instances.at(-1)!;
    ws.open();
    sock.sendMessage({ sessId: "s1", agentId: "main", text: "hi" });
    expect(persistSession).toHaveBeenCalledWith("s1");
    const stored = sock.toStored("s1")!;
    expect(stored.messages.find((m) => m.role === "user")).toMatchObject({
      text: "hi",
      _sendAttempt: 0,
    });
    expect(stored._sendingInFlight).toBe(true);
    const userId = stored.messages.find((m) => m.role === "user")!.id;
    ws.onmessage?.({ data: JSON.stringify({
      type: "outbound.ack",
      admitted: true,
      peer: { id: "s1", kind: "dm" },
      clientMessageId: userId,
    }) });
    expect(sock.toStored("s1")).toMatchObject({
      _sendingInFlight: true,
      _activeClientMessageId: userId,
    });
    expect(typeof sock.toStored("s1")?._turnStartedAt).toBe("number");
  });

  test("retry preserves the failed turn model, effort, and team routing snapshot", () => {
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    const sock = makeSocket();
    sock.setGateReady(true);
    const ws = FakeWS.instances.at(-1)!;
    ws.open();
    sock.sendMessage({
      sessId: "s1",
      agentId: "main",
      text: "hi",
      model: "gpt-5.6-terra",
      effortLevel: "max",
      teamMode: true,
    });
    const session = sock.sessions.get("s1")!;
    const userMessage = session.messages.find((message) => message.role === "user")!;
    ws.onmessage?.({ data: JSON.stringify({
      type: "outbound.error", peer: { id: "s1", kind: "dm" }, clientMessageId: userMessage.id,
      code: "upstream_failed", message: "failed", frameSeq: 1, ts: 1,
    }) });

    // A later turn overwrites the session snapshot. Retrying the earlier failed row must
    // still use that row's original routing, not the newest turn's selection.
    sock.sendMessage({
      sessId: "s1",
      agentId: "main",
      text: "later",
      model: "gpt-5.6-sol",
      effortLevel: "low",
      teamMode: false,
    });
    sock.stopTurn("s1");
    const stopped = session._stopSettlement!;
    ws.onmessage?.({ data: JSON.stringify({
      type: "outbound.control.receipt",
      controlId: stopped.controlId,
      controlKind: "stop",
      status: "terminal",
      peer: { id: "s1", kind: "dm" },
      clientMessageId: stopped.clientMessageId,
    }) });

    sock.retryMessage({ sessId: "s1", msgId: userMessage.id, agentId: "main" });

    const retry = ws.sent
      .map((raw) => JSON.parse(raw))
      .find((payload) => payload.clientMessageId === userMessage.id && typeof payload.idempotencyKey === "string" && payload.idempotencyKey.endsWith(":1"));
    expect(retry.idempotencyKey).toBe(messageAttemptIdempotencyKey(userMessage.id, 1));
    expect(retry).toMatchObject({
      model: "gpt-5.6-terra",
      effortLevel: "max",
      teamMode: true,
    });
    expect(session._lastRouting).toEqual({
      model: "gpt-5.6-terra",
      effortLevel: "max",
      teamMode: true,
    });
  });

  test("retry migrates a persisted GPT-5.5 routing snapshot to Astra", () => {
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    const sock = makeSocket();
    sock.setGateReady(true);
    const ws = FakeWS.instances.at(-1)!;
    ws.open();
    sock.sendMessage({ sessId: "s1", agentId: "main", text: "old turn" });
    const session = sock.sessions.get("s1")!;
    const userMessage = session.messages.find((message) => message.role === "user")!;
    userMessage._routing = undefined;
    session._lastRouting = { model: "gpt-5.5", effortLevel: "high", teamMode: true };
    ws.onmessage?.({ data: JSON.stringify({
      type: "outbound.error", peer: { id: "s1", kind: "dm" }, clientMessageId: userMessage.id,
      code: "upstream_failed", message: "failed", frameSeq: 1, ts: 1,
    }) });

    sock.retryMessage({ sessId: "s1", msgId: userMessage.id, agentId: "main" });

    const retry = ws.sent
      .map((raw) => JSON.parse(raw))
      .find((payload) => payload.clientMessageId === userMessage.id && typeof payload.idempotencyKey === "string" && payload.idempotencyKey.endsWith(":1"));
    expect(retry.idempotencyKey).toBe(messageAttemptIdempotencyKey(userMessage.id, 1));
    expect(retry).toMatchObject({
      model: "gpt-6.3-astra",
      effortLevel: "high",
      teamMode: true,
    });
    expect(session._lastRouting?.model).toBe("gpt-6.3-astra");
    expect((userMessage as ChatMessage)._routing?.model).toBe("gpt-6.3-astra");
  });

  test("retry preserves explicit null effort so a warm runner returns to the model default", () => {
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    const sock = makeSocket();
    sock.setGateReady(true);
    const ws = FakeWS.instances.at(-1)!;
    ws.open();
    sock.sendMessage({
      sessId: "s1",
      agentId: "main",
      text: "reset effort",
      model: "gpt-5.6-sol",
      effortLevel: null,
    });
    const session = sock.sessions.get("s1")!;
    const userMessage = session.messages.find((message) => message.role === "user")!;
    expect(userMessage._routing?.effortLevel).toBeNull();
    ws.onmessage?.({ data: JSON.stringify({
      type: "outbound.error", peer: { id: "s1", kind: "dm" }, clientMessageId: userMessage.id,
      code: "upstream_failed", message: "failed", frameSeq: 1, ts: 1,
    }) });

    sock.retryMessage({ sessId: "s1", msgId: userMessage.id, agentId: "main" });

    const retry = ws.sent
      .map((raw) => JSON.parse(raw))
      .find((payload) => payload.clientMessageId === userMessage.id && typeof payload.idempotencyKey === "string" && payload.idempotencyKey.endsWith(":1"));
    expect(retry.idempotencyKey).toBe(messageAttemptIdempotencyKey(userMessage.id, 1));
    expect(retry).toMatchObject({ model: "gpt-5.6-sol", effortLevel: null });
  });

  test("生成中(busy)再发 → Stop 保留但暂停 queued；下一次显式发送才恢复 FIFO", async () => {
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    const sock = makeSocket();
    sock.setGateReady(true);
    const ws = FakeWS.instances.at(-1)!;
    ws.open();
    // 第一条:正常直发 → in-flight。
    sock.sendMessage({ sessId: "s1", agentId: "main", text: "first" });
    const s = sock.sessions.get("s1")!;
    const firstId = s.messages.find((message) => message.role === "user")!.id;
    ws.onmessage?.({ data: JSON.stringify({
      type: "outbound.ack",
      admitted: true,
      peer: { id: "s1", kind: "dm" },
      clientMessageId: firstId,
    }) });
    expect(s._sendingInFlight).toBe(true);
    const inboundAfterFirst = ws.sent.filter((d) => d.includes('"inbound.message"')).length;
    expect(inboundAfterFirst).toBe(1);

    // 第二条:生成中 → 入本地队列标 queued,**不并轨直发**(防 mid-turn 并发 + 重复计费)。
    sock.sendMessage({ sessId: "s1", agentId: "main", text: "second" });
    expect(s.messages.find((m) => m.text === "second")?.status).toBe("queued");
    expect(ws.sent.filter((d) => d.includes('"inbound.message"')).length).toBe(1);

    // 用户 Stop 只停止当前轮，后面的手动消息保留但绝不自动发出。
    sock.stopTurn("s1");
    expect(s._sendingInFlight).toBe(true);
    expect(ws.sent.some((d) => d.includes('"inbound.message"') && d.includes("second"))).toBe(false);
    expect(s.messages.find((m) => m.text === "second")?.status).toBe("queued");
    expect(sock.toStored("s1")?._dispatchPaused).toBe(true);
    const stop = s._stopSettlement!;
    ws.onmessage?.({ data: JSON.stringify({
      type: "outbound.control.receipt",
      controlId: stop.controlId,
      controlKind: "stop",
      status: "terminal",
      peer: { id: "s1", kind: "dm" },
      clientMessageId: firstId,
    }) });
    expect(s._sendingInFlight).toBe(false);

    // 下一次用户主动发送是明确恢复动作：旧 queued 仍按 FIFO 先发，新消息排在后面。
    sock.sendMessage({ sessId: "s1", agentId: "main", text: "third" });
    expect(ws.sent.some((d) => d.includes('"inbound.message"') && d.includes("second"))).toBe(true);
    expect(s.messages.find((m) => m.text === "second")?.status).toBe("sending");
    expect(s.messages.find((m) => m.text === "third")?.status).toBe("queued");
    sock.stop();
  });

  test("切换助手先用旧 agent + exact clientMessageId 停止原 turn", () => {
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    const sock = makeSocket();
    sock.setGateReady(true);
    const ws = FakeWS.instances.at(-1)!;
    ws.open();
    sock.sendMessage({ sessId: "s1", agentId: "main", text: "long task" });
    const s = sock.sessions.get("s1")!;
    const clientMessageId = s.messages.find((message) => message.role === "user")!.id;
    ws.onmessage?.({ data: JSON.stringify({
      type: "outbound.ack",
      admitted: true,
      peer: { id: "s1", kind: "dm" },
      clientMessageId,
    }) });
    ws.sent.length = 0;

    sock.switchAgent("s1", "coding-assistant");

    const stop = ws.sent
      .map((raw) => JSON.parse(raw))
      .find((frame) => frame.type === "inbound.control.stop");
    expect(stop).toMatchObject({
      controlId: `control:stop:${clientMessageId}`,
      agentId: "main",
      clientMessageId,
      peer: { id: "s1", kind: "dm" },
    });
    expect(s.agentId).toBe("coding-assistant");
    expect(s._sendingInFlight).toBe(true);
    expect(s._stopSettlement).toMatchObject({
      clientMessageId,
      controlId: stop.controlId,
      phase: "awaiting_receipt",
    });
    sock.stop();
  });

  test("restored in-flight session sends hello with inFlight=true", () => {
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    const sock = makeSocket();
    const now = Date.now();
    sock.loadStored({
      id: "s1",
      agentId: "main",
      title: "s1",
      messages: [{ id: "u1", role: "user", text: "hi", ts: now - 1000, status: "sent" }],
      createdAt: now - 1000,
      lastAt: now - 1000,
      _sendingInFlight: true,
      _activeClientMessageId: "u1",
      _turnStartedAt: now - 1000,
      _lastFrameAt: now - 500,
      _lastFrameSeqByKey: { "agent:main:webchat:dm:s1": 7 },
    });
    sock.setGateReady(true);
    const ws = FakeWS.instances.at(-1)!;
    ws.open();
    const helloRaw = ws.sent.find((d) => d.includes('"inbound.hello"'));
    expect(helloRaw).toBeTruthy();
    const hello = JSON.parse(helloRaw!);
    expect(hello.peers[0]).toMatchObject({ peerId: "s1", agentId: "main", inFlight: true, lastFrameSeq: 7 });
    sock.stop();
  });

  test("rolling old IndexedDB substitution rows are discarded instead of mutating true records", () => {
    const sock = makeSocket();
    sock.loadStored({
      id: "s-history-patch",
      agentId: "main",
      title: "history",
      messages: [
        {
          id: "srv-tool",
          role: "tool",
          text: "Bash",
          ts: 1,
          blockId: "tool-bg",
        },
        {
          id: "projection-tail:runtime",
          role: "runtime-event",
          text: "",
          ts: 2,
          _seq: 9,
          _historyProjection: {
            kind: "bash-tail",
            toolUseId: "tool-bg",
            tail: "restored tail",
            totalBytes: 42,
            truncatedHead: false,
          },
        } as unknown as ChatMessage,
      ],
      createdAt: 1,
      lastAt: 2,
      _maxSeq: 9,
    });
    const restored = sock.sessions.get("s-history-patch")!.messages;
    expect(restored.map((message) => message.id)).toEqual(["srv-tool"]);
    expect(restored[0]!.bashTail).toBeUndefined();
  });

  test("shell miss → REST user row subscribes once → cursor_reset snapshot rebuilds the full prefix", async () => {
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    const syncSession = vi.fn();
    const persistSession = vi.fn();
    const sock = makeSocket({ syncSession, persistSession });
    sock.ensureSession("s1", "main");
    sock.setGateReady(true);
    const ws = FakeWS.instances.at(-1)!;
    ws.open();
    const initialHello = ws.sent.map((raw) => JSON.parse(raw)).find((frame) => frame.type === "inbound.hello");
    expect(initialHello.peers[0]).toEqual({ peerId: "s1", agentId: "main", inFlight: false, lastFrameSeq: 0 });

    ws.onmessage?.({ data: JSON.stringify({
      type: "outbound.resume_failed",
      sessionKey: "agent:main:webchat:dm:s1",
      channel: "webchat",
      peer: { id: "s1", kind: "dm" },
      from: 0,
      to: 42,
      reason: "no_buffer",
    }) });
    expect(sock.sessions.get("s1")!._lastFrameSeqByKey?.["agent:main:webchat:dm:s1"]).toBe(42);
    expect(syncSession).toHaveBeenCalledTimes(1);

    const user = { id: "m-user-running", role: "user", text: "long task", ts: 1, status: "sent" } as ChatMessage;
    const helloCount = ws.sent.filter((raw) => raw.includes('"inbound.hello"')).length;
    sock.applyServerMessages("s1", "main", [user], true, 1);
    sock.applyServerMessages("s1", "main", [user], true, 1);
    expect(ws.sent.filter((raw) => raw.includes('"inbound.hello"'))).toHaveLength(helloCount);

    ws.onmessage?.({ data: sessionSnapshotFrame("s1", {
      dispatch: snapshotDispatch("m-user-running"),
      streamKey: "dispatch:77777777-7777-4777-8777-777777777777:1",
      lastFrameSeq: 10, nextAfterSeq: 10, gap: { reason: "cursor_reset" },
      frames: [{ recordId: "1", frameSeq: 10, payload: JSON.parse(JSON.stringify(msgFrame({
        frameSeq: 10, ts: 10, clientMessageId: "m-user-running", blocks: [{ kind: "text", text: "prefix restored" }],
      }))) }],
    }) });
    await snapshotFlush();
    const active = sock.sessions.get("s1")!;
    expect(active._activeClientMessageId).toBe("m-user-running");
    expect(active._lastFrameSeqByKey?.["agent:main:webchat:dm:s1"]).toBe(10);
    expect(active.messages.some((m) => m.role === "assistant" && m.text === "prefix restored")).toBe(true);
    expect(active.messages.find((m) => m.role === "assistant")?._clientMessageId).toBe("m-user-running");
    expect(persistSession).toHaveBeenCalledWith("s1");
    sock.stop();
  });

  test("a snapshot already in flight cannot resurrect or rewind the exact turn after user Stop", async () => {
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    const syncSession = vi.fn(async () => true);
    const sock = makeSocket({ syncSession });
    sock.setGateReady(true);
    const ws = FakeWS.instances.at(-1)!;
    ws.open();
    sock.sendMessage({ sessId: "s1", agentId: "main", text: "long task" });
    const active = sock.sessions.get("s1")!;
    const clientMessageId = active.messages.find((message) => message.role === "user")!.id;
    ws.onmessage?.({ data: JSON.stringify({
      type: "outbound.ack",
      admitted: true,
      peer: { id: "s1", kind: "dm" },
      clientMessageId,
    }) });
    active._lastFrameSeqByKey = { "agent:main:webchat:dm:s1": 42 };

    sock.stopTurn("s1");
    const teardownAt = active._localTeardownAt;
    expect(active._cancelledAutomaticRecoveryIds?.[clientMessageId]).toBe(true);
    expect(sock.isSessionBusy("s1")).toBe(true);

    ws.onmessage?.({ data: sessionSnapshotFrame("s1", {
      dispatch: snapshotDispatch(clientMessageId),
      streamKey: "dispatch:77777777-7777-4777-8777-777777777777:1",
      lastFrameSeq: 41, nextAfterSeq: 41, gap: { reason: "cursor_reset" },
      frames: [{ recordId: "1", frameSeq: 41, payload: JSON.parse(JSON.stringify(msgFrame({
        frameSeq: 41, ts: 41, clientMessageId, blocks: [{ kind: "text", text: "replayed after Stop" }],
      }))) }],
    }) });
    await snapshotFlush();
    expect(active._lastFrameSeqByKey?.["agent:main:webchat:dm:s1"]).toBe(42);
    expect(active._activeClientMessageId).toBe(clientMessageId);
    expect(active._localTeardownAt).toBe(teardownAt);
    expect(active.messages.some((message) => message.text === "replayed after Stop")).toBe(false);
    expect(sock.isSessionBusy("s1")).toBe(true);

    ws.onmessage?.({ data: JSON.stringify(msgFrame({
      frameSeq: 43,
      ts: Date.now(),
      blocks: [{ kind: "text", text: "late after Stop" }],
    })) });
    expect(active.messages.some((message) => message.text === "late after Stop")).toBe(false);
    expect(active._sendingInFlight).toBe(true);
    expect(sock.isSessionBusy("s1")).toBe(true);

    ws.onmessage?.({ data: JSON.stringify(msgFrame({
      frameSeq: 44,
      ts: Date.now() + 1,
      clientMessageId,
      blocks: [],
      isFinal: true,
      meta: { interrupted: "user_cancelled" },
    })) });
    expect(active._stopSettlement).toBeUndefined();
    expect(active._sendingInFlight).toBe(false);
    expect((sock as any).offlineQueue).toHaveLength(0);
    await vi.waitFor(() => expect(sock.isSessionBusy("s1")).toBe(false));
    sock.stop();
  });

  test("a historical Stop fence follows server settlement before a different open dispatch", async () => {
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    const sock = makeSocket();
    sock.ensureSession("s1", "main");
    sock.setGateReady(true);
    const ws = FakeWS.instances.at(-1)!;
    ws.open();
    const active = sock.sessions.get("s1")!;
    active._cancelledAutomaticRecoveryIds = { "m-user-stopped": true };

    // START #1216 decision ④: a historical local cancellation cannot overrule
    // a server snapshot that still says accepted. An outstanding Stop has its
    // own _stopSettlement fence, covered by the preceding test.
    ws.onmessage?.({ data: sessionSnapshotFrame("s1", { dispatch: snapshotDispatch("m-user-stopped") }) });
    await snapshotFlush();
    expect(active._activeClientMessageId).toBe("m-user-stopped");
    expect(sock.isSessionBusy("s1")).toBe(true);
    expect(active._stopSettlement).toBeUndefined();
    expect(active._cancelledAutomaticRecoveryIds?.["m-user-stopped"]).toBe(true);

    ws.onmessage?.({ data: sessionSnapshotFrame("s1", { dispatch: {
      ...snapshotDispatch("m-user-stopped"), status: "terminal", outcome: "executed_error", terminalAt: 7,
    } }) });
    await snapshotFlush();
    expect(active._activeClientMessageId).toBeUndefined();
    expect(sock.isSessionBusy("s1")).toBe(false);

    ws.onmessage?.({ data: sessionSnapshotFrame("s1", { dispatch: {
      ...snapshotDispatch("m-user-new"), id: "88888888-8888-4888-8888-888888888888",
    } }) });
    await snapshotFlush();
    expect(active._activeClientMessageId).toBe("m-user-new");
    expect(sock.isSessionBusy("s1")).toBe(true);
    expect(active._cancelledAutomaticRecoveryIds?.["m-user-stopped"]).toBe(true);
    sock.stop();
  });

  test("a real final triggers one exact sync; duplicate final frames cannot trigger a second", () => {
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    const syncSession = vi.fn();
    const sock = makeSocket({ syncSession });
    sock.setGateReady(true);
    const ws = FakeWS.instances.at(-1)!;
    ws.open();
    sock.sendMessage({ sessId: "s1", agentId: "main", text: "question" });
    const s = sock.sessions.get("s1")!;
    const clientMessageId = s.messages.find((m) => m.role === "user")!.id;
    ws.onmessage?.({ data: JSON.stringify(msgFrame({
      frameSeq: 1,
      ts: 1,
      blocks: [{ kind: "text", text: "answer" }],
    })) });
    const final = JSON.stringify(msgFrame({ frameSeq: 2, ts: 2, blocks: [], isFinal: true }));
    ws.onmessage?.({ data: final });
    ws.onmessage?.({ data: final });
    expect(syncSession).toHaveBeenCalledTimes(1);
    expect(syncSession).toHaveBeenCalledWith("s1", { clientMessageId });
    expect(s._activeClientMessageId).toBeUndefined();
    expect(s.messages.find((m) => m.role === "assistant")?._clientMessageId).toBe(clientMessageId);
    sock.stop();
  });

  test("an error terminal syncs once, while interrupted and cron terminals never sync", () => {
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    const syncSession = vi.fn();
    const sock = makeSocket({ syncSession });
    sock.setGateReady(true);
    const ws = FakeWS.instances.at(-1)!;
    ws.open();

    sock.sendMessage({ sessId: "s1", agentId: "main", text: "will fail" });
    const failedId = sock.sessions.get("s1")!.messages.find((m) => m.role === "user")!.id;
    ws.onmessage?.({ data: JSON.stringify({
      type: "outbound.error",
      sessionKey: "agent:main:webchat:dm:s1",
      channel: "webchat",
      peer: { id: "s1", kind: "dm" },
      clientMessageId: failedId,
      code: "bad_request",
      message: "upstream failed",
      isFinal: false,
      frameSeq: 1,
      ts: 1,
    }) });
    ws.onmessage?.({ data: JSON.stringify(msgFrame({
      frameSeq: 2,
      ts: 2,
      clientMessageId: failedId,
      blocks: [{ kind: "text", text: "[error] upstream failed" }],
      isFinal: true,
    })) });
    expect(syncSession).toHaveBeenCalledTimes(1);
    expect(syncSession).toHaveBeenLastCalledWith("s1", { clientMessageId: failedId });

    sock.sendMessage({ sessId: "s1", agentId: "main", text: "will be interrupted" });
    ws.onmessage?.({ data: JSON.stringify(msgFrame({
      frameSeq: 3,
      ts: 3,
      isFinal: true,
      meta: { interrupted: "service_restart" },
    })) });
    expect(syncSession).toHaveBeenCalledTimes(1);
    expect(sock.sessions.get("s1")!._activeClientMessageId).toBeUndefined();

    ws.onmessage?.({ data: JSON.stringify(msgFrame({
      frameSeq: 4,
      ts: 4,
      blocks: [{ kind: "text", text: "scheduled update" }],
      isFinal: true,
      cronJob: { label: "daily" },
    })) });
    expect(syncSession).toHaveBeenCalledTimes(1);
    sock.stop();
  });

  test("reconcile final performs its existing sync exactly once with exact turn identity", () => {
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    const syncSession = vi.fn();
    const sock = makeSocket({ syncSession });
    sock.setGateReady(true);
    const ws = FakeWS.instances.at(-1)!;
    ws.open();
    sock.sendMessage({ sessId: "s1", agentId: "main", text: "question" });
    const clientMessageId = sock.sessions.get("s1")!.messages.find((m) => m.role === "user")!.id;
    ws.onmessage?.({ data: JSON.stringify(msgFrame({
      frameSeq: 1,
      ts: 1,
      blocks: [],
      isFinal: true,
      meta: { reconcile: "turn_completed" },
    })) });
    expect(syncSession).toHaveBeenCalledTimes(1);
    expect(syncSession).toHaveBeenCalledWith("s1", { clientMessageId });
    sock.stop();
  });

  test("stopTurn persists the exact active identity without claiming remote completion", () => {
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    const persistSession = vi.fn();
    const sock = makeSocket({ persistSession });
    sock.setGateReady(true);
    const ws = FakeWS.instances.at(-1)!;
    ws.open();
    sock.sendMessage({ sessId: "s1", agentId: "main", text: "hi" });
    persistSession.mockClear();

    sock.stopTurn("s1");

    expect(sock.sessions.get("s1")!._sendingInFlight).toBe(true);
    const stored = sock.toStored("s1")!;
    expect(stored._sendingInFlight).toBe(true);
    expect(stored._activeClientMessageId).toBe(stored.messages.find((m) => m.role === "user")!.id);
    expect(typeof stored._trackerResetAt).toBe("number");
    expect(stored._localTeardownAt).toBe(stored._trackerResetAt);
    expect(persistSession).toHaveBeenCalledWith("s1");
    expect(ws.sent.some((d) => d.includes('"inbound.control.stop"'))).toBe(true);
    const stop = ws.sent.map((raw) => JSON.parse(raw)).find((frame) => frame.type === "inbound.control.stop");

    const reloaded = makeSocket();
    reloaded.loadStored({
      ...stored,
      _pendingControls: [{
        kind: "control",
        sessId: "s1",
        controlId: stop.controlId,
        controlKind: "stop",
        clientMessageId: stored._activeClientMessageId,
        agentId: "main",
        payload: stop,
        enqueuedAt: Date.now(),
        attempt: 1,
        status: "persisted",
      }],
    });
    const restored = reloaded.sessions.get("s1")!;
    const onLiveFrame = vi.fn();
    applyOutboundMessage(
      restored,
      msgFrame({
        frameSeq: 1,
        ts: stored._trackerResetAt! + 1,
        blocks: [{ kind: "text", text: "stale after stop+refresh", messageId: "late" }],
      }),
      { onLiveFrame },
    );
    expect(restored._sendingInFlight).toBe(true);
    expect(restored.messages.some((m) => m.text === "stale after stop+refresh")).toBe(false);
    expect(onLiveFrame).not.toHaveBeenCalled();
  });

  test("legacy exact terminal remains authoritative and clears a durable Stop", () => {
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    const syncSession = vi.fn();
    const sock = makeSocket({ syncSession });
    sock.setGateReady(true);
    const ws = FakeWS.instances.at(-1)!;
    ws.open();
    sock.sendMessage({ sessId: "s1", agentId: "main", text: "long task" });
    const session = sock.sessions.get("s1")!;
    const clientMessageId = session.messages.find((m) => m.role === "user")!.id;
    ws.onmessage?.({ data: JSON.stringify(msgFrame({
      frameSeq: 1,
      ts: 1,
      clientMessageId,
      blocks: [{ kind: "text", text: "partial", messageId: "srv-stop" }],
    })) });

    sock.stopTurn("s1");
    expect(session._sendingInFlight).toBe(true);
    expect(session._stopSettlement).toMatchObject({
      clientMessageId,
      controlId: `control:stop:${clientMessageId}`,
      phase: "awaiting_receipt",
    });
    expect(sock.isSessionBusy("s1")).toBe(true);

    ws.onmessage?.({ data: JSON.stringify(msgFrame({
      frameSeq: 2,
      ts: 2,
      clientMessageId,
      blocks: [],
      isFinal: true,
      meta: { stopReason: "end_turn" },
    })) });
    expect(session._stopSettlement).toBeUndefined();
    expect(syncSession).toHaveBeenCalledWith("s1", { clientMessageId });
    expect(sock.isSessionBusy("s1")).toBe(false);
    sock.stop();
  });

  test("exact terminal releases Stop without requiring an extra REST success", () => {
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    const sock = makeSocket();
    sock.setGateReady(true);
    const ws = FakeWS.instances.at(-1)!;
    ws.open();
    sock.sendMessage({ sessId: "s1", agentId: "main", text: "long task" });
    const session = sock.sessions.get("s1")!;
    const clientMessageId = session.messages.find((m) => m.role === "user")!.id;
    sock.stopTurn("s1");

    ws.onmessage?.({ data: JSON.stringify(msgFrame({
      frameSeq: 1,
      ts: Date.now() + 1,
      clientMessageId,
      blocks: [],
      isFinal: true,
      meta: { stopReason: "end_turn" },
    })) });

    expect(session._stopSettlement).toBeUndefined();
    expect(sock.isSessionBusy("s1")).toBe(false);
    sock.stop();
  });

  test("a resend attempt gets a fresh Stop control identity", () => {
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    const sock = makeSocket();
    sock.setGateReady(true);
    const ws = FakeWS.instances.at(-1)!;
    ws.open();
    sock.sendMessage({ sessId: "s1", agentId: "main", text: "retryable task" });
    const session = sock.sessions.get("s1")!;
    const user = session.messages.find((m) => m.role === "user")!;
    const clientMessageId = user.id;

    sock.stopTurn("s1");
    const first = ws.sent.map((raw) => JSON.parse(raw)).filter(
      (frame) => frame.type === "inbound.control.stop",
    ).at(-1);
    ws.onmessage?.({ data: JSON.stringify({
      type: "outbound.control.receipt",
      controlId: first.controlId,
      controlKind: "stop",
      status: "terminal",
      peer: { id: "s1", kind: "dm" },
      clientMessageId,
    }) });

    user.status = "error";
    sock.retryMessage({ sessId: "s1", msgId: clientMessageId, agentId: "main" });
    expect(user._sendAttempt).toBe(1);
    sock.stopTurn("s1");
    const stops = ws.sent.map((raw) => JSON.parse(raw)).filter(
      (frame) => frame.type === "inbound.control.stop",
    );
    expect(stops.at(-1).controlId).toBe(`control:stop:${clientMessageId}:attempt:1`);
    expect(stops.at(-1).controlId).not.toBe(first.controlId);
    sock.stop();
  });

  test("mismatched final and nonterminal forceSync cannot settle another stopped turn", async () => {
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    const syncSession = vi.fn(async () => true);
    const sock = makeSocket({ syncSession });
    sock.setGateReady(true);
    const ws = FakeWS.instances.at(-1)!;
    ws.open();
    sock.sendMessage({ sessId: "s1", agentId: "main", text: "long task" });
    const session = sock.sessions.get("s1")!;
    const clientMessageId = session.messages.find((m) => m.role === "user")!.id;
    sock.stopTurn("s1");

    (sock as any).effects().forceSync("s1", { clientMessageId });
    await Promise.resolve();
    expect(session._stopSettlement).toMatchObject({
      clientMessageId,
      controlId: `control:stop:${clientMessageId}`,
      phase: "awaiting_receipt",
    });
    expect(sock.isSessionBusy("s1")).toBe(true);

    ws.onmessage?.({ data: JSON.stringify(msgFrame({
      frameSeq: 1,
      ts: Date.now() + 1,
      clientMessageId: "other-turn-a",
      blocks: [],
      isFinal: true,
      meta: { stopReason: "end_turn" },
    })) });
    await Promise.resolve();
    expect(session._stopSettlement).toMatchObject({ clientMessageId, phase: "awaiting_receipt" });
    expect(sock.isSessionBusy("s1")).toBe(true);

    ws.onmessage?.({ data: JSON.stringify(msgFrame({
      frameSeq: 2,
      ts: Date.now() + 2,
      clientMessageId: "other-turn-b",
      blocks: [],
      isFinal: true,
      meta: { stopReason: "end_turn" },
    })) });
    await Promise.resolve();
    expect(session._stopSettlement).toMatchObject({ clientMessageId, phase: "awaiting_receipt" });
    expect(sock.isSessionBusy("s1")).toBe(true);
    sock.stop();
  });

  test("late admission ACK cannot revive a stopped turn", () => {
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    const sock = makeSocket();
    sock.setGateReady(true);
    const ws = FakeWS.instances.at(-1)!;
    ws.open();
    sock.sendMessage({ sessId: "s1", agentId: "main", text: "long task" });
    const session = sock.sessions.get("s1")!;
    const clientMessageId = session.messages.find((m) => m.role === "user")!.id;
    sock.stopTurn("s1");
    const teardownAt = session._localTeardownAt;

    expect((sock as any).confirmDispatchAdmission("s1", clientMessageId)).toBe(true);
    expect(session._sendingInFlight).toBe(true);
    expect(session._localTeardownAt).toBe(teardownAt);
    expect(session._stopSettlement).toMatchObject({ clientMessageId, phase: "awaiting_receipt" });
    sock.stop();
  });

  test("failed Stop transport keeps the exact turn active and durably retries the same control", async () => {
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    const persistPendingControl = vi.fn().mockResolvedValue(undefined);
    const sock = makeSocket({ persistPendingControl });
    sock.setGateReady(true);
    const ws = FakeWS.instances.at(-1)!;
    ws.open();
    sock.sendMessage({ sessId: "s1", agentId: "main", text: "queued task" });
    const session = sock.sessions.get("s1")!;
    const clientMessageId = session.messages.find((m) => m.role === "user")!.id;
    ws.onmessage?.({ data: JSON.stringify({
      type: "outbound.ack",
      admitted: true,
      peer: { id: "s1", kind: "dm" },
      clientMessageId,
    }) });
    ws.bufferedAmount = Number.MAX_SAFE_INTEGER;

    sock.stopTurn("s1");
    await vi.waitFor(() => expect(persistPendingControl).toHaveBeenCalledTimes(1));

    expect(session._stopSettlement).toMatchObject({
      clientMessageId,
      phase: "persisting",
    });
    expect(session._sendingInFlight).toBe(true);
    expect(sock.isSessionBusy("s1")).toBe(true);
    sock.stop();
  });

  test("a failed control journal never leaks onto the wire or reorders a later same-session decision", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    let rejectedStop = false;
    const persistPendingControl = vi.fn(async (item: { controlKind: string }) => {
      if (item.controlKind === "stop" && !rejectedStop) {
        rejectedStop = true;
        throw new Error("idb unavailable");
      }
    });
    const sock = makeSocket({ persistPendingControl });
    sock.setGateReady(true);
    const ws = FakeWS.instances.at(-1)!;
    ws.open();
    sock.sendMessage({ sessId: "s1", agentId: "main", text: "long task" });
    const session = sock.sessions.get("s1")!;
    const clientMessageId = session.messages.find((m) => m.role === "user")!.id;
    ws.onmessage?.({ data: JSON.stringify({
      type: "outbound.ack",
      admitted: true,
      peer: { id: "s1", kind: "dm" },
      clientMessageId,
    }) });

    sock.stopTurn("s1");
    await Promise.resolve();
    addMessage(session, "permission", "Bash", { requestId: "req-after-stop", _resolved: false });
    sock.respondPermission({ sessId: "s1", requestId: "req-after-stop", behavior: "deny" });
    await Promise.resolve();
    const controlFrames = () => ws.sent
      .map((raw) => JSON.parse(raw))
      .filter((frame) => frame.type === "inbound.control.stop" || frame.type === "inbound.permission_response");
    expect(controlFrames()).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(1000);
    expect(controlFrames().map((frame) => frame.type)).toEqual([
      "inbound.control.stop",
      "inbound.permission_response",
    ]);
    sock.stop();
  });

  test("legacy active turn without an exact client id still uses a durable peer-scoped Stop", async () => {
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    const persistPendingControl = vi.fn().mockResolvedValue(undefined);
    const sock = makeSocket({ persistPendingControl });
    const session = sock.ensureSession("s1", "main");
    session._sendingInFlight = true;
    sock.setGateReady(true);
    const ws = FakeWS.instances.at(-1)!;
    ws.open();

    sock.stopTurn("s1");
    await vi.waitFor(() => expect(persistPendingControl).toHaveBeenCalledTimes(1));
    const stop = ws.sent.map((raw) => JSON.parse(raw)).find((frame) => frame.type === "inbound.control.stop");
    expect(stop.controlId).toMatch(/^control:stop:/);
    expect(stop.clientMessageId).toBeUndefined();
    expect(session._sendingInFlight).toBe(true);

    ws.onmessage?.({ data: JSON.stringify({
      type: "outbound.control.receipt",
      controlId: stop.controlId,
      controlKind: "stop",
      status: "terminal",
      peer: { id: "s1", kind: "dm" },
    }) });
    expect(session._sendingInFlight).toBe(false);
    expect(session._stopSettlement).toBeUndefined();
    sock.stop();
  });

  test("online Stop stays busy through exact terminal and authoritative sync", async () => {
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    let commit!: () => void;
    const persistPendingControl = vi.fn(() => new Promise<void>((resolve) => { commit = resolve; }));
    const deletePendingControl = vi.fn().mockResolvedValue(undefined);
    const sock = makeSocket({ persistPendingControl, deletePendingControl });
    sock.setGateReady(true);
    const ws = FakeWS.instances.at(-1)!;
    ws.open();
    sock.sendMessage({ sessId: "s1", agentId: "main", text: "long task" });
    const session = sock.sessions.get("s1")!;
    const clientMessageId = session.messages.find((m) => m.role === "user")!.id;
    ws.onmessage?.({ data: JSON.stringify({
      type: "outbound.ack",
      admitted: true,
      peer: { id: "s1", kind: "dm" },
      clientMessageId,
    }) });

    sock.stopTurn("s1");
    expect(ws.sent.some((raw) => JSON.parse(raw).type === "inbound.control.stop")).toBe(false);
    expect(session._sendingInFlight).toBe(true);
    commit();
    await vi.waitFor(() => expect(ws.sent.some((raw) => JSON.parse(raw).type === "inbound.control.stop")).toBe(true));
    const stop = ws.sent.map((raw) => JSON.parse(raw)).find((frame) => frame.type === "inbound.control.stop");
    expect(stop.controlId).toBe(`control:stop:${clientMessageId}`);

    ws.onmessage?.({ data: JSON.stringify({
      type: "outbound.control.receipt",
      controlId: stop.controlId,
      controlKind: "stop",
      status: "persisted",
      peer: { id: "s1", kind: "dm" },
      clientMessageId,
      attempt: 1,
    }) });
    expect(session._sendingInFlight).toBe(true);
    expect(session._stopSettlement?.phase).toBe("persisted");
    expect(session._recoveryStatus?.kind).toBe("stopping");
    expect(deletePendingControl).not.toHaveBeenCalled();

    ws.onmessage?.({ data: JSON.stringify({
      type: "outbound.control.receipt",
      controlId: stop.controlId,
      controlKind: "stop",
      status: "applied",
      peer: { id: "s1", kind: "dm" },
      clientMessageId,
    }) });
    expect(session._sendingInFlight).toBe(true);
    expect(session._stopSettlement?.phase).toBe("persisted");
    expect(deletePendingControl).not.toHaveBeenCalled();
    ws.onmessage?.({ data: JSON.stringify({
      type: "outbound.control.receipt",
      controlId: stop.controlId,
      controlKind: "stop",
      status: "terminal",
      peer: { id: "s1", kind: "dm" },
      clientMessageId,
    }) });
    expect(session._sendingInFlight).toBe(false);
    expect(session._stopSettlement).toBeUndefined();
    expect(session._recoveryStatus?.kind).toBe("completed");
    expect(deletePendingControl).toHaveBeenCalledWith("s1", stop.controlId);
    sock.stop();
  });

  test("post-Stop cancel-fenced outbound.error settles _stopSettlement without needing a trailing [error] message or terminal receipt (OCV5-788)", async () => {
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    const deletePendingControl = vi.fn().mockResolvedValue(undefined);
    const sock = makeSocket({ deletePendingControl });
    sock.setGateReady(true);
    const ws = FakeWS.instances.at(-1)!;
    ws.open();
    sock.sendMessage({ sessId: "s1", agentId: "main", text: "stop before CLI spawns" });
    const session = sock.sessions.get("s1")!;
    const clientMessageId = session.messages.find((m) => m.role === "user")!.id;
    ws.onmessage?.({ data: JSON.stringify({
      type: "outbound.ack",
      admitted: true,
      peer: { id: "s1", kind: "dm" },
      clientMessageId,
    }) });

    sock.stopTurn("s1");
    await vi.waitFor(() => expect(ws.sent.some((raw) => JSON.parse(raw).type === "inbound.control.stop")).toBe(true));
    const stop = ws.sent.map((raw) => JSON.parse(raw)).find((frame) => frame.type === "inbound.control.stop");
    ws.onmessage?.({ data: JSON.stringify({
      type: "outbound.control.receipt",
      controlId: stop.controlId,
      controlKind: "stop",
      status: "persisted",
      peer: { id: "s1", kind: "dm" },
      clientMessageId,
      attempt: 1,
    }) });
    ws.onmessage?.({ data: JSON.stringify({
      type: "outbound.control.receipt",
      controlId: stop.controlId,
      controlKind: "stop",
      status: "applied",
      peer: { id: "s1", kind: "dm" },
      clientMessageId,
    }) });
    expect(session._stopSettlement?.phase).toBe("persisted");
    expect(session._recoveryStatus?.kind).toBe("stopping");

    // Server emits only outbound.error (no trailing [error] outbound.message and no terminal receipt).
    ws.onmessage?.({ data: JSON.stringify({
      type: "outbound.error",
      peer: { id: "s1", kind: "dm" },
      code: "upstream_failed",
      message: "ANTIGRAVITY_CONVERSATION_MISMATCH",
      clientMessageId,
    }) });

    expect(session._sendingInFlight).toBe(false);
    expect(session._stopSettlement).toBeUndefined();
    expect(session._recoveryStatus?.kind).toBe("completed");
    expect(sock.isSessionBusy("s1")).toBe(false);
    expect(deletePendingControl).toHaveBeenCalledWith("s1", stop.controlId);
    expect(session.messages.some((m) => m._errorCode === "upstream_failed")).toBe(false);
    sock.stop();
  });

  test.each(["completed", "crashed"])("Master confirmed ended Stop syncs the exact turn and preserves its %s outcome", (outcome) => {
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    const syncSession = vi.fn();
    const deletePendingControl = vi.fn().mockResolvedValue(undefined);
    const sock = makeSocket({ syncSession, deletePendingControl });
    sock.setGateReady(true);
    const ws = FakeWS.instances.at(-1)!;
    ws.open();
    sock.sendMessage({ sessId: "s1", agentId: "main", text: "already finished" });
    const session = sock.sessions.get("s1")!;
    const user = session.messages.find((m) => m.role === "user")!;
    ws.onmessage?.({ data: JSON.stringify({ type: "outbound.ack", admitted: true, peer: { id: "s1", kind: "dm" }, clientMessageId: user.id }) });
    sock.stopTurn("s1");
    const stop = ws.sent.map((raw) => JSON.parse(raw)).find((frame) => frame.type === "inbound.control.stop");
    const terminal = addMessage(session, outcome === "completed" ? "assistant" : "system", "authoritative evidence", {
      _clientMessageId: user.id, _dispatchOutcome: outcome,
      ...(outcome === "crashed" ? { _errorCode: "engine_error" } : {}),
    });
    const before = structuredClone(terminal);
    syncSession.mockClear();
    ws.onmessage?.({ data: JSON.stringify({
      type: "outbound.control.receipt", controlId: stop.controlId, controlKind: "stop", status: "terminal",
      peer: { id: "s1", kind: "dm" }, clientMessageId: user.id, errorCode: "TURN_ALREADY_ENDED",
    }) });
    expect(sock.getTransientNotice("s1")).toBeNull();
    expect(syncSession).toHaveBeenCalledWith("s1", { clientMessageId: user.id });
    expect(deletePendingControl).toHaveBeenCalledWith("s1", stop.controlId);
    expect(session._sendingInFlight).toBe(false);
    expect(terminal).toEqual(before);
    expect(session.messages.some((message) => message._errorCode === "user_cancelled")).toBe(false);
    sock.stop();
  });

  test("runtime Stop miss reconciles the exact turn without claiming it already ended", () => {
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    const syncSession = vi.fn();
    const sock = makeSocket({ syncSession });
    sock.setGateReady(true);
    const ws = FakeWS.instances.at(-1)!;
    ws.open();
    sock.sendMessage({ sessId: "s1", agentId: "main", text: "not yet admitted by runtime" });
    const session = sock.sessions.get("s1")!;
    const clientMessageId = session.messages.find((m) => m.role === "user")!.id;
    ws.onmessage?.({ data: JSON.stringify({ type: "outbound.ack", admitted: true, peer: { id: "s1", kind: "dm" }, clientMessageId }) });
    sock.stopTurn("s1");
    const stop = ws.sent.map((raw) => JSON.parse(raw)).find((frame) => frame.type === "inbound.control.stop");
    syncSession.mockClear();
    ws.onmessage?.({ data: JSON.stringify({
      type: "outbound.control.receipt", controlId: stop.controlId, controlKind: "stop", status: "terminal",
      peer: { id: "s1", kind: "dm" }, clientMessageId, errorCode: "TURN_NOT_ACTIVE",
    }) });
    expect(sock.getTransientNotice("s1")).toBeNull();
    expect(syncSession).toHaveBeenCalledWith("s1", { clientMessageId });
    expect(session._sendingInFlight).toBe(false);
    sock.stop();
  });

  test.each(["allow", "deny"] as const)("remote permission winner survives the other tab's pending %s and late receipt", async (local) => {
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    const deletePendingControl = vi.fn().mockResolvedValue(undefined);
    const sock = makeSocket({ persistPendingControl: vi.fn().mockResolvedValue(undefined), deletePendingControl });
    sock.setGateReady(true);
    const ws = FakeWS.instances.at(-1)!;
    ws.open();
    const session = sock.ensureSession("s1", "main");
    const requestId = "req-tab-race";
    const peer = { id: "s1", kind: "dm" };
    const card = addMessage(session, "permission", "Bash", { requestId, _resolved: false });
    const winner = local === "allow" ? "deny" : "allow";
    try {
      sock.respondPermission({ sessId: "s1", requestId, behavior: local });
      await vi.waitFor(() => expect(ws.sent.some(raw => JSON.parse(raw).type === "inbound.permission_response")).toBe(true));
      const controlId = ws.sent.map(raw => JSON.parse(raw)).find(f => f.type === "inbound.permission_response").controlId;
      expect(card._controlPending).toBe(true);
      sock.ensureSession("s2", "main");
      ws.onmessage?.({ data: JSON.stringify({
        type: "outbound.permission_settled", peer: { id: "s2", kind: "dm" }, requestId,
        sessionKey: "agent:main:webchat:dm:s2", channel: "webchat", behavior: local, reason: "remote",
      }) });
      expect(card._controlPending).toBe(true);
      expect(deletePendingControl).not.toHaveBeenCalled();
      ws.onmessage?.({ data: JSON.stringify({
        type: "outbound.permission_settled", peer, requestId, sessionKey: "agent:main:webchat:dm:s1",
        channel: "webchat", behavior: winner, reason: "remote",
      }) });
      expect(card._resolved).toBe(true);
      expect(card._behavior).toBe(winner);
      expect(card._controlPending).toBe(false);
      ws.onmessage?.({ data: JSON.stringify({
        type: "outbound.control.receipt", controlId, controlKind: "permission", status: "applied", peer, requestId,
      }) });
      expect(card._behavior).toBe(winner);
      expect(deletePendingControl).toHaveBeenCalledTimes(1);
      expect(deletePendingControl).toHaveBeenCalledWith("s1", controlId);
    } finally {
      sock.stop();
    }
  });

  test("permission decision is durable and remains unresolved until Master applied receipt", async () => {
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    const persistPendingControl = vi.fn().mockResolvedValue(undefined);
    const deletePendingControl = vi.fn().mockResolvedValue(undefined);
    const sock = makeSocket({ persistPendingControl, deletePendingControl });
    sock.setGateReady(true);
    const ws = FakeWS.instances.at(-1)!;
    ws.open();
    const session = sock.ensureSession("s1", "main");
    const permission = addMessage(session, "permission", "Bash", {
      requestId: "req-1",
      _resolved: false,
    });

    sock.respondPermission({ sessId: "s1", requestId: "req-1", behavior: "allow" });
    await vi.waitFor(() => expect(ws.sent.some((raw) => JSON.parse(raw).type === "inbound.permission_response")).toBe(true));
    const decision = ws.sent.map((raw) => JSON.parse(raw)).find((frame) => frame.type === "inbound.permission_response");
    expect(decision.controlId).toBe("control:permission:req-1:allow");
    expect(permission._resolved).toBe(false);
    expect(permission._controlPending).toBe(true);

    ws.onmessage?.({ data: JSON.stringify({
      type: "outbound.control.receipt",
      controlId: decision.controlId,
      controlKind: "permission",
      status: "persisted",
      peer: { id: "s1", kind: "dm" },
      requestId: "req-1",
    }) });
    expect(permission._resolved).toBe(false);
    expect(deletePendingControl).not.toHaveBeenCalled();

    ws.onmessage?.({ data: JSON.stringify({
      type: "outbound.control.receipt",
      controlId: decision.controlId,
      controlKind: "permission",
      status: "applied",
      peer: { id: "s1", kind: "dm" },
      requestId: "req-1",
    }) });
    expect(permission._resolved).toBe(true);
    expect(permission._behavior).toBe("allow");
    expect(permission._controlPending).toBe(false);
    expect(session._recoveryStatus?.kind).toBe("resumed");
    expect(deletePendingControl).toHaveBeenCalledWith("s1", decision.controlId);
    sock.stop();
  });

  test("persistent IDB journal rejection falls back to live delivery without reordering", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    const persistPendingControl = vi.fn(async (item: { controlKind: string }) => {
      if (item.controlKind === "stop") throw new Error("idb unavailable");
    });
    const sock = makeSocket({ persistPendingControl });
    sock.setGateReady(true);
    const ws = FakeWS.instances.at(-1)!;
    ws.open();
    sock.sendMessage({ sessId: "s1", agentId: "main", text: "long task" });
    const session = sock.sessions.get("s1")!;
    const clientMessageId = session.messages.find((m) => m.role === "user")!.id;
    ws.onmessage?.({ data: JSON.stringify({
      type: "outbound.ack",
      admitted: true,
      peer: { id: "s1", kind: "dm" },
      clientMessageId,
    }) });

    sock.stopTurn("s1");
    await Promise.resolve();
    const permission = addMessage(session, "permission", "AskUserQuestion", {
      requestId: "req-persist-fail",
      _resolved: false,
    });
    sock.respondPermission({ sessId: "s1", requestId: "req-persist-fail", behavior: "allow" });
    await Promise.resolve();
    const controlFrames = () => ws.sent
      .map((raw) => JSON.parse(raw))
      .filter((frame) => frame.type === "inbound.control.stop" || frame.type === "inbound.permission_response");
    expect(controlFrames()).toHaveLength(0);
    expect(permission._controlPending).toBe(true);

    await vi.advanceTimersByTimeAsync(1000);
    expect(controlFrames().map((frame) => frame.type)).toEqual([
      "inbound.control.stop",
      "inbound.permission_response",
    ]);
    const decision = controlFrames()[1];
    ws.onmessage?.({ data: JSON.stringify({
      type: "outbound.control.receipt",
      controlId: decision.controlId,
      controlKind: "permission",
      status: "applied",
      peer: { id: "s1", kind: "dm" },
      requestId: "req-persist-fail",
    }) });
    expect(permission._resolved).toBe(true);
    expect(permission._controlPending).toBe(false);
    sock.stop();
  });

  test("hung IDB control journal times out and falls back to live delivery", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    const persistPendingControl = vi.fn(() => new Promise<void>(() => {}));
    const deletePendingControl = vi.fn().mockResolvedValue(undefined);
    const sock = makeSocket({ persistPendingControl, deletePendingControl });
    sock.setGateReady(true);
    const ws = FakeWS.instances.at(-1)!;
    ws.open();
    const session = sock.ensureSession("s1", "main");
    const permission = addMessage(session, "permission", "AskUserQuestion", {
      requestId: "req-hang",
      _resolved: false,
    });

    sock.respondPermission({ sessId: "s1", requestId: "req-hang", behavior: "allow" });
    expect(permission._controlPending).toBe(true);
    await vi.advanceTimersByTimeAsync(CONTROL_PERSIST_TIMEOUT_MS - 1);
    expect(ws.sent.some((raw) => JSON.parse(raw).type === "inbound.permission_response")).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    const decision = ws.sent.map((raw) => JSON.parse(raw)).find((frame) => frame.type === "inbound.permission_response");
    expect(decision?.requestId).toBe("req-hang");

    ws.onmessage?.({ data: JSON.stringify({
      type: "outbound.control.receipt",
      controlId: decision.controlId,
      controlKind: "permission",
      status: "applied",
      peer: { id: "s1", kind: "dm" },
      requestId: "req-hang",
    }) });
    expect(permission._resolved).toBe(true);
    expect(permission._controlPending).toBe(false);
    expect(deletePendingControl).toHaveBeenCalledWith("s1", decision.controlId);
    sock.stop();
  });

  test("toStored strips _controlPending, existing loadStored hydrates _pendingControls, and server pending replay clears orphan _controlPending", async () => {
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    const sock = makeSocket();
    const session = sock.ensureSession("s1", "main");
    addMessage(session, "permission", "AskUserQuestion", {
      requestId: "req-strip",
      _resolved: false,
    });
    sock.respondPermission({ sessId: "s1", requestId: "req-strip", behavior: "allow" });
    const stored = sock.toStored("s1")!;
    expect(stored.messages.find((m) => m.requestId === "req-strip")?._controlPending).toBeUndefined();
    sock.stop();

    // REST history lands before IndexedDB hydration: loadStored existing branch must still replay _pendingControls.
    const restFirst = makeSocket();
    restFirst.applyServerMessages("s1", "main", [
      { id: "u1", role: "user", text: "hi", ts: 1, _source: "server", _seq: 1, _orderSeq: 1 },
      {
        id: "perm-1",
        role: "permission",
        toolName: "AskUserQuestion",
        text: "AskUserQuestion",
        requestId: "req-rest-first",
        _resolved: false,
        ts: 2,
      },
    ], true, 1);
    restFirst.loadStored({
      ...stored,
      _pendingControls: [{
        kind: "control",
        sessId: "s1",
        controlId: "control:permission:req-rest-first:allow",
        controlKind: "permission",
        requestId: "req-rest-first",
        behavior: "allow",
        agentId: "main",
        payload: {
          type: "inbound.permission_response",
          controlId: "control:permission:req-rest-first:allow",
          channel: "webchat",
          peer: { id: "s1", kind: "dm" },
          agentId: "main",
          requestId: "req-rest-first",
          behavior: "allow",
        },
        enqueuedAt: 10,
        attempt: 0,
        status: "queued",
      }],
    });
    expect(restFirst.sessions.get("s1")!.messages.find((m) => m.requestId === "req-rest-first")?._controlPending).toBe(true);
    restFirst.setGateReady(true);
    const wsRest = FakeWS.instances.at(-1)!;
    wsRest.open();
    expect(wsRest.sent.map((raw) => JSON.parse(raw)).some((f) => f.type === "inbound.permission_response" && f.requestId === "req-rest-first")).toBe(true);
    restFirst.stop();

    // Legacy polluted cache without _pendingControls strips _controlPending, and server replay self-heals in-memory orphans.
    const orphan = makeSocket();
    orphan.loadStored({
      ...stored,
      id: "s-orphan",
      messages: [{
        id: "p-orphan",
        role: "permission",
        toolName: "AskUserQuestion",
        text: "AskUserQuestion",
        requestId: "req-orphan",
        _resolved: false,
        _controlPending: true,
        ts: 3,
      }],
    });
    const loadedOrphan = orphan.sessions.get("s-orphan")!.messages[0]!;
    expect(loadedOrphan._controlPending).toBeUndefined();

    loadedOrphan._controlPending = true;
    orphan.setGateReady(true);
    const wsOrphan = FakeWS.instances.at(-1)!;
    wsOrphan.open();
    wsOrphan.onmessage?.({ data: JSON.stringify({
      type: "outbound.permission_request",
      sessionKey: "agent:main:webchat:dm:s-orphan",
      channel: "webchat",
      peer: { id: "s-orphan", kind: "dm" },
      requestId: "req-orphan",
      toolName: "AskUserQuestion",
      inputPreview: "{}",
      inputJson: { questions: [{ question: "q" }] },
      ts: 4,
    }) });
    expect(loadedOrphan._controlPending).toBe(false);

    loadedOrphan._controlPending = true;
    orphan.applyPermissionPromptSnapshot("s-orphan", {
      items: [{
        requestId: "req-orphan",
        clientMessageId: "u1",
        toolUseId: "toolu_1",
        toolName: "AskUserQuestion",
        inputJson: { questions: [{ question: "q" }] },
        status: "pending",
        behavior: null,
        reason: null,
        answers: null,
        expiresAt: Date.now() + 60_000,
        createdAt: Date.now() - 1000,
        updatedAt: Date.now() - 1000,
      }],
      completeness: "complete",
      source: "pg",
    });
    expect(loadedOrphan._controlPending).toBe(false);
    orphan.stop();
  });

  test("deduplicated auto-continue ack clears and persists pending turn state", () => {
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    const persistSession = vi.fn();
    const sock = makeSocket({ persistSession });
    sock.setGateReady(true);
    const ws = FakeWS.instances.at(-1)!;
    ws.open();
    const sess = sock.ensureSession("s1", "main");
    sess._sendingInFlight = true;
    sess.messages.push({
      id: "u-auto",
      role: "user",
      text: "继续",
      ts: 1,
      status: "sent",
      _isAutoRetry: true,
      _idem: "autocont-s1-u1",
    } as ChatMessage);

    ws.onmessage?.({ data: JSON.stringify({ type: "outbound.ack", deduplicated: true, idempotencyKey: "autocont-s1-u1" }) });

    expect(sess._sendingInFlight).toBe(false);
    expect(sock.toStored("s1")?._sendingInFlight).toBeFalsy();
    expect(persistSession).toHaveBeenCalledWith("s1");
  });

  test("scoped dedup ACK reconciles only its exact peer and client row", () => {
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    const syncSession = vi.fn();
    const sock = makeSocket({ syncSession });
    sock.setGateReady(true);
    const ws = FakeWS.instances.at(-1)!;
    ws.open();
    sock.sendMessage({ sessId: "s1", agentId: "main", text: "one" });
    sock.sendMessage({ sessId: "s2", agentId: "main", text: "two" });
    const first = sock.sessions.get("s1")!;
    const second = sock.sessions.get("s2")!;
    const firstId = first._activeClientMessageId!;
    const secondId = second._activeClientMessageId!;
    for (const [sessId, clientMessageId] of [["s1", firstId], ["s2", secondId]]) {
      ws.onmessage?.({ data: JSON.stringify({
        type: "outbound.ack",
        admitted: true,
        peer: { id: sessId, kind: "dm" },
        clientMessageId,
      }) });
    }

    ws.onmessage?.({ data: JSON.stringify({
      type: "outbound.ack",
      deduplicated: true,
      idempotencyKey: messageAttemptIdempotencyKey(firstId, 0),
      peer: { id: "s1", kind: "dm" },
      clientMessageId: firstId,
    }) });

    expect(first._sendingInFlight).toBe(false);
    expect(first._activeClientMessageId).toBeUndefined();
    expect(second._sendingInFlight).toBe(true);
    expect(second._activeClientMessageId).toBe(secondId);
    expect(syncSession).toHaveBeenCalledWith("s1", { clientMessageId: firstId });
    expect(syncSession).not.toHaveBeenCalledWith("s2", expect.anything());
  });

  test("Fix B — cost_charged 带 parentSessionId → 精确路由到父会话(多会话并发下不丢)", () => {
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    const sock = makeSocket();
    sock.setGateReady(true);
    const ws = FakeWS.instances.at(-1)!;
    ws.open();
    // 两条会话同时"活跃":父会话 s-parent 队长在飞;另一会话 s-other 正流式。
    // 旧 costTargetSession 启发式此时 ≥2 候选 → 返回 null → 委派 cost 丢展示(只刷余额)。
    const parent = sock.ensureSession("s-parent", "main");
    parent._sendingInFlight = true;
    const other = sock.ensureSession("s-other", "main");
    const streaming = { id: "a-other", role: "assistant" as const, text: "x", ts: 1, usage: {} } as ChatMessage;
    other.messages.push(streaming);
    other._streamingAssistant = streaming;

    // 委派 cost_charged:sessionId=委派引擎会话(前端无此会话),parentSessionId=父客户端会话。
    ws.onmessage?.({ data: JSON.stringify({
      type: "outbound.cost_charged", sessionId: "engine-deleg", parentSessionId: "s-parent", costCredits: "12",
    }) });

    // 精确命中父会话 → 入队本轮 pending(在飞、无 streamingAssistant);绝不误挂到 s-other。
    expect(sock.sessions.get("s-parent")!._pendingCostCredits).toBe("12");
    expect(streaming.usage?.costCredits).toBeUndefined(); // 另一会话零污染
  });

  test("bufferedAmount ≥ 2MB → close(4000) + requeue offline (no silent drop)", () => {
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    const sock = makeSocket();
    sock.setGateReady(true);
    const ws = FakeWS.instances.at(-1)!;
    ws.open();
    ws.bufferedAmount = 3 * 1024 * 1024; // 背压超阈值
    sock.sendMessage({ sessId: "s1", agentId: "main", text: "hi" });
    expect(ws.closed?.code).toBe(4000); // 主动 close 触发自愈链
    // 用户消息进离线队列（保序补发），UI 标 queued —— 绝不静默丢失。
    expect(sock.offlineQueue.length).toBe(1);
    expect(sock.sessions.get("s1")!.messages.find((m) => m.role === "user")?.status).toBe("queued");
  });

  test("ws not OPEN (connecting) → message enqueued offline, status queued", () => {
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    const sock = makeSocket();
    sock.setGateReady(true); // ws in CONNECTING(0)
    sock.sendMessage({ sessId: "s1", agentId: "main", text: "hi" });
    expect(sock.offlineQueue.length).toBe(1);
    expect(sock.sessions.get("s1")!.messages.find((m) => m.role === "user")?.status).toBe("queued");
  });

  test("OCV5-316 deleting a queued message drops it from the queue and it is never sent", () => {
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    const sock = makeSocket();
    sock.setGateReady(true); // connecting: both dispatches wait in the offline queue
    const ws = FakeWS.instances.at(-1)!;
    sock.sendMessage({ sessId: "s1", agentId: "main", text: "keep" });
    sock.sendMessage({ sessId: "s1", agentId: "main", text: "drop" });
    const drop = sock.sessions.get("s1")!.messages.find((m) => m.role === "user" && m.text === "drop")!;
    expect(sock.discardQueuedMessage("s1", drop.id)).toBe(true);
    expect(sock.discardQueuedMessage("s1", drop.id)).toBe(false);
    expect(sock.offlineQueue.map((i) => i.payload.content.text)).toEqual(["keep"]);
    expect(sock.sessions.get("s1")!.messages.some((m) => m.id === drop.id)).toBe(false);
    ws.open();
    const sent = ws.sent.map((raw) => JSON.parse(raw)).filter((payload) => payload.type === "inbound.message");
    expect(sent.some((payload) => payload.clientMessageId === drop.id)).toBe(false);
  });

  test("offline replay keeps attempt 0 and the exact original idempotency key", () => {
    vi.useFakeTimers();
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    const sock = makeSocket();
    sock.setGateReady(true); // connecting: initial dispatch enters offline queue
    const ws = FakeWS.instances.at(-1)!;
    sock.sendMessage({ sessId: "s1", agentId: "main", text: "hi" });
    const userMessage = sock.sessions.get("s1")!.messages.find((m) => m.role === "user")!;
    const originalKey = messageAttemptIdempotencyKey(userMessage.id, 0);
    expect(sock.offlineQueue[0]!.payload.idempotencyKey).toBe(originalKey);
    expect(userMessage._sendAttempt).toBe(0);

    ws.open();
    const replay = ws.sent.map((raw) => JSON.parse(raw)).find((payload) =>
      payload.type === "inbound.message" && payload.clientMessageId === userMessage.id);
    expect(replay.idempotencyKey).toBe(originalKey);
    expect(userMessage._sendAttempt).toBe(0);
  });

  test("onclose requeues in-flight drain items at head, preserving order (§10)", () => {
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    const sock = makeSocket();
    sock.setGateReady(true);
    const ws = FakeWS.instances.at(-1)!;
    ws.open();
    // 离线两条 → close 前都在 queue。
    ws.bufferedAmount = 3 * 1024 * 1024;
    sock.sendMessage({ sessId: "s1", agentId: "main", text: "one" });
    sock.sendMessage({ sessId: "s1", agentId: "main", text: "two" });
    expect(sock.offlineQueue.map((i) => i.payload.content.text)).toEqual(["one", "two"]);
  });
});

describe("ChatSocket 正在恢复上一轮 banner self-clear", () => {
  afterEach(() => {
    FakeWS.instances = [];
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  async function flushStatus(): Promise<void> {
    await vi.advanceTimersByTimeAsync(300);
  }

  test("对账清掉 in-flight 后自动收口恢复条，不要求刷新", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    const sock = makeSocket();
    sock.setGateReady(true);
    const ws = FakeWS.instances.at(-1)!;
    ws.open();
    await flushStatus();
    const session = sock.ensureSession("s1", "main");
    session._sendingInFlight = true;
    session._activeClientMessageId = "u-banner";
    (sock as unknown as { setStatus(label: string, cls: string): void })
      .setStatus("正在恢复上一轮…", "connecting");
    await flushStatus();
    expect(sock.getSnapshot().status).toEqual({ label: "正在恢复上一轮…", cls: "connecting" });

    (sock as unknown as { clearSendingState(sess: typeof session): void }).clearSendingState(session);
    await flushStatus();
    expect(session._sendingInFlight).toBe(false);
    expect(sock.getSnapshot().status).toEqual({ label: "已连接", cls: "connected" });
    sock.stop();
  });

  test("重连 30s 安全网只在仍在飞时提示，收尾后自行消失", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    const sock = makeSocket();
    sock.setGateReady(true);
    const ws = FakeWS.instances.at(-1)!;
    const session = sock.ensureSession("s1", "main");
    session._sendingInFlight = true;
    session._activeClientMessageId = "u-wait";
    ws.open();
    await flushStatus();
    (sock as unknown as { setStatus(label: string, cls: string): void })
      .setStatus("会话续期中…", "connecting");
    await flushStatus();

    await vi.advanceTimersByTimeAsync(30_000);
    expect(sock.getSnapshot().status).toEqual({ label: "正在恢复上一轮…", cls: "connecting" });

    (sock as unknown as { clearSendingState(sess: typeof session): void }).clearSendingState(session);
    await flushStatus();
    expect(sock.getSnapshot().status).toEqual({ label: "已连接", cls: "connected" });
    sock.stop();
  });

  test("30s 到点时若已经收尾，不会再钉上恢复条", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    const sock = makeSocket();
    sock.setGateReady(true);
    const ws = FakeWS.instances.at(-1)!;
    const session = sock.ensureSession("s1", "main");
    session._sendingInFlight = true;
    session._activeClientMessageId = "u-done";
    ws.open();
    await flushStatus();
    (sock as unknown as { setStatus(label: string, cls: string): void })
      .setStatus("会话续期中…", "connecting");
    (sock as unknown as { clearSendingState(sess: typeof session): void }).clearSendingState(session);
    await flushStatus();

    await vi.advanceTimersByTimeAsync(30_000);
    expect(sock.getSnapshot().status.label).not.toBe("正在恢复上一轮…");
    expect(sock.getSnapshot().status).toEqual({ label: "已连接", cls: "connected" });
    sock.stop();
  });

  /** 真 final 帧走 reducer 的 onFinal 路径，**不经过** clearSendingState。
   *  此前 dismissStaleRestoreBanner 只挂在 clearSendingState 上，正常成功收尾
   *  后没有任何一处重估状态条 → 恢复条一直钉到用户手动刷新（用户报障截图）。*/
  test("真 final 帧收尾后恢复条自动消失（不经 clearSendingState）", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    const sock = makeSocket();
    sock.setGateReady(true);
    const ws = FakeWS.instances.at(-1)!;
    const session = sock.ensureSession("s1", "main");
    session._sendingInFlight = true;
    session._activeClientMessageId = "u-final";
    ws.open(); // onopen 快照到在飞会话 → arm 30s 安全网
    await flushStatus();
    (sock as unknown as { setStatus(label: string, cls: string): void })
      .setStatus("会话续期中…", "connecting");
    await vi.advanceTimersByTimeAsync(30_000);
    expect(sock.getSnapshot().status.label).toBe("正在恢复上一轮…");

    ws.onmessage?.({
      data: JSON.stringify({
        type: "outbound.message",
        peer: { id: "s1", kind: "dm" },
        clientMessageId: "u-final",
        frameSeq: 1,
        isFinal: true,
        ts: Date.now(),
        blocks: [{ kind: "text", text: "done", messageId: "srv-1" }],
      }),
    });
    await flushStatus();

    expect(session._sendingInFlight).toBe(false);
    expect(sock.getSnapshot().status).toEqual({ label: "已连接", cls: "connected" });
    sock.stop();
  });

  /** 侧栏里任意一条注水残留的 in-flight（turn 早已在服务端收尾、本 tab 永不会
   *  再收到它的终态帧）不得钉死横幅：收口判据只看「钉横幅时的归属会话」。*/
  test("其他会话残留 in-flight 不钉死横幅：只看归属会话", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    const sock = makeSocket();
    sock.setGateReady(true);
    const ws = FakeWS.instances.at(-1)!;
    const viewing = sock.ensureSession("s-viewing", "main");
    viewing._sendingInFlight = true;
    viewing._activeClientMessageId = "u-current";
    ws.open();
    await flushStatus();
    // 注水复原的旧会话：_sendingInFlight 为真，但它不属于本次恢复条的归属集合。
    const stale = sock.ensureSession("s-other-stale", "main");
    stale._sendingInFlight = true;
    stale._activeClientMessageId = "u-stale-from-hydration";

    (sock as unknown as { setStatus(label: string, cls: string): void })
      .setStatus("会话续期中…", "connecting");
    await vi.advanceTimersByTimeAsync(30_000);
    expect(sock.getSnapshot().status.label).toBe("正在恢复上一轮…");

    (sock as unknown as { clearSendingState(sess: typeof viewing): void }).clearSendingState(viewing);
    await flushStatus();

    expect(stale._sendingInFlight).toBe(true); // 残留仍在，但不再有钉住权
    expect(sock.getSnapshot().status).toEqual({ label: "已连接", cls: "connected" });
    sock.stop();
  });

  /** 归属会话仍在等终态时，横幅必须留住——修复不能把它摘早了。*/
  test("归属会话仍在飞时，横幅保持不动", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    const sock = makeSocket();
    sock.setGateReady(true);
    const ws = FakeWS.instances.at(-1)!;
    const a = sock.ensureSession("s-a", "main");
    a._sendingInFlight = true;
    a._activeClientMessageId = "u-a";
    const b = sock.ensureSession("s-b", "main");
    b._sendingInFlight = true;
    b._activeClientMessageId = "u-b";
    ws.open(); // 两条都进归属集合
    await flushStatus();
    (sock as unknown as { setStatus(label: string, cls: string): void })
      .setStatus("会话续期中…", "connecting");
    await vi.advanceTimersByTimeAsync(30_000);
    expect(sock.getSnapshot().status.label).toBe("正在恢复上一轮…");

    (sock as unknown as { clearSendingState(sess: typeof a): void }).clearSendingState(a);
    await flushStatus();
    // b 仍在等终态 → 横幅必须留住
    expect(sock.getSnapshot().status.label).toBe("正在恢复上一轮…");

    (sock as unknown as { clearSendingState(sess: typeof b): void }).clearSendingState(b);
    await flushStatus();
    expect(sock.getSnapshot().status).toEqual({ label: "已连接", cls: "connected" });
    sock.stop();
  });

  test("套接字已断时收口恢复条，不谎称已连接", async () => {
    vi.useFakeTimers();
    const sock = makeSocket();
    const session = sock.ensureSession("s1", "main");
    session._sendingInFlight = true;
    session._activeClientMessageId = "u-offline";
    (sock as unknown as { setStatus(label: string, cls: string): void })
      .setStatus("正在恢复上一轮…", "connecting");
    await flushStatus();
    (sock as unknown as { clearSendingState(sess: typeof session): void }).clearSendingState(session);
    await flushStatus();
    expect(sock.getSnapshot().status).toEqual({ label: "连接中…", cls: "connecting" });
    sock.stop();
  });

  test("单会话忙碌排队或暂停排队不阻塞全局 connected，也不触发 30s 恢复横幅", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    const sock = makeSocket();
    sock.setGateReady(true);
    const ws = FakeWS.instances.at(-1)!;

    // 1) s-busy 正在跑上一轮，同时用户在该会话排了一条跟进消息
    const busySess = sock.ensureSession("s-busy", "main");
    busySess._sendingInFlight = true;
    busySess._activeClientMessageId = "u-inflight";
    await sock.sendMessage({ sessId: "s-busy", agentId: "main", text: "queued behind running turn" });

    // 2) s-paused 存在 _dispatchPaused 暂停中的排队消息（例如 Stop 暂停或存储恢复后的待发送队列）
    const pausedSess = sock.ensureSession("s-paused", "main");
    await sock.sendMessage({ sessId: "s-paused", agentId: "main", text: "paused follow-up" });
    pausedSess._dispatchPaused = true;

    expect(sock.offlineQueue).toHaveLength(2);
    ws.open();
    await flushStatus();

    expect(sock.getSnapshot().status).toEqual({ label: "已连接", cls: "connected" });
    expect(sock.getSnapshot().transportPendingSessionIds.size).toBe(0);

    await vi.advanceTimersByTimeAsync(30_000);
    await flushStatus();
    expect(sock.getSnapshot().status).toEqual({ label: "已连接", cls: "connected" });
    expect(sock.getSnapshot().restoreBannerSessionIds).toBeNull();
    sock.stop();
  });

  test("同会话断网连发两条消息：仅首条计入待补发，首条 ack 后立即升为 connected", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    const sock = makeSocket();
    sock.setGateReady(true);
    const ws = FakeWS.instances.at(-1)!;

    await sock.sendMessage({ sessId: "s-same", agentId: "main", text: "first offline" });
    await sock.sendMessage({ sessId: "s-same", agentId: "main", text: "second queued behind first" });
    const firstId = sock.sessions.get("s-same")!.messages.find((m) => m.role === "user")!.id;

    ws.open();
    await flushStatus();
    expect(sock.getSnapshot().status).toEqual({ label: "补发离线消息… (1)", cls: "connecting" });
    expect([...sock.getSnapshot().transportPendingSessionIds]).toEqual(["s-same"]);

    ws.onmessage?.({
      data: JSON.stringify({
        type: "outbound.ack",
        admitted: true,
        peer: { id: "s-same", kind: "dm" },
        clientMessageId: firstId,
      }),
    });
    await flushStatus();

    // 第二条仍在 offlineQueue 中等待首条回合结束，但连接已畅通，必须升为 connected
    expect(sock.offlineQueue).toHaveLength(1);
    expect(sock.getSnapshot().status).toEqual({ label: "已连接", cls: "connected" });
    expect(sock.getSnapshot().transportPendingSessionIds.size).toBe(0);
    sock.stop();
  });

  test("恢复横幅按归属会话隔离：空对话页和其他会话不显示，归属会话收尾后立即摘除", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    const sock = makeSocket();
    sock.setGateReady(true);
    const ws = FakeWS.instances.at(-1)!;
    const a = sock.ensureSession("s-bg-a", "main");
    a._sendingInFlight = true;
    a._activeClientMessageId = "u-a";
    const b = sock.ensureSession("s-bg-b", "main");
    b._sendingInFlight = true;
    b._activeClientMessageId = "u-b";
    ws.open();
    await flushStatus();
    (sock as unknown as { setStatus(label: string, cls: string): void })
      .setStatus("会话续期中…", "connecting");
    await vi.advanceTimersByTimeAsync(30_000);
    await flushStatus();

    const snapBoth = sock.getSnapshot();
    expect([...(snapBoth.restoreBannerSessionIds ?? [])].sort()).toEqual(["s-bg-a", "s-bg-b"]);
    expect(
      deriveConnBanner({
        cls: snapBoth.status.cls,
        label: snapBoth.status.label,
        browserOnline: snapBoth.browserOnline,
        provisioning: snapBoth.provisioning,
        activeSessionId: null,
        restoreBannerSessionIds: snapBoth.restoreBannerSessionIds,
        transportPendingSessionIds: snapBoth.transportPendingSessionIds,
      }),
    ).toBeNull();
    expect(
      deriveConnBanner({
        cls: snapBoth.status.cls,
        label: snapBoth.status.label,
        browserOnline: snapBoth.browserOnline,
        provisioning: snapBoth.provisioning,
        activeSessionId: "s-bg-a",
        restoreBannerSessionIds: snapBoth.restoreBannerSessionIds,
        transportPendingSessionIds: snapBoth.transportPendingSessionIds,
      }),
    ).toEqual({ tone: "info", text: "正在同步最新进展…" });

    // s-bg-a 率先收尾：s-bg-a 立即摘除横幅，s-bg-b 仍保留
    (sock as unknown as { clearSendingState(sess: typeof a): void }).clearSendingState(a);
    await flushStatus();
    const snapOnlyB = sock.getSnapshot();
    expect([...(snapOnlyB.restoreBannerSessionIds ?? [])]).toEqual(["s-bg-b"]);
    expect(
      deriveConnBanner({
        cls: snapOnlyB.status.cls,
        label: snapOnlyB.status.label,
        browserOnline: snapOnlyB.browserOnline,
        provisioning: snapOnlyB.provisioning,
        activeSessionId: "s-bg-a",
        restoreBannerSessionIds: snapOnlyB.restoreBannerSessionIds,
        transportPendingSessionIds: snapOnlyB.transportPendingSessionIds,
      }),
    ).toBeNull();
    expect(
      deriveConnBanner({
        cls: snapOnlyB.status.cls,
        label: snapOnlyB.status.label,
        browserOnline: snapOnlyB.browserOnline,
        provisioning: snapOnlyB.provisioning,
        activeSessionId: "s-bg-b",
        restoreBannerSessionIds: snapOnlyB.restoreBannerSessionIds,
        transportPendingSessionIds: snapOnlyB.transportPendingSessionIds,
      }),
    ).toEqual({ tone: "info", text: "正在同步最新进展…" });

    (sock as unknown as { clearSendingState(sess: typeof b): void }).clearSendingState(b);
    await flushStatus();
    expect(sock.getSnapshot().status).toEqual({ label: "已连接", cls: "connected" });
    expect(sock.getSnapshot().restoreBannerSessionIds).toBeNull();
    sock.stop();
  });
});

// ═══════════════ 鉴权契约：bearer 子协议（非 ?token= 非 header，§auth）═══════════════
describe("ChatSocket bearer subprotocol auth (#4)", () => {
  afterEach(() => {
    FakeWS.instances = [];
    vi.unstubAllGlobals();
  });

  test("connects with Sec-WebSocket-Protocol ['bearer', token], no token in URL", () => {
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    const sock = makeSocket();
    sock.setGateReady(true); // 触发 connect
    const ws = FakeWS.instances.at(-1)!;
    // 鉴权走子协议数组，绝不 ?token= / 绝不 header。
    expect(ws.protocols).toEqual(["bearer", "tok"]);
    expect(ws.url).not.toContain("tok");
    expect(ws.url).not.toContain("token");
    expect(ws.url.endsWith("/ws/user-chat-bridge")).toBe(true);
  });
});

// ═══════════════ cohort lane 就绪闸（P3 RFC D1）═══════════════
describe("ChatSocket laneReady gate (P3 RFC D1)", () => {
  afterEach(() => {
    FakeWS.instances = [];
    vi.unstubAllGlobals();
  });

  test("默认 laneReady=true：setGateReady(true) 直接建连（既有行为回归保护）", () => {
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    const sock = makeSocket();
    sock.setGateReady(true);
    expect(FakeWS.instances.length).toBe(1);
    sock.stop();
  });

  test("laneReady=false 阻断建连；lane 决策达成（setLaneReady(true)）后才建连", () => {
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    const sock = makeSocket();
    sock.setLaneReady(false); // lane 决策未达
    sock.setGateReady(true); // 容器就绪，但 lane 未决 → 不建 WS（防落错 slot）
    expect(FakeWS.instances.length).toBe(0);
    sock.setLaneReady(true); // lane 决策达成 → 上升沿触发建连
    expect(FakeWS.instances.length).toBe(1);
    sock.stop();
  });

  test("双闸缺一不连：laneReady 先到、gateReady 未就绪时 no-op，gateReady 到位才建", () => {
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    const sock = makeSocket();
    sock.setLaneReady(false);
    sock.setLaneReady(true); // gateReady 仍 false → connect 内部 no-op
    expect(FakeWS.instances.length).toBe(0);
    sock.setGateReady(true); // 现在双闸就绪 → 建连
    expect(FakeWS.instances.length).toBe(1);
    sock.stop();
  });
});

// ═══════════════ 微信 WebView 首连：未 onopen 不写已断线；刚 OPEN 跳过 1.5s 探活 ═══════════════
describe("ChatSocket first-connect banner and visibility probe grace", () => {
  afterEach(() => {
    FakeWS.instances = [];
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  async function flushStatus(): Promise<void> {
    await vi.advanceTimersByTimeAsync(300);
  }

  test("握手失败（从未 onopen）保持「连接中…」，不写成「已断线」", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    const sock = makeSocket();
    sock.setGateReady(true);
    const ws = FakeWS.instances.at(-1)!;
    await flushStatus();
    expect(sock.getSnapshot().status).toEqual({ label: "连接中…", cls: "connecting" });
    ws.onclose?.({ code: 1006, reason: "" });
    await flushStatus();
    expect(sock.getSnapshot().status.cls).toBe("connecting");
    expect(sock.getSnapshot().status.label).toContain("连接中");
    expect(sock.getSnapshot().status.label).not.toBe("已断线");
    sock.stop();
  });

  test("成功 onopen 后再断开才显示「已断线」", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    const sock = makeSocket();
    sock.setGateReady(true);
    const ws = FakeWS.instances.at(-1)!;
    ws.open();
    await flushStatus();
    expect(sock.getSnapshot().status.cls).toBe("connected");
    ws.onclose?.({ code: 1006, reason: "" });
    await flushStatus();
    expect(sock.getSnapshot().status).toEqual({ label: "已断线", cls: "disconnected" });
    sock.stop();
  });

  test("刚 OPEN 的连接：visibility 探活在 grace 内不发 ping、不 4000 掐线", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    const sock = makeSocket();
    sock.setGateReady(true);
    const ws = FakeWS.instances.at(-1)!;
    ws.open();
    await flushStatus();
    const sentBefore = ws.sent.length;
    sock.notifyTabVisible();
    await vi.advanceTimersByTimeAsync(PROBE_TIMEOUT_VISIBILITY_MS + 200);
    expect(ws.closed).toBeUndefined();
    expect(ws.sent.length).toBe(sentBefore);
    sock.stop();
  });

  test("超过 grace 后 visibility 探活超时会 close(4000) 并首连短抖动快恢复，后续失败回落标准退避", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    const sock = makeSocket();
    sock.setGateReady(true);
    const ws = FakeWS.instances.at(-1)!;
    ws.open();
    await flushStatus();
    await vi.advanceTimersByTimeAsync(VISIBILITY_PROBE_GRACE_AFTER_OPEN_MS);
    sock.notifyTabVisible();
    await vi.advanceTimersByTimeAsync(PROBE_TIMEOUT_VISIBILITY_MS + 50);
    expect(ws.closed?.code).toBe(4000);
    expect(ws.closed?.reason).toBe("visibility ping timeout");
    // 首连快恢复：[250, 600)ms 内即发起新 WS，无需干等 2-3s 退避
    expect(FakeWS.instances.length).toBe(1);
    await vi.advanceTimersByTimeAsync(650);
    expect(FakeWS.instances.length).toBe(2);
    // 若该次快恢复再失败，立即回落标准指数退避（attempts=1 → [4000, 5000)ms）
    const ws2 = FakeWS.instances.at(-1)!;
    ws2.close(1006, "");
    await vi.advanceTimersByTimeAsync(3500);
    expect(FakeWS.instances.length).toBe(2);
    await vi.advanceTimersByTimeAsync(2000);
    expect(FakeWS.instances.length).toBe(3);
    sock.stop();
  });
});

// ═══════════════ §5 close 4503 server-hinted 退避（无 12 分钟死循环）═══════════════
describe("ChatSocket 4503 server-hinted reconnect (no 12-min loop)", () => {
  afterEach(() => {
    FakeWS.instances = [];
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  test("4503+retryAfterSec schedules a single reconnect at the hinted delay (self-heals)", () => {
    vi.useFakeTimers();
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    const sock = makeSocket();
    sock.setGateReady(true);
    const ws = FakeWS.instances.at(-1)!;
    ws.open();
    expect(FakeWS.instances.length).toBe(1);
    // 4503 provisioning + retryAfterSec=5 → clamp ~5s（不走纯指数爆炸 / 不死等）。
    ws.close(4503, JSON.stringify({ retryAfterSec: 5, reason: "provisioning" }));
    // 提示延迟前不应重连。
    vi.advanceTimersByTime(4000);
    expect(FakeWS.instances.length).toBe(1);
    // 越过 5s+jitter(≤500ms) 后必然重连一次（创建新 ws 实例）。
    vi.advanceTimersByTime(2000);
    expect(FakeWS.instances.length).toBe(2);
  });
});

// ═══════════════ §5.1 close 4509 短抖动首连 + 防重连风暴（OCV5-854）═══════════════
describe("ChatSocket 4509 fast first reconnect & anti-storm backoff (OCV5-854)", () => {
  afterEach(() => {
    FakeWS.instances = [];
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  test("稳定连接收到 4509 后在 [250, 600)ms 内完成首连（远低于 2s 横幅阈值）", () => {
    vi.useFakeTimers();
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    const sock = makeSocket();
    sock.setGateReady(true);
    const ws1 = FakeWS.instances.at(-1)!;
    ws1.open();
    expect(FakeWS.instances.length).toBe(1);

    ws1.close(4509, "server_restart");
    vi.advanceTimersByTime(249);
    expect(FakeWS.instances.length).toBe(1);
    vi.advanceTimersByTime(352); // 累计 601ms
    expect(FakeWS.instances.length).toBe(2);
    sock.stop();
  });

  test("快闪断连（onopen 后未收 relay_ready 或未满稳定窗即再遇 4509）不重置退避，严格按指数阶梯递增", () => {
    vi.useFakeTimers();
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    const sock = makeSocket();
    sock.setGateReady(true);
    const ws1 = FakeWS.instances.at(-1)!;
    ws1.open();

    // 第 1 次 4509 → 短抖动 [250, 600)ms，attempts: 0 → 1
    ws1.close(4509, "server_restart");
    vi.advanceTimersByTime(601);
    expect(FakeWS.instances.length).toBe(2);

    // 第 2 条连接 onopen 成功但未收 sys.relay_ready 就立刻再遇 4509 → attempts 仍为 1，退避 [4000, 5000)ms
    const ws2 = FakeWS.instances.at(-1)!;
    ws2.readyState = 1;
    ws2.onopen?.();
    ws2.close(4509, "server_restart");
    vi.advanceTimersByTime(3999);
    expect(FakeWS.instances.length).toBe(2);
    vi.advanceTimersByTime(1002); // 累计 5001ms
    expect(FakeWS.instances.length).toBe(3);

    // 第 3 条连接收到 sys.relay_ready 但仅存活 2s (< RECONNECT_BACKOFF_RESET_MS) 即断 → 定时器清掉，attempts 仍为 2，退避 [8000, 9000)ms
    const ws3 = FakeWS.instances.at(-1)!;
    ws3.open();
    vi.advanceTimersByTime(2000);
    ws3.close(4509, "server_restart");
    vi.advanceTimersByTime(7999);
    expect(FakeWS.instances.length).toBe(3);
    vi.advanceTimersByTime(1002); // 累计 9001ms
    expect(FakeWS.instances.length).toBe(4);
    sock.stop();
  });

  test("收到 sys.relay_ready 且稳定存活达 RECONNECT_BACKOFF_RESET_MS 后，退避清零并恢复 4509 短抖动首连资格", () => {
    vi.useFakeTimers();
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    const sock = makeSocket();
    sock.setGateReady(true);
    const ws1 = FakeWS.instances.at(-1)!;
    ws1.open();

    // 第 1 次 4509（attempts 0 → 1）
    ws1.close(4509, "server_restart");
    vi.advanceTimersByTime(601);
    expect(FakeWS.instances.length).toBe(2);

    // 第 2 条连接稳定存活超过 RECONNECT_BACKOFF_RESET_MS → attempts 归零
    const ws2 = FakeWS.instances.at(-1)!;
    ws2.open();
    vi.advanceTimersByTime(RECONNECT_BACKOFF_RESET_MS);

    // 下一次计划发版 4509 再次走 [250, 600)ms 短抖动首连
    ws2.close(4509, "server_restart");
    vi.advanceTimersByTime(601);
    expect(FakeWS.instances.length).toBe(3);
    sock.stop();
  });

  test("4509 瞬断并发回归：未 ack 消息与未 receipt 权限响应在 600ms 重连 + relay_ready 后按原身份幂等重发", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    const sock = makeSocket();
    sock.setGateReady(true);
    const ws1 = FakeWS.instances.at(-1)!;
    ws1.open();

    sock.ensureSession("s-4509-concurrent", "main");
    // 1) 发送一条消息（停在 awaiting_admission，未收 outbound.ack）
    await sock.sendMessage({ sessId: "s-4509-concurrent", agentId: "main", text: "deploy concurrent msg" });
    await vi.waitFor(() =>
      expect(ws1.sent.some((raw) => JSON.parse(raw).type === "inbound.message")).toBe(true),
    );
    const firstMsg = ws1.sent.map((raw) => JSON.parse(raw)).find((f) => f.type === "inbound.message");

    // 2) 同时发一条权限响应（停在 awaiting_receipt，未收 outbound.control.receipt）
    sock.respondPermission({
      sessId: "s-4509-concurrent",
      requestId: "perm-4509-1",
      behavior: "allow",
    });
    await vi.waitFor(() =>
      expect(ws1.sent.some((raw) => JSON.parse(raw).type === "inbound.permission_response")).toBe(true),
    );
    const firstPerm = ws1.sent
      .map((raw) => JSON.parse(raw))
      .find((f) => f.type === "inbound.permission_response");

    // 3) 4509 切流瞬断 → 600ms 内重连并收到 sys.relay_ready
    ws1.close(4509, "server_restart");
    vi.advanceTimersByTime(601);
    expect(FakeWS.instances.length).toBe(2);
    const ws2 = FakeWS.instances.at(-1)!;
    ws2.open();

    // 4) 断言新连接上两条载荷均以完全相同的身份字段自动重发且各仅 1 次
    await vi.waitFor(() => {
      const frames = ws2.sent.map((raw) => JSON.parse(raw));
      const msgs = frames.filter((f) => f.type === "inbound.message");
      const perms = frames.filter((f) => f.type === "inbound.permission_response");
      expect(msgs).toHaveLength(1);
      expect(perms).toHaveLength(1);
      expect(msgs[0].clientMessageId).toBe(firstMsg.clientMessageId);
      expect(msgs[0].idempotencyKey).toBe(firstMsg.idempotencyKey);
      expect(perms[0].controlId).toBe(firstPerm.controlId);
      expect(perms[0].requestId).toBe("perm-4509-1");
    });
    sock.stop();
  });

  test("cutover-fence 拒帧(CUTOVER_FENCING_RETRY_LATER) + 4509：0 红卡、0 遥测上报，600ms 重连后按原 clientMessageId 静默重发恰好 1 次", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    const reportProblemCard = vi.fn();
    const reportClientError = vi.fn();
    const sock = makeSocket({ reportProblemCard, reportClientError });
    sock.setGateReady(true);
    const ws1 = FakeWS.instances.at(-1)!;
    ws1.open();

    sock.ensureSession("s-cutover-fence", "main");
    await sock.sendMessage({ sessId: "s-cutover-fence", agentId: "main", text: "hi across cutover" });
    await vi.waitFor(() =>
      expect(ws1.sent.some((raw) => JSON.parse(raw).type === "inbound.message")).toBe(true),
    );
    const firstMsg = ws1.sent.map((raw) => JSON.parse(raw)).find((f) => f.type === "inbound.message");
    expect(firstMsg).toBeTruthy();

    // 旧槽命中 cutover-fence：先发 CUTOVER_FENCING_RETRY_LATER 帧，再紧跟 close(4509)
    ws1.onmessage?.({
      data: JSON.stringify({
        type: "error",
        code: "CUTOVER_FENCING_RETRY_LATER",
        message: "master cutover fencing; retry on new slot",
        retryable: true,
        peer: { id: "s-cutover-fence", kind: "dm" },
        clientMessageId: firstMsg.clientMessageId,
      }),
    });
    ws1.close(4509, "server_restart");

    // 600ms 内自动重连到新槽并收到 sys.relay_ready
    vi.advanceTimersByTime(601);
    expect(FakeWS.instances.length).toBe(2);
    const ws2 = FakeWS.instances.at(-1)!;
    ws2.open();

    await vi.waitFor(() => {
      const msgs = ws2.sent
        .map((raw) => JSON.parse(raw))
        .filter((f) => f.type === "inbound.message");
      expect(msgs).toHaveLength(1);
      expect(msgs[0].clientMessageId).toBe(firstMsg.clientMessageId);
      expect(msgs[0].idempotencyKey).toBe(firstMsg.idempotencyKey);
    });

    // 旧连接未重复发送，且会话内 0 红卡、0 问题卡上报、0 client error 上报
    expect(
      ws1.sent.map((raw) => JSON.parse(raw)).filter((f) => f.type === "inbound.message"),
    ).toHaveLength(1);
    const session = sock.sessions.get("s-cutover-fence")!;
    expect(session.messages.filter((m) => m._errorCode)).toHaveLength(0);
    expect(session.messages.find((m) => m.id === firstMsg.clientMessageId)?.status).not.toBe("error");
    expect(reportProblemCard).not.toHaveBeenCalled();
    expect(reportClientError).not.toHaveBeenCalled();
    sock.stop();
  });

  test("cutover-fence 滚动升级兼容：旧槽发 SESSION_PERSIST_UNAVAILABLE + 'cutover fencing' 文案同样 0 红卡静默重发到 ws2", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    const reportProblemCard = vi.fn();
    const reportClientError = vi.fn();
    const sock = makeSocket({ reportProblemCard, reportClientError });
    sock.setGateReady(true);
    const ws1 = FakeWS.instances.at(-1)!;
    ws1.open();

    sock.ensureSession("s-cutover-rolling", "main");
    await sock.sendMessage({ sessId: "s-cutover-rolling", agentId: "main", text: "rolling upgrade msg" });
    await vi.waitFor(() =>
      expect(ws1.sent.some((raw) => JSON.parse(raw).type === "inbound.message")).toBe(true),
    );
    const firstMsg = ws1.sent.map((raw) => JSON.parse(raw)).find((f) => f.type === "inbound.message");

    ws1.onmessage?.({
      data: JSON.stringify({
        type: "error",
        code: "SESSION_PERSIST_UNAVAILABLE",
        message: "master cutover fencing; retry on new slot",
        peer: { id: "s-cutover-rolling", kind: "dm" },
        clientMessageId: firstMsg.clientMessageId,
      }),
    });
    ws1.close(4509, "server_restart");

    vi.advanceTimersByTime(601);
    expect(FakeWS.instances.length).toBe(2);
    const ws2 = FakeWS.instances.at(-1)!;
    ws2.open();

    await vi.waitFor(() => {
      const msgs = ws2.sent
        .map((raw) => JSON.parse(raw))
        .filter((f) => f.type === "inbound.message");
      expect(msgs).toHaveLength(1);
      expect(msgs[0].clientMessageId).toBe(firstMsg.clientMessageId);
      expect(msgs[0].idempotencyKey).toBe(firstMsg.idempotencyKey);
    });

    const session = sock.sessions.get("s-cutover-rolling")!;
    expect(session.messages.filter((m) => m._errorCode)).toHaveLength(0);
    expect(session.messages.find((m) => m.id === firstMsg.clientMessageId)?.status).not.toBe("error");
    expect(reportProblemCard).not.toHaveBeenCalled();
    expect(reportClientError).not.toHaveBeenCalled();
    sock.stop();
  });

  test("对照负例：真实存储不可用 SESSION_PERSIST_UNAVAILABLE 仍按既有逻辑画红卡并上报，不被 cutover-fence 误吞", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    const reportProblemCard = vi.fn();
    const sock = makeSocket({ reportProblemCard });
    sock.setGateReady(true);
    const ws1 = FakeWS.instances.at(-1)!;
    ws1.open();

    sock.ensureSession("s-persist-fail", "main");
    await sock.sendMessage({ sessId: "s-persist-fail", agentId: "main", text: "real db failure" });
    await vi.waitFor(() =>
      expect(ws1.sent.some((raw) => JSON.parse(raw).type === "inbound.message")).toBe(true),
    );
    const firstMsg = ws1.sent.map((raw) => JSON.parse(raw)).find((f) => f.type === "inbound.message");

    ws1.onmessage?.({
      data: JSON.stringify({
        type: "error",
        code: "SESSION_PERSIST_UNAVAILABLE",
        message: "user message could not be durably admitted; retry safely",
        peer: { id: "s-persist-fail", kind: "dm" },
        clientMessageId: firstMsg.clientMessageId,
      }),
    });

    const session = sock.sessions.get("s-persist-fail")!;
    const errCards = session.messages.filter((m) => m._errorCode === "session_persist_unavailable");
    expect(errCards).toHaveLength(1);
    expect(session.messages.find((m) => m.id === firstMsg.clientMessageId)?.status).toBe("error");
    expect(session._sendingInFlight).toBe(false);
    expect(sock.offlineQueue.some((item) => item.msgId === firstMsg.clientMessageId)).toBe(false);
    expect(reportProblemCard).toHaveBeenCalledTimes(1);
    expect(reportProblemCard).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: "s-persist-fail",
        code: "session_persist_unavailable",
        presentation: "red",
        path: "immediate",
      }),
    );
    sock.stop();
  });

  test("cutover-fence 极端边界：消息不在 offlineQueue 时不出红卡且释放 _sendingInFlight 与 dispatchSlots，不卡死会话", () => {
    vi.useFakeTimers();
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    const reportProblemCard = vi.fn();
    const reportClientError = vi.fn();
    const sock = makeSocket({ reportProblemCard, reportClientError });
    sock.setGateReady(true);
    const ws1 = FakeWS.instances.at(-1)!;
    ws1.open();

    const session = sock.ensureSession("s-cutover-unqueued", "main");
    addMessage(session, "user", "already dequeued", { id: "u-unqueued", status: "sent" });
    session._sendingInFlight = true;
    session._activeClientMessageId = "u-unqueued";
    sock.dispatchSlots.set("s-cutover-unqueued", "u-unqueued");

    ws1.onmessage?.({
      data: JSON.stringify({
        type: "outbound.error",
        channel: "webchat",
        sessionKey: "agent:main:webchat:dm:s-cutover-unqueued",
        peer: { id: "s-cutover-unqueued", kind: "dm" },
        code: "CUTOVER_FENCING_RETRY_LATER",
        message: "master cutover fencing; retry on new slot",
        clientMessageId: "u-unqueued",
        isFinal: true,
      }),
    });

    expect(session.messages.filter((m) => m._errorCode)).toHaveLength(0);
    expect(session._sendingInFlight).toBe(false);
    expect(session._activeClientMessageId).toBeUndefined();
    expect(sock.dispatchSlots.has("s-cutover-unqueued")).toBe(false);
    expect(reportProblemCard).not.toHaveBeenCalled();
    expect(reportClientError).not.toHaveBeenCalled();
    sock.stop();
  });
});

// ═══════════════ §7 auto-continue 确定性 idempotencyKey（dedup 对账）═══════════════
describe("ChatSocket auto-continue deterministic idempotencyKey (#3)", () => {
  afterEach(() => {
    FakeWS.instances = [];
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  test("empty end_turn drives auto-continue with idem autocont-<sessId>-<targetMsgId>", () => {
    vi.useFakeTimers();
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    const sock = makeSocket();
    sock.setGateReady(true);
    const ws = FakeWS.instances.at(-1)!;
    ws.open();
    sock.sendMessage({ sessId: "s1", agentId: "main", text: "hi" });
    const userMsg = sock.sessions.get("s1")!.messages.find((m) => m.role === "user")!;
    // server 推空轮 end_turn final（无 answer 块）→ 应触发一次自动续写。
    ws.onmessage?.({
      data: JSON.stringify({
        type: "outbound.message",
        sessionKey: "agent:main:webchat:dm:s1",
        channel: "webchat",
        peer: { id: "s1", kind: "dm" },
        frameSeq: 1,
        isFinal: true,
        ts: 9e12,
        blocks: [],
        meta: { stopReason: "end_turn" },
      }),
    });
    vi.advanceTimersByTime(10); // 跑 deferred setTimeout(0) 的 auto-continue
    const autocont = ws.sent
      .map((d) => JSON.parse(d))
      .find((p) => typeof p.idempotencyKey === "string" && p.idempotencyKey.startsWith("autocont-"));
    expect(autocont).toBeTruthy();
    expect(autocont.idempotencyKey).toBe(`autocont-s1-${userMsg.id}`);
    // 确定性：同 (sessId,targetMsgId) 再算一次必得同 key（跨 tab/replay 可被 server dedup）。
    expect(autocont.idempotencyKey).toBe(`autocont-s1-${userMsg.id}`);
  });

  test("short action promise end_turn does not start another paid turn", () => {
    vi.useFakeTimers();
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    const sock = makeSocket();
    sock.setGateReady(true);
    const ws = FakeWS.instances.at(-1)!;
    ws.open();
    sock.sendMessage({
      sessId: "s1",
      agentId: "main",
      text: "检查问题",
      model: "gpt-5.6-sol",
      effortLevel: "high",
    });
    const inboundCountBeforeFinal = ws.sent
      .map((data) => JSON.parse(data))
      .filter((payload) => payload.type === "inbound.message").length;
    ws.onmessage?.({
      data: JSON.stringify({
        type: "outbound.message",
        sessionKey: "agent:main:webchat:dm:s1",
        channel: "webchat",
        peer: { id: "s1", kind: "dm" },
        frameSeq: 1,
        isFinal: true,
        ts: 9e12,
        blocks: [{ kind: "text", text: "好的，我现在检查并修复这个问题。" }],
        meta: { stopReason: "end_turn" },
      }),
    });
    vi.advanceTimersByTime(10);
    const sent = ws.sent.map((data) => JSON.parse(data));
    expect(sent.filter((payload) => payload.type === "inbound.message")).toHaveLength(inboundCountBeforeFinal);
    expect(sent.some((payload) =>
      String(payload.idempotencyKey ?? "").startsWith("autocont-preamble-"))).toBe(false);
    const session = sock.sessions.get("s1")!;
    expect(session.messages.some((message) =>
      message.role === "user" && message.text === "↻ 自动继续执行")).toBe(false);
    expect(session.messages.some((message) =>
      message.role === "assistant" && message.text === "好的，我现在检查并修复这个问题。")).toBe(true);
    expect(session._sendingInFlight).toBe(false);
  });

  test("合成续写复用被中断 turn 的路由字段(model/teamMode)——缺失会被 codex 计费闸拒", () => {
    // 2026-07-07 事故:服务重启自动续写不带 model/teamMode → 桥不做 codex 改写
    // (无 server requestId)→ 暖 codex 会话续写被 CODEX_BILLING_GUARD fail-closed。
    vi.useFakeTimers();
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    const sock = makeSocket();
    sock.setGateReady(true);
    const ws = FakeWS.instances.at(-1)!;
    ws.open();
    sock.sendMessage({ sessId: "s1", agentId: "main", text: "hi", model: "gpt-5.6-sol", teamMode: true, effortLevel: "high" });
    // 空轮 end_turn → 自动续写
    ws.onmessage?.({
      data: JSON.stringify({
        type: "outbound.message",
        sessionKey: "agent:main:webchat:dm:s1",
        channel: "webchat",
        peer: { id: "s1", kind: "dm" },
        frameSeq: 1,
        isFinal: true,
        ts: 9e12,
        blocks: [],
        meta: { stopReason: "end_turn" },
      }),
    });
    vi.advanceTimersByTime(10);
    const autocont = ws.sent
      .map((d) => JSON.parse(d))
      .find((p) => typeof p.idempotencyKey === "string" && p.idempotencyKey.startsWith("autocont-"));
    expect(autocont).toBeTruthy();
    expect(autocont.model).toBe("gpt-5.6-sol");
    expect(autocont.teamMode).toBe(true);
    expect(autocont.effortLevel).toBe("high");
  });

  test("服务重启 exact tape 自动恢复同样复用路由字段", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    const sock = makeSocket();
    sock.setGateReady(true);
    const ws = FakeWS.instances.at(-1)!;
    ws.open();
    sock.sendMessage({ sessId: "s1", agentId: "main", text: "跑团队任务", model: "gpt-5.6-sol", teamMode: true });
    // 模型尚未吐出首帧时恰逢部署：service_restart 必须释放旧 dispatch slot，
    // exact sync 带回安全终态后才能把恢复子轮真正发出去。
    ws.onmessage?.({
      data: JSON.stringify({
        type: "outbound.message",
        sessionKey: "agent:main:webchat:dm:s1",
        channel: "webchat",
        peer: { id: "s1", kind: "dm" },
        frameSeq: 1,
        isFinal: true,
        ts: 9e12,
        blocks: [],
        meta: { interrupted: "service_restart" },
      }),
    });
    const session = sock.sessions.get("s1")!;
    const source = session.messages.find((message) => message.role === "user")!;
    source._source = "server";
    session.messages.push({
      id: "restart-terminal",
      role: "assistant",
      text: "",
      ts: 9e12 + 2,
      _source: "server",
      _turnTapeId: "tape-restart",
      _clientMessageId: source.id,
      _errorCode: "service_restart",
    });
    await vi.advanceTimersByTimeAsync(29_999);
    expect(ws.sent.some(raw => JSON.parse(raw).idempotencyKey?.startsWith("recover-turn-"))).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const cont = ws.sent
      .map((d) => JSON.parse(d))
      .find((p) => typeof p.idempotencyKey === "string" && p.idempotencyKey.startsWith("recover-turn-"));
    expect(cont).toBeTruthy();
    expect(cont.model).toBe("gpt-5.6-sol");
    expect(cont.teamMode).toBe(true);
    expect(cont.content.recovery).toMatchObject({
      sourceClientMessageId: source.id,
      rootClientMessageId: source.id,
      attempt: 1,
      max: 10,
      automatic: true,
    });
  });
});

describe("resume_failed 游标仲裁(容器=唯一裁决者)", () => {
  // 语义修订(2026-07-11 boss 生产事故 webmrfo3rtrwhgi15):旧断言「to=0 一律视为陈旧信号、
  // 游标不动」被生产证伪 —— 容器回收重建后 outboundRing 从零计数,hello 仲裁答复
  // resume_failed{from:14,to:0,no_buffer} 是**容器本人**对自家空 ring 的权威裁决;游标不归零
  // 则新生代帧 seq=1..14 全被 acceptFrameSeq 黑洞:imageEdit 免模型直投轮只有一帧终帧,
  // 整轮蒸发(占位卡永转/结果只能靠 REST 对账迟到)。当年「只进不退」防的是 bridge 越权伪造
  // resume_failed,该源已根治(bridge 对自身 miss 刻意不发,replay 唯一裁决者=容器);
  // 空 ring 无帧可重放,归零零重复应用面。非重启签名(to>0)仍保持只进不退。
  test("重启签名(no_buffer,to=0) → 游标归零(冷容器新生代帧不被黑洞)", () => {
    const s = sess();
    applyResumeFailed(s, { type: "outbound.resume_failed", sessionKey: "agent:main:webchat:dm:s1", channel: "webchat", peer: { id: "s1", kind: "dm" }, from: 0, to: 42, reason: "buffer_miss" } as never, {});
    expect(s._lastFrameSeqByKey?.["agent:main:webchat:dm:s1"]).toBe(42);
    applyResumeFailed(s, { type: "outbound.resume_failed", sessionKey: "agent:main:webchat:dm:s1", channel: "webchat", peer: { id: "s1", kind: "dm" }, from: 42, to: 0, reason: "no_buffer" } as never, {});
    expect(s._lastFrameSeqByKey?.["agent:main:webchat:dm:s1"]).toBe(0);
  });
  test("非重启签名(to>0)仍只进不退(buffer_miss 带倒退 to 不回退游标)", () => {
    const s = sess();
    applyResumeFailed(s, { type: "outbound.resume_failed", sessionKey: "agent:main:webchat:dm:s1", channel: "webchat", peer: { id: "s1", kind: "dm" }, from: 0, to: 42, reason: "buffer_miss" } as never, {});
    applyResumeFailed(s, { type: "outbound.resume_failed", sessionKey: "agent:main:webchat:dm:s1", channel: "webchat", peer: { id: "s1", kind: "dm" }, from: 0, to: 7, reason: "buffer_miss" } as never, {});
    expect(s._lastFrameSeqByKey?.["agent:main:webchat:dm:s1"]).toBe(42);
  });
});

// ═══════════════ 归档 / 上下文重建文案（SESSION_ARCHIVE_DESIGN §5）═══════════════
describe("归档 / 上下文重建文案（§5 统一权威）", () => {
  test("contextRebuiltNotice：注入条数占位 + 合同原文", () => {
    expect(contextRebuiltNotice(40)).toBe(
      "已重新加载会话上下文(最近 40 条对话摘要)。更早的细节助手可能记不全,如需引用旧内容可直接粘贴。",
    );
  });
  test("loadOlderHistoryLabel：剩余条数占位 + 合同原文", () => {
    expect(loadOlderHistoryLabel(120)).toBe("从云端加载更早的历史(还有 120 条)");
  });
});

// ═══════════════ sys.context_rebuilt 帧 → system 提示行（§3.3）═══════════════
describe("sys.context_rebuilt 帧处理", () => {
  afterEach(() => {
    FakeWS.instances = [];
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  function openWithTurn() {
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    const sock = makeSocket();
    sock.setGateReady(true);
    const ws = FakeWS.instances.at(-1)!;
    ws.open();
    sock.sendMessage({ sessId: "s1", agentId: "main", text: "hi" });
    const clientMessageId = sock.sessions.get("s1")!._activeClientMessageId!;
    ws.onmessage?.({ data: JSON.stringify({
      type: "outbound.ack",
      admitted: true,
      peer: { id: "s1", kind: "dm" },
      clientMessageId,
    }) });
    return { sock, ws };
  }

  test("插入一条 client-owned system 提示行(§5 文案) + 会话 transient 软提示", () => {
    const { sock, ws } = openWithTurn();
    ws.onmessage?.({
      data: JSON.stringify({
        type: "sys.context_rebuilt",
        channel: "webchat",
        peer: { id: "s1", kind: "dm" },
        agentId: "main",
        messageCount: 40,
        frameSeq: 5,
        ts: 9e12,
      }),
    });
    const s = sock.sessions.get("s1")!;
    const sysRows = s.messages.filter((m) => m.role === "system");
    expect(sysRows).toHaveLength(1);
    expect(sysRows[0].text).toBe(contextRebuiltNotice(40));
    expect(isServerAuthoredRow(sysRows[0])).toBe(false); // client-owned
    // P0-5: 不再额外写入同文案 transientNotice，避免与 SystemCard 同屏双卡重复。
    expect(sock.getTransientNotice("s1")).toBeNull();
    sock.stop();
  });

  test("幂等：同帧(同 frameSeq)重复到达只插一条", () => {
    const { sock, ws } = openWithTurn();
    const frame = JSON.stringify({
      type: "sys.context_rebuilt",
      channel: "webchat",
      peer: { id: "s1", kind: "dm" },
      messageCount: 40,
      frameSeq: 5,
      ts: 9e12,
    });
    ws.onmessage?.({ data: frame });
    ws.onmessage?.({ data: frame }); // reconnect replay
    const s = sock.sessions.get("s1")!;
    expect(s.messages.filter((m) => m.role === "system")).toHaveLength(1);
    sock.stop();
  });

  test("system 提示行经 full 对账合并不被抹掉(server 从不产出 system 行)", () => {
    const { sock, ws } = openWithTurn();
    ws.onmessage?.({
      data: JSON.stringify({
        type: "sys.context_rebuilt",
        peer: { id: "s1", kind: "dm" },
        messageCount: 12,
        frameSeq: 3,
        ts: 9e12,
      }),
    });
    const s = sock.sessions.get("s1")!;
    const sysId = s.messages.find((m) => m.role === "system")!.id;
    // 随后 server full 对账(只带回 server-authored 助手行,绝不含 system 行)。
    const srv = (id: string, seq: number): ChatMessage =>
      ({ id, role: "assistant", text: "答", ts: seq, _source: "server", _seq: seq }) as ChatMessage;
    sock.applyServerMessages("s1", "main", [srv("srv1", 1)], true, 1);
    expect(sock.sessions.get("s1")!.messages.some((m) => m.id === sysId)).toBe(true); // 未被丢弃
    sock.stop();
  });
});

// ═══════════════ 同步权威传播:过期载荷整体拒绝(版本护栏)═══════════════
describe("applyServerMessages 版本护栏", () => {
  const srvRow = (id: string, seq: number, updTs: number): ChatMessage =>
    ({ id, role: "assistant", text: `v${updTs}`, ts: updTs, _source: "server", _seq: seq, _orderSeq: seq }) as ChatMessage;

  test("被证明过期的载荷(updatedAt<水位)整体丢弃:不覆盖消息、不回退归档计数、水位不动", () => {
    const sock = makeSocket();
    sock.applyServerMessages("s1", "main", [srvRow("srv-a", 2, 200)], true, 2, {
      archivedThroughSeq: 0, archivedCount: 7, serverUpdatedAt: 200,
    });
    const before = sock.sessions.get("s1")!;
    expect(before.messages.find((m) => m.id === "srv-a")!.text).toBe("v200");
    // 旧 full 晚到:同 id 旧内容 + 回退的归档计数 → 必须整体无副作用
    sock.applyServerMessages("s1", "main", [srvRow("srv-a", 1, 100)], true, 1, {
      archivedThroughSeq: 0, archivedCount: 3, serverUpdatedAt: 100,
    });
    const s = sock.sessions.get("s1")!;
    expect(s.messages.find((m) => m.id === "srv-a")!.text).toBe("v200");
    expect(s._archivedCount).toBe(7);
    expect(s._lastServerSyncUpdatedAt).toBe(200);
    sock.stop();
  });

  test("免单事务推进版本后，晚到的免单前 full 被整体拒绝", () => {
    const sock = makeSocket();
    const applied = {
      ...srvRow("srv-waived", 2, 201),
      usage: { costCredits: "259", waived: true },
    };
    sock.applyServerMessages("s1", "main", [applied], true, 2, { serverUpdatedAt: 201 });
    sock.applyServerMessages(
      "s1",
      "main",
      [{ ...srvRow("srv-waived", 2, 200), usage: { costCredits: "259" } }],
      true,
      2,
      { serverUpdatedAt: 200 },
    );
    const message = sock.sessions.get("s1")!.messages.find((m) => m.id === "srv-waived")!;
    expect(message.text).toBe("v201");
    expect(message.usage?.waived).toBe(true);
    sock.stop();
  });

  test("live 免单先到时，同版本旧 full 可更新其他字段但不能撤销 waived", () => {
    const sock = makeSocket();
    const turnKey = "d".repeat(64);
    sock.applyServerMessages(
      "s1",
      "main",
      [{ ...srvRow("srv-waived", 2, 200), _turnKey: turnKey, usage: { costCredits: "259" } }],
      true,
      2,
      { serverUpdatedAt: 200 },
    );
    const session = sock.sessions.get("s1")!;
    applyCostWaived(session, {
      type: "outbound.cost_waived",
      sessionId: "s1",
      turnKey,
      refundedCredits: "259",
    });
    sock.applyServerMessages(
      "s1",
      "main",
      [{ ...srvRow("srv-waived", 2, 199), _turnKey: turnKey, usage: { costCredits: "300" } }],
      true,
      2,
      { serverUpdatedAt: 200 },
    );
    const message = session.messages.find((m) => m.id === "srv-waived")!;
    expect(message.text).toBe("v199");
    expect(message.usage).toEqual({ costCredits: "300", waived: true });
    sock.stop();
  });

  test("等于/高于水位的载荷正常应用,水位随 full 与增量共同推进", () => {
    const sock = makeSocket();
    sock.applyServerMessages("s1", "main", [srvRow("srv-a", 2, 200)], true, 2, { serverUpdatedAt: 200 });
    // 增量推进水位到 300
    sock.applyServerMessages("s1", "main", [srvRow("srv-b", 3, 300)], false, 3, { serverUpdatedAt: 300 });
    expect(sock.sessions.get("s1")!._lastServerSyncUpdatedAt).toBe(300);
    // 250 的旧 full(介于两者)被拒:srv-b 不被"缺席删除"
    sock.applyServerMessages("s1", "main", [srvRow("srv-a", 2, 200)], true, 2, { serverUpdatedAt: 250 });
    expect(sock.sessions.get("s1")!.messages.some((m) => m.id === "srv-b")).toBe(true);
    // 350 的 fresh full 不含 srv-b → 版本护栏通过,缺席删除传播生效
    sock.applyServerMessages("s1", "main", [srvRow("srv-a", 2, 340)], true, 2, { serverUpdatedAt: 350 });
    expect(sock.sessions.get("s1")!.messages.some((m) => m.id === "srv-b")).toBe(false);
    sock.stop();
  });

  test("无版本信息的载荷照常合并但不授出缺席删除", () => {
    const sock = makeSocket();
    sock.applyServerMessages("s1", "main", [srvRow("srv-a", 2, 200)], true, 2, { serverUpdatedAt: 200 });
    sock.applyServerMessages("s1", "main", [srvRow("srv-c", 4, 400)], true, 4);
    const s = sock.sessions.get("s1")!;
    expect(s.messages.some((m) => m.id === "srv-c")).toBe(true);
    expect(s.messages.some((m) => m.id === "srv-a")).toBe(true); // 缺席但无授权 → 保留
    sock.stop();
  });
});

describe("applyPermissionRequest — frameSeq exemption + requestId dedupe", () => {
  const sessionKey = "agent:main:webchat:dm:s1";
  const requestId = "ask-user:" + "cd".repeat(16);

  function permFrame(over: Record<string, unknown> = {}): OutboundPermissionRequestWire {
    return {
      type: "outbound.permission_request",
      sessionKey,
      channel: "webchat",
      peer: { id: "s1", kind: "dm" },
      requestId,
      toolName: "AskUserQuestion",
      detachedAskUser: true,
      expiresAt: Date.now() + 24 * 60 * 60_000,
      ...over,
    } as OutboundPermissionRequestWire;
  }

  test("a later frameSeq does not permanently drop an earlier permission_request", () => {
    const s = sess();
    applyOutboundMessage(s, msgFrame({
      sessionKey,
      frameSeq: 240,
      isFinal: false,
      blocks: [{ kind: "text", text: "tool result already arrived" }],
    }));
    expect(getFrameSeqCursor(s._lastFrameSeqByKey, s._lastFrameSeq, sessionKey)).toBe(240);

    const card = applyPermissionRequest(s, permFrame({ frameSeq: 239 }));
    expect(card).not.toBeNull();
    expect(card!.requestId).toBe(requestId);
    expect(card!._detachedAskUser).toBe(true);
    expect(s.messages.filter((m) => m.role === "permission" && m.requestId === requestId)).toHaveLength(1);
    // Must not rewind the cursor — other frame types keep drop-on-regression.
    expect(getFrameSeqCursor(s._lastFrameSeqByKey, s._lastFrameSeq, sessionKey)).toBe(240);
  });

  test("the same requestId is not rendered as two cards", () => {
    const s = sess();
    const first = applyPermissionRequest(s, permFrame({ frameSeq: 10 }));
    const second = applyPermissionRequest(s, permFrame({ frameSeq: 9 }));
    expect(first).toBeTruthy();
    expect(second).toBe(first);
    expect(s.messages.filter((m) => m.role === "permission" && (m.requestId === requestId || m.id === requestId))).toHaveLength(1);
  });
});

describe("applyPermissionSettled — frameSeq exemption + requestId idempotency", () => {
  const sessionKey = "agent:main:webchat:dm:s1";
  const requestId = "ask-user:" + "ef".repeat(16);

  function permFrame(over: Record<string, unknown> = {}): OutboundPermissionRequestWire {
    return {
      type: "outbound.permission_request",
      sessionKey,
      channel: "webchat",
      peer: { id: "s1", kind: "dm" },
      requestId,
      toolName: "AskUserQuestion",
      detachedAskUser: true,
      ...over,
    } as OutboundPermissionRequestWire;
  }

  function settledFrame(over: Record<string, unknown> = {}): OutboundPermissionSettledWire {
    return {
      type: "outbound.permission_settled",
      sessionKey,
      channel: "webchat",
      peer: { id: "s1", kind: "dm" },
      requestId,
      behavior: "allow",
      reason: "remote",
      answers: { "Which editor?": "Vim" },
      ...over,
    } as OutboundPermissionSettledWire;
  }

  test("settled arriving before request still marks the later card resolved", () => {
    const s = sess();
    applyOutboundMessage(s, msgFrame({
      sessionKey,
      frameSeq: 240,
      isFinal: false,
      blocks: [{ kind: "text", text: "tool result already arrived" }],
    }));
    applyPermissionSettled(s, settledFrame({ frameSeq: 239 }));
    expect(s.messages.filter((m) => m.role === "permission")).toHaveLength(0);
    expect(getFrameSeqCursor(s._lastFrameSeqByKey, s._lastFrameSeq, sessionKey)).toBe(240);

    const card = applyPermissionRequest(s, permFrame({ frameSeq: 238 }));
    expect(card).not.toBeNull();
    expect(card!._resolved).toBe(true);
    expect(card!._behavior).toBe("allow");
    expect(card!._settledReason).toBe("remote");
    expect(card!._answers).toEqual({ "Which editor?": "Vim" });
    expect(s.messages.filter((m) => m.role === "permission" && m.requestId === requestId)).toHaveLength(1);
    expect(getFrameSeqCursor(s._lastFrameSeqByKey, s._lastFrameSeq, sessionKey)).toBe(240);
  });

  test("duplicate settled frames do not create a second card or undo resolution", () => {
    const s = sess();
    const card = applyPermissionRequest(s, permFrame({ frameSeq: 10 }))!;
    applyPermissionSettled(s, settledFrame({ frameSeq: 11, behavior: "allow" }));
    applyPermissionSettled(s, settledFrame({ frameSeq: 9, behavior: "allow" }));
    applyPermissionSettled(s, settledFrame({ frameSeq: 12, behavior: "allow" }));
    expect(s.messages.filter((m) => m.role === "permission" && m.requestId === requestId)).toHaveLength(1);
    expect(card._resolved).toBe(true);
    expect(card._behavior).toBe("allow");
  });
});

describe("INC-20260903-PENDING-PERMISSION-ZOMBIE — a settled requestId never re-opens a waiting card", () => {
  const sessionKey = "agent:main:webchat:dm:webmtk6eghge4d8zo";
  const requestId = "toolu_01ZombieBash";
  const clientMessageId = "m-mtk6eghg-7p-lxal";

  function permFrame(over: Record<string, unknown> = {}): OutboundPermissionRequestWire {
    return {
      type: "outbound.permission_request",
      sessionKey,
      channel: "webchat",
      peer: { id: "webmtk6eghge4d8zo", kind: "dm" },
      requestId,
      toolName: "Bash",
      toolUseId: requestId,
      clientMessageId,
      inputPreview: "git status",
      ...over,
    } as OutboundPermissionRequestWire;
  }

  function settledFrame(over: Record<string, unknown> = {}): OutboundPermissionSettledWire {
    return {
      type: "outbound.permission_settled",
      sessionKey,
      channel: "webchat",
      peer: { id: "webmtk6eghge4d8zo", kind: "dm" },
      requestId,
      behavior: "deny",
      reason: "disconnect",
      ...over,
    } as OutboundPermissionSettledWire;
  }

  test("hello catch-up re-sending a request the browser saw settled creates no card (card dropped by full-sync)", () => {
    const s = sess();
    const card = applyPermissionRequest(s, permFrame())!;
    expect(card._resolved).toBe(false);
    applyPermissionSettled(s, settledFrame());
    expect(card._resolved).toBe(true);
    expect(isSettledPermissionRequestId(s, requestId)).toBe(true);

    // Full-sync / owner reset dropped the resolved card; the stale Master row
    // is replayed at the next hello.
    s.messages = s.messages.filter((m) => m.role !== "permission");
    const zombie = applyPermissionRequest(s, permFrame());
    expect(zombie).toBeNull();
    expect(s.messages.filter((m) => m.role === "permission")).toHaveLength(0);
  });

  test("while the resolved card is still present, a re-sent request returns it unchanged (no second card)", () => {
    const s = sess();
    const card = applyPermissionRequest(s, permFrame())!;
    applyPermissionSettled(s, settledFrame({ behavior: "allow", reason: "remote" }));
    const again = applyPermissionRequest(s, permFrame());
    expect(again).toBe(card);
    expect(card._resolved).toBe(true);
    expect(s.messages.filter((m) => m.role === "permission")).toHaveLength(1);
  });

  test("settled overtaking its request still materialises exactly one card, already resolved", () => {
    const s = sess();
    applyPermissionSettled(s, settledFrame({ behavior: "deny", reason: "timeout" }));
    expect(isSettledPermissionRequestId(s, requestId)).toBe(true);
    const card = applyPermissionRequest(s, permFrame());
    expect(card).not.toBeNull();
    expect(card!._resolved).toBe(true);
    expect(card!._settledReason).toBe("timeout");
    // The stash is consumed; a later replay of the same request is now a zombie.
    s.messages = s.messages.filter((m) => m.role !== "permission");
    expect(applyPermissionRequest(s, permFrame())).toBeNull();
  });

  test("detached ask_user prompts are exempt: a settled id may still be re-materialised by the tape", () => {
    const s = sess();
    const askId = "ask-user:" + "ab".repeat(16);
    rememberSettledPermissionRequestId(s, askId);
    const card = applyPermissionRequest(s, permFrame({
      requestId: askId, toolName: "AskUserQuestion", detachedAskUser: true, clientMessageId: undefined, toolUseId: undefined,
    }));
    expect(card).not.toBeNull();
    expect(card!.id).toBe(askId);
  });

  test("the remembered set is bounded FIFO and ignores empty ids", () => {
    const s = sess();
    rememberSettledPermissionRequestId(s, undefined);
    rememberSettledPermissionRequestId(s, "");
    expect(s._settledPermissionRequestIds).toBeUndefined();
    for (let i = 0; i < SETTLED_PERMISSION_REQUEST_IDS_MAX + 5; i++) {
      rememberSettledPermissionRequestId(s, `req-${i}`);
    }
    const keys = Object.keys(s._settledPermissionRequestIds!);
    expect(keys).toHaveLength(SETTLED_PERMISSION_REQUEST_IDS_MAX);
    expect(isSettledPermissionRequestId(s, "req-0")).toBe(false);
    expect(isSettledPermissionRequestId(s, "req-4")).toBe(false);
    expect(isSettledPermissionRequestId(s, "req-5")).toBe(true);
    expect(isSettledPermissionRequestId(s, `req-${SETTLED_PERMISSION_REQUEST_IDS_MAX + 4}`)).toBe(true);
    // Re-remembering an existing id does not evict anything.
    rememberSettledPermissionRequestId(s, "req-5");
    expect(Object.keys(s._settledPermissionRequestIds!)).toHaveLength(SETTLED_PERMISSION_REQUEST_IDS_MAX);
  });
});


describe("openDispatch hydrate restores in-flight", () => {
  test("GET session openDispatch sets sending state when no live frames", () => {
    const sock = makeSocket();
    sock.applyServerMessages("s-open", "main", [], true, 0, {
      openDispatch: {
        dispatchId: "d1",
        clientMessageId: "m-open-1",
        status: "accepted",
      },
    });
    const session = sock.sessions.get("s-open")!;
    expect(session._sendingInFlight).toBe(true);
    expect(session._activeClientMessageId).toBe("m-open-1");
    sock.stop();
  });

  test("prior-turn tape + empty live journal does not hide 思考中 for the new turn", async () => {
    vi.useFakeTimers();
    let sock!: ChatSocket;
    const syncSession = vi.fn(async () => true);
    sock = makeSocket({ syncSession });
    const now = Date.now();
    sock.loadStored({
      id: "s-open-2",
      agentId: "main",
      title: "s-open-2",
      messages: [
        { id: "u-old", role: "user", text: "previous", ts: now - 60_000, status: "replied" },
        {
          id: "a-old",
          role: "assistant",
          text: "previous answer",
          ts: now - 59_000,
          _source: "server",
          _clientMessageId: "u-old",
        },
        { id: "m-open-2", role: "user", text: "根治下", ts: now, status: "sent" },
      ],
      createdAt: now - 60_000,
      lastAt: now,
      _sendingInFlight: true,
      _activeClientMessageId: "m-open-2",
      _turnStartedAt: now,
    });

    await Promise.resolve();
    const session = sock.sessions.get("s-open-2")!;
    expect(session._sendingInFlight).toBe(true);
    expect(session._activeClientMessageId).toBe("m-open-2");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(session._sendingInFlight).toBe(true);
    sock.stop();
  });
});

describe("send_to_agent background card", () => {
  test("stays running after parent turn_completed and keeps child process until done", () => {
    const s = sess();
    s._sendingInFlight = true;
    applyOutboundMessage(
      s,
      msgFrame({
        frameSeq: 1,
        blocks: [
          {
            kind: "tool_use",
            toolName: "mcp__openclaude-memory__send_to_agent",
            blockId: "tool-sta",
            inputJson: { agentId: "research-assistant", message: "查萧山" },
          },
        ],
      }),
    );
    applyOutboundMessage(
      s,
      msgFrame({
        frameSeq: 2,
        blocks: [
          {
            kind: "delegate_progress",
            runId: "dlg-sta",
            agentId: "research-assistant",
            goal: "查萧山",
            phase: "start",
          },
        ],
      }),
    );
    applyOutboundMessage(
      s,
      msgFrame({
        frameSeq: 3,
        blocks: [
          {
            kind: "tool_result",
            toolUseBlockId: "tool-sta",
            output: JSON.stringify({ status: "running", jobId: "dlgjob-1" }),
          },
        ],
      }),
    );
    const group = s.messages.find((m) => m.role === "agent-group");
    expect(group).toBeTruthy();
    expect(group?._background).toBe(true);
    expect(group?._completed).toBeFalsy();

    applyOutboundMessage(
      s,
      msgFrame({
        frameSeq: 4,
        isFinal: true,
        meta: { stopReason: "end_turn" },
        blocks: [{ kind: "text", text: "已交给科研助手", messageId: "srv-a" }],
      }),
    );
    expect(group?._completed).toBeFalsy();

    applyOutboundMessage(
      s,
      msgFrame({
        frameSeq: 5,
        isFinal: false,
        blocks: [
          {
            kind: "delegate_progress",
            runId: "dlg-sta",
            agentId: "research-assistant",
            goal: "查萧山",
            phase: "text",
            block: { kind: "text", text: "正在检索" },
          },
        ],
      }),
    );
    expect(group?._completed).toBeFalsy();
    expect(group?.childBlocks?.some((c) => c.kind === "text" && c.text === "正在检索")).toBe(true);

    applyOutboundMessage(
      s,
      msgFrame({
        frameSeq: 6,
        blocks: [
          {
            kind: "delegate_progress",
            runId: "dlg-sta",
            agentId: "research-assistant",
            goal: "查萧山",
            phase: "done",
            text: "结论",
          },
        ],
      }),
    );
    expect(group?._completed).toBe(true);
  });

  test("running status unwraps MCP wrapper output", () => {
    const s = sess();
    s._sendingInFlight = true;
    applyOutboundMessage(
      s,
      msgFrame({
        frameSeq: 1,
        blocks: [
          {
            kind: "tool_use",
            toolName: "codex:mcpToolCall",
            blockId: "tool-wrap",
            inputJson: {
              server: "openclaude-memory",
              tool: "send_to_agent",
              arguments: { agentId: "research-assistant", message: "查萧山" },
            },
          },
        ],
      }),
    );
    applyOutboundMessage(
      s,
      msgFrame({
        frameSeq: 2,
        blocks: [
          {
            kind: "tool_result",
            toolUseBlockId: "tool-wrap",
            output: JSON.stringify({
              server: "openclaude-memory",
              tool: "send_to_agent",
              result: {
                content: [{ type: "text", text: JSON.stringify({ status: "running", jobId: "dlgjob-w" }) }],
              },
            }),
          },
        ],
      }),
    );
    const group = s.messages.find((m) => m.role === "agent-group");
    expect(group?._background).toBe(true);
    expect(group?._completed).toBeFalsy();
    applyOutboundMessage(
      s,
      msgFrame({
        frameSeq: 3,
        isFinal: true,
        meta: { stopReason: "end_turn" },
        blocks: [{ kind: "text", text: "已派出", messageId: "srv-b" }],
      }),
    );
    expect(group?._completed).toBeFalsy();
  });
});

describe("send_to_agent exact job correlation", () => {
  test("two identical goals bind to their own background cards", () => {
    const s = sess();
    s._sendingInFlight = true;
    for (const [seq, blockId] of [[1, "tool-same-a"], [2, "tool-same-b"]] as const) {
      applyOutboundMessage(s, msgFrame({ frameSeq: seq, blocks: [{
        kind: "tool_use",
        toolName: "mcp__openclaude-memory__send_to_agent",
        blockId,
        inputJson: { agentId: "research-assistant", message: "同一个目标" },
      }] }));
    }
    for (const [seq, runId, jobId] of [[3, "run-a", "dlgjob-a"], [4, "run-b", "dlgjob-b"]] as const) {
      applyOutboundMessage(s, msgFrame({ frameSeq: seq, blocks: [{
        kind: "delegate_progress",
        runId,
        jobId,
        agentId: "research-assistant",
        goal: "同一个目标",
        phase: "start",
      }] }));
    }
    for (const [seq, blockId, jobId] of [[5, "tool-same-a", "dlgjob-a"], [6, "tool-same-b", "dlgjob-b"]] as const) {
      applyOutboundMessage(s, msgFrame({ frameSeq: seq, blocks: [{
        kind: "tool_result",
        toolUseBlockId: blockId,
        output: JSON.stringify({ status: "running", jobId }),
      }] }));
    }
    let groups = s.messages.filter((message) => message.role === "agent-group");
    expect(groups).toHaveLength(2);
    expect(s.messages.filter((message) => message.role === "delegate-progress")).toHaveLength(0);
    expect(new Set(groups.map((group) => group._delegateRunId))).toEqual(new Set(["run-a", "run-b"]));

    for (const [seq, runId, jobId] of [[7, "run-a", "dlgjob-a"], [8, "run-b", "dlgjob-b"]] as const) {
      applyOutboundMessage(s, msgFrame({ frameSeq: seq, blocks: [{
        kind: "delegate_progress",
        runId,
        jobId,
        agentId: "research-assistant",
        goal: "同一个目标",
        phase: "done",
      }] }));
    }
    groups = s.messages.filter((message) => message.role === "agent-group");
    expect(groups.every((group) => group._completed)).toBe(true);
  });
});

describe("CCB ExecuteExtraTool wrapper → delegate agent-group", () => {
  const envelope = (text: string, toolName: string) =>
    JSON.stringify({ result: [{ type: "text", text }], tool_name: toolName });

  test("ExecuteExtraTool{delegate_task} live frames become an agent-group with friendly preview", () => {
    const s = sess();
    s._sendingInFlight = true;
    applyOutboundMessage(
      s,
      msgFrame({
        frameSeq: 1,
        blocks: [
          {
            kind: "tool_use",
            toolName: "ExecuteExtraTool",
            blockId: "tool-eet-1",
            inputJson: {
              tool_name: "mcp__openclaude-memory__delegate_task",
              params: { agentId: "auditor", goal: "审计方案" },
            },
          },
        ],
      }),
    );
    const group = s.messages.find((m) => m.role === "agent-group");
    expect(group).toBeTruthy();
    expect(group?._delegate).toBe(true);
    expect(group?._delegateAgentId).toBe("auditor");
    expect(group?.text).toBe("审计方案");
    expect(group?._background).toBeFalsy();

    applyOutboundMessage(
      s,
      msgFrame({
        frameSeq: 2,
        blocks: [
          {
            kind: "tool_result",
            toolUseBlockId: "tool-eet-1",
            output: envelope("审计通过,无 blocker。", "mcp__openclaude-memory__delegate_task"),
          },
        ],
      }),
    );
    expect(group?._completed).toBe(true);
    expect(group?._resultPreview).toBe("审计通过,无 blocker。");
    expect(s.messages.filter((m) => m.role === "tool" && m.toolName === "ExecuteExtraTool")).toHaveLength(0);
  });

  test("ExecuteExtraTool{send_to_agent} running envelope keeps the group background with jobId", () => {
    const s = sess();
    s._sendingInFlight = true;
    applyOutboundMessage(
      s,
      msgFrame({
        frameSeq: 1,
        blocks: [
          {
            kind: "tool_use",
            toolName: "ExecuteExtraTool",
            blockId: "tool-eet-2",
            inputJson: {
              tool_name: "mcp__openclaude-memory__send_to_agent",
              params: { agentId: "research-assistant", message: "查资料" },
            },
          },
        ],
      }),
    );
    applyOutboundMessage(
      s,
      msgFrame({
        frameSeq: 2,
        blocks: [
          {
            kind: "tool_result",
            toolUseBlockId: "tool-eet-2",
            output: envelope(
              JSON.stringify({ status: "running", jobId: "dlgjob-eet" }),
              "mcp__openclaude-memory__send_to_agent",
            ),
          },
        ],
      }),
    );
    const group = s.messages.find((m) => m.role === "agent-group");
    expect(group?._background).toBe(true);
    expect(group?._completed).toBeFalsy();
    expect(group?._delegateJobId).toBe("dlgjob-eet");
    expect(group?._resultPreview ?? "").not.toMatch(/^\{/);
  });

  test("persisted ExecuteExtraTool{delegate_task} tool row normalizes into an agent-group; fan-out stays a tool card", () => {
    const s = sess();
    s.messages.push({
      id: "t-eet-hist",
      text: "",
      role: "tool",
      toolName: "ExecuteExtraTool",
      blockId: "b-eet-hist",
      inputJson: { tool_name: "mcp__openclaude-memory__delegate_task", params: { agentId: "main", goal: "历史委派" } },
      output: envelope("done", "mcp__openclaude-memory__delegate_task"),
      _completed: true,
      ts: 1,
    } as ChatMessage);
    s.messages.push({
      id: "t-eet-fanout",
      text: "",
      role: "tool",
      toolName: "ExecuteExtraTool",
      blockId: "b-eet-fanout",
      inputJson: { tool_name: "mcp__openclaude-memory__delegate_tasks", params: { tasks: [{ agentId: "a", goal: "g" }] } },
      output: envelope("并行委派 1 个子任务已全部返回", "mcp__openclaude-memory__delegate_tasks"),
      _completed: true,
      ts: 2,
    } as ChatMessage);
    normalizeDelegateCards(s);
    const hist = s.messages.find((m) => m.id === "t-eet-hist");
    expect(hist?.role).toBe("agent-group");
    expect(hist?._delegateAgentId).toBe("main");
    expect(hist?._resultPreview).toBe("done");
    const fanout = s.messages.find((m) => m.id === "t-eet-fanout");
    expect(fanout?.role).toBe("tool");
  });
});


describe("existing route placeholder restores only durable recovery fences", () => {
  test("hydration unions valid true decisions and matching user markers without clobbering live state or emitting", () => {
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    const persistPendingDispatch = vi.fn(async () => {});
    const persistPendingControl = vi.fn(async () => {});
    const sock = makeSocket({ persistPendingDispatch, persistPendingControl });
    sock.setGateReady(true);
    const ws = FakeWS.instances.at(-1)!; ws.open();
    const live = sock.ensureSession("s-fence", "main");
    const routing = { model: "gpt-6-luna", teamMode: false, effortLevel: "high" as const };
    const card = { disposition: "card", tone: "red", title: "live title", message: "live text" } as const;
    live.messages.push({ id: "u-source", role: "user", text: "live request", ts: 1, _routing: routing },
      { id: "live-error", role: "assistant", text: "", ts: 2, _clientMessageId: "u-source", _errorCode: "engine_error", _errorCardSnapshot: card });
    live._sendingInFlight = true; live._activeClientMessageId = "u-active";
    live._lastRouting = routing; live._automaticRecoveryDecisions = { "u-live": true };
    const messages = live.messages, queue = sock.offlineQueue, beforeFrames = [...ws.sent];
    sock.loadStored({ id: live.id, agentId: "other", title: "stale title", createdAt: 0, lastAt: 0,
      messages: [{ id: "u-source", role: "user", text: "stale request", ts: 0, _automaticRecoveryAttempted: true },
        { id: "not-a-user", role: "assistant", text: "", ts: 0, _automaticRecoveryAttempted: true }],
      _automaticRecoveryDecisions: { "u-source": true, "u-future": true, "u-live": false, "bad:source": true, "not-true": 1 } as any,
      _sendingInFlight: false, _activeClientMessageId: "stale-active" });
    expect(live.messages).toBe(messages);
    expect(live.messages[0]).toMatchObject({ text: "live request", _routing: routing, _automaticRecoveryAttempted: true });
    expect(live.messages[1]?._errorCardSnapshot).toBe(card);
    expect(live._lastRouting).toBe(routing);
    expect(live._sendingInFlight).toBe(true); expect(live._activeClientMessageId).toBe("u-active");
    expect(live._automaticRecoveryDecisions).toEqual({ "u-live": true, "u-source": true, "u-future": true });
    expect(sock.offlineQueue).toBe(queue); expect(queue).toHaveLength(0);
    expect(ws.sent).toEqual(beforeFrames);
    expect(persistPendingDispatch).not.toHaveBeenCalled(); expect(persistPendingControl).not.toHaveBeenCalled();
    sock.stop();
  });
  test("inherited keys, arrays and non-true values cannot add decisions", () => {
    const sock = makeSocket(); const live = sock.ensureSession("s-invalid", "main");
    const base = { id: live.id, agentId: "main", title: "", createdAt: 0, lastAt: 0, messages: [] };
    for (const raw of [Object.create({ "u-inherited": true }), [true], { "u-false": false, "u-string": "true", "bad:source": true }]) {
      sock.loadStored({ ...base, _automaticRecoveryDecisions: raw as any });
      expect(live._automaticRecoveryDecisions).toBeUndefined();
    }
    sock.stop();
  });
  test("existing placeholder decision prevents an old REST error from scheduling a child", async () => {
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    const sock = makeSocket({ syncSession: async () => {} }); sock.setGateReady(true);
    const ws = FakeWS.instances.at(-1)!; ws.open();
    sock.ensureSession("s-old-rest", "main");
    sock.loadStored({ id: "s-old-rest", agentId: "main", title: "", createdAt: 0, lastAt: 0,
      messages: [], _automaticRecoveryDecisions: { "u-old-rest": true } });
    const rows: ChatMessage[] = [
      { id: "u-old-rest", role: "user", text: "old request", ts: 1, _source: "server", _routing: { model: "gpt-6-luna", teamMode: false } },
      { id: "thinking-old-rest", role: "thinking", text: "saved checkpoint", ts: 2, _source: "server", _turnTapeId: "tape-old", _clientMessageId: "u-old-rest" },
      { id: "error-old-rest", role: "assistant", text: "", ts: 3, _source: "server", _turnTapeId: "tape-old", _clientMessageId: "u-old-rest", _errorCode: "ENGINE_ERROR" },
    ];
    sock.applyServerMessages("s-old-rest", "main", rows, true);
    await (sock as any).autoRecoverTerminalTurn("s-old-rest", "u-old-rest");
    expect(ws.sent.map((v) => JSON.parse(v)).filter((v) => v.type === "inbound.message")).toHaveLength(0);
    expect(sock.offlineQueue).toHaveLength(0); sock.stop();
  });
  test("non-existing session retains ordinary hydration semantics", () => {
    const sock = makeSocket();
    sock.loadStored({ id: "s-new-hydrate", agentId: "main", title: "saved title", createdAt: 1, lastAt: 2,
      messages: [{ id: "u-hydrate", role: "user", text: "saved request", ts: 1, _automaticRecoveryAttempted: true }],
      _automaticRecoveryDecisions: { "u-hydrate": true } });
    expect(sock.sessions.get("s-new-hydrate")?.title).toBe("saved title");
    expect(sock.sessions.get("s-new-hydrate")?._automaticRecoveryDecisions).toEqual({ "u-hydrate": true });
    expect(sock.sessions.get("s-new-hydrate")?.messages[0]?._automaticRecoveryAttempted).toBe(true); sock.stop();
  });
});


describe("durable rejected feedback bridges placeholder to later server error", () => {
  const oldNotice = "old rejected notice";
  const error = (id = "history-error", source = "u-rejected", code = "ENGINE_ERROR"): ChatMessage => ({
    id, role: "assistant", text: "", ts: 1, _clientMessageId: source, _errorCode: code, _source: "server" });
  const disk = (id: string) => ({ id, agentId: "main", title: "old title", createdAt: 0, lastAt: 0,
    messages: [{ ...error("old-live-error"), _recoverySkippedNotice: oldNotice }],
    _automaticRecoveryDecisions: { "u-rejected": true as const } });
  test("legacy feedback survives empty placeholder serialization and another reload before server row exists", () => {
    const first = makeSocket(); const placeholder = first.ensureSession("s-feedback", "main");
    first.loadStored(disk(placeholder.id));
    expect(placeholder.messages).toHaveLength(0);
    expect(placeholder._recoveryRejectedNotices).toEqual({ "u-rejected": { code: "engine_error", notice: oldNotice } });
    const committed = first.toStored(placeholder.id)!;
    const second = makeSocket(); second.ensureSession(placeholder.id, "main"); second.loadStored(committed);
    second.applyServerMessages(placeholder.id, "main", [error()], true);
    expect(second.sessions.get(placeholder.id)?.messages.find((m) => m.id === "history-error")?._recoverySkippedNotice).toBe(oldNotice);
    expect(second.offlineQueue).toHaveLength(0); first.stop(); second.stop();
  });
  test("current feedback wins over late disk, without replacing live message or snapshot", () => {
    const sock = makeSocket(); const live = sock.ensureSession("s-live-feedback", "main");
    const snap = { disposition: "card", tone: "red", title: "live", message: "immutable" } as const;
    const row = { ...error("live-error"), _errorCardSnapshot: snap, _recoverySkippedNotice: "current notice" };
    live.messages.push(row); sock.loadStored(disk(live.id));
    expect(live.messages[0]).toBe(row); expect(row._errorCardSnapshot).toBe(snap);
    expect(live._recoveryRejectedNotices?.["u-rejected"].notice).toBe("current notice"); sock.stop();
  });
  test("explicit server text or clear wins and clear cannot revive on a following REST without field", () => {
    const sock = makeSocket(); const live = sock.ensureSession("s-clear-feedback", "main"); sock.loadStored(disk(live.id));
    sock.applyServerMessages(live.id, "main", [{ ...error(), _recoverySkippedNotice: "server notice" }], true);
    expect(live._recoveryRejectedNotices?.["u-rejected"].notice).toBe("server notice");
    sock.applyServerMessages(live.id, "main", [{ ...error(), _recoverySkippedNotice: "" }], true);
    expect(live._recoveryRejectedNotices).toBeUndefined(); expect(live.messages[0]?._recoverySkippedNotice).toBe("");
    sock.applyServerMessages(live.id, "main", [error()], true);
    expect(live.messages[0]?._recoverySkippedNotice).toBeUndefined(); sock.stop();
  });
  test("wrong owner, wrong error code, non-error and independent session cannot consume feedback", () => {
    const sock = makeSocket(); const live = sock.ensureSession("s-bound-feedback", "main"); sock.loadStored(disk(live.id));
    sock.applyServerMessages(live.id, "main", [error("other-owner", "u-other"), error("other-code", "u-rejected", "auth_error"),
      { ...error("plain-answer"), _errorCode: undefined, text: "valid answer" }], true);
    expect(live.messages.every((m) => !m._recoverySkippedNotice)).toBe(true);
    sock.applyServerMessages("s-independent", "main", [error()], true);
    expect(sock.sessions.get("s-independent")?.messages[0]?._recoverySkippedNotice).toBeUndefined(); sock.stop();
  });
  test("malformed metadata and non-error legacy feedback cannot enter the session", () => {
    const sock = makeSocket(); const live = sock.ensureSession("s-malformed-feedback", "main");
    sock.loadStored({ ...disk(live.id), messages: [{ ...error(), _errorCode: undefined, _recoverySkippedNotice: oldNotice }],
      _recoveryRejectedNotices: { "bad:source": { code: "engine_error", notice: oldNotice }, "u-empty": { code: "engine_error", notice: "" }, "u-array": [] } as any });
    expect(live._recoveryRejectedNotices).toBeUndefined(); sock.stop();
  });
});

// ═══════════════ OCV5-427 reload mid-turn: one replay, quiet duplicates, no grace wait ═══════════════
describe("OCV5-427 resume replay catch-up", () => {
  const key = "agent:main:webchat:dm:s1";
  const running = "m-user-running";
  const storedInFlight = () => ({
    id: "s1",
    agentId: "main",
    title: "s1",
    messages: [
      { id: running, role: "user" as const, text: "long task", ts: 1, status: "sent" as const },
      { id: "srv-s1-main-t1-s0", role: "assistant" as const, text: "partial", ts: 2 },
    ],
    createdAt: 1,
    lastAt: 2,
    _lastFrameSeqByKey: { [key]: 1134 },
    _lastFrameSeq: 1134,
    _sendingInFlight: true,
    _activeClientMessageId: running,
  });
  const hellos = (ws: FakeWS) => ws.sent.map((raw) => JSON.parse(raw)).filter((frame) => frame.type === "inbound.hello");

  test("INC-20261015-RESUME-REPLAY-LAG: the page-load hello asks for the running turn once and the REST sync does not ask again", () => {
    FakeWS.instances = [];
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    const sock = makeSocket({ syncSession: vi.fn() });
    sock.loadStored(storedInFlight() as never);
    sock.setGateReady(true);
    const ws = FakeWS.instances.at(-1)!;
    ws.open();
    const first = hellos(ws);
    expect(first).toHaveLength(1);
    expect(first[0].peers[0]).toEqual({ peerId: "s1", agentId: "main", inFlight: true, lastFrameSeq: 1134, inFlightClientMessageId: running });

    // REST history has only the running user row: before OCV5-427 this sent a second hello naming the same turn.
    sock.applyServerMessages("s1", "main", [{ id: running, role: "user", text: "long task", ts: 1, status: "sent" } as ChatMessage], true, 1);
    expect(hellos(ws)).toHaveLength(1);

    // A registration hello (repo bind) never reports the running turn.
    sock.sendRepoBind("s1", "main", 1);
    const later = hellos(ws).at(-1);
    expect(later.peers[0]).toEqual({ peerId: "s1", agentId: "main", inFlight: false, lastFrameSeq: 1134 });
    sock.stop();
    vi.unstubAllGlobals();
  });

  test("INC-20261015-RESUME-REPLAY-LAG: replayed deltas the row already holds do not schedule a render", () => {
    FakeWS.instances = [];
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    const sock = makeSocket();
    sock.ensureSession("s1", "main");
    sock.setGateReady(true);
    const ws = FakeWS.instances.at(-1)!;
    ws.open();
    const s = sock.sessions.get("s1")!;
    s._sendingInFlight = true;
    s._activeClientMessageId = running;
    const notify = vi.spyOn(sock as unknown as { scheduleNotify: () => void }, "scheduleNotify");
    const delta = (seq: number, text: string) => JSON.stringify(msgFrame({
      frameSeq: seq, clientMessageId: running, blocks: [{ kind: "text", text, messageId: "srv-s1-main-t1-s0" }],
    }));
    ws.onmessage?.({ data: delta(1, "A") });
    ws.onmessage?.({ data: delta(2, "B") });
    const beforeReplay = notify.mock.calls.length;
    ws.onmessage?.({ data: delta(1, "A") });
    ws.onmessage?.({ data: delta(2, "B") });
    expect(notify).toHaveBeenCalledTimes(beforeReplay);
    ws.onmessage?.({ data: delta(3, "C") });
    expect(notify.mock.calls.length).toBeGreaterThan(beforeReplay);
    expect(s.messages.find((m) => m.id === "srv-s1-main-t1-s0")?.text).toBe("ABC");
    sock.stop();
    vi.unstubAllGlobals();
  });

  test("INC-20261015-RESUME-REPLAY-LAG: a tape-commit completion during a resume replay settles at once and syncs history", async () => {
    // The resume replay is now the snapshot catch-up of the running turn's stream.
    FakeWS.instances = [];
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    let releasePage!: (page: unknown) => void;
    const readSessionSnapshot = vi.fn(() => new Promise((resolve) => { releasePage = resolve; }));
    const syncSession = vi.fn(async () => true);
    const sock = makeSocket({ syncSession, readSessionSnapshot } as never);
    sock.loadStored(storedInFlight() as never);
    sock.setGateReady(true);
    const ws = FakeWS.instances.at(-1)!;
    ws.open();
    const streamKey = "dispatch:77777777-7777-4777-8777-777777777777:1";
    const record = (frameSeq: number, text: string, isFinal = false) => ({
      recordId: String(frameSeq), frameSeq,
      payload: JSON.parse(JSON.stringify(msgFrame({ frameSeq, clientMessageId: running, isFinal, blocks: [{ kind: "text", text }] }))),
    });
    ws.onmessage?.({ data: sessionSnapshotFrame("s1", {
      dispatch: snapshotDispatch(running), streamKey, lastFrameSeq: 2, nextAfterSeq: 1, hasMore: true,
      gap: { reason: "cursor_reset" }, frames: [record(1, "partial")],
    }) });
    await snapshotFlush();
    // The tape-commit completion overtakes the replayed tail.
    ws.onmessage?.({ data: JSON.stringify(msgFrame({
      isFinal: true, clientMessageId: running, meta: { reconcile: "turn_completed", reconcileSource: "tape_commit" },
    })) });
    const s = sock.sessions.get("s1")!;
    syncSession.mockClear();
    releasePage(JSON.parse(sessionSnapshotFrame("s1", {
      dispatch: snapshotDispatch(running), streamKey, lastFrameSeq: 2, nextAfterSeq: 2, frames: [record(2, " done", true)],
    })).snapshot);
    await snapshotFlush();
    expect(s._sendingInFlight).toBe(false);
    expect(s.messages.some((m) => m.role === "assistant" && m.text === "partial done")).toBe(true);
    expect(syncSession).toHaveBeenCalledWith("s1", { clientMessageId: running });
    sock.stop();
    vi.unstubAllGlobals();
  });

  test("OCV5-430: a session this socket already registered is not re-registered after its turn settles", () => {
    FakeWS.instances = [];
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    const sock = makeSocket({ syncSession: vi.fn() });
    sock.loadStored(storedInFlight() as never);
    sock.setGateReady(true);
    const ws = FakeWS.instances.at(-1)!;
    ws.open();
    expect(hellos(ws)).toHaveLength(1);
    ws.onmessage?.({ data: JSON.stringify(msgFrame({
      frameSeq: 1135, isFinal: true, clientMessageId: running, blocks: [{ kind: "text", text: " done", messageId: "srv-s1-main-t1-s0" }],
    })) });
    expect(sock.sessions.get("s1")!._sendingInFlight).toBeFalsy();
    sock.applyServerMessages("s1", "main", [
      { id: running, role: "user", text: "long task", ts: 1, status: "sent" } as ChatMessage,
      { id: "srv-s1-main-t1-s0", role: "assistant", text: "partial done", ts: 2 } as ChatMessage,
    ], true, 2);
    expect(hellos(ws)).toHaveLength(1);
    sock.stop();
    vi.unstubAllGlobals();
  });

  test("a session first loaded after the socket opened still gets its idle-cursor registration", () => {
    FakeWS.instances = [];
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    const sock = makeSocket({ syncSession: vi.fn() });
    sock.setGateReady(true);
    const ws = FakeWS.instances.at(-1)!;
    ws.open();
    const before = hellos(ws).length;
    sock.ensureSession("s2", "main");
    sock.applyServerMessages("s2", "main", [
      { id: "srv-s2-main-t1-s0", role: "assistant", text: "old answer", ts: 2 } as ChatMessage,
    ], true, 1);
    const after = hellos(ws);
    expect(after.length).toBe(before + 1);
    expect(after.at(-1).peers.some((peer: { peerId: string }) => peer.peerId === "s2")).toBe(true);
    sock.stop();
    vi.unstubAllGlobals();
  });

  test("sub-agent text and any unrecognised frame field always notify", () => {
    FakeWS.instances = [];
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    const sock = makeSocket();
    sock.ensureSession("s1", "main");
    sock.setGateReady(true);
    const ws = FakeWS.instances.at(-1)!;
    ws.open();
    const s = sock.sessions.get("s1")!;
    s._sendingInFlight = true;
    s._activeClientMessageId = running;
    ws.onmessage?.({ data: JSON.stringify(msgFrame({ frameSeq: 1, clientMessageId: running, blocks: [{ kind: "text", text: "A", messageId: "srv-s1-main-t1-s0" }] })) });
    ws.onmessage?.({ data: JSON.stringify(msgFrame({
      frameSeq: 2, clientMessageId: running,
      blocks: [{ kind: "tool_use", blockId: "child-1", toolName: "Agent", partial: false, inputJson: { description: "child" } }],
    })) });
    const group = s.messages.find((m) => m.role === "agent-group");
    expect(s._agentGroups?.get("child-1")).toBe(group?.id);
    const notify = vi.spyOn(sock as unknown as { scheduleNotify: () => void }, "scheduleNotify");
    ws.onmessage?.({ data: JSON.stringify(msgFrame({
      frameSeq: 3, clientMessageId: running, blocks: [{ kind: "text", text: "child output", parentToolUseId: "child-1" }],
    })) });
    expect(group?.childBlocks?.some((b) => b.kind === "text" && b.text === "child output")).toBe(true);
    expect(notify).toHaveBeenCalled();
    notify.mockClear();
    ws.onmessage?.({ data: JSON.stringify(msgFrame({
      frameSeq: 4, clientMessageId: running, cronJob: { label: "x" }, blocks: [{ kind: "text", text: "B", messageId: "srv-s1-main-t1-s0" }],
    })) });
    expect(notify).toHaveBeenCalled();
    sock.stop();
    vi.unstubAllGlobals();
  });

  test.each([["rt-exec-rt_1", "solo"], ["rt-review-rt_1", "team"]])("roundtable continuation %s owns the live leader stream without inheriting council routing", (id, mode) => {
    FakeWS.instances = [];
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    const sock = makeSocket();
    try {
      sock.ensureSession("s1", "main");
      sock.setGateReady(true);
      const ws = FakeWS.instances.at(-1)!;
      ws.open();
      const session = sock.sessions.get("s1")!;
      session._lastRouting = { collabMode: "team", teamMode: true, modelSwitchConsent: "old", effortLevel: "medium" };
      ws.onmessage?.({ data: JSON.stringify({
        type: "outbound.ack", admitted: true, accepted: true, peer: { id: "s1", kind: "dm" },
        clientMessageId: id,
        cronOrigin: { text: "内部交接提示", ts: Date.now(), agentId: "main", model: "deepseek-v4-flash" },
      }) });
      expect(session._activeClientMessageId).toBe(id);
      expect(session.messages.find((m) => m.id === id)?._routing).toEqual({
        collabMode: mode, teamMode: mode === "team", swarmMode: false, model: "deepseek-v4-flash", effortLevel: "medium",
      });
      ws.onmessage?.({ data: JSON.stringify(msgFrame({
        frameSeq: 1, clientMessageId: id,
        blocks: [{ kind: "text", text: "正在核对修复范围", messageId: "srv-s1-main-t2-s0" }],
      })) });
      expect(session.messages.find((m) => m.role === "assistant" && m._clientMessageId === id)?.text).toBe("正在核对修复范围");
    } finally {
      sock.stop();
      vi.unstubAllGlobals();
    }
  });

  test("server-injected callback turn (lsc-*) adopts in-flight state on outbound.ack and renders live stream", () => {
    FakeWS.instances = [];
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    const sock = makeSocket();
    sock.ensureSession("s1", "main");
    sock.setGateReady(true);
    const ws = FakeWS.instances.at(-1)!;
    ws.open();
    const s = sock.sessions.get("s1")!;
    expect(s._sendingInFlight).toBeFalsy();

    ws.onmessage?.({
      data: JSON.stringify({
        type: "outbound.ack",
        admitted: true,
        accepted: true,
        peer: { id: "s1", kind: "dm" },
        clientMessageId: "lsc-eaf9a356aaec2f3a56552236",
        cronOrigin: {
          text: "[系统通知 · 自进化租约列车结果]\n终态: failed",
          ts: 1793821656967,
          agentId: "main",
          model: "gemini-3.1-pro-agy",
        },
      }),
    });

    expect(s._sendingInFlight).toBe(true);
    expect(s._activeClientMessageId).toBe("lsc-eaf9a356aaec2f3a56552236");
    expect(s._turnStartedAt).toBe(1793821656967);
    const callbackRow = s.messages.find((m) => m.id === "lsc-eaf9a356aaec2f3a56552236");
    expect(callbackRow?.role).toBe("user");
    expect(callbackRow?._systemCallback).toBe(true);
    expect(callbackRow?.status).toBe("sent");

    ws.onmessage?.({
      data: JSON.stringify(msgFrame({
        frameSeq: 1,
        clientMessageId: "lsc-eaf9a356aaec2f3a56552236",
        blocks: [{ kind: "text", text: "正在排查列车失败原因…", messageId: "srv-s1-main-t3-s0" }],
      })),
    });
    const reply = s.messages.find((m) => m.role === "assistant" && m._clientMessageId === "lsc-eaf9a356aaec2f3a56552236");
    expect(reply?.text).toBe("正在排查列车失败原因…");
    sock.stop();
    vi.unstubAllGlobals();
  });

});
