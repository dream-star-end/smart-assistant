import { USER_ERROR_CATALOG } from "@openclaude/protocol/browser";
import { describe, expect, test, vi } from "vitest";
import { addMessage, createSession, type ChatSession } from "./model";
import {
  BRIDGE_ERROR_FALLBACK,
  friendlyBridgeErrorMessage,
  isCutoverFencingBridgeError,
  isSilentTurnErrorCode,
  problemCardPresentation,
} from "./pure";
import { applyLegacyBridgeError, applyOutboundError } from "./reducer";

function sess(): ChatSession {
  const s = createSession({ id: "s1", agentId: "main" });
  addMessage(s, "user", "问题", { id: "u1", status: "sent" });
  s._sendingInFlight = true;
  s._activeClientMessageId = "u1";
  return s;
}

const serverUserError = {
  code: "bad_request",
  category: "input",
  retryable: false,
  userMessageKey: "errors.bad_request",
  message: "服务端目录给的人话。",
  actions: ["edit_message"],
};

function errorFrame(extra: Record<string, unknown> = {}) {
  return {
    type: "outbound.error",
    sessionKey: "k",
    channel: "webchat",
    peer: { id: "s1", kind: "dm" },
    code: "bad_request",
    message: "upstream said 400 BAD_REQUEST trace=abc",
    clientMessageId: "u1",
    isFinal: false,
    ...extra,
  } as never;
}

describe("错误帧的 userError 落到错误卡", () => {
  test("idle recovery live refusal has the same bounded delay as hydrated history", () => {
    const s = sess();
    const reportProblemCard = vi.fn();
    applyOutboundError(s, errorFrame({ code: "session_compact_in_progress", admissionCode: "IDLE_RECOVERY_PENDING",
      idleRecoveryMinutes: 7, recoveryDisposition: "terminal" }), { reportProblemCard });
    const row = s.messages.find((m) => m._errorCode);
    expect(row?._errorCode).toBe("IDLE_RECOVERY_PENDING:7");
    expect(row?.text).toContain("约 7 分钟后可继续");
    expect(row?.text).not.toContain("upstream");
    expect(reportProblemCard).toHaveBeenCalledWith("s1", expect.objectContaining({ presentation: "soft" }));
  });

  test("outbound.error 带 userError:落到错误行,并随快照冻结", () => {
    const s = sess();
    applyOutboundError(s, errorFrame({ userError: serverUserError }));
    const card = s.messages.find((m) => m._errorCode);
    expect(card?._userError?.message).toBe("服务端目录给的人话。");
    expect(card?._errorCardSnapshot).toMatchObject({ disposition: "card", userError: { message: "服务端目录给的人话。" } });
  });

  test("旧服务不带 userError:快照冻结查目录用的码,正文里没有原始码", () => {
    const s = sess();
    applyOutboundError(s, errorFrame());
    const card = s.messages.find((m) => m._errorCode);
    expect(card?._userError).toBeUndefined();
    expect(card?._errorCardSnapshot).toMatchObject({ disposition: "card", catalogCode: "bad_request" });
    const snapshot = card?._errorCardSnapshot;
    expect(snapshot?.disposition === "card" ? snapshot.message : "").not.toContain("BAD_REQUEST");
    expect(USER_ERROR_CATALOG.bad_request!.message).not.toContain("BAD_REQUEST");
  });

  test("legacy error 帧同样带上 userError", () => {
    const s = sess();
    applyLegacyBridgeError(s, {
      type: "error", peer: { id: "s1", kind: "dm" }, clientMessageId: "u1", code: "bad_request", userError: serverUserError,
    } as never);
    expect(s.messages.find((m) => m._errorCode)?._userError?.message).toBe("服务端目录给的人话。");
  });
});

describe("重连重放同一条错误不重复画卡、不重复上报", () => {
  test("同一回合的错误帧再来一次:仍只有一张卡,只报一次", () => {
    const s = sess();
    const reportProblemCard = vi.fn();
    applyOutboundError(s, errorFrame(), { reportProblemCard });
    s._sendingInFlight = true;
    s._activeClientMessageId = "u1";
    applyOutboundError(s, errorFrame(), { reportProblemCard });
    expect(s.messages.filter((m) => m._errorCode)).toHaveLength(1);
    expect(reportProblemCard).toHaveBeenCalledTimes(1);
  });
});

