import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { errorPresentation, isDispatchLostCode, messageSignature, resolveErrorCardSnapshot } from "../chat/render";
import { deriveLiveTerminalFromMessages, resolveSidebarDot } from "../sessionStatus";
import { friendlyBridgeErrorMessage } from "../chat/pure";
import { createSession } from "../chat/model";
import {
  messageAttemptIdempotencyKey,
  normalizeRetiredRouting,
  prepareFirstTextPaint,
  setFirstTextPaintVisibilityHost,
  stableControlId,
  streamNotifyWindowMs,
} from "../chat/socket/pureHelpers";
import { composeHelloFramePayload } from "../chat/socket/snapshotSync";
import { setRuntimeEnv } from "../runtimeEnvRegistry";

describe("migrated chat/socket/* pure modules (zero DOM)", () => {
  it("pureHelpers idempotency keys, control ids, routing normalization & notify pacing", () => {
    assert.equal(messageAttemptIdempotencyKey("cm-1", 2), "web:cm-1:2");
    assert.equal(stableControlId("stop", "turn-9"), "control:stop:turn-9");
    assert.equal(normalizeRetiredRouting({ model: "gpt-4o" })?.model, "gpt-4o");
    assert.ok(streamNotifyWindowMs(10) >= 120);
  });

  it("prepareFirstTextPaint uses RuntimeEnvAdapter + optional visibility host", () => {
    const sess = createSession({ id: "s1", agentId: "a1" });
    sess._activeClientMessageId = "cm-1";
    sess.messages.push({ id: "cm-1", role: "user", text: "hi", ts: Date.now() - 500 });
    const sessions = new Map([["s1", sess]]);
    const traces = new Set<string>();
    const traceId = "a".repeat(32);

    setRuntimeEnv({
      clientKind: "mobile",
      clientVersion: "1.0.0",
      clientBuildId: "build-node-test",
      isBackground: () => true,
      isOnline: () => true,
      createWebSocket: () => {
        throw new Error("unused");
      },
      fetch: async () => ({ ok: true, status: 200, json: async () => ({}), text: async () => "" }),
    });
    setFirstTextPaintVisibilityHost(null);

    try {
      const probe = prepareFirstTextPaint(sessions, traces, {
        type: "outbound.message",
        peer: { id: "s1" },
        clientMessageId: "cm-1",
        traceId,
        blocks: [{ kind: "text", text: "hello" }],
      } as never);
      assert.ok(probe);
      assert.equal(probe.backgroundAtFrame, true);
      assert.equal(probe.hiddenBeforeFrame, true);
    } finally {
      setRuntimeEnv(null);
      setFirstTextPaintVisibilityHost(null);
    }
  });

  it("composeHelloFramePayload reads clientBuildId from RuntimeEnvAdapter without DOM", () => {
    setRuntimeEnv({
      clientKind: "desktop",
      clientVersion: "0.5.0",
      clientBuildId: "desktop-build-42",
      isBackground: () => false,
      isOnline: () => true,
      createWebSocket: () => {
        throw new Error("unused");
      },
      fetch: async () => ({ ok: true, status: 200, json: async () => ({}), text: async () => "" }),
    });
    try {
      const hello = composeHelloFramePayload(
        {
          sessions: new Map(),
          activeSessionId: undefined,
          deps: { defaultAgentId: "main" },
          host: { detectClientDeviceClass: () => "tablet" },
        } as never,
        false,
      );
      const parsed = JSON.parse(hello.data) as {
        type: string;
        clientBuild?: string;
        clientDeviceClass?: string;
      };
      assert.equal(parsed.type, "inbound.hello");
      assert.equal(parsed.clientBuild, "desktop-build-42");
      assert.equal(parsed.clientDeviceClass, "tablet");
    } finally {
      setRuntimeEnv(null);
    }
  });
});

it("privacy gate error is stable across live and durable replay; manual retry needs a new dispatch", () => {
  for (const code of ["prompt_privacy_unavailable", "PROMPT_PRIVACY_UNAVAILABLE"]) {
    const notice = errorPresentation(code, "private-raw-detail", "private-raw-detail");
    assert.equal(notice.title, "助手隐私设置核验失败");
    assert.match(notice.message, /没有发送给模型，未计费。请稍后重试/);
    assert.equal(notice.fixedMessage, true);
    assert.equal(notice.waived, true);
    assert.doesNotMatch(JSON.stringify(notice), /private-raw-detail/);
    assert.equal(isDispatchLostCode(code), true);
  }
});

it("a background refusal has the same non-error dot for live and hydrated rows, without hiding real failures", () => {
  const row = {
    id: "test", role: "assistant" as const, text: "", ts: 1,
    _clientMessageId: "lsc-test", _errorCode: "SESSION_COMPACT_IN_PROGRESS", _dispatchOutcome: "not_accepted",
  };
  const ctx = { isLast: true, sending: false };
  const before = messageSignature(row, ctx);
  for (const m of [row, { ...row, role: "system", _turnStatusRecord: true }]) {
    const terminal = deriveLiveTerminalFromMessages([m]);
    assert.deepEqual(terminal, { lastOutcome: "interrupted", lastErrorCode: null });
    assert.equal(resolveSidebarDot(terminal!, false), "none");
    assert.equal(resolveSidebarDot(terminal!, true), "unread");
  }
  row._dispatchOutcome = "executed_error";
  assert.notEqual(messageSignature(row, ctx), before);
  assert.equal(resolveSidebarDot(deriveLiveTerminalFromMessages([row])!), "error");
  row._dispatchOutcome = "not_accepted";
  row._clientMessageId = "m-test";
  assert.notEqual(messageSignature(row, ctx), before);
  assert.equal(resolveSidebarDot(deriveLiveTerminalFromMessages([row])!), "error");
});

it("compaction rejection stays neutral in live and historical cards; Continue needs a new dispatch", () => {
  const message = "正在整理长对话，本条消息尚未处理，请稍后继续。";
  for (const code of ["session_compact_in_progress", "SESSION_COMPACT_IN_PROGRESS"]) {
    assert.equal(friendlyBridgeErrorMessage(code, "private-raw-detail"), message);
    assert.equal(isDispatchLostCode(code), true);
    const notice = errorPresentation(code, "private-raw-detail", "MODEL_AUTHORITY_EXPIRED");
    assert.equal(notice.fixedMessage, true);
    assert.equal(notice.waived, false);
    const snapshot = resolveErrorCardSnapshot({
      id: "m-compact", role: "assistant", ts: 1, text: "private-raw-detail",
      _errorCode: code, _errorDetail: "MODEL_AUTHORITY_EXPIRED",
    });
    assert.deepEqual(snapshot, { disposition: "card", tone: "yellow", title: "正在整理长对话", message });
  }
});

it("remote lease interruption does not claim an account change or replay unfinished work", () => {
  for (const code of ["REMOTE_LEASE_REVOKED", "remote_lease_revoked"]) {
    const notice = errorPresentation(code, undefined, undefined);
    assert.equal(notice.title, "远程任务已中断");
    assert.match(notice.message, /复验.*核对已有结果/);
    assert.doesNotMatch(notice.message, /授权已变更|权限已变更/);
    assert.equal(notice.fixedMessage, true);
  }
});