describe("cutover-fence 切流围栏错误判定与兜底静默语义", () => {
  test("isCutoverFencingBridgeError 精确匹配新码与滚动升级兼容文案，绝不误杀普通存储故障", () => {
    expect(isCutoverFencingBridgeError("CUTOVER_FENCING_RETRY_LATER")).toBe(true);
    expect(
      isCutoverFencingBridgeError(
        "CUTOVER_FENCING_RETRY_LATER",
        "master cutover fencing; retry on new slot",
      ),
    ).toBe(true);
    expect(isCutoverFencingBridgeError("cutover_fencing")).toBe(true);
    expect(isCutoverFencingBridgeError("SERVER_RESTART")).toBe(true);
    expect(
      isCutoverFencingBridgeError(
        "SESSION_PERSIST_UNAVAILABLE",
        "master cutover fencing; retry on new slot",
      ),
    ).toBe(true);
    // 严格负例：真实持久化故障必须返回 false
    expect(
      isCutoverFencingBridgeError(
        "SESSION_PERSIST_UNAVAILABLE",
        "user message could not be durably admitted; retry safely",
      ),
    ).toBe(false);
    expect(isCutoverFencingBridgeError("SESSION_PERSIST_UNAVAILABLE")).toBe(false);
    expect(isCutoverFencingBridgeError(undefined, "master cutover fencing")).toBe(false);
    expect(isCutoverFencingBridgeError("upstream_failed", "cutover fencing")).toBe(false);
  });

  test("cutover_fencing_retry_later 兜底查询保持静默、非红卡、非通用故障兜底文案", () => {
    expect(isSilentTurnErrorCode("CUTOVER_FENCING_RETRY_LATER")).toBe(true);
    expect(problemCardPresentation("CUTOVER_FENCING_RETRY_LATER", false)).toBe("yellow");
    expect(friendlyBridgeErrorMessage("CUTOVER_FENCING_RETRY_LATER")).not.toBe(BRIDGE_ERROR_FALLBACK);
    // 普通 SESSION_PERSIST_UNAVAILABLE 维持既有红卡表现
    expect(isSilentTurnErrorCode("SESSION_PERSIST_UNAVAILABLE")).toBe(false);
    expect(problemCardPresentation("SESSION_PERSIST_UNAVAILABLE", false)).toBe("red");
  });

  test("reducer 直接收到 cutover-fence 帧时不画卡、不上报 problemCard 与 turnError", () => {
    const reportProblemCard = vi.fn();
    const reportTurnError = vi.fn();
    const s1 = sess();
    applyLegacyBridgeError(
      s1,
      {
        type: "error",
        peer: { id: "s1", kind: "dm" },
        clientMessageId: "u1",
        code: "CUTOVER_FENCING_RETRY_LATER",
        message: "master cutover fencing; retry on new slot",
      } as never,
      { reportProblemCard, reportTurnError },
    );
    expect(s1.messages.filter((m) => m._errorCode)).toHaveLength(0);

    const s2 = sess();
    applyOutboundError(
      s2,
      errorFrame({
        code: "SESSION_PERSIST_UNAVAILABLE",
        message: "master cutover fencing; retry on new slot",
      }),
      { reportProblemCard, reportTurnError },
    );
    expect(s2.messages.filter((m) => m._errorCode)).toHaveLength(0);
    expect(reportProblemCard).not.toHaveBeenCalled();
    expect(reportTurnError).not.toHaveBeenCalled();
  });

  test("OCV5-1020: 服务端已落终态停机 tape 行后，重放 outbound.error(user_cancelled) 不再追加第二个「已停止」行", () => {
    const s = sess();
    s._sendingInFlight = false;
    s._activeClientMessageId = undefined;
    s.messages.push({
      id: "srv-s1-main-t1",
      role: "assistant",
      text: "本轮已由用户停止。",
      ts: 100,
      _clientMessageId: "u1",
      _source: "server",
      _turnTapeId: "tape-1",
      _turnTapeComplete: true,
      _errorCode: "USER_CANCELLED",
      _errorCardSnapshot: { disposition: "silent" },
    });

    applyOutboundError(
      s,
      errorFrame({
        code: "user_cancelled",
        message: "本轮已由用户停止。",
        frameSeq: 745,
      }),
    );

    const stopRows = s.messages.filter((m) => m.role === "assistant" && m._errorCode);
    expect(stopRows).toHaveLength(1);
    expect(stopRows[0]?.id).toBe("srv-s1-main-t1");
  });

  test("OCV5-1020: 同轮重复收到 stopped / user_cancelled 帧（含无 clientMessageId 兜底）只保留 1 条「已停止」行", () => {
    const s = sess();
    applyOutboundError(
      s,
      errorFrame({
        code: "user_cancelled",
        message: "本轮已由用户停止。",
      }),
    );
    applyOutboundError(
      s,
      errorFrame({
        code: "stopped",
        message: "本轮生成已停止。",
      }),
    );
    applyLegacyBridgeError(s, {
      type: "error",
      peer: { id: "s1", kind: "dm" },
      code: "user_cancelled",
      message: "本轮已取消。",
    } as never);

    expect(s.messages.filter((m) => m.role === "assistant" && m._errorCode)).toHaveLength(1);
  });
});
